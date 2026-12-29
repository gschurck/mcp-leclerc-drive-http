#!/bin/bash
# Container entrypoint of the remote mode: a virtual display for Chrome, noVNC for the login
# screen, then the MCP server. Chrome itself is started by the server, on its first request.
set -euo pipefail

DATA="$HOME/.mcp-leclerc-drive"
PROFILE="${LECLERC_CHROME_PROFILE_DIR:-$DATA/chrome}"
VNC_PORT=5901

if ! mkdir -p "$DATA" 2>/dev/null || [ ! -w "$DATA" ]; then
  echo "mcp-leclerc-drive: $DATA n'est pas accessible en écriture par l'utilisateur $(id -u) (volume ?)." >&2
  exit 1
fi
# A Chrome stopped with its container leaves the profile locked to the old container: without
# this, the next Chrome refuses the profile. One container per volume, so nothing else holds it.
rm -f "$PROFILE/SingletonLock" "$PROFILE/SingletonCookie" "$PROFILE/SingletonSocket"

# Same for the display: a container killed and started again (a power cut, a reboot) keeps its
# /tmp, and Xvnc refuses to start when the old lock names a process id that is in use again.
rm -f "/tmp/.X${DISPLAY#:}-lock" "/tmp/.X11-unix/X${DISPLAY#:}"

# The display is a VNC server too. It listens on the loopback only, hence no password: the only
# way in is the server's /login, behind Cloudflare Access.
Xvnc "$DISPLAY" -geometry "${LECLERC_SCREEN:-1280x800}" -depth 24 \
  -rfbport "$VNC_PORT" -localhost -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize=0 \
  >/tmp/xvnc.log 2>&1 &
for _ in $(seq 100); do
  [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ] && break
  sleep 0.1
done
if [ ! -S "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
  echo "mcp-leclerc-drive: l'affichage virtuel ne démarre pas :" >&2
  cat /tmp/xvnc.log >&2
  exit 1
fi
openbox >/dev/null 2>&1 &

# LECLERC_LOGIN_UI=0 turns the login screen off: no noVNC, and no /login on the server.
if [ "${LECLERC_LOGIN_UI:-1}" = "1" ]; then
  websockify --web /usr/share/novnc "127.0.0.1:${LECLERC_LOGIN_UI_PORT}" "127.0.0.1:${VNC_PORT}" \
    >/dev/null 2>&1 &
else
  unset LECLERC_LOGIN_UI_PORT
fi

node /app/dist/index.js &
server=$!

# On stop, give Chrome the time to write its profile (the Leclerc login) before the container goes.
stop() {
  trap - TERM INT
  kill -TERM "$server" 2>/dev/null || true
  pkill -TERM -x chromium 2>/dev/null || true
  for _ in $(seq 80); do
    pgrep -x chromium >/dev/null || break
    sleep 0.1
  done
  wait "$server" 2>/dev/null || true
  exit 0
}
trap stop TERM INT

# The server leaving by itself (a refused configuration, a crash) stops the container.
set +e
wait "$server"
exit $?
