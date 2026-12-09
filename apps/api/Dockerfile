# syntax=docker/dockerfile:1.7
# Multi-stage: dependencies are installed once, the runtime image is minimal and non-root.
FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

RUN addgroup -S -g 10001 app && adduser -S -u 10001 -G app app

# A runtime image needs node, not a package manager. Removing npm/npx/corepack
# shrinks the image and deletes their bundled dependency tree (and its CVEs)
# from the attack surface. This is why the scan gate is meaningful.
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm \
           /usr/local/bin/npx \
           /usr/local/bin/corepack

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

ARG APP_VERSION=0.0.0
ARG GIT_SHA=unknown
ENV APP_VERSION=${APP_VERSION} \
    GIT_SHA=${GIT_SHA}

USER app
EXPOSE 3000
CMD ["node", "src/server.js"]
