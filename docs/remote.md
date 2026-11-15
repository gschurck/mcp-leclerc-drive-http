# Remote mode (this fork)

This fork ([gschurck/mcp-leclerc-drive-http](https://github.com/gschurck/mcp-leclerc-drive-http))
adds one thing to [lborruto/mcp-leclerc-drive](https://github.com/lborruto/mcp-leclerc-drive): the
same server, reachable from Claude on the web and on a phone as a custom connector, running in a
container on a server with no screen. Without `LECLERC_HTTP_PORT` nothing changes: the server is
upstream's, over stdio.

```
Claude (web, phone) ──► Cloudflare Access ──► Cloudflare Tunnel ──► Coolify proxy ──► container
                        who may come in,                                              ├─ MCP server  :8080
                        OAuth for Claude                                              ├─ Chromium on a virtual display
your browser ──────────► same, /login                                                 └─ noVNC (loopback only)
```

- `POST /mcp`: the MCP endpoint (Streamable HTTP, stateless).
- `GET /login`: the container's Chrome window in your browser, to log into Leclerc Drive.
- `GET /healthz`: liveness for the container. Says `ok`, touches nothing.

One container is one Leclerc Drive account. For another person: another Coolify resource, with
its own volume, its own hostname and its own Access application.

## What is not verified yet

Checked here: the unit tests, the image build on arm64, and in a running container the display,
noVNC, Chromium 156 (French, `navigator.webdriver` false) and the refusal of anything without an
Access assertion. Not checked, because it needs your Cloudflare account, your Leclerc account and
a home IP address:

1. **Claude with Access's Managed OAuth, and the evidence is against it.** This setup uses a plain
   self-hosted Access application with Managed OAuth, not an MCP server portal. In June 2026,
   three people reported that claude.ai (web, phone, desktop) failed to connect to exactly that,
   while Claude Code worked ([anthropics/claude-ai-mcp#410](https://github.com/anthropics/claude-ai-mcp/issues/410),
   closed without a fix; one of them traced it to Access requiring the RFC 8707 `resource`
   parameter). It may have changed since. Cloudflare only documents Claude with a portal, which
   caps tool calls at 60 seconds. Test *Connect* first; if it fails with "Authorization with the
   MCP server failed", the fallback is an OAuth server inside this server (`mcpAuthRouter` from
   the MCP SDK) whose login step stays behind Access, with Access bypassed on the paths Claude's
   servers call and kept on `/login`.
2. **DataDome with a containerised Chromium.** The display is software-rendered, which a
   fingerprint can show. Your home IP address is the one you already browse from.
3. **How long a Leclerc login lasts** in the container before `/login` is needed again.

## Deploy

### 1. Coolify

New resource from this repository, build pack **Docker Compose** (`docker-compose.yaml`). The
image builds on the server (arm64 and amd64).

- Domain of the `leclerc-drive` service: `http://leclerc.example.com:8080`, set up like your
  other applications behind the tunnel (`:8080` tells Coolify the container port).
- Environment: `LECLERC_ACCESS_TEAM` and `LECLERC_ACCESS_AUD` (step 2). The server refuses to
  start without them.
- Keep a single replica. The volume `leclerc-data` holds the Chrome profile (the Leclerc login),
  the chosen drive and the usual products.

### 2. Cloudflare

- **Tunnel:** a public hostname `leclerc.example.com` to the Coolify proxy, as for your other
  applications.
- **Access application:** Zero Trust › Access controls › Applications › add a *self-hosted*
  application on `leclerc.example.com`, with one Allow policy: your email. Copy its
  **Application Audience (AUD) Tag** into `LECLERC_ACCESS_AUD`; `LECLERC_ACCESS_TEAM` is your
  team name (`<team>.cloudflareaccess.com`).
- **Managed OAuth:** in the application's advanced settings, turn on *Managed OAuth*, allow
  dynamic client registration, and allow the redirect URI `https://claude.ai/api/mcp/auth_callback`.
  With it, Access answers Claude with the OAuth challenge and runs the login; the server only
  ever sees requests Access let through.

### 3. Log into Leclerc Drive

Open `https://leclerc.example.com/login`. Access asks who you are, then the page shows the
container's Chrome on leclercdrive.fr. Log in and choose your drive there, as you would on your
PC. The login stays in the volume. When Claude later reports an expired session, do it again.

To switch the screen off when you do not need it: `LECLERC_LOGIN_UI=0`, and redeploy.

### 4. Add it to Claude

On claude.ai (web): Settings › Connectors › add a custom connector with the URL
`https://leclerc.example.com/mcp`, then *Connect*. A free account has one custom connector. Once
added, it is available in the phone app. Then, as in the README: `find_stores`, `set_store`, shop.

## Settings

Besides upstream's `LECLERC_*` variables (README):

| Variable | Default | What it does |
| --- | --- | --- |
| `LECLERC_HTTP_PORT` | unset (stdio) | Turns the remote mode on and sets its port. `8080` in the image. |
| `LECLERC_HTTP_HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` in the image. |
| `LECLERC_ACCESS_TEAM` | required | Cloudflare Zero Trust team name. |
| `LECLERC_ACCESS_AUD` | required | AUD tag of the Access application. |
| `LECLERC_LOGIN_UI_PORT` | unset | Loopback port of noVNC; set, `/login` exists. `6080` in the image. |
| `LECLERC_LOGIN_UI` | `1` | Container only: `0` starts neither noVNC nor `/login`. |
| `LECLERC_SCREEN` | `1280x800` | Container only: size of the virtual display. |
| `LECLERC_CHROME_SANDBOX` | `0` | Container only: `1` keeps Chromium's sandbox (needs a seccomp profile that allows user namespaces). |

## Security: what changes from upstream

Upstream's [SECURITY.md](../SECURITY.md) describes a local server that opens no port. In remote
mode:

- **The server listens on a port, and Cloudflare Access is the only way in.** Access decides who
  comes in; the server checks, on every request but `/healthz`, the assertion Access signs
  (`Cf-Access-Jwt-Assertion`: RS256, the team's keys, issuer, audience, expiry). So a request
  that reaches the Coolify proxy from your LAN without going through Access is refused. There is
  no setting that turns this off.
- **One more host is contacted:** `<team>.cloudflareaccess.com`, by the server itself, for the
  signing keys. It is the one exception to the Leclerc-only allowlist, and only in remote mode.
  The team name is validated; nothing but the keys is read.
- **`/login` can do more than the tools.** The tools stop at the cart; a person at the Chrome
  window can check out and pay. That screen is behind the same Access policy, the VNC server
  listens on the container's loopback only, and the server relays it without reading it: it
  still never sees a password, a cookie or a 2FA code.
- **Whoever passes the Access policy drives your cart.** Keep the policy to your own email.
- **Chromium runs without its sandbox** in the container (Docker's default seccomp profile
  denies what it needs), as the unprivileged user `node`. It only ever opens Leclerc Drive
  pages, including the third-party scripts those pages load.
- **Requests come from Anthropic's servers**, not from your phone: prompts and tool results pass
  through Claude as with any connector.

## Keeping up with upstream

The fork is meant to be rebased on `lborruto/mcp-leclerc-drive`:

```bash
git remote add upstream https://github.com/lborruto/mcp-leclerc-drive.git   # once
git fetch upstream && git rebase upstream/main
npm ci && npm run typecheck && npm test
```

Everything of the fork is in new files: `src/remote/`, `test/remote-*.ts`, `Dockerfile`,
`.dockerignore`, `docker/`, `docker-compose.yaml`, this page. Upstream files only gain lines:

| File | Added | If it conflicts |
| --- | --- | --- |
| `src/index.ts` | `function buildServer(): McpServer {` before `const server = new McpServer(`, `return server; }` after the last registration, and the `LECLERC_HTTP_PORT` branch at the top of `main()`. The function body is left unindented on purpose. | Keep upstream's version, add the three pieces again. A new tool or prompt needs nothing: it is registered inside `buildServer`. New module-level state must stay above `buildServer` to be shared between connections. |
| `src/browser.ts` | `ChromeSession.open()` | Keep both. |
| `CLAUDE.md` | One line under the title | Keep both. |

`package.json` and the lock file are untouched: the remote mode adds no dependency (HTTP transport
from the MCP SDK, `node:http`, `node:crypto`).

## Rules of this fork

Upstream's rules in [CLAUDE.md](../CLAUDE.md) hold, with these differences:

- `origin` is `gschurck/mcp-leclerc-drive-http`. Commit as Guillaume Schurck.
- The allowlist gains the Access team's certs endpoint, in remote mode only (above).
- The remote mode never runs without Cloudflare Access.
- Changes to upstream files are additions only, and as few as possible.
