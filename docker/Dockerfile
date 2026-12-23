# syntax=docker/dockerfile:1
# The boardyard server image (plan U20, U24): Node 26, esptool and espefuse in a Python venv, udevadm, uhubctl, the idle
# firmware images, the server and the web UI, on Debian 13. Built from the repository root, after the idle images are in
# firmware/idle/dist (firmware/idle/build.sh, or the idle-firmware artifact of CI):
#
#   docker build -f docker/Dockerfile -t boardyard .
#
# What the image holds and how to run it: docs/guides/install.md. How CI and releases build it:
# docs/guides/development.md.

ARG NODE_IMAGE=node:26.15.1-trixie-slim

# The workspace install runs on the build machine's architecture, also for an image of the other one: the server's
# native dependencies (better-sqlite3, @serialport/bindings-cpp) ship prebuilt binaries for every platform inside
# their packages, so the installed tree is the same for both, and Node never runs under emulation
# (docs/decisions/tooling.md). --cpu, --os and --libc pick the target's optional packages should a dependency ever
# bring platform packages.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS server
ARG TARGETARCH
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
# The pnpm version packageManager pins; Node 26 ships no Corepack.
RUN npm install -g --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')"
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,id=boardyard-pnpm-store,target=/pnpm-store \
    cpu=$([ "$TARGETARCH" = amd64 ] && echo x64 || echo "$TARGETARCH") \
    && pnpm install --frozen-lockfile --prod --filter "@boardyard/server..." --store-dir /pnpm-store \
      --cpu "$cpu" --os linux --libc glibc
COPY packages/shared/src packages/shared/src/
COPY packages/server/src packages/server/src/
COPY packages/server/drizzle packages/server/drizzle/
# Where the server looks for the idle images by default (BOARDYARD_IDLE_FIRMWARE_DIR, docs/features/cleanup-user.md).
# `firmwar[e]` is a glob on purpose: a glob may match nothing, so on a fresh clone without firmware/idle/dist the COPY
# passes and the check below names the missing images, instead of BuildKit failing on `lstat …/firmware/idle`.
COPY firmwar[e]/idle/dist/ firmware/idle/dist/
RUN for chip in esp32 esp32s3 esp32c3 esp32c6; do \
      test -s "firmware/idle/dist/boardyard-idle-$chip.bin" || { \
        echo "firmware/idle/dist/boardyard-idle-$chip.bin is missing: run firmware/idle/build.sh before building the image" >&2; \
        exit 1; }; \
    done

# The web UI (plan U24): `vite build` of packages/web, on the build machine's architecture, since its output is
# plain files. Only dist/ goes into the image; Vite and the web package's dependencies stay in this stage.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
# The pnpm version packageManager pins; Node 26 ships no Corepack.
RUN npm install -g --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')"
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,id=boardyard-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --filter "@boardyard/web..." --store-dir /pnpm-store
COPY packages/shared/src packages/shared/src/
COPY packages/web/index.html packages/web/vite.config.ts packages/web/
COPY packages/web/public packages/web/public/
COPY packages/web/src packages/web/src/
RUN pnpm --filter @boardyard/web build

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="boardyard" \
      org.opencontainers.image.description="A farm of ESP dev boards that agents lease, flash and reach over RFC2217" \
      org.opencontainers.image.source="https://github.com/mateuszsikora/boardyard"
# udev: udevadm, which the server runs to see USB devices come and go (plan KTD5). python3-venv: esptool's venv.
# uhubctl: switches hub port power for the power verification and the uhubctl backend (plan U29).
RUN apt-get update \
    && apt-get install -y --no-install-recommends udev python3 python3-venv uhubctl \
    && rm -rf /var/lib/apt/lists/*
COPY docker/esptool-build-requirements.txt docker/esptool-requirements.txt /opt/esptool/
# Two steps, every file checked against its hash: esptool's build backend first, then esptool and its dependencies,
# built without build isolation so the source archive uses that pinned setuptools.
RUN python3 -m venv /opt/esptool \
    && /opt/esptool/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes \
      -r /opt/esptool/esptool-build-requirements.txt \
    && /opt/esptool/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes \
      --no-build-isolation -r /opt/esptool/esptool-requirements.txt
ENV PATH=/opt/esptool/bin:$PATH
COPY --from=server /app /app
# Where the server serves the web UI from (DEFAULT_WEB_DIR, docs/features/server-technical.md).
COPY --from=web /app/packages/web/dist /app/packages/web/dist/
COPY --chmod=755 <<'EOF' /usr/local/bin/boardyard
#!/bin/sh
# The `boardyard` command of docs/features/server-user.md: `boardyard serve`, `boardyard admin ...`.
exec node /app/packages/server/src/main.ts "$@"
EOF
WORKDIR /app
VOLUME /data
EXPOSE 80
ENTRYPOINT ["boardyard"]
CMD ["serve"]
