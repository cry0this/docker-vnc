// jsmpeg audio relay with password-based authorization.
//
// 1. Receives the audio stream from the VNC container
//    (ffmpeg mpegts -> POST /audio, plain HTTP/1.0, no upgrade headers).
// 2. Serves the stream to authorized browsers over
//    WebSocket -> /ws/audio (upgrade with a valid token cookie).
// 3. Issues short-lived session tokens for the VNC password
//    -> POST /auth/token {"password": "..."}
//    and validates them for nginx auth_request
//    -> GET /auth/check (expects the token in the vnc_audio_token cookie).

const http = require('http');
const crypto = require('crypto');
const WebSocketServer = require('ws').Server;

const AUDIO_PORT = parseInt(process.env.AUDIO_PORT || '8082', 10);
const AUTH_PORT = parseInt(process.env.AUTH_PORT || '8090', 10);
const PASSWORD = process.env.AUDIO_PASSWORD || '';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const activeTokens = new Map();

function issueToken(password) {
    if (!PASSWORD || password !== PASSWORD) {
        return null;
    }
    const token = crypto.randomBytes(32).toString('hex');
    // Opportunistic cleanup of expired tokens
    const now = Date.now();
    activeTokens.forEach((exp, key) => { if (exp <= now) activeTokens.delete(key); });
    activeTokens.set(token, now + TOKEN_TTL_MS);
    return token;
}

function parseCookies(header) {
    const cookies = {};
    if (header) {
        header.split(';').forEach(function (pair) {
            const idx = pair.indexOf('=');
            if (idx > -1) {
                cookies[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
            }
        });
    }
    return cookies;
}

function tokenFromRequest(req) {
    return parseCookies(req.headers.cookie).vnc_audio_token || '';
}

function isTokenValid(req) {
    const token = tokenFromRequest(req);
    const expires = activeTokens.get(token);
    return typeof expires !== 'undefined' && expires > Date.now();
}

// ---------- Audio stream ingestion and distribution ----------

let currentStream = null; // { chunks: [], clients: Set }

function broadcast(chunk) {
    if (currentStream === null) {
        return;
    }
    currentStream.clients.forEach(function (ws) {
        if (ws.readyState === ws.OPEN) {
            ws.send(chunk);
        }
    });
}

const audioServer = http.createServer(function (req, res) {
    if (req.method === 'POST' && req.url.split('?')[0] === '/audio') {
        currentStream = { chunks: [], clients: new Set() };
        req.on('data', function (chunk) {
            // Only keep a bounded history of recent chunks for new
            // clients: ~2 seconds of stream (~40 KB at 128 kbit/s)
            const historyBytes = 40 * 1024;
            let total = 0;
            for (let i = 0; i < currentStream.chunks.length; i++) {
                total += currentStream.chunks[i].length;
            }
            currentStream.chunks.push(chunk);
            total += chunk.length;
            while (total > historyBytes && currentStream.chunks.length > 1) {
                total -= currentStream.chunks.shift().length;
            }
            broadcast(chunk);
        });
        req.on('end', function () {
            currentStream = null;
            res.end();
        });
        req.on('error', function () {
            currentStream = null;
        });
        return;
    }
    res.writeHead(404);
    res.end();
});

const audioWss = new WebSocketServer({ noServer: true });

audioServer.on('upgrade', function (req, socket, head) {
    const path = req.url.split('?')[0];
    // Accept both the internal path and the original /audio URI in case
    // the front proxy forwards the request URI unchanged
    if (path !== '/ws/audio' && path !== '/audio') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    if (!isTokenValid(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    audioWss.handleUpgrade(req, socket, head, function (ws) {
        if (currentStream !== null) {
            // Send the buffered tail so playback starts immediately
            currentStream.chunks.forEach(function (chunk) {
                ws.send(chunk);
            });
            currentStream.clients.add(ws);
        }
        ws.on('close', function () {
            if (currentStream !== null) {
                currentStream.clients.delete(ws);
            }
        });
        ws.on('error', function () {
            if (currentStream !== null) {
                currentStream.clients.delete(ws);
            }
        });
    });
});

audioServer.listen(AUDIO_PORT, function () {
    console.log('jsmpeg audio server listening on port ' + AUDIO_PORT);
});

// ---------- Token issuing and nginx auth_request validation ----------

const authServer = http.createServer(function (req, res) {
    if (req.method === 'POST' && req.url.split('?')[0] === '/auth/token') {
        let body = '';
        req.on('data', function (chunk) { body += chunk; });
        req.on('end', function () {
            let password = null;
            try {
                password = JSON.parse(body).password;
            } catch (e) {
                // invalid JSON body
            }
            const token = issueToken(password);
            if (token === null) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'invalid password' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ token: token }));
        });
        return;
    }

    if (req.method === 'GET' && req.url.split('?')[0] === '/auth/check') {
        if (isTokenValid(req)) {
            res.writeHead(204);
            res.end();
        } else {
            res.writeHead(401);
            res.end();
        }
        return;
    }

    res.writeHead(404);
    res.end();
});

authServer.listen(AUTH_PORT, function () {
    console.log('jsmpeg auth server listening on port ' + AUTH_PORT);
});