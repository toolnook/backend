/**
 * Horizon client behind the gateway's `horizon` routes.
 *
 * Caches successful reads for a short time, shares one upstream request
 * between identical concurrent ones, and waits and retries when Horizon
 * rate-limits or is briefly unavailable.
 */

import * as http from 'http';
import * as https from 'https';

/** Stellar network passphrases (from stellar-base). */
export const NETWORK_PASSPHRASES = {
  public: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
} as const;

export type StellarNetwork = keyof typeof NETWORK_PASSPHRASES;

/** Cache entry for a Horizon response. */
interface CacheEntry {
  body: string;
  headers: Record<string, string | string[] | undefined>;
  expiresAt: number;
}

/** Cacheable Horizon endpoints (GET only, idempotent). */
const CACHEABLE_PATHS = [
  '/accounts/',
  '/ledgers/',
  '/transactions/',
  '/operations/',
  '/assets',
  '/accounts',
];

/** Default TTL for cached responses (in ms): about one ledger close. */
const DEFAULT_CACHE_TTL = 5_000;
const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_TIMEOUT = 15_000;
const MAX_RETRY_DELAY = 10_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export interface HorizonResponse {
  body: string;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  /** Whether the answer came from the cache. */
  cached: boolean;
}

export interface HorizonOptions {
  baseUrl: string;
  network?: StellarNetwork;
  passphrase?: string;
  cacheTtl?: number;
  maxEntries?: number;
  maxRetries?: number;
  timeout?: number;
  /** Replaced in tests so retries do not really wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Horizon client with caching and network validation.
 */
export class HorizonClient {
  private readonly baseUrl: string;
  private readonly network: StellarNetwork;
  private readonly passphrase: string;
  private readonly cache: Map<string, CacheEntry> = new Map();
  private readonly inFlight: Map<string, Promise<HorizonResponse>> = new Map();
  private readonly cacheTtl: number;
  private readonly maxEntries: number;
  private readonly maxRetries: number;
  private readonly timeout: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly transport: typeof http | typeof https;
  private readonly agent: http.Agent;

  constructor(opts: HorizonOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.network = opts.network ?? 'public';
    this.passphrase = opts.passphrase ?? NETWORK_PASSPHRASES[this.network];
    this.cacheTtl = opts.cacheTtl ?? DEFAULT_CACHE_TTL;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxRetries = opts.maxRetries ?? 2;
    this.timeout = opts.timeout ?? DEFAULT_TIMEOUT;
    this.sleep = opts.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    // The agent has to match the scheme: an http agent refuses https URLs.
    const secure = new URL(this.baseUrl).protocol === 'https:';
    this.transport = secure ? https : http;
    this.agent = new this.transport.Agent({ keepAlive: true, maxSockets: 20 });

    // Validate passphrase matches network
    if (this.passphrase !== NETWORK_PASSPHRASES[this.network]) {
      throw new Error(
        `Network passphrase mismatch: expected "${NETWORK_PASSPHRASES[this.network]}" for ${this.network}`
      );
    }
  }

  /** Get the configured network. */
  getNetwork(): StellarNetwork { return this.network; }

  /** Get the configured passphrase. */
  getPassphrase(): string { return this.passphrase; }

  /** Get the Horizon base URL. */
  getBaseUrl(): string { return this.baseUrl; }

  /**
   * Fetch a path from Horizon, from the cache when it holds a fresh answer.
   */
  async fetch(path: string): Promise<HorizonResponse> {
    const url = this.resolve(path);
    const key = url.pathname + url.search;
    const cacheable = this.isCacheable(url.pathname);
    if (!cacheable) return this.fetchWithRetry(url);

    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return { body: cached.body, statusCode: 200, headers: cached.headers, cached: true };
    }

    const waiting = this.inFlight.get(key);
    if (waiting) return waiting;

