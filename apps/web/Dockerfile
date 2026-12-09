# syntax=docker/dockerfile:1.7
FROM nginx:1.31-alpine

ARG APP_VERSION=0.0.0
ENV APP_VERSION=${APP_VERSION}

# Base tags lag behind Alpine security patches. Upgrading at build time keeps
# the scan gate honest instead of silencing it.
RUN apk upgrade --no-cache

RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/nginx.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY public /usr/share/nginx/html

EXPOSE 80
