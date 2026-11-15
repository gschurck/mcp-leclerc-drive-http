/**
 * The remote mode: the same MCP server, over Streamable HTTP instead of stdio,
 * for clients that cannot start a local process (Claude on the web and on a
 * phone, through a custom connector). Fork-only, see docs/remote.md.
 *
 *   POST /mcp      the MCP endpoint
 *   GET  /login    the Chrome window, to log into Leclerc Drive (login-proxy.ts)
 *   GET  /healthz  liveness, for the container; says nothing and touches nothing
 *
 * Every request but /healthz must carry a valid Cloudflare Access assertion
 * (access.ts). The scope does not change: nothing past the cart.
 *
 * Stateless: each request gets a fresh McpServer and transport, all of them
 * over the one Chrome, the one throttle queue and the one store selection that
 * index.ts owns. So several conversations (web and phone) can be open at once,
 * and a restart of the container loses no session.
 */

import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { AccessVerifier } from "./access.js";
import { loadRemoteConfig, RemoteConfig } from "./config.js";
import { LOGIN_ENTRY, LOGIN_PREFIX, proxyLoginPage, proxyLoginSocket } from "./login-proxy.js";

export { LOGIN_PAGE } from "./login-proxy.js";

export interface RemoteOptions {
  /** A new MCP server with every tool registered, sharing index.ts's state. */
  buildServer: () => McpServer;
  version: string;
  /** Called when the login screen is opened: start Chrome and show the site. */
  openLogin?: () => Promise<void>;
  /** Defaults to the environment (tests pass their own). */
  config?: RemoteConfig;
  verifier?: Pick<AccessVerifier, "verify">;
}

const ASSERTION_HEADER = "cf-access-jwt-assertion";

function text(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...headers }).end(body);
}

function pathOf(req: IncomingMessage): string {
  return (req.url ?? "/").split("?")[0];
}

async function handleMcp(req: IncomingMessage, res: ServerResponse, buildServer: () => McpServer): Promise<void> {
  if (req.method !== "POST") {
    // Stateless: no stream to open (GET) and no session to end (DELETE).
    res.writeHead(405, { allow: "POST", "content-type": "application/json" }).end(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }),
    );
    return;
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

/** Start the HTTP server. Resolves once it listens. */
export async function serveRemote(opts: RemoteOptions): Promise<Server> {
  const config = opts.config ?? loadRemoteConfig();
  const verifier =
    opts.verifier ?? new AccessVerifier({ teamDomain: config.accessTeamDomain, audience: config.accessAudience });
  const allowed = async (req: IncomingMessage) => (await verifier.verify(req.headers[ASSERTION_HEADER])) !== null;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = pathOf(req);
    if (path === "/healthz") return text(res, 200, "ok");
    if (!(await allowed(req))) {
      return text(res, 403, "Accès refusé : cette adresse ne répond qu'à travers Cloudflare Access.");
    }
    if (path === "/mcp") return handleMcp(req, res, opts.buildServer);
    if (config.loginUiPort !== undefined && (path === LOGIN_PREFIX || path === `${LOGIN_PREFIX}/`)) {
      // Chrome may not be running yet (it starts with the first request): start it now.
      void opts.openLogin?.().catch((err) => {
        console.error(`mcp-leclerc-drive: Chrome (${err instanceof Error ? err.message : String(err)})`);
      });
      res.writeHead(302, { location: LOGIN_ENTRY, "cache-control": "no-store" }).end();
      return;
    }
    if (config.loginUiPort !== undefined && path.startsWith(`${LOGIN_PREFIX}/`)) {
      return proxyLoginPage(req, res, config.loginUiPort);
    }
    return text(res, 404, "Introuvable.");
  };

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`mcp-leclerc-drive: ${req.method} ${pathOf(req)} — ${err instanceof Error ? err.message : err}`);
      if (res.headersSent) res.destroy();
      else text(res, 500, "Erreur interne.");
    });
  });

  // The only WebSocket is the login screen's VNC stream.
  http.on("upgrade", (req, socket, head) => {
    const port = config.loginUiPort;
    allowed(req)
      .then((ok) => {
        if (!ok || port === undefined || !pathOf(req).startsWith(`${LOGIN_PREFIX}/`)) socket.destroy();
        else proxyLoginSocket(req, socket, head, port);
      })
      .catch(() => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(config.port, config.host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  console.error(
    `mcp-leclerc-drive ${opts.version} ready over HTTP on ${config.host}:${config.port} ` +
      `(/mcp${config.loginUiPort !== undefined ? ", /login" : ""}; Cloudflare Access ${config.accessTeamDomain})`,
  );
  return http;
}
