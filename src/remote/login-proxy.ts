/**
 * The login screen: the Chrome window of a server with no screen, shown in the
 * owner's browser so they can log into Leclerc Drive themselves.
 *
 * In the container, Chrome runs on a virtual display shared over VNC, and
 * noVNC (websockify) serves it as a web page on a loopback port. That port is
 * never published: this file relays `/login/...` to it, and serve.ts only
 * calls it for requests that carry a valid Cloudflare Access assertion.
 *
 * The server still never sees a password: keystrokes go from the owner's
 * browser to Chrome through the VNC stream, which is relayed as opaque bytes.
 */

import { IncomingMessage, request, ServerResponse } from "node:http";
import { connect } from "node:net";
import { Duplex } from "node:stream";

import type { PageTarget } from "../browser.js";
import { isAllowedHost } from "../hosts.js";

export const LOGIN_PREFIX = "/login";
/** Where `/login` sends the browser: noVNC, connecting by itself through this relay. */
export const LOGIN_ENTRY = `${LOGIN_PREFIX}/vnc.html?autoconnect=1&resize=scale&path=login/websockify`;

/**
 * What Chrome shows when the login screen is opened: the site's home page, unless the tab is
 * already somewhere on Leclerc Drive (then it is left where it is).
 */
export const LOGIN_PAGE: PageTarget = {
  url: "https://www.leclercdrive.fr/",
  accept: (landed) => isAllowedHost(landed.hostname),
};

const UPSTREAM_HOST = "127.0.0.1";
/** Not handed to noVNC: the Access assertion and cookies are for this server only. */
const WITHHELD = new Set(["cf-access-jwt-assertion", "cookie", "authorization"]);

/** `/login/app/ui.js?x=1` → `/app/ui.js?x=1`; null when the URL is not under `/login/`. */
function upstreamPath(url: string | undefined): string | null {
  if (!url || !url.startsWith(`${LOGIN_PREFIX}/`)) return null;
  return url.slice(LOGIN_PREFIX.length);
}

function forwardedHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !WITHHELD.has(name)) out[name] = value;
  }
  out.host = UPSTREAM_HOST;
  return out;
}

/** Relay a GET for one of noVNC's files. */
export function proxyLoginPage(req: IncomingMessage, res: ServerResponse, port: number): void {
  const path = upstreamPath(req.url);
  if (!path || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(path ? 405 : 404).end();
    return;
  }
  const upstream = request(
    { host: UPSTREAM_HOST, port, path, method: req.method, headers: forwardedHeaders(req) },
    (up) => {
      // Without this, Cloudflare and the browser keep noVNC's old files for hours after an update.
      res.writeHead(up.statusCode ?? 502, { ...up.headers, "cache-control": "no-cache" });
      up.pipe(res);
    },
  );
  upstream.setTimeout(15_000, () => upstream.destroy(new Error("timeout")));
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("L'écran de connexion ne répond pas (noVNC).");
  });
  upstream.end();
}

/** Relay the WebSocket that carries the VNC stream: the upgrade request, then raw bytes both ways. */
export function proxyLoginSocket(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): void {
  const path = upstreamPath(req.url);
  if (!path || req.method !== "GET") {
    socket.destroy();
    return;
  }
  const upstream = connect(port, UPSTREAM_HOST);
  const lines = [`GET ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(forwardedHeaders(req))) {
    for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`);
  }
  upstream.on("connect", () => {
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const end = () => {
    upstream.destroy();
    socket.destroy();
  };
  // When either side ends, both go: sockets of an HTTP server stay half-open otherwise.
  for (const side of [upstream, socket]) {
    side.on("error", end);
    side.on("end", end);
    side.on("close", end);
  }
}
