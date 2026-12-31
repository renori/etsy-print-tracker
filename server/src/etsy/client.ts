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

// ---- rate limits ----
// Etsy allows ~10 requests/second and ~10,000/day per app (sliding 24 h window), and reports
// what's left in x-remaining-today / x-limit-per-day. Calls are spaced out to stay well under
// the per-second limit, and the daily numbers are kept so optional work can back off.
const MIN_GAP_MS = 200; // at most ~5 requests/second
let nextSlot = 0;
async function takeSlot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

const usage = { remainingToday: null as number | null, limitPerDay: null as number | null, at: null as string | null, rateLimitedAt: null as string | null };
/** Latest daily numbers Etsy reported, and when the last 429 happened. */
export const etsyUsage = () => ({ ...usage });
/** True while plenty of today's allowance is left (or Etsy hasn't said yet). Optional work checks this. */
export const etsyBudgetOk = (reserve = 2000) => usage.remainingToday == null || usage.remainingToday > reserve;

function noteHeaders(res: Response) {
  const remaining = Number(res.headers.get("x-remaining-today"));
  const limit = Number(res.headers.get("x-limit-per-day"));
  if (res.headers.has("x-remaining-today") && Number.isFinite(remaining)) {
    usage.remainingToday = remaining;
    usage.at = new Date().toISOString();
  }
  if (res.headers.has("x-limit-per-day") && Number.isFinite(limit)) usage.limitPerDay = limit;
}

/**
 * fetch for Etsy: paced to stay under the per-second limit, times out after
 * 30 s, and retries network blips, rate limits (429) and Etsy server errors
 * (5xx) up to 3 tries with backoff (honouring Retry-After).
 */
export async function etsyFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const host = new URL(url).host;
  for (let attempt = 1; ; attempt++) {
    try {
      await takeSlot();
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      noteHeaders(res);
      if (res.status === 429) usage.rateLimitedAt = new Date().toISOString();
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
  if (res.status === 429) {
    const daily = usage.remainingToday === 0;
    throw new EtsyError(
      daily
        ? "Etsy's daily request limit for this app is used up. Syncing resumes on its own as the limit frees up over the next hours."
        : "Etsy is rate limiting requests right now (too many in a short time). The next sync will try again.",
    );
  }
  if (!res.ok) throw new EtsyError(`Etsy API ${path} failed: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

/** PUT (form-encoded, as Etsy's write endpoints expect) to an Etsy endpoint. */
export async function etsyPut<T>(path: string, body: Record<string, string | number>): Promise<T> {
  const token = await validAccessToken();
  const res = await etsyFetch(`${API_BASE}${path}`, {
    method: "PUT",
    headers: { "x-api-key": apiKeyHeader(), Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString(),
  });
  if (res.status === 401 || res.status === 403)
    throw new EtsyError("Etsy didn't allow this change. Reconnect Etsy (Etsy Connection page) and approve the new permission to change processing times.");
  if (res.status === 409) throw new EtsyError("Another processing profile in your shop already has exactly these days. Pick different busy/normal days, or merge the profiles on Etsy.");
  if (!res.ok) throw new EtsyError(`Etsy API ${path} failed: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

/** PUT a JSON body (Etsy's inventory endpoint takes JSON, unlike the form-encoded writes). */
export async function etsyPutJson<T>(path: string, body: unknown): Promise<T> {
  const token = await validAccessToken();
  const res = await etsyFetch(`${API_BASE}${path}`, {
    method: "PUT",
    headers: { "x-api-key": apiKeyHeader(), Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 401 || res.status === 403)
    throw new EtsyError("Etsy didn't allow this change. Reconnect Etsy (Etsy Connection page) and approve editing listings.");
  if (!res.ok) throw new EtsyError(`Etsy API ${path} failed: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}
