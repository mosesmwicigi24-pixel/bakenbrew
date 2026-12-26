FROM node:24-bookworm-slim

WORKDIR /app
RUN chown node:node /app
ENV NODE_ENV=production PORT=3000
USER node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node . .

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then(response => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"]

CMD ["node", "server.js"]
