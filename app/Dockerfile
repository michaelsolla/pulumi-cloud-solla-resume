FROM node:24-alpine

WORKDIR /app

COPY server.js .
COPY assets/ ./assets/

ENV PORT=8080
EXPOSE 8080

# Set by the Pulumi image build (infra/index.ts) so the page can show which
# commit it was built from. Last, so a new commit only rebuilds this layer.
ARG GIT_COMMIT=""
ARG GIT_COMMIT_TIME=""
ENV GIT_COMMIT=${GIT_COMMIT} GIT_COMMIT_TIME=${GIT_COMMIT_TIME}

USER node

CMD ["node", "server.js"]
