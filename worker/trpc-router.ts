// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
// CodeMark: SCLLC1-foodie_finder_v8-VLGEI5L2YDO2
/**
 * tRPC Router for Cloudflare Workers - INTERNATIONAL + AI-POWERED
 * © 2025 Sassy Consulting - A Veteran Owned Company
 * 
 * Features:
 * - Cache-first strategy for structured queries
 * - Semantic search for natural language discovery
 * - "More Like This" recommendations
 * - AI-powered restaurant matching
 */

import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import superjson from "superjson";
import type { Env } from "./context";
import { scrapeRestaurants, fetchCulversFlavor, getCoords, refreshCulversRecords } from "./scraper";

import { initCacheTables, isPostalCodeCached, getCachedRestaurants, cacheRestaurants, getCacheStats } from "./cache";
import { semanticSearch, findSimilar, indexRestaurants, getIndexStats, recommendFromFavorites } from "./vector-search";
import { RestaurantEmbeddingInput } from "./embeddings";
import { guardPublicNote, checkNoteRateLimit } from "./content-guard";
import { computeBucketId } from "./restaurant-bucket";
import { requestCountry } from "./request-country";
import { toAlpha2 } from "./country-codes";
import type { D1Database, KVNamespace } from "@cloudflare/workers-types";

// Write refreshed Culver's records back so the next cache hit doesn't
// re-fetch. Best effort: a failed write only costs one more locator call.
async function saveRefreshedCulvers(db: D1Database, restaurants: any[]): Promise<void> {
  const culvers = restaurants.filter((r) => r?.isCulvers && typeof r.id === "string");
  if (culvers.length === 0) return;
  try {
    await db.batch(
      culvers.map((r) => db.prepare("UPDATE restaurant_cache SET data = ? WHERE id = ?").bind(JSON.stringify(r), r.id))
    );
  } catch (e) {
    console.warn("[Router] Saving refreshed Culver's records failed:", e);
  }
}

interface Context {
  env: Env;
  req?: Request;
}

/** Shape of a single public note stored in KV. */
interface PublicNote {
  text: string;
  name?: string;
  ts: number;
}

function htmlEscapeNote(str: string): string {
  return str.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
}

/**
 * Moderate, PII-scrub and HTML-escape a submitted note into a storable
 * PublicNote. Throws TRPCError (BAD_REQUEST) if blocked or empty-after-scrub.
 * NEVER logs the note content or any restaurant identity.
 */
function moderateAndBuildNote(text: string, displayName?: string): PublicNote {
  const guard = guardPublicNote(text);
  if (guard.blocked) {
    throw new TRPCError({ code: "BAD_REQUEST", message: guard.reason });
  }
  if (!guard.cleaned.trim() || guard.cleaned.trim().length < 2) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Note is empty after content processing. Please add more text.",
    });
  }
  const safeName = (displayName || "")
    .replace(/[\x00-\x1F\x7F]/g, "")
    .replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!)
    )
    .trim()
    .slice(0, 30);
  return { text: htmlEscapeNote(guard.cleaned), name: safeName || undefined, ts: Date.now() };
}

/**
 * Append a note to a KV key with single-collision retry (KV has no CAS).
 * Caps at 200 notes/key with a 180-day TTL. Shared by the legacy
 * restaurantId-keyed path and the anonymous bucket-keyed path.
 */
async function appendNoteWithRetry(
  kv: KVNamespace,
  key: string,
  note: PublicNote
): Promise<{ ok: boolean; note: PublicNote; deduped: boolean }> {
  async function appendOnce(): Promise<{ ok: boolean; note: PublicNote; deduped: boolean }> {
    const raw = await kv.get(key);
    let existing: PublicNote[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) existing = parsed;
      } catch {
        existing = [];
      }
    }
    const mostRecent = existing[existing.length - 1];
    if (
      mostRecent &&
      mostRecent.text === note.text &&
      mostRecent.name === note.name &&
      note.ts - mostRecent.ts < 60_000
    ) {
      return { ok: true, note: mostRecent, deduped: true };
    }
    if (existing.length >= 200) existing.shift();
    existing.push(note);
    await kv.put(key, JSON.stringify(existing), { expirationTtl: 60 * 60 * 24 * 180 });
    const verify = await kv.get(key);
    let landed = false;
    if (verify) {
      try {
        const parsed = JSON.parse(verify);
        if (Array.isArray(parsed)) {
          landed = parsed.some(
            (n: PublicNote) => n.ts === note.ts && n.text === note.text && n.name === note.name
          );
        }
      } catch {
        landed = false;
      }
    }
    return { ok: landed, note, deduped: false };
  }
  let result = await appendOnce();
  if (!result.ok) {
    await new Promise((r) => setTimeout(r, 25 + Math.random() * 75));
    result = await appendOnce();
  }
  return result;
}

const t = initTRPC.context<Context>().create({
  transformer: superjson,
});

export const publicProcedure = t.procedure;
export const router = t.router;

// Once-guard for initCacheTables — no need to run CREATE TABLE IF NOT EXISTS
// on every single request. One successful call per worker isolate is enough.
let cacheTablesInitialized = false;
async function ensureCacheTables(db: any) {
  if (cacheTablesInitialized) return;
  await initCacheTables(db);
  cacheTablesInitialized = true;
}

/**
 * Constant-time string compare to avoid timing-side-channel leakage of
 * the debug token one byte at a time.
 */
function constantTimeEqualLocal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Assert that the current request carries a valid DEBUG_TOKEN bearer.
 * Used to gate any mutation or query that's expensive, admin-only, or
 * drains paid upstream budget. When the token is unset on the worker,
 * these procedures are effectively disabled (404-ish — NOT_FOUND).
 */
function requireAdminAuth(ctx: Context): void {
  const debugToken = (ctx.env as any).DEBUG_TOKEN as string | undefined;
  if (!debugToken) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
  }
  const auth = ctx.req?.headers.get("authorization") || "";
  const expected = `Bearer ${debugToken}`;
  if (!constantTimeEqualLocal(auth, expected)) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Admin token required" });
  }
}

