FROM node:20-alpine

WORKDIR /app

# FFmpeg turns downloaded HLS streams (sent from AJBrowser) into .mp4 files.
RUN apk add --no-cache ffmpeg

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

CMD ["node", "src/index.js"]