    const request = this.fetchWithRetry(url)
      .then((response) => {
        if (response.statusCode === 200) this.store(key, response);
        return response;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  /** Build the URL and make sure the path cannot point at another host. */
  private resolve(path: string): URL {
    const url = new URL(this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    if (url.origin !== new URL(this.baseUrl).origin) {
      throw new Error('Path leaves the Horizon host');
    }
    return url;
  }

  private async fetchWithRetry(url: URL): Promise<HorizonResponse> {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= this.maxRetries;
      try {
        const response = await this.request(url);
        if (last || !RETRY_STATUSES.has(response.statusCode)) return response;
        const seconds = Number(response.headers['retry-after']);
        const delay = seconds > 0 ? seconds * 1000 : 500 * 2 ** attempt;
        await this.sleep(Math.min(delay, MAX_RETRY_DELAY));
      } catch (error) {
        if (last) throw error;
        await this.sleep(500 * 2 ** attempt);
      }
    }
  }

  private request(url: URL): Promise<HorizonResponse> {
    return new Promise((resolve, reject) => {
      const req = this.transport.request(
        url,
        { method: 'GET', agent: this.agent, headers: { accept: 'application/hal+json' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () =>
            resolve({
              // Joined before decoding: a character can span two chunks.
              body: Buffer.concat(chunks).toString('utf-8'),
              statusCode: res.statusCode ?? 502,
              headers: res.headers,
              cached: false,
            }),
          );
        },
      );
      req.setTimeout(this.timeout, () => req.destroy(new Error('Horizon timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  private store(key: string, response: HorizonResponse): void {
    // A Map keeps insertion order, so the first key is the oldest entry.
    this.cache.delete(key);
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, {
      body: response.body,
      headers: response.headers,
      expiresAt: Date.now() + this.cacheTtl,
    });
  }

  /** Close idle connections. */
  close(): void {
    this.agent.destroy();
  }

  /**
   * Fetch account details from Horizon.
   * @param accountId - The Stellar account ID (G...).
   */
  async getAccount(accountId: string): Promise<Record<string, unknown> | null> {
    const result = await this.fetch(`/accounts/${accountId}`);
    if (result.statusCode === 404) return null;
    if (result.statusCode !== 200) throw new Error(`Horizon error ${result.statusCode}`);
    return JSON.parse(result.body);
  }

  /**
   * Fetch the latest ledger from Horizon.
   */
  async getLatestLedger(): Promise<Record<string, unknown>> {
    const result = await this.fetch('/ledgers?limit=1&order=desc');
    if (result.statusCode !== 200) throw new Error(`Horizon error ${result.statusCode}`);
    const data = JSON.parse(result.body);
    return data._embedded?.records?.[0] ?? {};
  }

  /**
   * Fetch payments for an account from Horizon.
   * @param accountId - The Stellar account ID.
   * @param cursor - Pagination cursor.
   */
  async getPayments(accountId: string, cursor?: string): Promise<{ payments: unknown[]; nextCursor: string | null }> {
    let path = `/accounts/${accountId}/payments?limit=100&order=asc`;
    if (cursor) path += `&cursor=${cursor}`;
    const result = await this.fetch(path);
    if (result.statusCode !== 200) throw new Error(`Horizon error ${result.statusCode}`);
    const data = JSON.parse(result.body);
    const records = data._embedded?.records ?? [];
    const nextLink = data._links?.next?.href;
    const nextCursor = nextLink ? new URL(nextLink).searchParams.get('cursor') : null;
    return { payments: records, nextCursor };
  }

  /**
   * Check if a path should be cached.
   * Only cache GET requests to idempotent endpoints.
   */
  private isCacheable(path: string): boolean {
    return CACHEABLE_PATHS.some((prefix) => path.startsWith(prefix));
  }

  /** Clear the response cache. */
  clearCache(): void { this.cache.clear(); }

  /** Get the number of cached entries. */
  cacheSize(): number { return this.cache.size; }

  /** Prune expired cache entries. */
  pruneCache(): number {
    const now = Date.now();
    let removed = 0;
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) {
        this.cache.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/**
 * Validate that a string is a valid Stellar account ID (starts with G, 56 chars).
 */
export function isValidAccountId(id: string): boolean {
  return /^G[A-Z2-7]{55}$/.test(id);
}

/**
 * Validate that a string is a valid Stellar transaction hash (64 hex chars).
 */
export function isValidTransactionHash(hash: string): boolean {
  return /^[a-f0-9]{64}$/i.test(hash);
}

/**
 * Format an amount in stroops (1 XLM = 10,000,000 stroops) to XLM.
 */
export function stroopsToXlm(stroops: string | number): string {
  // BigInt, because amounts above 2^53 stroops do not fit in a number.
  const value = BigInt(stroops);
  const digits = (value < 0n ? -value : value).toString().padStart(8, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -7)}.${digits.slice(-7)}`;
}

/**
 * Format XLM amount for display.
 */
export function formatXlm(amount: string | number): string {
  const value = typeof amount === 'string' ? parseFloat(amount) : amount;
  return `${value.toFixed(7)} XLM`;
}
