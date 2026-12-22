FROM node:22-alpine
WORKDIR /app
COPY app.js package.json ./
HEALTHCHECK --interval=1s --timeout=1s --retries=2 CMD wget -qO- http://127.0.0.1:8080/ || exit 1
CMD ["node", "app.js"]
