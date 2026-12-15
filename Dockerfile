FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node24
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe

COPY --from=node24 /usr/local/bin/node /usr/local/bin/node
COPY --from=node24 /usr/local/lib/node_modules/corepack/ /usr/local/lib/node_modules/corepack/
RUN ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && corepack enable

# The harness uses Python to generate and verify synthetic CCD workbooks.
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /rpx-xui-e2e-tests/

COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/patches/ ./.yarn/patches/
RUN yarn install --immutable

COPY . .

# Build source-bound Harness evidence without copying the host's Git metadata.
RUN git init --quiet \
    && git add --all \
    && git add --force .yarn/patches \
    && git -c user.name='HMCTS E2E image' \
        -c user.email='hmcts-e2e-image@localhost' \
        -c commit.gpgsign=false \
        commit --quiet --message='Record standalone E2E image source'

ENTRYPOINT ["/bin/bash", "-l", "-c"]
