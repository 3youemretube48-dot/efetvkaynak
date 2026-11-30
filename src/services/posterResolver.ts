import { resolveApiUrl } from './androidBridge';
import { cleanMediaTitle } from '../utils/titleCleaner';

export interface PosterLookupQuery {
  kind: 'movie' | 'series';
  title: string;
  year?: string;
  imdbId?: string;
}

export interface ResolvedPosterRecord {
  found: boolean;
  poster?: string;
  backdrop?: string;
  source?: 'cinemeta' | 'tvmaze';
  imdbId?: string;
  matchedTitle?: string;
  matchedYear?: string;
  cachedAt: number;
}

const DB_NAME = 'ipflix_poster_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'posters';
const HIT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MISS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_MEMORY_ENTRIES = 3000;
const MAX_CONCURRENT_REQUESTS = 3;

const memoryCache = new Map<string, ResolvedPosterRecord>();
const inflightRequests = new Map<string, Promise<ResolvedPosterRecord>>();

let dbPromise: Promise<IDBDatabase | null> | null = null;
let activeRequests = 0;
const waitQueue: Array<() => void> = [];

function openPosterDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = window.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function readDbRecord(key: string): Promise<ResolvedPosterRecord | null> {
  const db = await openPosterDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const val = req.result as (ResolvedPosterRecord & { key: string }) | undefined;
        resolve(val || null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeDbRecord(key: string, record: ResolvedPosterRecord): Promise<void> {
  const db = await openPosterDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ key, ...record });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function isFresh(record: ResolvedPosterRecord): boolean {
  const age = Date.now() - record.cachedAt;
  return record.found ? age < HIT_TTL_MS : age < MISS_TTL_MS;
}

function setMemoryRecord(key: string, record: ResolvedPosterRecord) {
  if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, record);
}

/**
 * Strips IPTV quality/dubbing/edition suffixes so Cinemeta & TVmaze
 * search on the real film/series title while extracting any embedded year.
 */
export function preparePosterQuery(raw: PosterLookupQuery): {
  title: string;
  year?: string;
  imdbId?: string;
  cacheKey: string;
} {
  let working = cleanMediaTitle(raw.title || '');
  let extractedYear = raw.year?.match(/\b((?:19|20)\d{2})\b/)?.[1];

  for (let pass = 0; pass < 4; pass++) {
    const prev = working;
    // Remove bracketed/parenthesized quality, codec, language, or edition tags
    working = working
      .replace(
        /\s*[\(\[]\s*(?:4k|uhd|fhd|hd|sd|1080p|720p|2160p|hevc|x264|x265|h\.?264|h\.?265|bluray|blu-ray|web-dl|webrip|hdr|hdr10|dolby|atmos|dual|multi|dublaj|altyazi|altyazı|altyazılı|türkçe dublaj|tr dublaj|turkce dublaj|türkçe altyazı|tr|en|eng|tur|sub|dub|extended|uncut|remastered)\s*[\)\]]\s*/gi,
        ' '
      )
      .replace(
        /\s*[-–:|/]?\s*(?:4k|uhd|fhd|1080p|720p|2160p|hevc|x264|x265|bluray|blu-ray|web-dl|webrip|tr\s+dublaj|türkçe\s+dublaj|turkce\s+dublaj|türkçe\s+altyazı|dublaj|altyazı|altyazılı|dual)$/gi,
        ''
      )
      .replace(/\s*[-–:|/]+\s*$/, '')
      .trim();

    if (raw.kind === 'series') {
      working = working
        .replace(/\s*[-–:|]?\s*(?:s\d{1,2}|(?:season|sezon)\s*\d{1,2}|\d{1,2}\.\s*sezon)$/i, '')
        .replace(/\s*[-–:|/]+\s*$/, '')
        .trim();
    }

    const trailingYearMatch = working.match(/\s*[-–:|/]?\s*[\(\[]?\b((?:19|20)\d{2})\b[\)\]]?\s*$/);
    if (trailingYearMatch) {
      if (!extractedYear) extractedYear = trailingYearMatch[1];
      const withoutYear = working
        .slice(0, trailingYearMatch.index)
        .replace(/\s*[-–:|/]+\s*$/, '')
        .trim();
      if (withoutYear.length >= 2) {
        working = withoutYear;
      }
    }

    if (working === prev) break;
  }

  const normalizedTitle = working.replace(/\s+/g, ' ').trim();
  const imdbId =
    raw.imdbId && /^tt\d{5,10}$/i.test(raw.imdbId.trim())
      ? raw.imdbId.trim().toLowerCase()
      : undefined;

  const cacheKey = `${raw.kind}|${normalizedTitle.toLowerCase()}|${extractedYear || ''}|${
    imdbId || ''
  }`;

  return {
    title: normalizedTitle,
    year: extractedYear,
    imdbId,
    cacheKey,
  };
}

