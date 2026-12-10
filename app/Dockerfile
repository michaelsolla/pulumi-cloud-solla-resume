FROM node:24-alpine

WORKDIR /app

COPY server.js .
COPY assets/ ./assets/

ENV PORT=8080
EXPOSE 8080

USER node

CMD ["node", "server.js"]
