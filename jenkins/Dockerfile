# syntax=docker/dockerfile:1.7
#
# The legacy CI engine, reduced to what the migration actually needs:
# a controller that can read the workspace, talk to the Docker daemon, and run
# one Node script. It never builds or pushes an image; that would be a second
# builder on the path to production and would break ADR-004.
#
# Every base is pinned by digest. A tag would let this gate change identity
# between two runs without anyone noticing.

FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS node

FROM docker:29-cli@sha256:960ff7847fdf81be967b26b92fb38d89a2c887452d9c4e235e82b39737183967 AS dockercli

FROM jenkins/jenkins:lts-jdk21@sha256:161ec15b027ea80911256552191034bf2aaede1aa39dd06ca1fef60d9b585be5

USER root

# curl: health probe. git: the verifier can resolve HEAD when parameters are
# omitted. ca-certificates: anonymous pulls from GHCR.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 \
 && rm -rf /var/lib/apt/lists/*

# The verifier is plain Node, not a Jenkins plugin. Copying the official
# binary keeps the runtime version identical to the one used locally.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

COPY plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --plugin-file /usr/share/jenkins/ref/plugins.txt

# Seeded on first boot. The job definition is a loader: it reads the real
# pipeline from the mounted workspace on every build.
COPY init.groovy.d/ /usr/share/jenkins/ref/init.groovy.d/

USER jenkins

# The controller is ephemeral and bound to 127.0.0.1 by compose. It holds no
# application credentials and no package-registry credentials.
