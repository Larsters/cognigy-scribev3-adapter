# Minimal image for hosting the adapter behind any TLS-terminating proxy / container platform.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV ADAPTER_PORT=8090
EXPOSE 8090
USER node
CMD ["node", "src/scribe-adapter.js"]
