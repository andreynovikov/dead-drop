# Dead Drop: the server runs its TypeScript directly (Node's type stripping) and has no runtime
# npm dependencies, so the image is Node plus the source. Only the build stage installs packages,
# to bundle the browser code with esbuild.
#
#   docker build -t dead-drop .
#   docker run -d --name dead-drop --read-only -p 127.0.0.1:8080:8080 -v dead-drop-data:/data dead-drop
#   docker exec dead-drop dead-drop keys add alice

# The base, pinned by digest so that a build is reproducible (review I3). To move on, put in the
# digest `docker buildx imagetools inspect node:24-alpine` prints; to take Node's and Alpine's fixes
# before that, build with --build-arg NODE_IMAGE=node:24-alpine.
ARG NODE_IMAGE=node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# No install scripts: nothing here needs them (esbuild finds its binary without its postinstall).
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY scripts/build-web.ts scripts/cover-check.ts scripts/
COPY shared shared/
COPY web web/
RUN node scripts/build-web.ts

# The page alone, as the image serves it (M15): a release checks each platform's against its lists.
#   docker buildx build --target page --output type=local,dest=<folder> .
FROM scratch AS page
COPY --from=build /src/web/dist /

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    DD_HOST=0.0.0.0 \
    DD_PORT=8080 \
    DD_DATA_DIR=/data
WORKDIR /app
COPY package.json LICENSE.md ./
COPY LICENSES LICENSES/
COPY shared shared/
COPY server server/
COPY --from=build /src/web/dist web/dist/
# Nothing runs here but Node and the app: drop the base image's package managers. Then
# `dead-drop serve`, `dead-drop keys …`: the same command in the container and in `docker exec`.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && printf '#!/bin/sh\nexec node /app/server/cli.ts "$@"\n' > /usr/local/bin/dead-drop \
 && chmod 755 /usr/local/bin/dead-drop \
 && mkdir -m 700 /data \
 && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
# The root's /healthz, which answers the machine itself whatever the base path, so the check
# needn't know whether DD_BASE_PATH or the settings file set one (M18). DD_PORT is the image's
# own, which a settings file can't override. busybox's wget, rather than a second Node process
# every 30 s (review I3).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -T 4 -O /dev/null "http://127.0.0.1:${DD_PORT}/healthz" || exit 1
ENTRYPOINT ["dead-drop"]
CMD ["serve"]
