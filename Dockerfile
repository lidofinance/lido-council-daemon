# Docker Hardened Images: a pull needs `docker login dhi.io`. Only the -dev stages have a shell.
FROM dhi.io/node:24.22.3-debian13-dev@sha256:75d0a7b74a0b0a1c1d4ade58f26405c79120b3e2477f4f3c9e49e7ce830246ef AS building

WORKDIR /council

COPY package.json yarn.lock ./
COPY src/abi ./src/abi
RUN yarn install --frozen-lockfile --non-interactive
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN yarn build && mkdir -p /out/cache

# Read at startup for the build_info labels. A build with BUILD_COMMIT writes build-info.json from
# the build args. A build without it keeps the file of the checkout. BUILD_VERSION is accepted and
# not used: the version comes from package.json.
ARG BUILD_VERSION
ARG BUILD_BRANCH
ARG BUILD_COMMIT
COPY build-info.json ./
COPY scripts/write-build-info.cjs ./scripts/
RUN if [ -n "$BUILD_COMMIT" ]; then node scripts/write-build-info.cjs; fi

FROM dhi.io/node:24.22.3-debian13-dev@sha256:75d0a7b74a0b0a1c1d4ade58f26405c79120b3e2477f4f3c9e49e7ce830246ef AS dependencies

WORKDIR /council

COPY package.json yarn.lock ./
# Native dependencies ship prebuilt binaries. TypeChain runs in the build stage.
RUN yarn install --production --frozen-lockfile --non-interactive --ignore-scripts && yarn cache clean

FROM dhi.io/node:24.22.3-debian13@sha256:873f89d5345578fe721ce9329924aea5e76028930eb18fa9cd59d036468fc693

# The base image starts as uid 1000. WORKDIR must create /council as root.
USER 0

ENV PORT=3000
ENV NODE_OPTIONS=--max-old-space-size=8192

WORKDIR /council

COPY --from=building /council/dist ./dist
COPY --from=dependencies /council/node_modules ./node_modules
COPY package.json ./
COPY scripts/check-runtime.cjs ./scripts/check-runtime.cjs
COPY --from=building --chown=1000:1000 /out/cache ./cache
COPY --from=building /council/build-info.json ./

USER 1000:1000

HEALTHCHECK --interval=120s --timeout=10s --retries=2 \
    CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/main"]
