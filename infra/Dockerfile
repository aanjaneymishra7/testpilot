# Production worker image: ONE container per test run (see src/runner/docker.ts and infra/README.md).
# Build:  docker build -f infra/Dockerfile -t testpilot-worker:1.0 .
FROM node:22-bookworm-slim

# Google Chrome stable + fonts (Hindi/Devanagari, CJK, emoji) so pages render like real users see them
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-lohit-deva \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Unprivileged user that owns nothing but its own run folder
RUN groupadd -g 10001 tp && useradd -u 10001 -g 10001 -M -d /tmp -s /usr/sbin/nologin tp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm install --no-save tsx && npm cache clean --force
COPY src ./src
COPY tsconfig.json ./
RUN chown -R root:root /app && chmod -R a-w /app

USER 10001:10001
ENV CHROME_PATH=/usr/bin/google-chrome NODE_ENV=production HOME=/tmp
ENTRYPOINT ["node", "--import", "tsx", "/app/src/worker/runOne.ts"]
