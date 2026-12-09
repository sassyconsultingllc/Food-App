// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
// CodeMark: SCLLC1-foodie_finder_v8-KTFDIMUSVOBJ
/**
 * Worker Environment Types
 * © 2025 Sassy Consulting - A Veteran Owned Company
 */

import { D1Database, VectorizeIndex, Ai, R2Bucket, KVNamespace } from '@cloudflare/workers-types';

export interface Env {
  // D1 Database - Structured data storage
  DB?: D1Database;

  // R2 Buckets
  MENU_PHOTOS?: R2Bucket;

  // KV Namespaces
  RATE_LIMIT?: KVNamespace;
  FOODIE_PUBLIC_NOTES?: KVNamespace;
  // Optional: dedicated namespace for vision-classification results. If
  // absent the vision endpoint falls back to RATE_LIMIT for backward
  // compatibility, but mixing them risks rate-limit keys getting evicted
  // by high-traffic vision caching. Provision via:
  //   wrangler kv:namespace create VISION_CACHE
  // then add the ID to wrangler.toml under [[kv_namespaces]].
  VISION_CACHE?: KVNamespace;

  // Vectorize - Semantic search index
  VECTORIZE?: VectorizeIndex;
  
  // Workers AI - For generating embeddings
  AI?: Ai;
  
  // API Keys (set via wrangler secret put)
  GOOGLE_PLACES_API_KEY?: string;
  // Max billed Places Photo fetches per UTC day (default 3000, see photo-proxy.ts).
  PHOTO_DAILY_CAP?: string;
  FOURSQUARE_API_KEY?: string;
  HERE_API_KEY?: string;

  // Anonymous community content: HMAC pepper for restaurant bucket IDs AND for
  // salting rate-limit IP keys (so the raw IP is never stored/logged). Set via:
  //   wrangler secret put RESTAURANT_BUCKET_PEPPER
  // NEVER commit it or ship it to the client. See worker/restaurant-bucket.ts.
  RESTAURANT_BUCKET_PEPPER?: string;
  
  // License server (worker/license.ts). Payment provider is Lemon Squeezy
  // — same account/pattern as sassyconsultingllc-cloudflare (src/worker.js).
  // Secrets via wrangler secret put:
  //   LEMONSQUEEZY_API_KEY      - LS API key, used to create checkouts
  //   LEMONSQUEEZY_STORE_ID     - numeric store id (e.g. 382820 = "Sassy Apps")
  //   LEMONSQUEEZY_WEBHOOK_SECRET - signing secret for /api/license/webhook/lemonsqueezy
  //   LICENSE_ADMIN_SECRET      - bearer token for /api/license/admin/* ; unset = admin endpoints 404
  //   LICENSE_EMAIL_PEPPER      - HMAC pepper for at-rest email hashing. Set it
  //                               BEFORE the first real license is minted and
  //                               never rotate it (hmac1: rows stop verifying).
  //                               Unset -> plain SHA-256 fallback (functional,
  //                               but dictionary-attackable if D1 leaks).
  LEMONSQUEEZY_API_KEY?: string;
  LEMONSQUEEZY_STORE_ID?: string;
  LEMONSQUEEZY_WEBHOOK_SECRET?: string;
  LICENSE_ADMIN_SECRET?: string;
  LICENSE_EMAIL_PEPPER?: string;
  // Lemon Squeezy variant ids for each paid tier (LS dashboard -> Products).
  // Price is whatever the variant is priced at in LS, not set by this worker.
  LS_VARIANT_PRO?: string;
  LS_VARIANT_LIFETIME?: string;

  // App config
  NODE_ENV?: string;
  VITE_APP_ID?: string;
  JWT_SECRET?: string;
  OWNER_OPEN_ID?: string;
}
