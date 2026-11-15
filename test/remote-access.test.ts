import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import { AccessVerifier } from "../src/remote/access.js";
import { loadRemoteConfig } from "../src/remote/config.js";
import { assertion, AUDIENCE, TEAM_DOMAIN, testKey, testVerifier } from "./remote-helpers.js";

const key = testKey("k1");

test("access: a valid assertion for this application gives the identity", async () => {
  const { verifier } = testVerifier(() => [key]);
  assert.deepEqual(await verifier.verify(assertion(key)), { email: "moi@example.org", sub: "user-1" });
  // `aud` as a plain string, and a service token (no email).
  assert.deepEqual(await verifier.verify(assertion(key, { aud: AUDIENCE, email: undefined, sub: "" })), {
    email: undefined,
    sub: undefined,
  });
});

test("access: a missing, malformed or oversized header is refused", async () => {
  const { verifier, fetches } = testVerifier(() => [key]);
  assert.equal(await verifier.verify(undefined), null);
  assert.equal(await verifier.verify(""), null);
  assert.equal(await verifier.verify([assertion(key), assertion(key)]), null);
  assert.equal(await verifier.verify("pas-un-jeton"), null);
  assert.equal(await verifier.verify("a.b.c"), null);
  assert.equal(await verifier.verify(`${assertion(key)}${"A".repeat(9000)}`), null);
  assert.equal(fetches.count, 0, "nothing is fetched for a header that is not a token");
});

test("access: another application, another team, an expired or future token are refused", async () => {
  const { verifier } = testVerifier(() => [key]);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await verifier.verify(assertion(key, { aud: ["b".repeat(64)] })), null);
  assert.equal(await verifier.verify(assertion(key, { aud: undefined })), null);
  assert.equal(await verifier.verify(assertion(key, { iss: "https://autre.cloudflareaccess.com" })), null);
  assert.equal(await verifier.verify(assertion(key, { exp: now - 120 })), null);
  assert.equal(await verifier.verify(assertion(key, { exp: undefined })), null);
  assert.equal(await verifier.verify(assertion(key, { nbf: now + 600 })), null);
});

test("access: only RS256 signed by one of the team's keys is accepted", async () => {
  const { verifier } = testVerifier(() => [key]);
  const good = assertion(key);
  const [head, body, signature] = good.split(".");

  // A claim changed after signing.
  const forged = Buffer.from(JSON.stringify({ iss: `https://${TEAM_DOMAIN}`, aud: [AUDIENCE], exp: 9999999999 }));
  assert.equal(await verifier.verify(`${head}.${forged.toString("base64url")}.${signature}`), null);

  // Signed by a key the team does not serve, under a known key id.
  const stranger = { ...testKey("k1") };
  assert.equal(await verifier.verify(assertion(stranger)), null);

  // "alg: none", and HS256 keyed with the public key (algorithm confusion).
  const none = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
  assert.equal(await verifier.verify(`${none}.${body}.`), null);
  const hs = Buffer.from(JSON.stringify({ alg: "HS256", kid: "k1" })).toString("base64url");
  const mac = createHmac("sha256", JSON.stringify(key.jwk)).update(`${hs}.${body}`).digest("base64url");
  assert.equal(await verifier.verify(`${hs}.${body}.${mac}`), null);
});

test("access: a rotated key is picked up, and an unknown key id does not hammer the endpoint", async () => {
  let clock = 1_000_000;
  let served = [key];
  const { verifier, fetches } = testVerifier(
    () => served,
    () => clock,
  );
  const fresh = (k: typeof key) => assertion(k, { nbf: clock / 1000, exp: clock / 1000 + 300 });

  assert.ok(await verifier.verify(fresh(key)));
  assert.equal(fetches.count, 1);

  const next = testKey("k2");
  assert.equal(await verifier.verify(fresh(next)), null, "unknown key, and the keys were just fetched");
  assert.equal(fetches.count, 1);

  served = [key, next];
  clock += 61_000;
  assert.ok(await verifier.verify(fresh(next)), "fetched again after a minute");
  assert.equal(fetches.count, 2);

  // A key the team stopped serving is forgotten at the next refresh.
  served = [next];
  clock += 61 * 60_000;
  assert.equal(await verifier.verify(fresh(key)), null);
  assert.ok(await verifier.verify(fresh(next)));
});

test("access: when the keys cannot be fetched, requests are refused, then accepted once they can", async () => {
  let clock = 1_000_000;
  let down = true;
  const verifier = new AccessVerifier({
    teamDomain: TEAM_DOMAIN,
    audience: AUDIENCE,
    now: () => clock,
    fetchKeys: async () => {
      if (down) throw new Error("réseau");
      return [key.jwk];
    },
  });
  const token = () => assertion(key, { nbf: clock / 1000, exp: clock / 1000 + 300 });
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    assert.equal(await verifier.verify(token()), null);
    down = false;
    clock += 61_000;
    assert.ok(await verifier.verify(token()));
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
});

test("remote config: the remote mode does not start without a valid Access team and audience", () => {
  const base = { LECLERC_HTTP_PORT: "8080", LECLERC_ACCESS_TEAM: "MonEquipe", LECLERC_ACCESS_AUD: "A".repeat(64) };
  assert.deepEqual(loadRemoteConfig(base), {
    port: 8080,
    host: "127.0.0.1",
    accessTeamDomain: "monequipe.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    loginUiPort: undefined,
  });
  const full = loadRemoteConfig({
    ...base,
    LECLERC_ACCESS_TEAM: "monequipe.cloudflareaccess.com",
    LECLERC_HTTP_HOST: "0.0.0.0",
    LECLERC_LOGIN_UI_PORT: "6080",
  });
  assert.equal(full.accessTeamDomain, "monequipe.cloudflareaccess.com");
  assert.equal(full.host, "0.0.0.0");
  assert.equal(full.loginUiPort, 6080);

  assert.throws(() => loadRemoteConfig({ ...base, LECLERC_ACCESS_TEAM: "" }), /LECLERC_ACCESS_TEAM/);
  // Not a team name: a host elsewhere, a URL, a path.
  for (const team of ["evil.example.org", "https://x.cloudflareaccess.com", "a/b", "a.b"]) {
    assert.throws(() => loadRemoteConfig({ ...base, LECLERC_ACCESS_TEAM: team }), /LECLERC_ACCESS_TEAM/);
  }
  assert.throws(() => loadRemoteConfig({ ...base, LECLERC_ACCESS_AUD: "abc" }), /LECLERC_ACCESS_AUD/);
  assert.throws(() => loadRemoteConfig({ ...base, LECLERC_HTTP_PORT: "0" }), /LECLERC_HTTP_PORT/);
  assert.throws(() => loadRemoteConfig({ ...base, LECLERC_HTTP_PORT: "http" }), /LECLERC_HTTP_PORT/);
  assert.throws(() => loadRemoteConfig({ ...base, LECLERC_LOGIN_UI_PORT: "80" }), /LECLERC_LOGIN_UI_PORT/);
});
