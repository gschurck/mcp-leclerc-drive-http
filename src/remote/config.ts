/**
 * Configuration of the remote (HTTP) mode. Fork-only: upstream is stdio-only,
 * and everything about the remote mode lives in src/remote/ so that upstream
 * changes rebase cleanly (see docs/remote.md).
 *
 * The remote mode is on when LECLERC_HTTP_PORT is set. It never runs without
 * Cloudflare Access in front: there is no unauthenticated setting.
 */

export interface RemoteConfig {
  /** Port the HTTP server listens on. */
  port: number;
  /** Address it binds to: 127.0.0.1 by default, 0.0.0.0 in the container. */
  host: string;
  /** Cloudflare Access team domain, e.g. "myteam.cloudflareaccess.com". */
  accessTeamDomain: string;
  /** Audience (AUD) tag of the Access application that protects this server. */
  accessAudience: string;
  /** Local port of the noVNC web server (websockify); undefined = no /login screen. */
  loginUiPort: number | undefined;
}

const TEAM_SUFFIX = ".cloudflareaccess.com";
const TEAM_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const AUD_TAG = /^[0-9a-f]{64}$/;

function port(name: string, raw: string, min: number): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > 65535) {
    throw new Error(`${name} invalide : « ${raw} » (attendu : ${min} à 65535).`);
  }
  return n;
}

/** Read and validate the remote-mode settings. Throws on anything missing or malformed. */
export function loadRemoteConfig(env: Record<string, string | undefined> = process.env): RemoteConfig {
  const get = (name: string) => env[name]?.trim() ?? "";

  let team = get("LECLERC_ACCESS_TEAM").toLowerCase();
  if (team.endsWith(TEAM_SUFFIX)) team = team.slice(0, -TEAM_SUFFIX.length);
  if (!TEAM_NAME.test(team)) {
    throw new Error(
      "LECLERC_ACCESS_TEAM manquant ou invalide : donne le nom de l'équipe Cloudflare Zero Trust " +
        "(« monequipe » ou « monequipe.cloudflareaccess.com »). Le mode distant ne démarre pas sans " +
        "Cloudflare Access.",
    );
  }
  const aud = get("LECLERC_ACCESS_AUD").toLowerCase();
  if (!AUD_TAG.test(aud)) {
    throw new Error(
      "LECLERC_ACCESS_AUD manquant ou invalide : donne l'« Application Audience (AUD) Tag » de " +
        "l'application Access (64 caractères hexadécimaux).",
    );
  }
  const loginUi = get("LECLERC_LOGIN_UI_PORT");
  return {
    port: port("LECLERC_HTTP_PORT", get("LECLERC_HTTP_PORT"), 1),
    host: get("LECLERC_HTTP_HOST") || "127.0.0.1",
    accessTeamDomain: team + TEAM_SUFFIX,
    accessAudience: aud,
    loginUiPort: loginUi ? port("LECLERC_LOGIN_UI_PORT", loginUi, 1024) : undefined,
  };
}
