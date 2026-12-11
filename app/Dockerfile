# Page images of the resume for phones and tablets: Safari on iOS/iPadOS has
# no viewer for a PDF shown inside a page, so server.js serves these instead
# of the <embed> on touch devices. Rebuilt from the PDF on every build.
FROM alpine:3 AS pages
RUN apk add --no-cache poppler-utils pngquant
COPY assets/ /assets/
# 150 dpi is sharp on a 3x phone screen; pngquant cuts the files to about a
# quarter of their size without visible loss on text.
RUN mkdir /pages && pdftoppm -png -r 150 /assets/*.pdf /pages/resume \
 && pngquant --force --ext .png --quality 70-95 --strip /pages/*.png

FROM node:24-alpine

WORKDIR /app

COPY server.js .
COPY assets/ ./assets/
COPY --from=pages /pages/ ./pages/

ENV PORT=8080
EXPOSE 8080

# Set by the Pulumi image build (infra/index.ts) so the page can show which
# commit it was built from. Last, so a new commit only rebuilds this layer.
ARG GIT_COMMIT=""
ARG GIT_COMMIT_TIME=""
ENV GIT_COMMIT=${GIT_COMMIT} GIT_COMMIT_TIME=${GIT_COMMIT_TIME}

USER node

CMD ["node", "server.js"]
