# syntax=docker/dockerfile:1.7
FROM nginx:1.27-alpine

ARG APP_VERSION=0.0.0
ENV APP_VERSION=${APP_VERSION}

RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/nginx.conf
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY public /usr/share/nginx/html

EXPOSE 80
