# syntax=docker/dockerfile:1
#
# The remote mode in one container (fork-only, see docs/remote.md): the MCP server over HTTP,
# and the Chrome it drives on a virtual display, shown through noVNC for the Leclerc Drive login.
# Builds on amd64 and arm64 (Debian's Chromium: Google Chrome has no Linux arm64 build).

FROM node:24-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-trixie-slim
# chromium (+ its French interface): the browser. tigervnc: an X display that is also a VNC server. novnc + websockify:
# that display as a web page. openbox: a window manager, so the window is maximised and dialogs
# are placed. Fonts: pages render as they do on a desktop.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      chromium chromium-l10n tigervnc-standalone-server novnc websockify openbox \
      fonts-liberation fonts-noto-color-emoji \
      tini tzdata ca-certificates procps \
    && rm -rf /var/lib/apt/lists/*

# noVNC tests H.264 decoding before anything else, with no time limit: in a browser whose decoder
# never answers, the login page loads forever. Skip the test; the other image formats are used.
# This also removes its top-level await, which older browsers cannot parse. The build fails if
# noVNC changes that line.
RUN f=/usr/share/novnc/core/util/browser.js \
    && sed -i 's/^supportsWebCodecsH264Decode = await .*;$/supportsWebCodecsH264Decode = false;/' "$f" \
    && grep -q '^supportsWebCodecsH264Decode = false;$' "$f"

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/leclerc-entrypoint
COPY --chmod=755 docker/chrome.sh /usr/local/bin/leclerc-chrome

# The image's unprivileged user (uid 1000). Its data folder is the volume: the Chrome profile
# (the Leclerc login), the chosen drive and the usual products.
RUN mkdir -p /home/node/.mcp-leclerc-drive && chown node:node /home/node/.mcp-leclerc-drive
USER node
ENV HOME=/home/node \
    DISPLAY=:1 \
    TZ=Europe/Paris \
    LANG=C.UTF-8 \
    LANGUAGE=fr \
    LECLERC_HTTP_HOST=0.0.0.0 \
    LECLERC_HTTP_PORT=8080 \
    LECLERC_LOGIN_UI_PORT=6080 \
    LECLERC_CHROME_PATH=/usr/local/bin/leclerc-chrome
VOLUME /home/node/.mcp-leclerc-drive
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.LECLERC_HTTP_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["tini", "--", "leclerc-entrypoint"]
