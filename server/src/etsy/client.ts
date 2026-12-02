import { db } from "../lib/db.js";

const API_BASE = process.env.ETSY_API_BASE ?? "https://openapi.etsy.com/v3/application"; // override only for testing
const TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";

function keystring(): string {
  const key = process.env.ETSY_API_KEYSTRING;
  if (!key) throw new Error("ETSY_API_KEYSTRING is not set");
  return key;
}

// Since Feb 2026 Etsy rejects API calls whose x-api-key isn't "keystring:shared_secret".
function apiKeyHeader(): string {
  const secret = process.env.ETSY_SHARED_SECRET;
  if (!secret) throw new Error("ETSY_SHARED_SECRET is not set");
  return `${keystring()}:${secret}`;
}

/** An Etsy call that failed; shown to the user as-is, and sent to the app as 502 (Etsy/network, not the tracker). */
export class EtsyError extends Error {
  statusCode = 502;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TIMEOUT_MS = 30_000;
const ATTEMPTS = 3;

/** Node's "fetch failed" hides the reason in err.cause; turn it into something actionable. */
export function explainNetworkError(err: unknown, host: string): string {
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string; cause?: { code?: string } } };
  const code = e?.cause?.code ?? e?.cause?.cause?.code ?? e?.code ?? e?.name ?? "";
  const why =
    /ENOTFOUND|EAI_AGAIN/.test(code)
      ? "the NAS couldn't look up its address (DNS). Check the NAS's internet connection and DNS settings"
      : /TimeoutError|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|AbortError/.test(code)
        ? "it didn't answer in time. Etsy may be slow or down, or the NAS's connection is struggling"
        : /ECONNREFUSED/.test(code)
          ? "the connection was refused. Etsy may be down, or a firewall on your network is blocking it"
          : /ECONNRESET|EPIPE|UND_ERR_SOCKET/.test(code)
            ? "the connection dropped partway. Usually a brief network blip"
            : /ENETUNREACH|EHOSTUNREACH/.test(code)
              ? "the NAS has no route to the internet right now"
              : /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)
                ? "the secure connection couldn't be verified. Check the NAS's date and time are correct"
                : `${e?.cause?.message ?? e?.message ?? "network error"}${code ? ` (${code})` : ""}`;
  return `Couldn't reach Etsy (${host}): ${why}.`;
}

/**
 * fetch for Etsy: times out after 30 s, and retries network blips, rate
 * limits (429) and Etsy server errors (5xx) up to 3 tries with backoff.
 */
export async function etsyFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const host = new URL(url).host;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if ((res.status === 429 || res.status >= 500) && attempt < ATTEMPTS) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < ATTEMPTS) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new EtsyError(explainNetworkError(err, host));
    }
  }
}

export async function isEtsyConnected(): Promise<boolean> {
  const creds = await db.etsyCredentials.findUnique({ where: { id: 1 } });
  return !!creds?.accessToken;
}

async function refreshAccessToken(): Promise<string> {
  const creds = await db.etsyCredentials.findUniqueOrThrow({ where: { id: 1 } });
  if (!creds.refreshToken) throw new Error("No Etsy refresh token stored — reconnect via /etsy/connect");

  const res = await etsyFetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: keystring(),
      refresh_token: creds.refreshToken,
    }),
  });
  if (!res.ok) throw new EtsyError(`Etsy token refresh failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };

  await db.etsyCredentials.update({
    where: { id: 1 },
    data: {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      tokenExpiresAt: new Date(Date.now() + json.expires_in * 1000),
    },
  });
  return json.access_token;
}

async function validAccessToken(): Promise<string> {
  const creds = await db.etsyCredentials.findUniqueOrThrow({ where: { id: 1 } });
  if (!creds.accessToken) throw new Error("Etsy is not connected — visit /etsy/connect");
  const expiresSoon = !creds.tokenExpiresAt || creds.tokenExpiresAt.getTime() < Date.now() + 60_000;
  return expiresSoon ? refreshAccessToken() : creds.accessToken;
}

export async function etsyGet<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const token = await validAccessToken();
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));

  const res = await etsyFetch(url, {
    headers: { "x-api-key": apiKeyHeader(), Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new EtsyError(`Etsy API ${path} failed: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}
