# Hugging Face Spaces runs this image and expects the app on port 7860.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=7860 \
    DB_PATH=/data/spendwise.db

COPY package.json ./
COPY src ./src
COPY public ./public

# /data is where the SQLite file lives, so the app survives a restart with its data.
RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 7860
CMD ["node", "src/server.js"]
