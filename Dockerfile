# Dead Drop: the server runs its TypeScript directly (Node's type stripping) and has no runtime
# npm dependencies, so the image is Node plus the source. Only the build stage installs packages,
# to bundle the browser code with esbuild.
#
#   docker build -t dead-drop .
#   docker run -d --name dead-drop --read-only -p 127.0.0.1:8080:8080 -v dead-drop-data:/data dead-drop
#   docker exec dead-drop dead-drop keys add alice

# Both stages pin node:24-alpine by digest (the multi-platform index), so a build is repeatable
# and a new base image arrives as a Dependabot pull request that CI tests. Change both together.
FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /src
COPY package.json package-lock.json ./
# No install scripts: nothing here needs them (esbuild finds its binary without its postinstall).
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY scripts/build-web.ts scripts/
COPY shared shared/
COPY web web/
RUN node scripts/build-web.ts

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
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
# /healthz lives under DD_BASE_PATH like everything else ('/drop' and '/drop/' alike).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const base = (process.env.DD_BASE_PATH || '/').replace(/\\/*$/, '/'); fetch(`http://127.0.0.1:${process.env.DD_PORT}${base}healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["dead-drop"]
CMD ["serve"]