// International postal code validation (2-10 chars, alphanumeric with optional space/dash)
const postalCodeSchema = z.string()
  .min(2, "Postal code too short")
  .max(10, "Postal code too long")
  .regex(/^[A-Z0-9][A-Z0-9\s\-]*[A-Z0-9]$/i, "Invalid postal code format");

// Optional ISO 3166-1 alpha-2 country code
const countryCodeSchema = z.string()
  .length(2)
  .regex(/^[A-Z]{2}$/i)
  .transform(v => v.toUpperCase())
  .optional();

export const appRouter = router({
  restaurant: router({
    /**
     * Search for restaurants by location - INTERNATIONAL
     * Uses cache-first strategy to minimize API costs
     */
    search: publicProcedure
      .input(z.object({
        postalCode: postalCodeSchema,
        countryCode: countryCodeSchema,
        radius: z.number().min(1).max(100).default(5).transform((r) => Math.round(r)),
        radiusUnit: z.enum(['miles', 'km']).default('miles'),
        cuisineType: z.string().optional(),
        limit: z.number().min(1).max(50).default(20),
        forceRefresh: z.boolean().optional().default(false),
      }))
      .query(async ({ input, ctx }) => {
        const { postalCode, countryCode, radius, radiusUnit, cuisineType, limit } = input;
        const env = ctx.env;
        const db = env.DB;

        // forceRefresh is an expensive operation that drains paid Google
        // Places quota — gate it behind a DEBUG_TOKEN bearer so random
        // clients can't force cache misses. When the token is unset, the
        // knob is effectively disabled (same as /api/debug/*).
        let forceRefresh = false;
        if (input.forceRefresh) {
          try {
            requireAdminAuth(ctx);
            forceRefresh = true;
          } catch {
            console.warn("[Router] forceRefresh denied — missing/invalid bearer");
          }
        }

        if (db) {
          try {
            await ensureCacheTables(db);
          } catch (e) {
            console.warn("[Router] Cache init failed:", e);
          }
        }

        // Postal codes collide across countries (10178 is Berlin and a US
        // ZIP; 110 is Taipei and Iceland), and app builds up to 1.0.5 vc31
        // never send countryCode. Without one, getCoords() tries 5-digit
        // codes as US ZIPs first, which sent Mexico City, Berlin, Kyiv,
        // Istanbul, Riyadh, Jakarta, Kuala Lumpur and others to the wrong
        // continent. So when the caller gives no country, use the country
        // the request came from, as long as the code exists there; if it
        // doesn't (someone searching another country's code), fall back to
        // the old global lookup. getCoords caches, so the probe is reused by the
        // scrape below.
        let effectiveCountryCode = countryCode;
        if (!effectiveCountryCode) {
          const inferred = requestCountry(ctx.req);
          if (inferred) {
            // A cached entry under the inferred country proves the code
            // exists there, and avoids a Nominatim call on every cache hit.
            const inferredKey = `${postalCode}:${inferred}:${radius}${radiusUnit}`;
            const cachedThere = db ? await isPostalCodeCached(db, inferredKey).catch(() => false) : false;
            if (cachedThere) {
              effectiveCountryCode = inferred;
            } else {
              const probe = await getCoords(postalCode, inferred);
              if (probe.lat !== 0 || probe.lng !== 0) {
                effectiveCountryCode = inferred;
              }
            }
          }
        }

        // Cache key includes radius + unit so a user searching the same
        // ZIP at a wider radius doesn't get served an older, narrower cache.
        // Previously "${zip}:${cc}" collided across radii and returned
        // stale/undersized result sets to anyone who bumped their radius.
        // It uses the effective country, so results cached under the old
        // country-less key (possibly from the wrong country) aren't reused.
        const cacheKey = `${postalCode}:${effectiveCountryCode || ""}:${radius}${radiusUnit}`;

        if (db && !forceRefresh) {
          const isCached = await isPostalCodeCached(db, cacheKey);

          if (isCached) {
            let cached = await getCachedRestaurants(db, cacheKey);

            // Self-heal a fully-"stomped" cache. restaurant_cache.id is a
            // GLOBAL primary key written with INSERT OR REPLACE, so when the
            // same restaurant is cached under an overlapping cache_key its row
            // is re-keyed to the newer key and disappears from this one — in
            // the worst case leaving 0 rows for a key isPostalCodeCached()
            // still reports as populated. cacheRestaurants() never writes a
            // postal_cache row for an empty scrape, so isCached=true implies
            // ≥1 restaurant was stored; therefore length===0 unambiguously
            // means stomping, and re-scraping is strictly better than serving
            // an empty list. We deliberately do NOT re-scrape on a merely
            // *smaller-than-recorded* count: restaurant_count is the pre-dedup
            // scrape length while rows are inserted deduped, so a partial
            // count is expected and comparing against it would defeat the
            // cache on every read and ping-pong between overlapping keys.
            // (Proper fix: composite PK (cache_key, id) via migration — tracked
            // as a follow-up; see cache.ts cacheRestaurants notes.)
            if (cached.length > 0) {
              console.log(`[Router] Serving ${cacheKey} from cache`);
              if (await refreshCulversRecords(cached)) await saveRefreshedCulvers(db, cached);
              if (cuisineType) {
                cached = cached.filter((r: any) =>
                  r.cuisineType?.toLowerCase().includes(cuisineType.toLowerCase()) ||
                  r.categories?.some((c: string) => c.toLowerCase().includes(cuisineType.toLowerCase()))
                );
              }

              return cached.slice(0, limit);
            }
            console.warn(`[Router] Cache for ${cacheKey} is empty despite a live postal_cache row (stomped); re-scraping`);
          }
        }
        
        console.log(`[Router] Cache miss for ${cacheKey}, fetching from APIs`);
        
        let restaurants = await scrapeRestaurants({
          postalCode,
          countryCode: effectiveCountryCode,
          radius,
          radiusUnit,
          // Over-fetch to 50 ONLY when a cuisineType filter is applied (so
          // post-filter slicing still has enough hits). Without a filter,
          // honor the client's limit exactly to avoid burning paid-API
          // quota on results we'll discard.
          limit: cuisineType ? Math.max(limit, 50) : limit,
          foursquareKey: env.FOURSQUARE_API_KEY || "",
          hereKey: env.HERE_API_KEY || "",
          googleKey: env.GOOGLE_PLACES_API_KEY || "",
        });
        
        // Previously: if the postal code looked like a US ZIP (5 digits)
        // and no country was specified, we'd re-run the scrape forcing US.
        // Removed because 5-digit codes are common worldwide (Berlin 10115,
        // Paris 75001, Istanbul 34000, Mexico City 06000) and the forced
        // retry shipped users to the wrong continent. If the caller wants
        // US, they must pass countryCode: 'US' explicitly.

        // If we have an effective country code, prefer restaurants from that country
        if (effectiveCountryCode) {
          // Normalize both sides: providers mix alpha-2 ("US") and alpha-3
          // ("USA", HERE). A raw string compare dropped every HERE result.
          const countryUpper = toAlpha2(effectiveCountryCode) || effectiveCountryCode.toUpperCase();
          const filtered = restaurants.filter(r => toAlpha2(r.countryCode) === countryUpper);
          if (filtered.length > 0) {
            console.log(`[Router] Filtering results to country ${countryUpper}: ${filtered.length}/${restaurants.length}`);
            restaurants = filtered;
          } else {
            console.log(`[Router] No provider results matched country ${countryUpper}; keeping original ${restaurants.length} results`);
          }
        }
        
        if (db && restaurants.length > 0) {
          const sourcesUsed = [...new Set(restaurants.flatMap((r: any) => r.sources || []))];
          await cacheRestaurants(db, cacheKey, restaurants, sourcesUsed);
          
          // Also index to vector store for semantic search
          if (env.VECTORIZE && env.AI) {
            try {
              const toIndex: RestaurantEmbeddingInput[] = restaurants.map((r: any) => ({
                id: r.id,
                name: r.name,
                cuisineType: r.cuisineType,
                categories: r.categories,
                priceRange: r.priceRange,
                city: r.city,
                country: r.country,
                reviewSummary: r.reviewSummary,
                sentiment: r.sentiment,
              }));
              await indexRestaurants(env.VECTORIZE, env.AI, toIndex);
            } catch (e) {
              console.warn("[Router] Vector indexing failed:", e);
            }
          }
        }
        
        let filtered = restaurants;
        if (cuisineType) {
          filtered = restaurants.filter((r: any) =>
            r.cuisineType?.toLowerCase().includes(cuisineType.toLowerCase()) ||
            r.categories?.some((c: string) => c.toLowerCase().includes(cuisineType.toLowerCase()))
          );
        }
        
        return filtered.slice(0, limit);
      }),

    /**
     * Fetch a single restaurant by its global id from the D1 cache.
     *
     * The mobile app resolves restaurants for the detail screen from its
     * in-memory ZIP-search results. Anything reached by id from another
     * surface — a "More Like This" / recommendation card, a favorite opened
     * in a different search area, a shared deep link — may not be in that
     * list, which previously rendered "Restaurant not found". This lets the
     * client fall back to the same restaurant_cache row the semantic-search
     * procedures hydrate from (id is the PRIMARY KEY).
     */
    getById: publicProcedure
      .input(z.object({ id: z.string().min(1).max(256) }))
      .query(async ({ input, ctx }): Promise<{ restaurant: Record<string, any> | null }> => {
        const db = ctx.env.DB;
        if (!db) return { restaurant: null };
        try {
          await ensureCacheTables(db);
          const row = await db
            .prepare(`SELECT data FROM restaurant_cache WHERE id = ? LIMIT 1`)
            .bind(input.id)
            .first<{ data: string }>();
          if (!row) return { restaurant: null };
          let restaurant: Record<string, any>;
          try {
            restaurant = JSON.parse(row.data);
          } catch {
            return { restaurant: null };
          }
          if (await refreshCulversRecords([restaurant])) await saveRefreshedCulvers(db, [restaurant]);
          return { restaurant };
        } catch (e) {
          console.error("[Router] getById error:", e);
          return { restaurant: null };
        }
      }),

    // =========================================================================
    // 🧠 AI-POWERED SEMANTIC SEARCH
    // =========================================================================

    /**
     * Semantic search using natural language
     * 
     * Examples:
     * - "Cozy Italian with romantic atmosphere"
     * - "Kid-friendly with outdoor seating"
     * - "Late night food that's not fast food"
     * - "Hidden gem with amazing brunch"
     */
    semanticSearch: publicProcedure
      .input(z.object({
        query: z.string().min(3).max(500),
        topK: z.number().min(1).max(50).default(10),
        filter: z.object({
          cuisineType: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          priceRange: z.string().optional(),
        }).optional(),
      }))
      .query(async ({ input, ctx }) => {
        const { VECTORIZE, AI, DB } = ctx.env;
        
        if (!VECTORIZE || !AI) {
          return { 
            results: [], 
            error: "Semantic search not available - vector index not configured" 
          };
        }
        
        try {
          const vectorResults = await semanticSearch(VECTORIZE, AI, {
            query: input.query,
            topK: input.topK,
            filter: input.filter,
          });
          
          // If we have D1, enrich with full restaurant data
          if (DB && vectorResults.length > 0) {
            const ids = vectorResults.map(r => r.id);
            const placeholders = ids.map(() => '?').join(',');
            
            const fullData = await DB.prepare(
              `SELECT data FROM restaurant_cache WHERE id IN (${placeholders})`
            ).bind(...ids).all<{ data: string }>();
            
            const dataMap = new Map<string, any>();
            for (const row of fullData.results || []) {
              try {
                const parsed = JSON.parse(row.data);
                dataMap.set(parsed.id, parsed);
              } catch {}
            }
            
            return {
              results: vectorResults.map(vr => ({
                ...vr,
                restaurant: dataMap.get(vr.id) || null,
              })),
            };
          }
          
          return { results: vectorResults };
        } catch (error) {
          console.error("[Router] Semantic search error:", error);
          return { results: [], error: "Search failed" };
        }
      }),

    /**
     * Find restaurants similar to a given one
     * "More Like This" feature
     */
    similar: publicProcedure
      .input(z.object({
        restaurantId: z.string(),
        topK: z.number().min(1).max(20).default(5),
        excludeIds: z.array(z.string()).optional(),
      }))
      .query(async ({ input, ctx }) => {
        const { VECTORIZE, AI, DB } = ctx.env;
        
        if (!VECTORIZE || !AI || !DB) {
          return {
            results: [],
            error: "Similar search not available - vector index not configured"
          };
        }

        try {
          const similarResults = await findSimilar(VECTORIZE, AI, DB, {
            restaurantId: input.restaurantId,
            topK: input.topK,
            excludeIds: input.excludeIds,
          });
          
          // Enrich with full data
          if (DB && similarResults.length > 0) {
            const ids = similarResults.map(r => r.id);
            const placeholders = ids.map(() => '?').join(',');
            
            const fullData = await DB.prepare(
              `SELECT data FROM restaurant_cache WHERE id IN (${placeholders})`
            ).bind(...ids).all<{ data: string }>();
            
            const dataMap = new Map<string, any>();
            for (const row of fullData.results || []) {
              try {
                const parsed = JSON.parse(row.data);
                dataMap.set(parsed.id, parsed);
              } catch {}
            }
            
            return {
              // Drop results whose D1 cache row was evicted. The Vectorize
              // index is permanent but restaurant_cache expires after 24h, so
              // a stale vector would otherwise enrich to null and render a
              // blank, un-tappable "More Like This" card.
              results: similarResults
                .map(sr => ({ ...sr, restaurant: dataMap.get(sr.id) || null }))
                .filter(sr => sr.restaurant),
            };
          }
          
          return { results: similarResults };
        } catch (error) {
          console.error("[Router] Similar search error:", error);
          return { results: [], error: "Search failed" };
        }
      }),

    /**
     * Get personalized recommendations based on user's favorites
     */
    recommendations: publicProcedure
      .input(z.object({
        favoriteIds: z.array(z.string()).min(1),
        topK: z.number().min(1).max(20).default(10),
        excludeIds: z.array(z.string()).optional(),
      }))
      .query(async ({ input, ctx }) => {
        const { VECTORIZE, AI, DB } = ctx.env;
        
        if (!VECTORIZE || !AI) {
          return { 
            results: [], 
            error: "Recommendations not available - vector index not configured" 
          };
        }
        
        try {
          const recommendations = await recommendFromFavorites(VECTORIZE, AI, input.favoriteIds, {
            topK: input.topK,
            excludeIds: input.excludeIds,
          });
          
          // Enrich with full data
          if (DB && recommendations.length > 0) {
            const ids = recommendations.map(r => r.id);
            const placeholders = ids.map(() => '?').join(',');
            
            const fullData = await DB.prepare(
              `SELECT data FROM restaurant_cache WHERE id IN (${placeholders})`
            ).bind(...ids).all<{ data: string }>();
            
            const dataMap = new Map<string, any>();
            for (const row of fullData.results || []) {
              try {
                const parsed = JSON.parse(row.data);
                dataMap.set(parsed.id, parsed);
              } catch {}
            }
            
            return {
              // Same eviction guard as `similar`: don't return recommendation
              // cards whose cache row expired out from under the vector.
              results: recommendations
                .map(rec => ({ ...rec, restaurant: dataMap.get(rec.id) || null }))
                .filter(rec => rec.restaurant),
            };
          }
          
          return { results: recommendations };
        } catch (error) {
          console.error("[Router] Recommendations error:", error);
          return { results: [], error: "Recommendations failed" };
        }
      }),

    /**
     * Get vector index statistics
     */
    vectorStats: publicProcedure
      .query(async ({ ctx }) => {
        const { VECTORIZE } = ctx.env;
        
        if (!VECTORIZE) {
          return { available: false, vectorCount: 0, dimensions: 0 };
        }
        
        try {
          const stats = await getIndexStats(VECTORIZE);
          return { available: true, ...stats };
        } catch (error) {
          return { available: false, vectorCount: 0, dimensions: 0 };
        }
      }),

    /**
     * Manually trigger vector indexing for cached restaurants
     */
    reindexVectors: publicProcedure
      .input(z.object({
        cacheKey: z.string().optional(),
        limit: z.number().min(1).max(500).default(100),
      }))
      .mutation(async ({ input, ctx }) => {
        // Admin-only — full table reindex is expensive and drains Workers AI budget.
        requireAdminAuth(ctx);

        const { VECTORIZE, AI, DB } = ctx.env;

        if (!VECTORIZE || !AI || !DB) {
          return { success: false, error: "Vector indexing not available" };
        }
        
        try {
          // Get restaurants from cache
          let query = 'SELECT data FROM restaurant_cache';
          const params: string[] = [];
          
          if (input.cacheKey) {
            query += ' WHERE cache_key = ?';
            params.push(input.cacheKey);
          }
          
          query += ` LIMIT ${input.limit}`;
          
          const stmt = params.length > 0 
            ? DB.prepare(query).bind(...params)
            : DB.prepare(query);
          
          const results = await stmt.all<{ data: string }>();
          
          if (!results.results?.length) {
            return { success: true, indexed: 0, message: "No restaurants to index" };
          }
          
          const restaurants: RestaurantEmbeddingInput[] = [];
          for (const row of results.results) {
            try {
              const r = JSON.parse(row.data);
              restaurants.push({
                id: r.id,
                name: r.name,
                cuisineType: r.cuisineType,
                categories: r.categories,
                priceRange: r.priceRange,
                city: r.city,
                country: r.country,
                reviewSummary: r.reviewSummary,
                sentiment: r.sentiment,
              });
            } catch {}
          }
          
          const result = await indexRestaurants(VECTORIZE, AI, restaurants);
          
          return { 
            success: true, 
            indexed: result.indexed, 
            errors: result.errors.length > 0 ? result.errors : undefined 
          };
        } catch (error) {
          console.error("[Router] Reindex error:", error);
          return { success: false, error: "Indexing failed" };
        }
      }),

    // =========================================================================
    // EXISTING ENDPOINTS
    // =========================================================================

    /**
     * Get Culver's Flavor of the Day (US-only feature)
     */
    culversFlavorOfDay: publicProcedure
      .input(z.object({
        zipCode: z.string().regex(/^\d{5}$/, "US ZIP code required for Culver's"),
      }))
      .query(async ({ input }) => {
        return fetchCulversFlavor(input.zipCode);
      }),

    /**
     * Get cache statistics
     */
    cacheStats: publicProcedure
      .query(async ({ ctx }) => {
        // Admin-only — exposes table counts + timestamps that fingerprint
        // the deployment and help time-based cache-eviction probes.
        requireAdminAuth(ctx);
        const db = ctx.env.DB;
        if (!db) {
          return { postalCodesCount: 0, restaurantsCount: 0, oldestCache: null, newestCache: null };
        }
        return getCacheStats(db);
      }),

    /**
     * Force refresh cache for a postal code
     */
    refreshCache: publicProcedure
      .input(z.object({
        postalCode: postalCodeSchema,
        countryCode: countryCodeSchema,
        radius: z.number().min(1).max(100).default(10).transform((r) => Math.round(r)),
        radiusUnit: z.enum(['miles', 'km']).default('miles'),
      }))
      .mutation(async ({ input, ctx }) => {
        // Admin-only — directly invokes the scraper, which costs paid
        // Google Places / Foursquare / HERE API credits per call.
        requireAdminAuth(ctx);

        const env = ctx.env;
        const db = env.DB;

        // Must match the format used by `search` — include radius+unit so
        // the cache write lands on the key that `search` will actually read.
        const cacheKey = `${input.postalCode}:${input.countryCode || ""}:${input.radius}${input.radiusUnit}`;

        const restaurants = await scrapeRestaurants({
          postalCode: input.postalCode,
          countryCode: input.countryCode,
          radius: input.radius,
          radiusUnit: input.radiusUnit,
          limit: 50,
          foursquareKey: env.FOURSQUARE_API_KEY || "",
          hereKey: env.HERE_API_KEY || "",
          googleKey: env.GOOGLE_PLACES_API_KEY || "",
        });
        
        if (db && restaurants.length > 0) {
          const sourcesUsed = [...new Set(restaurants.flatMap((r: any) => r.sources || []))];
          await cacheRestaurants(db, cacheKey, restaurants, sourcesUsed);
        }
        
        return { success: true, count: restaurants.length };
      }),
    
    // =========================================================================
    // SERVER-COMPATIBLE STUBS (keep AppRouter in sync with local dev server)
    // =========================================================================


    /**
     * Get user favorites (server-side)
     */
    getFavorites: publicProcedure
      .input(z.object({ userId: z.string() }))
      .query(async () => {
        return [];
      }),

    /**
     * Remove a favorite (server-side)
     */
    removeFavorite: publicProcedure
      .input(z.object({ userId: z.string(), restaurantId: z.number() }))
      .mutation(async () => {
        return { success: false, error: "Server-side favorites not available in production worker" };
      }),

    /**
     * Random pick from favorites (server-side)
     */
    randomFromFavorites: publicProcedure
      .input(z.object({ userId: z.string(), cuisineType: z.string().optional() }))
      .query(async () => {
        return null;
      }),

    /**
     * Legacy search endpoint accepting zipCode (deprecated)
     */
    searchByZip: publicProcedure
      .input(z.object({
        zipCode: z.string().length(5),
        radius: z.number().min(1).max(25).default(5).transform((r) => Math.round(r)),
        cuisineType: z.string().optional(),
        limit: z.number().min(1).max(50).default(20),
        forceRefresh: z.boolean().optional().default(false),
      }))
      .query(async ({ input, ctx }) => {
        const { zipCode } = input;
        const db = ctx.env.DB;

        // Gate forceRefresh behind DEBUG_TOKEN just like the main `search`
        // procedure. Without this gate, any unauthenticated client could
        // drain paid Google Places / Foursquare / HERE quota via this
        // legacy endpoint by flipping forceRefresh:true on every request.
        let forceRefresh = false;
        if (input.forceRefresh) {
          try {
            requireAdminAuth(ctx);
            forceRefresh = true;
          } catch {
            console.warn("[Router] searchByZip forceRefresh denied — missing/invalid bearer");
          }
        }

        if (db) {
          try { await ensureCacheTables(db); } catch (e) { /* ignore */ }
        }

        // Match the main search cache key shape — include radius so two
        // users searching the same ZIP at different radii don't collide.
        const cacheKey = `${zipCode}:US:${input.radius}miles`;

        if (db && !forceRefresh) {
          const isCached = await isPostalCodeCached(db, cacheKey);
          if (isCached) {
            let cached = await getCachedRestaurants(db, cacheKey);
            if (input.cuisineType) {
              cached = cached.filter((r: any) =>
                r.cuisineType?.toLowerCase().includes(input.cuisineType!.toLowerCase())
              );
            }
            return cached.slice(0, input.limit);
          }
        }
        
        const restaurants = await scrapeRestaurants({
          postalCode: zipCode,
          countryCode: 'US',
          radius: input.radius,
          radiusUnit: 'miles',
          limit: Math.max(input.limit, 50),
          foursquareKey: ctx.env.FOURSQUARE_API_KEY || "",
          hereKey: ctx.env.HERE_API_KEY || "",
          googleKey: ctx.env.GOOGLE_PLACES_API_KEY || "",
        });
        
        if (db && restaurants.length > 0) {
          const sources = [...new Set(restaurants.flatMap((r: any) => r.sources || []))];
          await cacheRestaurants(db, cacheKey, restaurants, sources);
        }
        
        let filtered = restaurants;
        if (input.cuisineType) {
          filtered = restaurants.filter((r: any) =>
            r.cuisineType?.toLowerCase().includes(input.cuisineType!.toLowerCase())
          );
        }
        
        return filtered.slice(0, input.limit);
      }),

    /**
     * System status / health check
     */
    systemStatus: publicProcedure
      .query(async ({ ctx }) => {
        // Admin-only — leaks which bindings exist, helping an attacker
        // enumerate infrastructure surface. Public /api/health still
        // returns an opaque ok.
        requireAdminAuth(ctx);
        const { DB, VECTORIZE, AI, MENU_PHOTOS } = ctx.env;
        return {
          ok: true,
          timestamp: Date.now(),
          bindings: {
            db: !!DB,
            vectorize: !!VECTORIZE,
            ai: !!AI,
            menuPhotos: !!MENU_PHOTOS,
          },
        };
      }),

    // =========================================================================
    // PUBLIC NOTES ("Tell Others")
    // =========================================================================

    /**
     * Get public notes for a restaurant. restaurantId is restricted to
     * safe key characters to prevent KV key stuffing via user input.
     */
    getPublicNotes: publicProcedure
      .input(z.object({
        restaurantId: z.string().regex(/^[\w-]{1,128}$/, "Invalid restaurant id"),
      }))
      .query(async ({ input, ctx }) => {
        const kv = ctx.env.FOODIE_PUBLIC_NOTES;
        if (!kv) {
          return { notes: [] };
        }

        const raw = await kv.get(`notes:${input.restaurantId}`);
        if (!raw) {
          return { notes: [] };
        }

        try {
          const notes = JSON.parse(raw) as PublicNote[];
          // Return newest first, max 50
          return { notes: notes.slice(-50).reverse() };
        } catch {
          return { notes: [] };
        }
      }),

    /**
     * Add a public note to a restaurant (anonymous, optional display name).
     *
     * Server is the real source of truth for moderation:
     *  1. Rate-limit per IP (10 notes / hour via RATE_LIMIT KV)
     *  2. Run the full content guard (profanity / slurs / threats → hard block)
     *  3. Scrub any PII (phone / email / SSN / credit card) before persisting
     *  4. Dedupe against the last note by the same IP to stop accidental double-posts
     *  5. Append to FOODIE_PUBLIC_NOTES, capped at 200 notes per restaurant
     */
    addPublicNote: publicProcedure
      .input(z.object({
        restaurantId: z.string().regex(/^[\w-]{1,128}$/, "Invalid restaurant id"),
        text: z.string().min(2, "Note too short").max(500, "Note too long"),
        displayName: z.string().max(30).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const kvBinding = ctx.env.FOODIE_PUBLIC_NOTES;
        if (!kvBinding) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Public notes storage not configured",
          });
        }
        // Capture into a const after the null check so the inner appendOnce
        // closure has a non-nullable type — TS narrowing doesn't carry into
        // nested function scopes, and we need this binding to be definitely-
        // defined inside the retry loop below.
        const kv = kvBinding;

        // 1. Rate limit per client IP. FAIL CLOSED: if the RATE_LIMIT KV
        //    binding is missing (misconfigured env, binding drift), reject
        //    the request rather than handing out unlimited posts. Also
        //    ONLY trust cf-connecting-ip — never fall back to client-
        //    supplied x-forwarded-for.
        const rateLimitKv = ctx.env.RATE_LIMIT;
        if (!rateLimitKv) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Rate limiter not configured.",
          });
        }
        const ip = ctx.req?.headers.get("cf-connecting-ip") || "anon";
        const rl = await checkNoteRateLimit(rateLimitKv, ip, 10, ctx.env.RESTAURANT_BUCKET_PEPPER);
        if (!rl.allowed) {
          const minutes = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 60000));
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `You've hit the hourly tip limit. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
          });
        }

        // 2 + 3. Content moderation + PII scrubbing.
        const guard = guardPublicNote(input.text);
        if (guard.blocked) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: guard.reason,
          });
        }
        if (guard.scrubbed.length > 0) {
          // NO-IDENTITY-LOGGING: log the scrub categories only — never the
          // restaurantId/bucket or the note text.
          console.log(`[addPublicNote] scrubbed ${guard.scrubbed.join(",")} from a note`);
        }

        // Reject notes that became empty after PII/profanity scrubbing (e.g.
        // a note that was ONLY a phone number). Without this check, blank
        // entries would accumulate in KV and render as empty cards in the UI.
        if (!guard.cleaned.trim() || guard.cleaned.trim().length < 2) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Note is empty after content processing. Please add more text.",
          });
        }

        // Clamp display name to printable characters, HTML-escape to prevent
        // XSS if rendered in a WebView/web context, and trim.
        const safeName = (input.displayName || "")
          .replace(/[\x00-\x1F\x7F]/g, "")
          .replace(/[&<>"']/g, (ch) =>
            ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!)
          )
          .trim()
          .slice(0, 30);

        // HTML-escape the note text to prevent XSS if rendered unsafely
        function htmlEscape(str: string): string {
          return str.replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
          })[c]!);
        }
        const safeText = htmlEscape(guard.cleaned);

        const note: PublicNote = {
          text: safeText,
          name: safeName || undefined,
          ts: Date.now(),
        };

        // 4 + 5. Load, dedupe, append, cap, persist. JSON.parse is
        // wrapped in try/catch so a corrupted KV entry doesn't brick
        // the whole restaurant's note feature — if parsing fails we
        // reset to an empty list (matching the getPublicNotes path).
        //
        // KV doesn't support compare-and-set, so concurrent writes for the
        // same restaurant key can lose notes (writer A reads N, writer B
        // reads N, both write N+1, B's write wins → A's note vanishes).
        // Mitigation: read-back after write and retry once if our note is
        // missing. Not airtight under sustained contention but eliminates
        // single-collision loss, which is the common case.
        const key = `notes:${input.restaurantId}`;

        async function appendOnce(): Promise<{
          ok: boolean;
          note: PublicNote;
          deduped: boolean;
        }> {
          const raw = await kv.get(key);
          let existing: PublicNote[] = [];
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) existing = parsed;
            } catch {
              existing = [];
            }
          }

          const mostRecent = existing[existing.length - 1];
          if (
            mostRecent &&
            mostRecent.text === note.text &&
            mostRecent.name === note.name &&
            note.ts - mostRecent.ts < 60_000
          ) {
            return { ok: true, note: mostRecent, deduped: true };
          }

          if (existing.length >= 200) {
            existing.shift();
          }
          existing.push(note);

          // 180-day TTL so truly stale conversations age out of KV instead
          // of accumulating forever. Each fresh note extends the TTL via
          // rewrite, so active restaurants keep their notes indefinitely.
          await kv.put(key, JSON.stringify(existing), {
            expirationTtl: 60 * 60 * 24 * 180,
          });

          // Verify our note actually made it through — KV is eventually
          // consistent within a region but read-after-write of our own
          // PUT is reliable on the same isolate. A missing note here
          // means a concurrent writer overwrote our PUT.
          const verify = await kv.get(key);
          let landed = false;
          if (verify) {
            try {
              const parsed = JSON.parse(verify);
              if (Array.isArray(parsed)) {
                landed = parsed.some(
                  (n: PublicNote) =>
                    n.ts === note.ts && n.text === note.text && n.name === note.name
                );
              }
            } catch {
              landed = false;
            }
          }
          return { ok: landed, note, deduped: false };
        }

        let result = await appendOnce();
        if (!result.ok) {
          // One retry with small jitter so two racers don't immediately
          // collide again on the second pass.
          await new Promise((r) => setTimeout(r, 25 + Math.random() * 75));
          result = await appendOnce();
          if (!result.ok) {
            console.warn("[addPublicNote] a note may have been lost to a concurrent write");
          }
        }

        // Return the rate-limit budget in the response body. Setting it
        // as a response header doesn't work here — fetchRequestHandler
        // builds its own Response and Hono can't decorate it after the
        // fact, so any c.header() / ctx.res.setHeader() call would be a
        // no-op. The client already reads { success, note, deduped },
        // adding rateLimitRemaining there is the cheapest channel.
        return {
          success: true,
          note: result.note,
          deduped: result.deduped,
          rateLimitRemaining: rl.remaining,
        };
      }),

    /**
     * Anonymous community notes keyed by an opaque restaurant BUCKET ID
     * (HMAC of geohash+name under the Worker pepper). The client sends only the
     * restaurant identity {name, lat, lng}; the bucket is computed here, stored
     * in KV, and NEVER returned to the client or logged — so a KV leak reveals
     * no restaurant identities. See worker/restaurant-bucket.ts.
     */
    getCommunityNotes: publicProcedure
      .input(z.object({
        name: z.string().min(1).max(200),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      }))
      .query(async ({ input, ctx }) => {
        const kv = ctx.env.FOODIE_PUBLIC_NOTES;
        const pepper = ctx.env.RESTAURANT_BUCKET_PEPPER;
        if (!kv || !pepper) return { notes: [] };
        let bucket: string;
        try {
          bucket = await computeBucketId(pepper, input.name, input.lat, input.lng);
        } catch {
          return { notes: [] };
        }
        const raw = await kv.get(`notes:${bucket}`);
        if (!raw) return { notes: [] };
        try {
          const notes = JSON.parse(raw) as PublicNote[];
          return { notes: notes.slice(-50).reverse() };
        } catch {
          return { notes: [] };
        }
      }),

    addCommunityNote: publicProcedure
      .input(z.object({
        name: z.string().min(1).max(200),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        text: z.string().min(2, "Note too short").max(500, "Note too long"),
        displayName: z.string().max(30).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const kv = ctx.env.FOODIE_PUBLIC_NOTES;
        if (!kv) {
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Public notes storage not configured" });
        }
        const pepper = ctx.env.RESTAURANT_BUCKET_PEPPER;
        if (!pepper) {
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Anonymous bucketing not configured." });
        }
        const rateLimitKv = ctx.env.RATE_LIMIT;
        if (!rateLimitKv) {
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Rate limiter not configured." });
        }

        // Rate-limit on a SALTED HASH of the IP (raw IP never stored).
        // NO-IDENTITY-LOGGING: never log input.name/lat/lng or the bucket.
        const ip = ctx.req?.headers.get("cf-connecting-ip") || "anon";
        const rl = await checkNoteRateLimit(rateLimitKv, ip, 10, pepper);
        if (!rl.allowed) {
          const minutes = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 60000));
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `You've hit the hourly tip limit. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
          });
        }

        const note = moderateAndBuildNote(input.text, input.displayName);

        let bucket: string;
        try {
          bucket = await computeBucketId(pepper, input.name, input.lat, input.lng);
        } catch {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Could not identify this restaurant." });
        }
        const result = await appendNoteWithRetry(kv, `notes:${bucket}`, note);
        return {
          success: true,
          note: result.note,
          deduped: result.deduped,
          rateLimitRemaining: rl.remaining,
        };
      }),

    /**
     * Import a restaurant from a shared Google Maps URL.
     *
     * Matches the server/restaurant-router.ts contract:
     *   input  = { url, userId }
     *   output = { success, restaurant?, restaurantId?, error? }
     *
     * The previous worker implementation took a pre-built `{ restaurant }`
     * object and wrote it directly into the D1 cache under a user-supplied
     * cacheKey, which allowed unauthenticated cache poisoning of arbitrary
     * postal codes. The fix both closes that hole AND aligns the worker to
     * the typed contract the client depends on.
     *
     * In production we do not have the full Google Places share resolver
     * stack that local dev uses (it lives in server/share-import.ts and
     * depends on Node-only code). The worker implementation does the
     * lookup via the Google Places API using a URL resolver and stores
     * the result in D1 via the normal cacheRestaurants path.
     */
    importFromShare: publicProcedure
      .input(z.object({
        url: z.string().url(),
        userId: z.string().min(1).max(128),
      }))
      .mutation(async ({ input, ctx }) => {
        // Validate userId format (alphanumeric + dash/underscore, max 64)
        if (!/^[\w-]{1,64}$/.test(input.userId)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid userId format." });
        }

        // Rate-limit per IP — this endpoint makes external API calls that
        // cost money (Google Places Details). 10 calls/minute per IP.
        const shareRlKv = ctx.env.RATE_LIMIT;
        // FAIL CLOSED, like addPublicNote: this endpoint makes paid Google
        // Places Details calls, so a missing RATE_LIMIT binding must reject
        // rather than hand out unlimited un-throttled imports.
        if (!shareRlKv) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Rate limiter not configured.",
          });
        }
        const ip = ctx.req?.headers.get("cf-connecting-ip") || "anon";
        const rl = await checkNoteRateLimit(shareRlKv, `share:${ip}`, 10, ctx.env.RESTAURANT_BUCKET_PEPPER);
        if (!rl.allowed) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: "Too many share imports. Please try again in a minute.",
          });
        }

        const db = ctx.env.DB;
        if (!db) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Database not configured",
          });
        }

        // Extract a Google Place ID from the shared URL. We only accept
        // google.com/maps, maps.google.com, goo.gl/maps, and maps.app.goo.gl.
        // Parse with URL() and assert the hostname EXACTLY matches one of
        // the allowed hosts — unanchored substring tests let
        // `http://169.254.169.254/?x=maps.google.com` through and turn this
        // endpoint into an SSRF probe.
        const { url } = input;
        const ALLOWED_GOOGLE_HOSTS = new Set([
          "maps.google.com",
          "www.google.com",
          "google.com",
          "goo.gl",
          "maps.app.goo.gl",
        ]);
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return { success: false as const, error: "Invalid URL." };
        }
        if (parsed.protocol !== "https:") {
          return { success: false as const, error: "Only HTTPS Google Maps URLs are supported." };
        }
        const host = parsed.hostname.toLowerCase();
        const isGoogleMaps =
          ALLOWED_GOOGLE_HOSTS.has(host) &&
          // google.com / www.google.com only counts if the path is /maps
          (host === "maps.google.com" ||
            host === "goo.gl" ||
            host === "maps.app.goo.gl" ||
            parsed.pathname.startsWith("/maps"));
        if (!isGoogleMaps) {
          return {
            success: false as const,
            error: "Only Google Maps URLs are supported.",
          };
        }

        // Follow any shortener redirect to get the canonical URL, but
        // re-validate the resolved host against the same allowlist — Google's
        // own shorteners redirect to maps.google.com but a compromised or
        // impersonated shortener might not.
        let resolvedUrl = parsed.toString();
        try {
          const head = await fetch(resolvedUrl, {
            method: "HEAD",
            redirect: "follow",
            signal: AbortSignal.timeout(5000),
          });
          if (head.url) {
            const resolved = new URL(head.url);
            const rHost = resolved.hostname.toLowerCase();
            if (
              ALLOWED_GOOGLE_HOSTS.has(rHost) &&
              (rHost === "maps.google.com" ||
                rHost === "goo.gl" ||
                rHost === "maps.app.goo.gl" ||
                resolved.pathname.startsWith("/maps"))
            ) {
              resolvedUrl = head.url;
            }
          }
        } catch {
          // If the redirect chase fails we still try to parse the original.
        }

        // Try to pull a Place ID (or name + location) out of the URL.
        const placeIdMatch = resolvedUrl.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
        const cidMatch = resolvedUrl.match(/[?&]cid=(\d+)/);
        const placeId = placeIdMatch?.[1] || cidMatch?.[1];
        if (!placeId) {
          return {
            success: false as const,
            error: "Could not extract a place ID from this URL.",
          };
        }

        const googleKey = ctx.env.GOOGLE_PLACES_API_KEY;
        if (!googleKey) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "Place resolver not configured",
          });
        }

        // Fetch Place Details for the resolved ID.
        try {
          const fields = "place_id,name,formatted_address,geometry,types,rating,user_ratings_total,photos,website,formatted_phone_number";
          const apiUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}&fields=${fields}&key=${googleKey}`;
          const res = await fetch(apiUrl, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) {
            return { success: false as const, error: "Place lookup failed." };
          }
          const data = (await res.json()) as { result?: any; status?: string };
          if (!data.result) {
            return { success: false as const, error: "Place not found." };
          }

          const d = data.result;
          const restaurantId = `google_${d.place_id}`;
          const restaurant = {
            id: restaurantId,
            name: d.name || "Unknown",
            cuisineType:
              (d.types || []).find(
                (t: string) => !["restaurant", "food", "point_of_interest", "establishment"].includes(t)
              ) || "Restaurant",
            address: d.formatted_address || "",
            city: "",
            state: "",
            zipCode: "",
            latitude: d.geometry?.location?.lat || 0,
            longitude: d.geometry?.location?.lng || 0,
            phone: d.formatted_phone_number,
            website: d.website,
            ratings: {
              google: d.rating,
              googleReviewCount: d.user_ratings_total,
              aggregated: d.rating || 0,
              totalReviews: d.user_ratings_total || 0,
            },
            photos: (d.photos || [])
              .slice(0, 10)
              .map(
                (p: any) =>
                  `/api/photo?ref=${encodeURIComponent(p.photo_reference)}&maxwidth=800`
              ),
            sources: ["google-share"],
            scrapedAt: new Date().toISOString(),
          };

          // Cache the resolved record under a user-scoped key so it can't
          // be used to poison shared postal-code keys. Preserves the old
          // "you can look this up again" behavior without exposing the
          // shared namespace to arbitrary writes.
          const key = `shared:${input.userId}`;
          await cacheRestaurants(db, key, [restaurant], ["google-share"]);

          return {
            success: true as const,
            restaurant,
            restaurantId,
          };
        } catch (err) {
          return {
            success: false as const,
            error: err instanceof Error ? err.message : "Lookup failed.",
          };
        }
      }),

    // =========================================================================
    // RAG & SENTIMENT (runtime parity with server/restaurant-router.ts)
    // These are implemented locally (server/) but run degraded in the worker
    // so the client type surface matches both environments.
    // =========================================================================

    ragSummary: publicProcedure
      .input(z.object({ restaurantId: z.string(), query: z.string() }))
      .query(async () => {
        // Worker has no Chroma/OpenAI RAG stack — return empty summary
        return { summary: "" };
      }),

    ragQuery: publicProcedure
      .input(z.object({
        query: z.string(),
        limit: z.number().min(1).max(50).optional(),
      }))
      .query(async () => {
        return {
          documents: [] as string[],
          metadatas: [] as any[],
          distances: [] as number[],
        };
      }),

    analyzeSentiment: publicProcedure
      .input(z.object({
        restaurantName: z.string(),
        reviews: z.array(z.string()),
      }))
      .query(async () => {
        // Neutral fallback matching SentimentResult shape in server/types
        return {
          sentiment: {
            score: 0,
            sentiment: "neutral" as const,
            positiveCount: 0,
            negativeCount: 0,
            summary: "",
            highlights: [] as string[],
            warnings: [] as string[],
          },
          summary: "",
        };
      }),
  }),
});

export type AppRouter = typeof appRouter;
