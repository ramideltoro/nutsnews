export const PORTAL_ORIGIN = "https://observability.nutsnews.com";
const VPS_DEPLOYMENT_TARGETS = new Set(["production-vps", "vps"]);
const GATEWAY_PUBLIC_JWK = {
  kty: "EC",
  crv: "P-256",
  x: "m9BzI4Z9or0_o9nx-xU4OGmb6HFWadri0JvMiSSf0tw",
  y: "MkMW-Kp1_5PsCXEfwOgBrYx7xd_J9_MagLG2G5QFybg",
};
const ASSERTION_LIFETIME_MS = 30_000;

export function requiresAdminPortal(env = process.env) {
  return env.NUTSNEWS_RUNTIME_ENV === "production" || env.NUTSNEWS_ADMIN_PORTAL_MODE === "required";
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

let gatewayKey: Promise<CryptoKey> | undefined;

export async function verifyAdminPortalRequest(
  headers: Headers,
  request?: { method: string; pathname: string },
  env = process.env,
) {
  if (!VPS_DEPLOYMENT_TARGETS.has(env.NUTSNEWS_DEPLOYMENT_TARGET ?? "")) return null;
  const authorization = headers.get("authorization");
  const match = /^NutsNewsPortal ([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{86})$/.exec(authorization ?? "");
  if (!match) return null;
  const [, payload, signature] = match;

  try {
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
    const now = Date.now();
    if (
      claims.aud !== PORTAL_ORIGIN ||
      typeof claims.email !== "string" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= now ||
      claims.exp > now + ASSERTION_LIFETIME_MS ||
      (request && (claims.method !== request.method || claims.pathname !== request.pathname))
    ) {
      return null;
    }

    gatewayKey ??= crypto.subtle.importKey(
      "jwk",
      GATEWAY_PUBLIC_JWK,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await gatewayKey,
      decodeBase64Url(signature),
      new TextEncoder().encode(payload),
    );
    return valid ? { email: claims.email as string, expires: new Date(claims.exp).toISOString() } : null;
  } catch {
    return null;
  }
}
