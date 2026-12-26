import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, IncomingMessage, Server } from "node:http";
import { AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { RemoteConfig } from "../src/remote/config.js";
import { serveRemote } from "../src/remote/serve.js";
import { assertion, AUDIENCE, TEAM_DOMAIN, testKey, testVerifier } from "./remote-helpers.js";

const key = testKey("k1");
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A stand-in for index.ts's buildServer: one tool over a counter every server shares. */
function sharedState() {
  const state = { built: 0, calls: 0 };
  const buildServer = () => {
    state.built += 1;
    const server = new McpServer({ name: "test", version: "0" }, { instructions: "consignes" });
    server.registerTool(
      "compter",
      { description: "compte", inputSchema: { attente: z.number().default(0) } },
      async ({ attente }) => {
        await delay(attente);
        state.calls += 1;
        return { content: [{ type: "text" as const, text: `appel ${state.calls}` }] };
      },
    );
    return server;
  };
  return { state, buildServer };
}

const portOf = (server: { address(): AddressInfo | string | null }) => (server.address() as AddressInfo).port;

async function start(overrides: Partial<RemoteConfig> = {}, openLogin?: () => Promise<void>) {
  const { state, buildServer } = sharedState();
  const { verifier } = testVerifier(() => [key]);
  const http = await serveRemote({
    buildServer,
    version: "test",
    openLogin,
    verifier,
    config: {
      port: 0,
      host: "127.0.0.1",
      accessTeamDomain: TEAM_DOMAIN,
      accessAudience: AUDIENCE,
      loginUiPort: undefined,
      ...overrides,
    },
  });
  const base = `http://127.0.0.1:${portOf(http)}`;
  return { http, base, state };
}

async function mcpClient(base: string, token: string): Promise<Client> {
  const client = new Client({ name: "remote-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { "cf-access-jwt-assertion": token } },
    }),
  );
  return client;
}

const textOf = (res: unknown) => (res as { content: Array<{ text: string }> }).content.map((c) => c.text).join("");

// The startup line goes to stderr; keep the test output readable.
const originalError = console.error;
test.before(() => {
  console.error = () => undefined;
});
test.after(() => {
  console.error = originalError;
});

test("remote: an MCP client with a valid Access assertion lists and calls the tools", async () => {
  const { http, base, state } = await start();
  try {
    const client = await mcpClient(base, assertion(key));
    assert.equal(client.getInstructions(), "consignes");
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["compter"],
    );
    assert.equal(textOf(await client.callTool({ name: "compter", arguments: {} })), "appel 1");
    await client.close();
  } finally {
    http.close();
  }
  assert.ok(state.built >= 3, "stateless: a server per request");
});

test("remote: several conversations at once share the one state", async () => {
  const { http, base, state } = await start();
  try {
    const [a, b] = await Promise.all([mcpClient(base, assertion(key)), mcpClient(base, assertion(key))]);
    const results = await Promise.all([
      a.callTool({ name: "compter", arguments: { attente: 50 } }),
      b.callTool({ name: "compter", arguments: {} }),
      a.callTool({ name: "compter", arguments: {} }),
    ]);
    assert.deepEqual(results.map(textOf).sort(), ["appel 1", "appel 2", "appel 3"]);
    assert.equal(state.calls, 3);
    await Promise.all([a.close(), b.close()]);
  } finally {
    http.close();
  }
});

test("remote: without a valid assertion nothing answers but /healthz", async () => {
  const { http, base, state } = await start({ loginUiPort: 1 });
  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");

    const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    const expired = assertion(key, { exp: Math.floor(Date.now() / 1000) - 600 });
    const attempts: Array<Record<string, string>> = [
      {},
      { "cf-access-jwt-assertion": "faux" },
      { "cf-access-jwt-assertion": expired },
    ];
    for (const headers of attempts) {
      for (const path of ["/mcp", "/login", "/login/vnc.html", "/", "/autre"]) {
        const res = await fetch(`${base}${path}`, { ...init, headers: { ...init.headers, ...headers } });
        assert.equal(res.status, 403, `${path} with ${JSON.stringify(Object.keys(headers))}`);
        assert.equal(res.headers.get("www-authenticate"), null);
      }
    }
    await assert.rejects(mcpClient(base, "faux"));
    assert.equal(state.built, 0, "no MCP server is built for a refused request");
  } finally {
    http.close();
  }
});

test("remote: /mcp is POST only, and unknown paths are 404", async () => {
  const { http, base } = await start();
  const headers = { "cf-access-jwt-assertion": assertion(key) };
  try {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, { method, headers });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST");
    }
    assert.equal((await fetch(`${base}/autre`, { headers })).status, 404);
    // No login screen configured: the path does not exist.
    assert.equal((await fetch(`${base}/login`, { headers, redirect: "manual" })).status, 404);
    assert.equal((await fetch(`${base}/login/vnc.html`, { headers })).status, 404);
  } finally {
    http.close();
  }
});

/** A stand-in for noVNC's web server (websockify): files over HTTP, and a WebSocket that echoes. */
async function fakeNoVnc() {
  const seen: Array<{ url?: string; headers: IncomingMessage["headers"] }> = [];
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url?.startsWith("/vnc.html")) res.writeHead(200, { "content-type": "text/html" }).end("<p>noVNC</p>");
    else res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(d));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: portOf(server), seen };
}

