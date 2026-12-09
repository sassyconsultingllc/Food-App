// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
//
// Google Places photo proxy core. Every cache miss is a billed Places Photo
// call (~$7 per 1,000), so this module:
//   - snaps maxwidth to a few sizes, so varying it cannot bust the cache;
//   - serves repeat requests from the edge cache instead of Google;
//   - stops billed fetches for the day once a global cap is reached.
// The cap counter lives in KV and is approximate (KV is not atomic), which is
// fine for a cost ceiling.

export const PHOTO_WIDTHS = [400, 800, 1600] as const;
export const DEFAULT_PHOTO_DAILY_CAP = 3000;
const EDGE_TTL_SECONDS = 86400;

/** Smallest standard width that is >= the request, capped at the largest. */
export function snapWidth(raw: string | undefined): number {
  const n = parseInt(raw || "800", 10);
  if (!Number.isFinite(n) || n <= 0) return 800;
  for (const w of PHOTO_WIDTHS) if (n <= w) return w;
  return PHOTO_WIDTHS[PHOTO_WIDTHS.length - 1];
}

// Structural types, so this module works with both the Workers and DOM typings.
export interface PhotoCache {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
}
export interface CounterKV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export interface PhotoDeps {
  apiKey: string | undefined;
  /** Edge cache (caches.default in the worker). Optional: absent in tests or workers.dev. */
  cache?: PhotoCache;
  /** KV used for the daily miss counter. Without it the cap is not enforced. */
  kv?: CounterKV;
  dailyCap?: number;
  /** Origin used to build the cache key, e.g. https://foodie-finder.example.com */
  origin: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => Date;
  waitUntil?: (p: Promise<unknown>) => void;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function servePhoto(
  ref: string | undefined,
  rawMaxwidth: string | undefined,
  deps: PhotoDeps
): Promise<Response> {
  if (!ref || ref.length > 2000) return json({ error: "Missing or invalid ref" }, 400);
  if (!deps.apiKey) return json({ error: "Photo service not configured" }, 503);

  const width = snapWidth(rawMaxwidth);
  const cacheKey = new Request(
    `${deps.origin}/__photo-cache/${width}/${encodeURIComponent(ref)}`
  );

  if (deps.cache) {
    const hit = await deps.cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set("x-photo-cache", "hit");
      return res;
    }
  }

  // Global daily ceiling on billed fetches.
  const cap = deps.dailyCap && deps.dailyCap > 0 ? deps.dailyCap : DEFAULT_PHOTO_DAILY_CAP;
  const day = (deps.now ? deps.now() : new Date()).toISOString().slice(0, 10);
  const counterKey = `photo-miss:${day}`;
  let used = 0;
  if (deps.kv) {
    used = parseInt((await deps.kv.get(counterKey)) || "0", 10) || 0;
    if (used >= cap) {
      return json({ error: "Photo budget reached for today" }, 503);
    }
  }

  const url =
    `https://maps.googleapis.com/maps/api/place/photo?maxwidth=${width}` +
    `&photoreference=${encodeURIComponent(ref)}&key=${deps.apiKey}`;
  const doFetch = deps.fetchImpl ?? fetch;

  let upstream: Response;
  try {
    upstream = await doFetch(url, { redirect: "follow", signal: AbortSignal.timeout(8000) });
  } catch {
    return json({ error: "Photo fetch failed" }, 502);
  } finally {
    // Count the attempt whether or not Google returned an image: it is billed.
    if (deps.kv) {
      const bump = deps.kv.put(counterKey, String(used + 1), { expirationTtl: 2 * 86400 });
      if (deps.waitUntil) deps.waitUntil(bump);
      else await bump;
    }
  }

  const ct = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !ct.startsWith("image/")) {
    return json({ error: "Photo not found" }, 404);
  }

  const res = new Response(upstream.body, {
    headers: {
      "content-type": ct,
      "cache-control": `public, max-age=${EDGE_TTL_SECONDS}`,
      "x-photo-cache": "miss",
    },
  });
  if (deps.cache) {
    const put = deps.cache.put(cacheKey, res.clone());
    if (deps.waitUntil) deps.waitUntil(put);
    else await put;
  }
  return res;
}
