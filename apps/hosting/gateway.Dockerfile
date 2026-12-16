# Build locally on the disposable runner. No registry push or runtime install.
FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /proof
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund \
    && ./node_modules/.bin/playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* "$HOME/.npm" \
    && install -d -o 1000 -g 1000 -m 0700 /proof/staged
RUN --network=none cd node_modules/openclaw \
    && OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL=1 node scripts/postinstall-bundled-plugins.mjs
USER 1000:1000
ARG SOURCE_SHA
RUN --network=none node apps/hosting/gateway-lab.mjs admit "$SOURCE_SHA"