/** Send a raw WebSocket upgrade, then `payload`; resolves with everything received in `ms`. */
function rawUpgrade(port: number, path: string, headers: string[], payload: string, ms = 300): Promise<string> {
  return new Promise((resolve) => {
    let received = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        [`GET ${path} HTTP/1.1`, "Host: test", "Connection: Upgrade", "Upgrade: websocket", ...headers].join("\r\n") +
          "\r\n\r\n",
      );
    });
    socket.on("data", (d) => {
      received += d.toString();
      if (received.includes("\r\n\r\n") && !received.includes(payload)) socket.write(payload);
    });
    socket.on("error", () => undefined);
    const done = () => {
      socket.destroy();
      resolve(received);
    };
    socket.on("close", done);
    setTimeout(done, ms);
  });
}

test("remote: the login screen is relayed to noVNC, files and WebSocket, for the owner only", async () => {
  const novnc = await fakeNoVnc();
  let opened = 0;
  const { http, base } = await start({ loginUiPort: novnc.port }, async () => {
    opened += 1;
  });
  const token = assertion(key);
  const headers = { "cf-access-jwt-assertion": token, cookie: "CF_Authorization=secret" };
  try {
    // /login starts Chrome and sends the browser to noVNC, told to connect through /login/websockify.
    const entry = await fetch(`${base}/login`, { headers, redirect: "manual" });
    assert.equal(entry.status, 302);
    const location = entry.headers.get("location") ?? "";
    assert.match(location, /^\/login\/vnc\.html\?/);
    assert.match(location, /path=login\/websockify/);
    assert.equal(opened, 1);

    const page = await fetch(`${base}${location}`, { headers });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<p>noVNC</p>");
    assert.equal(page.headers.get("cache-control"), "no-cache", "an updated noVNC is picked up at once");
    assert.equal((await fetch(`${base}/login/absent.js`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/login/vnc.html`, { method: "POST", headers })).status, 405);
    assert.equal(opened, 1, "only the entry page starts Chrome");

    const port = portOf(http);
    const echoed = await rawUpgrade(port, "/login/websockify", [`Cf-Access-Jwt-Assertion: ${token}`], "ping-vnc");
    assert.match(echoed, /^HTTP\/1\.1 101 /);
    assert.match(echoed, /ping-vnc$/);

    // No assertion, or a path that is not the login screen: the socket is closed, noVNC is not reached.
    const before = novnc.seen.length;
    assert.equal(await rawUpgrade(port, "/login/websockify", [], "ping-vnc"), "");
    assert.equal(await rawUpgrade(port, "/mcp", [`Cf-Access-Jwt-Assertion: ${token}`], "ping-vnc"), "");
    assert.equal(novnc.seen.length, before);

    // noVNC sees its own paths, and neither the assertion nor the cookies.
    assert.deepEqual(
      novnc.seen.map((s) => s.url?.split("?")[0]),
      ["/vnc.html", "/absent.js", "/websockify"],
    );
    for (const s of novnc.seen) {
      assert.equal(s.headers["cf-access-jwt-assertion"], undefined);
      assert.equal(s.headers.cookie, undefined);
    }
  } finally {
    http.close();
    novnc.server.close();
    novnc.server.closeAllConnections();
  }
});

test("remote: a login screen that is down answers 502, not a hang", async () => {
  // A port nothing listens on.
  const probe = createTcpServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const dead = portOf(probe);
  await new Promise((r) => probe.close(r));

  const { http, base } = await start({ loginUiPort: dead });
  try {
    const res = await fetch(`${base}/login/vnc.html`, { headers: { "cf-access-jwt-assertion": assertion(key) } });
    assert.equal(res.status, 502);
  } finally {
    http.close();
  }
});

/** Start the built server (dist/) in remote mode; resolves with its exit code, or once /healthz answers. */
async function startBuilt(env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "leclerc-remote-"));
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("LECLERC_")) clean[k] = v;
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: { ...clean, HOME: home, USERPROFILE: home, LECLERC_CHROME_PORT: "59334", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, exited, stderr: () => stderr };
}

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = portOf(probe);
  await new Promise((r) => probe.close(r));
  return port;
}

test("remote: the built server refuses to start over HTTP without Cloudflare Access settings", async () => {
  const { exited, stderr } = await startBuilt({ LECLERC_HTTP_PORT: String(await freePort()) });
  assert.equal(await exited, 1);
  assert.match(stderr(), /LECLERC_ACCESS_TEAM/);
});

test("remote: the built server listens over HTTP and refuses what did not come through Access", async () => {
  const port = await freePort();
  const { child, exited, stderr } = await startBuilt({
    LECLERC_HTTP_PORT: String(port),
    LECLERC_ACCESS_TEAM: "equipe-test",
    LECLERC_ACCESS_AUD: AUDIENCE,
  });
  try {
    let health: Response | undefined;
    for (let i = 0; i < 50 && !health; i++) {
      await delay(100);
      health = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
    }
    assert.equal(health?.status, 200, stderr());
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 403);
    assert.match(stderr(), /ready over HTTP/);
  } finally {
    child.kill("SIGTERM");
    assert.equal(await exited, 0, "SIGTERM stops it cleanly");
  }
});
