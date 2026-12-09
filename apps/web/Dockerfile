# syntax=docker/dockerfile:1.7
# Unprivileged variant: runs as uid 101 and listens on 8080, so the container
# never needs root (and Kubernetes can enforce runAsNonRoot without guessing).
FROM nginxinc/nginx-unprivileged:1.31-alpine

ARG APP_VERSION=0.0.0
ENV APP_VERSION=${APP_VERSION}

# Base tags lag behind Alpine security patches. Upgrading at build time keeps
# the scan gate honest instead of silencing it.
USER root
RUN apk upgrade --no-cache

RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/nginx.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY public /usr/share/nginx/html

USER 101
EXPOSE 8080
