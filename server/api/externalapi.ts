import type { CacheStore } from '@server/lib/cache';
import logger from '@server/logger';
import { proxyRequestInterceptor } from '@server/utils/customProxyAgent';
import { userAgentRequestInterceptor } from '@server/utils/userAgent';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import axios from 'axios';
import rateLimit from 'axios-rate-limit';
import { createHash } from 'node:crypto';

// 5 minute default TTL (in seconds)
const DEFAULT_TTL = 300;

// 10 seconds default rolling buffer (in ms)
const DEFAULT_ROLLING_BUFFER = 10000;

interface PendingGet {
  promise: Promise<unknown>;
  transform?: (data: never) => unknown;
  ttl?: number;
}

// Cache stores are shared across API clients, while pending requests must not
// outlive the store or be shared across different credentials.
const pendingGets = new WeakMap<CacheStore, Map<string, PendingGet>>();
const rollingRefreshes = new WeakMap<CacheStore, Set<string>>();

const canShareRequest = (config?: AxiosRequestConfig): boolean =>
  Object.entries(config ?? {}).every(
    ([key, value]) =>
      key === 'params' ||
      key === 'headers' ||
      (key === 'baseURL' && typeof value === 'string') ||
      value === undefined
  );

export interface ExternalAPIOptions {
  nodeCache?: CacheStore;
  headers?: Record<string, unknown>;
  timeout?: number;
  rateLimit?: {
    maxRPS: number;
    maxRequests: number;
  };
}

class ExternalAPI {
  protected axios: AxiosInstance;
  private baseUrl: string;
  private cache?: CacheStore;

  constructor(
    baseUrl: string,
    params: Record<string, unknown>,
    options: ExternalAPIOptions = {}
  ) {
    this.axios = axios.create({
      baseURL: baseUrl,
      params,
      timeout: options.timeout,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...options.headers,
      },
    });
    this.axios.interceptors.request.use(proxyRequestInterceptor);
    this.axios.interceptors.request.use(userAgentRequestInterceptor);

    if (options.rateLimit) {
      this.axios = rateLimit(this.axios, {
        maxRequests: options.rateLimit.maxRequests,
        maxRPS: options.rateLimit.maxRPS,
      });
    }

