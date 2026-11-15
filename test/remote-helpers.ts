import { generateKeyPairSync, KeyObject, sign } from "node:crypto";

import { AccessVerifier } from "../src/remote/access.js";

export const TEAM_DOMAIN = "equipe-test.cloudflareaccess.com";
export const AUDIENCE = "a".repeat(64);

export interface TestKey {
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

/** A signing key as the team's certs endpoint would serve it. */
export function testKey(kid: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** An Access assertion signed by `key`; `claims` and `header` override the valid defaults. */
export function assertion(
  key: TestKey,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid: key.kid, typ: "JWT", ...header });
  const body = b64({
    iss: `https://${TEAM_DOMAIN}`,
    aud: [AUDIENCE],
    email: "moi@example.org",
    sub: "user-1",
    iat: now,
    nbf: now,
    exp: now + 300,
    ...claims,
  });
  const signature = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key.privateKey).toString("base64url");
  return `${head}.${body}.${signature}`;
}

/** A verifier fed by `keys()` instead of the network; `fetches.count` says how often it asked. */
export function testVerifier(keys: () => TestKey[], now?: () => number) {
  const fetches = { count: 0 };
  const verifier = new AccessVerifier({
    teamDomain: TEAM_DOMAIN,
    audience: AUDIENCE,
    now,
    fetchKeys: async () => {
      fetches.count += 1;
      return keys().map((k) => k.jwk);
    },
  });
  return { verifier, fetches };
}
