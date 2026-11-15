#!/bin/sh
# What the server starts as "Chrome" in the container (LECLERC_CHROME_PATH): Debian's Chromium
# with the server's own arguments, plus what a container needs. `exec` keeps the process id the
# server wrote in its lock.
#
# --no-sandbox: Chromium's sandbox needs user namespaces, which Docker's default seccomp profile
#   denies. Set LECLERC_CHROME_SANDBOX=1 to keep the sandbox if the container is given a seccomp
#   profile that allows them.
# --password-store=basic: no keyring in the container; the cookies stay readable across restarts.
# --disable-dev-shm-usage: /dev/shm is small in a container.
set -eu
sandbox="--no-sandbox"
[ "${LECLERC_CHROME_SANDBOX:-0}" = "1" ] && sandbox=""
# shellcheck disable=SC2086 # $sandbox is one flag or nothing
exec /usr/bin/chromium $sandbox \
  --password-store=basic \
  --disable-dev-shm-usage \
  --lang=fr-FR \
  --start-maximized \
  "$@"