    this.baseUrl = baseUrl;
    this.cache = options.nodeCache;
  }

  // transform runs before the cache write.
  protected async get<T>(
    endpoint: string,
    config?: AxiosRequestConfig,
    ttl?: number,
    options?: { cache?: CacheStore; transform?: (data: T) => T }
  ): Promise<T> {
    const cache = options?.cache ?? this.cache;
    const cacheKey = this.serializeCacheKey(
      endpoint,
      { ...config?.params, headers: config?.headers },
      config?.baseURL
    );
    const cachedItem = cache?.get<T>(cacheKey);
    if (cachedItem !== undefined) {
      return cachedItem;
    }

    const fetchAndCache = async () => {
      const response = await this.axios.get<T>(endpoint, config);
      const data = options?.transform
        ? options.transform(response.data)
        : response.data;

      if (cache && ttl !== 0) {
        cache.set(cacheKey, data, ttl ?? DEFAULT_TTL);
      }

      return data;
    };

    // Requests with per-caller cancellation or other transport settings must
    // retain their own lifetime and timeout behavior.
    if (!cache || ttl === 0 || !canShareRequest(config)) {
      return fetchAndCache();
    }

    let pending = pendingGets.get(cache);
    if (!pending) {
      pending = new Map();
      pendingGets.set(cache, pending);
    }
    const pendingKey = `${cacheKey}:${this.axios.defaults.timeout ?? 0}`;
    const existing = pending.get(pendingKey);
    if (existing) {
      if (existing.transform === options?.transform && existing.ttl === ttl) {
        // Cache reads return independent copies; concurrent callers need the
        // same protection from each other's mutations.
        return structuredClone(await existing.promise) as T;
      }
      return fetchAndCache();
    }

    const promise = fetchAndCache();
    pending.set(pendingKey, { promise, transform: options?.transform, ttl });
    try {
      return await promise;
    } finally {
      pending.delete(pendingKey);
    }
  }

  protected async post<T>(
    endpoint: string,
    data?: Record<string, unknown>,
    config?: AxiosRequestConfig,
    ttl?: number
  ): Promise<T> {
    const cacheKey = this.serializeCacheKey(
      endpoint,
      { config: config?.params, ...(data ? { data } : {}) },
      config?.baseURL
    );

    const cachedItem = this.cache?.get<T>(cacheKey);
    if (cachedItem !== undefined) {
      return cachedItem;
    }

    const response = await this.axios.post<T>(endpoint, data, config);

    if (this.cache && ttl !== 0) {
      this.cache.set(cacheKey, response.data, ttl ?? DEFAULT_TTL);
    }

    return response.data;
  }

  protected async getRolling<T>(
    endpoint: string,
    config?: AxiosRequestConfig,
    ttl?: number
  ): Promise<T> {
    const cacheKey = this.serializeCacheKey(
      endpoint,
      { ...config?.params, headers: config?.headers },
      config?.baseURL
    );
    const cachedItem = this.cache?.get<T>(cacheKey);

    if (cachedItem !== undefined) {
      const keyTtl = this.cache?.getTtl(cacheKey) ?? 0;

      // If the item has passed our rolling check, fetch again in background
      if (
        keyTtl - (ttl ?? DEFAULT_TTL) * 1000 <
        Date.now() - DEFAULT_ROLLING_BUFFER
      ) {
        const canShare = this.cache && canShareRequest(config);
        let refreshing: Set<string> | undefined;
        const refreshKey = `${cacheKey}:${this.axios.defaults.timeout ?? 0}:${ttl ?? DEFAULT_TTL}`;
        if (canShare && this.cache) {
          refreshing = rollingRefreshes.get(this.cache);
          if (!refreshing) {
            refreshing = new Set();
            rollingRefreshes.set(this.cache, refreshing);
          }
          if (refreshing.has(refreshKey)) {
            return cachedItem;
          }
          refreshing.add(refreshKey);
        }

        this.axios
          .get<T>(endpoint, config)
          .then((response) => {
            this.cache?.set(cacheKey, response.data, ttl ?? DEFAULT_TTL);
          })
          .catch((e) => {
            logger.warn('Failed to refresh cached response in background', {
              label: 'External API',
              baseUrl: e.config?.baseURL,
              endpoint,
              errorMessage: e.message,
            });
          })
          .finally(() => refreshing?.delete(refreshKey));
      }
      return cachedItem;
    }

    // Reuse the normal cache-miss path so simultaneous callers share one
    // request while callers with individual transport options remain separate.
    return this.get<T>(endpoint, config, ttl);
  }

  protected removeCache(endpoint: string, options?: Record<string, unknown>) {
    const cacheKey = this.serializeCacheKey(endpoint, {
      ...options,
    });
    this.cache?.del(cacheKey);
  }

  protected getCached<T>(
    endpoint: string,
    config?: AxiosRequestConfig
  ): T | undefined {
    return this.cache?.get<T>(
      this.serializeCacheKey(
        endpoint,
        { ...config?.params, headers: config?.headers },
        config?.baseURL
      )
    );
  }

  private serializeCacheKey(
    endpoint: string,
    options?: Record<string, unknown>,
    baseUrl?: string
  ) {
    const scope = createHash('sha256')
      .update(
        JSON.stringify([
          this.axios.defaults.params,
          this.axios.defaults.headers,
          options,
        ])
      )
      .digest('hex');
    return `${baseUrl ?? this.baseUrl}${endpoint}:${scope}`;
  }
}

export default ExternalAPI;