function acquireSlot(): Promise<void> {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeRequests += 1;
      resolve();
    });
  });
}

function releaseSlot() {
  activeRequests = Math.max(0, activeRequests - 1);
  const next = waitQueue.shift();
  if (next) next();
}

export function getCachedPosterSync(query: PosterLookupQuery): ResolvedPosterRecord | null {
  const { cacheKey } = preparePosterQuery(query);
  const hit = memoryCache.get(cacheKey);
  return hit && isFresh(hit) ? hit : null;
}

export async function resolvePosterFallback(
  query: PosterLookupQuery
): Promise<ResolvedPosterRecord> {
  const prepared = preparePosterQuery(query);
  if (!prepared.title && !prepared.imdbId) {
    return { found: false, cachedAt: Date.now() };
  }

  const memHit = memoryCache.get(prepared.cacheKey);
  if (memHit && isFresh(memHit)) {
    return memHit;
  }

  const inflight = inflightRequests.get(prepared.cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<ResolvedPosterRecord> => {
    // 1. Check persistent IndexedDB cache first (zero network call on repeat visits)
    const dbHit = await readDbRecord(prepared.cacheKey);
    if (dbHit && isFresh(dbHit)) {
      setMemoryRecord(prepared.cacheKey, dbHit);
      return dbHit;
    }

    // 2. Query server metadata resolver (Cinemeta + TVmaze) with concurrency cap
    await acquireSlot();
    try {
      const params = new URLSearchParams({
        type: query.kind,
        title: prepared.title,
      });
      if (prepared.year) params.set('year', prepared.year);
      if (prepared.imdbId) params.set('imdbId', prepared.imdbId);

      const res = await fetch(resolveApiUrl(`/api/metadata/poster?${params.toString()}`));
      if (!res.ok) {
        return { found: false, cachedAt: Date.now() };
      }

      const data = (await res.json()) as {
        found?: boolean;
        transientError?: boolean;
        poster?: string;
        backdrop?: string;
        source?: 'cinemeta' | 'tvmaze';
        imdbId?: string;
        matchedTitle?: string;
        matchedYear?: string;
      };

      const record: ResolvedPosterRecord = {
        found: Boolean(data.found && data.poster),
        poster: data.poster,
        backdrop: data.backdrop,
        source: data.source,
        imdbId: data.imdbId,
        matchedTitle: data.matchedTitle,
        matchedYear: data.matchedYear,
        cachedAt: Date.now(),
      };

      // Only persist confirmed hits or confirmed not-found misses; transient upstream failures remain retryable
      if (record.found || !data.transientError) {
        setMemoryRecord(prepared.cacheKey, record);
        void writeDbRecord(prepared.cacheKey, record);
      }
      return record;
    } catch {
      return { found: false, cachedAt: Date.now() };
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    inflightRequests.delete(prepared.cacheKey);
  });

  inflightRequests.set(prepared.cacheKey, task);
  return task;
}
