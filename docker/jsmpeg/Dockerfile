FROM node:10.18.1-alpine3.11
WORKDIR /app
RUN npm install ws@7
ADD server.js /app/server.js
EXPOSE 8082 8090
STOPSIGNAL SIGKILL
ENV AUDIO_PASSWORD="vncpassword"
CMD node /app/server.js

