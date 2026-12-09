// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
import { describe, it, expect, vi } from 'vitest';
import { servePhoto, snapWidth } from '../worker/photo-proxy';

function memCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => { store.set(req.url, res.clone()); }),
  };
}
function memKV() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
  };
}
const img = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } });
const base = { apiKey: 'k', origin: 'https://ff.example', now: () => new Date('2026-12-09T12:00:00Z') };

describe('snapWidth', () => {
  it('snaps to the next standard width and clamps', () => {
    expect(snapWidth('100')).toBe(400);
    expect(snapWidth('401')).toBe(800);
    expect(snapWidth('800')).toBe(800);
    expect(snapWidth('1999')).toBe(1600);
    expect(snapWidth('99999')).toBe(1600);
    expect(snapWidth('abc')).toBe(800);
    expect(snapWidth(undefined)).toBe(800);
  });
});

describe('servePhoto', () => {
  it('rejects a missing or oversized ref', async () => {
    expect((await servePhoto(undefined, '800', base)).status).toBe(400);
    expect((await servePhoto('x'.repeat(2001), '800', base)).status).toBe(400);
  });

  it('fetches once, then serves repeats and other widths in the same bucket from cache', async () => {
    const cache = memCache(); const kv = memKV();
    const fetchImpl = vi.fn(async (_url: string) => img());
    const deps = { ...base, cache, kv, fetchImpl };
    const a = await servePhoto('REF1', '800', deps);
    expect(a.status).toBe(200);
    expect(a.headers.get('x-photo-cache')).toBe('miss');
    const b = await servePhoto('REF1', '799', deps);
    expect(b.headers.get('x-photo-cache')).toBe('hit');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain('maxwidth=800');
    expect(kv.store.get('photo-miss:2026-12-09')).toBe('1');
  });

  it('stops billed fetches once the daily cap is reached, but still serves cache hits', async () => {
    const cache = memCache(); const kv = memKV();
    const fetchImpl = vi.fn(async (_url: string) => img());
    const deps = { ...base, cache, kv, fetchImpl, dailyCap: 2 };
    await servePhoto('A', '800', deps);
    await servePhoto('B', '800', deps);
    const capped = await servePhoto('C', '800', deps);
    expect(capped.status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await servePhoto('A', '800', deps)).status).toBe(200);
  });

  it('counts failed upstream calls and does not cache non-images', async () => {
    const cache = memCache(); const kv = memKV();
    const fetchImpl = vi.fn(async (_url: string) => new Response('nope', { status: 403, headers: { 'content-type': 'text/html' } }));
    const res = await servePhoto('BAD', '800', { ...base, cache, kv, fetchImpl });
    expect(res.status).toBe(404);
    expect(cache.store.size).toBe(0);
    expect(kv.store.get('photo-miss:2026-12-09')).toBe('1');
  });

  it('returns 502 when the upstream fetch throws', async () => {
    const fetchImpl = vi.fn(async (_url: string): Promise<Response> => { throw new Error('boom'); });
    expect((await servePhoto('X', '800', { ...base, fetchImpl })).status).toBe(502);
  });
});
