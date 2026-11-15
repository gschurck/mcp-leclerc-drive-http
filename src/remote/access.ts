/**
 * Cloudflare Access is the only authentication of the remote mode. Access sits
 * in front of the server (tunnel → proxy → this process), decides who may come
 * in, and signs each request it lets through: a JWT in the
 * `Cf-Access-Jwt-Assertion` header. For MCP clients, Access's "Managed OAuth"
 * runs the whole OAuth flow at the edge and forwards the same assertion.
 *
 * This file checks that assertion on every request, so that a request reaching
 * the server any other way (from the LAN, straight to the proxy) is refused.
 * RS256 only, verified with node:crypto: no dependency.
 *
 * The signing keys come from the team's certs endpoint
 * (`<team>.cloudflareaccess.com/cdn-cgi/access/certs`): the one host this fork
 * contacts besides Leclerc Drive, and only from the remote mode.
 */

import { createPublicKey, KeyObject, verify as verifySignature } from "node:crypto";

/** Who Access let through. A service token has no email. */
export interface AccessIdentity {
  email?: string;
  sub?: string;
}

/** The JWKs currently served by the team's certs endpoint. */
export type KeySource = () => Promise<unknown[]>;

export interface AccessVerifierOptions {
  /** Team domain, e.g. "myteam.cloudflareaccess.com". */
  teamDomain: string;
  /** AUD tag of the Access application. */
  audience: string;
  /** Where the signing keys come from; the team's certs endpoint by default. */
  fetchKeys?: KeySource;
  /** Clock, in ms (tests). */
  now?: () => number;
}

/** Clock skew tolerated on exp / nbf. */
const LEEWAY_S = 30;
/** Keys are fetched again after this long, and at most this often for an unknown key id. */
const KEYS_MAX_AGE_MS = 60 * 60_000;
const KEYS_MIN_REFETCH_MS = 60_000;
/** An Access assertion is about 1 kB; anything much larger is not one. */
const MAX_TOKEN_LENGTH = 8192;

function certsSource(teamDomain: string): KeySource {
  return async () => {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) throw new Error("réponse sans clés");
    return body.keys;
  };
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const o: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class AccessVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly fetchKeys: KeySource;
  private readonly now: () => number;
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private refreshing?: Promise<void>;

  constructor(opts: AccessVerifierOptions) {
    this.issuer = `https://${opts.teamDomain}`;
    this.audience = opts.audience;
    this.fetchKeys = opts.fetchKeys ?? certsSource(opts.teamDomain);
    this.now = opts.now ?? Date.now;
  }

  /**
   * The identity in a `Cf-Access-Jwt-Assertion` header value, or null when the
   * value is missing or is not a valid assertion for this application. Never
   * throws: a failure to reach the certs endpoint refuses the request.
   */
  async verify(header: string | string[] | undefined): Promise<AccessIdentity | null> {
    if (typeof header !== "string" || header.length === 0 || header.length > MAX_TOKEN_LENGTH) return null;
    const parts = header.split(".");
    if (parts.length !== 3) return null;
    const [head, body, signature] = parts;

    const h = decodePart(head);
    // The algorithm is fixed here, never taken from the token.
    if (!h || h.alg !== "RS256" || typeof h.kid !== "string") return null;
    const key = await this.key(h.kid);
    if (!key) return null;
    let signed = false;
    try {
      signed = verifySignature("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"));
    } catch {
      return null;
    }
    if (!signed) return null;

    const claims = decodePart(body);
    if (!claims) return null;
    const nowS = this.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== this.issuer || !audiences.includes(this.audience)) return null;
    if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < nowS) return null;
    if (typeof claims.nbf === "number" && claims.nbf - LEEWAY_S > nowS) return null;
    return {
      email: typeof claims.email === "string" && claims.email ? claims.email : undefined,
      sub: typeof claims.sub === "string" && claims.sub ? claims.sub : undefined,
    };
  }

  /** The signing key with this id; the keys are fetched again when it is unknown or they are old. */
  private async key(kid: string): Promise<KeyObject | undefined> {
    const age = this.now() - this.fetchedAt;
    const never = this.fetchedAt === 0;
    if (never || age > KEYS_MAX_AGE_MS || (!this.keys.has(kid) && age > KEYS_MIN_REFETCH_MS)) {
      await this.refresh();
    }
    return this.keys.get(kid);
  }

  /** One fetch at a time. A failed fetch keeps the keys already known (they are still Cloudflare's). */
  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const next = new Map<string, KeyObject>();
        for (const jwk of await this.fetchKeys()) {
          const kid = (jwk as { kid?: unknown })?.kid;
          if (typeof kid !== "string") continue;
          try {
            const key = createPublicKey({ key: jwk as never, format: "jwk" });
            if (key.asymmetricKeyType === "rsa") next.set(kid, key);
          } catch {
            /* not a usable key */
          }
        }
        if (next.size === 0) throw new Error("aucune clé RSA");
        this.keys = next;
      } catch (err) {
        console.error(
          `mcp-leclerc-drive: clés Cloudflare Access illisibles (${err instanceof Error ? err.message : String(err)}).`,
        );
      } finally {
        // Also after a failure: an unreachable endpoint is not asked again on every request.
        this.fetchedAt = this.now();
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }
}
