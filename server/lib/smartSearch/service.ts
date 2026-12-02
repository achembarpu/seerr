import plexWatchHistory from '@server/lib/plexWatchHistory';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { appDataPath } from '@server/utils/appDataVolume';
import { LRUCache } from 'lru-cache';
import { performance } from 'node:perf_hooks';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';
import {
  readCatalogRecommendations,
  readCatalogRecommendationsForTitles,
  refreshCatalogRecommendations,
} from './catalogRecommendations';
import { DiscoverySearch, isDiscoveryQuery } from './discoverySearch';
import { EmbeddingEngine } from './engine';
import { HistoryReconciliation } from './historyReconciliation';
import { reconcileLibrary } from './libraryReconciliation';
import {
  catalogRelevance,
  createRecommendationRanker,
  extendedRecommendationNeighbors,
  ratingEvidence,
  recommendationKey,
  recommendationLimit,
  recommendationPreviewLimit,
  recommendationSeedLookback,
  selectRecommendationSeeds,
  standardRecommendationNeighbors,
  type RecommendationMode,
  type RecommendationPool,
  type RecommendationSeed,
} from './recommendations';
import { shortFilmWeight, shortFilmsForSearch } from './shortFilms';
import {
  SmartStore,
  documentHash,
  documentText,
  embeddingTextHash,
  foldText,
  plotSearchWords,
  type SmartMatch,
} from './store';
import { TmdbMetadataSource } from './tmdb';
import {
  smartMediaTypes,
  type MetadataSource,
  type RelatedDocument,
  type SmartDocument,
  type SmartFilters,
  type SmartMediaType,
} from './types';
import { quantize } from './vectors';

type Cursor = {
  year: number;
  mediaType: SmartMediaType;
  month: number;
  day?: number;
  page: number;
};
type CatalogPage = Awaited<ReturnType<MetadataSource['fetchPage']>>;
type RelatedContent = {
  lexical: SmartMatch[];
  keywords: SmartMatch[];
  complete: boolean;
};
type ChangesCursor = {
  date: string;
  through?: string;
  mediaType: SmartMediaType;
  page: number;
};
const firstYear = 1870;
const interval = 24 * 60 * 60 * 1000;
const retryInterval = 60 * 60 * 1000;
const changeWindowDays = 3;
const maxChangePages = 500;
const changeFetchConcurrency = 4;
const changeFetchInterval = 250;
const rerankCacheLimit = 1024;
const rerankCacheTtl = 5 * 60 * 1000;
const denseCacheLimit = 8;
const denseCacheTtl = 30 * 1000;
const searchShortlistSize = 30;
const similarPreviewNeighbors = 80;
const relatedFallbackTimeout = 850;
const partialContentTtl = 30_000;
const defaultRerankLimit = 40;
const maxRerankLimit = 80;

const shiftDay = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * interval)
    .toISOString()
    .slice(0, 10);
const searchFallbackTimeout = 550;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

const rerankLimit = (maximum: number) =>
  Math.max(
    1,
    Math.min(
      maximum,
      Number(getSettings().main.smartSearchRerankCandidates) ||
        defaultRerankLimit
    )
  );

const matchKey = ({ document }: SmartMatch) =>
  `${document.mediaType}:${document.source}:${document.sourceId}`;

export function localSearchEvidence(
  query: string,
  lexical: SmartMatch[],
  keywords: SmartMatch[]
): Set<string> {
  const terms = [...new Set(plotSearchWords(query).map(foldText))];
  const evidence = new Set<string>();
  if (terms.length < 5 || !lexical.length) return evidence;
  const keywordHead = new Set(keywords.slice(0, 5).map(matchKey));
  lexical.slice(0, 15).forEach((item, position) => {
    const key = matchKey(item);
    if (position >= 5 && !keywordHead.has(key)) return;
    const synopsis = new Set(
      foldText(item.document.overview).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
    );
    if (
      terms.filter((term) => synopsis.has(term)).length >=
      Math.max(3, Math.ceil(terms.length * 0.4))
    )
      evidence.add(key);
  });
  return evidence;
}

export function hasStrongLocalResults(
  dense: SmartMatch[],
  evidence: ReadonlySet<string>
): boolean {
  if (dense.length < 10 || !evidence.size) return false;
  const strongestOutsideHead = Math.max(
    ...dense.slice(4, 10).map(({ score }) => score)
  );
  return dense
    .slice(0, 3)
    .some(
      (item) =>
        dense[0].score - item.score <= 0.03 &&
        item.score - strongestOutsideHead >= 0.045 &&
        evidence.has(matchKey(item))
    );
}

/** Keep offline upstream discovery from blocking the local index indefinitely. */
async function withDeadline<T>(
  operation: Promise<T>,
  timeout = 2500
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Search source timed out')),
          timeout
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const matchesFilters = (doc: SmartDocument, f: SmartFilters): boolean =>
  (!f.mediaType || doc.mediaType === f.mediaType) &&
  (!f.language || doc.originalLanguage === f.language) &&
  (f.yearFrom === undefined || (doc.year !== null && doc.year >= f.yearFrom)) &&
  (f.yearTo === undefined || (doc.year !== null && doc.year <= f.yearTo)) &&
  (f.genre === undefined || doc.genreIds.includes(f.genre)) &&
  (f.minRating === undefined || doc.voteAverage >= f.minRating) &&
  (f.minVotes === undefined || doc.voteCount >= f.minVotes);

/** Fuse independent ranked candidate lists without comparing incompatible score scales. */
export function fuseSmartCandidates(
  lists: SmartMatch[][],
  limit = 100
): SmartMatch[] {
  const entries = new Map<
    string,
    { item: SmartMatch; rank: number; order: number }
  >();
  let order = 0;
  for (const list of lists)
    list.forEach((item, index) => {
      const key = matchKey(item);
      const existing = entries.get(key);
      if (existing) {
        existing.rank += 1 / (40 + index + 1);
        for (const method of item.methods ?? [])
          if (!existing.item.methods?.includes(method))
            existing.item.methods?.push(method);
      } else
        entries.set(key, {
          item: { ...item, methods: [...(item.methods ?? [])] },
          rank: 1 / (40 + index + 1),
          order: order++,
        });
    });
  return [...entries.values()]
    .sort((a, b) => b.rank - a.rank || a.order - b.order)
    .slice(0, limit)
    .map(({ item, rank }) => ({ ...item, score: rank }));
}

/** Give each retrieval signal room in the expensive rerank pass. */
export function searchRerankShortlist(
  candidates: SmartMatch[],
  dense: SmartMatch[],
  words: number,
  budget: number
) {
  // Short queries leave more ambiguity. Keep the configured candidate budget
  // for those queries and for deliberately small budgets.
  if (
    words <= 4 ||
    budget < defaultRerankLimit ||
    candidates.length < defaultRerankLimit
  )
    return { candidates, limit: budget };

  const firstPage = candidates.slice(0, searchShortlistSize);
  const topDense = new Set(dense.slice(0, 12).map(matchKey));
  const kept = new Set(firstPage.slice(0, 15));
  for (const method of ['lexical', 'tmdb-keyword'] as const) {
    for (const match of firstPage
      .filter((item) => item.methods?.includes(method))
      .slice(0, 3))
      kept.add(match);
  }
  for (const item of firstPage) {
    if (topDense.has(matchKey(item)) || (item.methods?.length ?? 0) > 1)
      kept.add(item);
  }
  for (const item of firstPage) {
    if (kept.size >= 20) break;
    kept.add(item);
  }
  const selected = firstPage.filter((item) => kept.has(item));
  const deeper = candidates.slice(searchShortlistSize, budget);
  return {
    candidates: [
      ...selected,
      // Keep audience-backed candidates that can rescue overlooked titles.
      ...deeper,
      ...firstPage.filter((item) => !kept.has(item)),
      ...candidates.slice(budget),
    ],
    limit: selected.length + deeper.length,
  };
}

const relevanceStrength = (score: number) =>
  Math.min(1, Math.max(0, (score - 0.3) / 0.7));

export class SmartSearchService {
  constructor(
    private readonly enabled: () => boolean = () =>
      !!getSettings().main.smartSearch,
    private readonly engine: Pick<
      EmbeddingEngine,
      'phase' | 'downloadBytes' | 'downloadTotal' | 'start' | 'stop' | 'embed'
    > &
      Partial<
        Pick<
          EmbeddingEngine,
          'devices' | 'activeDevice' | 'deviceWarning' | 'externalAvailable'
        >
      > = new EmbeddingEngine(
      () => getSettings().main.smartSearchDevice || 'auto'
    ),
    private readonly source: MetadataSource = new TmdbMetadataSource(),
    private readonly createStore: () => SmartStore = () =>
      new SmartStore(path.join(appDataPath(), 'smart-search.sqlite3'))
  ) {}
  private readonly reranker = new EmbeddingEngine(
    () => getSettings().main.smartSearchDevice || 'auto',
    'reranking'
  );
  private rerankerError?: string;
  private rerankerRetryAt = 0;
  private rerankerBusy = false;
  private rerankerDone?: Promise<void>;
  private rerankCacheGeneration = 0;
  private readonly rerankScoreCache = new Map<
    string,
    { score: number; expiresAt: number }
  >();
  private retrievalWarning?: string;
  private denseBusy = false;
  private denseWaiters = 0;
  private denseDone?: Promise<void>;
  private denseCacheGeneration = 0;
  private readonly denseCache = new Map<
    string,
    { version: string; expiresAt: number; matches: SmartMatch[] }
  >();
  private rerankerIdle?: NodeJS.Timeout;
  private readonly discovery = new DiscoverySearch(
    () => getSettings().main.smartSearchDevice
  );
  private closing = false;
  private store?: SmartStore;
  private opening?: Promise<SmartStore>;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private keywordTimer?: NodeJS.Timeout;
  private keywordController?: AbortController;
  private keywordWork?: Promise<void>;
  private catalogTimer?: NodeJS.Timeout;
  private catalogController?: AbortController;
  private catalogWork?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private runtimeController = new AbortController();
  private cursor?: Cursor;
  private popularCursor?: {
    type: SmartMediaType;
    page: number;
    totalPages: number;
  };
  private readonly seedCache = new Map<
    string,
    { document: SmartDocument; vector: Buffer }
  >();
  private readonly relatedEmbeddings = new LRUCache<string, Buffer>({
    max: 256,
    ttl: 30 * 60 * 1000,
  });
  private readonly relatedContent = new LRUCache<
    string,
    Promise<RelatedContent>
  >({ max: 64, ttl: 15 * 60 * 1000 });
  // These short-lived plans extend only as a shelf or page requests results.
  private readonly recommendationLists = new LRUCache<
    string,
    Promise<{
      take: (limit: number) => SmartMatch[];
      complete: boolean;
      contentComplete?: boolean;
    }>
  >({ max: 16, ttl: 90_000 });
  private readonly catalogCandidates = new LRUCache<
    string,
    Promise<SmartDocument[][]>
  >({ max: 16, ttl: 90_000 });
  private readonly similarLists = new LRUCache<
    string,
    Promise<{
      take: (limit: number, preview: boolean) => Promise<SmartMatch[]>;
      complete: boolean;
      contentComplete?: boolean;
    }>
  >({ max: 16, ttl: 90_000 });
  private count = 0;
  private nextCountAt = 0;
  private error?: string;
  private nextRefreshAt?: string;
  private inFlight?: Promise<void>;
  private readonly historyReconciliation = new HistoryReconciliation(
    plexWatchHistory
  );
  private historyRefreshRequested = false;
  private readonly unsubscribeHistoryEnabled =
    plexWatchHistory.onIndexingEnabled(() => {
      if (
        this.closing ||
        !this.enabled() ||
        getSettings().main.smartSearchRefreshInterval === 'manual'
      )
        return;
      if (this.controller) {
        this.historyRefreshRequested = true;
        return;
      }
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.nextRefreshAt = undefined;
      this.start();
    });

  status() {
    return {
      enabled: this.enabled(),
      phase: this.engine.phase,
      indexing: !!this.controller,
      count: this.count,
      cursor: this.cursor,
      popularCursor: this.popularCursor,
      error: this.error,
      nextRefreshAt: this.nextRefreshAt,
      downloadBytes: this.engine.downloadBytes,
      downloadTotal: this.engine.downloadTotal,
      devices: this.engine.devices ?? [],
      externalAvailable: this.engine.externalAvailable ?? false,
      activeDevice: this.engine.activeDevice,
      vectorBackend: this.store?.vectorBackend,
      deviceWarning: this.engine.deviceWarning,
      lexical: this.lexicalStatus(),
      retrievalWarning: this.retrievalWarning,
      discovery: this.discovery.status(),
      reranker: {
        enabled: this.rerankerEnabled(),
        phase: this.reranker.phase,
        downloadBytes: this.reranker.downloadBytes,
        downloadTotal: this.reranker.downloadTotal,
        activeDevice: this.reranker.activeDevice,
        error: this.rerankerError,
      },
    };
  }

  private lexicalStatus() {
    const status = this.store?.lexicalStatus();
    if (!status) return { indexed: 0, total: this.count, indexing: false };
    return {
      ...status,
      total: this.count,
      indexed: status.complete
        ? this.count
        : Math.min(this.count, status.indexed),
    };
  }

  private rerankerEnabled(): boolean {
    return this.enabled() && !!getSettings().main.smartSearchRerank;
  }

  private async prepareReranker(): Promise<void> {
    if (!this.rerankerEnabled()) return;
    if (this.reranker.phase !== 'ready') this.clearRerankScores();
    if (this.rerankerIdle) clearTimeout(this.rerankerIdle);
    this.rerankerIdle = undefined;
    if (this.runtimeController.signal.aborted)
      this.runtimeController = new AbortController();
    try {
      await this.reranker.start(this.runtimeController.signal);
      this.rerankerError = undefined;
    } catch (error) {
      this.rerankerError =
        error instanceof Error ? error.message : String(error);
      this.rerankerRetryAt = Date.now() + 60000;
      throw error;
    }
  }

  private releaseReranker(): void {
    if (this.rerankerIdle) clearTimeout(this.rerankerIdle);
    this.rerankerIdle = setTimeout(
      () => {
        this.reranker.stop();
        this.clearRerankScores();
        this.rerankerIdle = undefined;
      },
      15 * 60 * 1000
    );
    this.rerankerIdle.unref();
  }

  private warmReranker(): void {
    if (
      !this.rerankerEnabled() ||
      this.reranker.phase !== 'idle' ||
      Date.now() < this.rerankerRetryAt
    )
      return;
    void this.prepareReranker()
      .then(() => this.releaseReranker())
      .catch(() => undefined);
  }

  private clearRerankScores(): void {
    this.rerankCacheGeneration++;
    this.rerankScoreCache.clear();
  }

  private clearDenseCache(): void {
    this.denseCacheGeneration++;
    this.denseCache.clear();
  }

  private cachedRerankScore(key: string, now: number): number | undefined {
    const value = this.rerankScoreCache.get(key);
    if (!value) return undefined;
    this.rerankScoreCache.delete(key);
    if (value.expiresAt <= now) return undefined;
    this.rerankScoreCache.set(key, value);
    return value.score;
  }

  private rememberRerankScore(key: string, score: number, now: number): void {
    this.rerankScoreCache.delete(key);
    this.rerankScoreCache.set(key, { score, expiresAt: now + rerankCacheTtl });
    while (this.rerankScoreCache.size > rerankCacheLimit)
      this.rerankScoreCache.delete(this.rerankScoreCache.keys().next().value!);
  }

  private async rerank(
    query: string,
    candidates: SmartMatch[],
    maxCandidates = maxRerankLimit,
    timeout = 6000,
    mode: 'search' | 'similar' = 'search',
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    signal?.throwIfAborted();
    if (!this.rerankerEnabled() || !candidates.length) return candidates;
    if (this.reranker.phase !== 'ready') {
      this.clearRerankScores();
      this.warmReranker();
      return candidates;
    }
    const limit = rerankLimit(maxCandidates);
    const prefix = candidates.slice(0, limit);
    const docs = prefix.map(({ document }) =>
      mode === 'similar'
        ? documentText(document)
        : `Title: ${document.title}. Description: ${document.overview}`.slice(
            0,
            700
          )
    );
    const modelQuery = query.slice(0, 600);
    const keys = docs.map((doc) => JSON.stringify([modelQuery, doc]));
    const generation = this.rerankCacheGeneration;
    const readScores = () => {
      const now = performance.now();
      return keys.map((key) => this.cachedRerankScore(key, now));
    };
    let values = readScores();
    if (
      values.some((score) => score === undefined) &&
      this.rerankerBusy &&
      this.rerankerDone
    ) {
      await Promise.race([
        this.rerankerDone,
        delay(750, undefined, { signal }),
      ]);
      if (this.rerankerBusy || generation !== this.rerankCacheGeneration)
        return candidates;
      values = readScores();
    }
    if (!this.rerankerEnabled() || this.reranker.phase !== 'ready')
      return candidates;
    const missing = new Map<string, string>();
    values.forEach((score, index) => {
      if (score === undefined) missing.set(keys[index], docs[index]);
    });
    let finish: () => void = () => undefined;
    if (missing.size) {
      this.rerankerBusy = true;
      this.rerankerDone = new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    try {
      if (missing.size) {
        const missingKeys = [...missing.keys()];
        const newScores = await this.reranker.rerank(
          modelQuery,
          [...missing.values()],
          timeout,
          signal
        );
        if (
          newScores.length !== missingKeys.length ||
          newScores.some((score) => !Number.isFinite(score))
        )
          throw new Error('Invalid reranker response');
        if (
          generation !== this.rerankCacheGeneration ||
          !this.rerankerEnabled() ||
          this.reranker.phase !== 'ready'
        )
          return candidates;
        const now = performance.now();
        missingKeys.forEach((key, index) =>
          this.rememberRerankScore(key, newScores[index], now)
        );
        const computed = new Map(
          missingKeys.map((key, index) => [key, newScores[index]])
        );
        // Keep scores that were valid when the request started. A cached
        // entry can expire while inference for the other documents runs.
        values = values.map(
          (score, index) => score ?? computed.get(keys[index])
        );
        this.rerankerError = undefined;
        this.rerankerRetryAt = 0;
      }
      const scores = values.map((score) => {
        if (score === undefined) throw new Error('Incomplete reranker scores');
        return score;
      });
      const baseline = prefix.map(
        (item, index): SmartMatch => ({
          ...item,
          reranked: true,
          relevanceScore: scores[index],
        })
      );
      const ranked = baseline
        .map((item, i) => ({ ...item, score: scores[i] }))
        .sort((a, b) => b.score - a.score);
      // The model can demote good cross-language matches. Combine rankings
      // without comparing uncalibrated scores, retaining a retrieval bias.
      const lists =
        mode === 'similar'
          ? [baseline, ranked, ranked]
          : [baseline, baseline, ranked];
      return fuseSmartCandidates(lists, limit).concat(candidates.slice(limit));
    } catch (error) {
      signal?.throwIfAborted();
      this.clearRerankScores();
      this.rerankerError =
        error instanceof Error ? error.message : String(error);
      logger.warn('Smart reranking unavailable; using hybrid order', {
        label: 'Smart Search',
        errorMessage: this.rerankerError,
      });
      return candidates;
    } finally {
      if (missing.size) {
        this.rerankerBusy = false;
        finish();
        this.rerankerDone = undefined;
      }
      this.releaseReranker();
    }
  }

  start(): void {
    if (this.closing) return;
    if (!this.enabled()) {
      this.discovery.stop();
      this.clearRerankScores();
      this.clearDenseCache();
      this.relatedEmbeddings.clear();
      this.recommendationLists.clear();
      this.catalogCandidates.clear();
      this.similarLists.clear();
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.nextRefreshAt = undefined;
      this.controller?.abort();
      this.stopKeywordEnrichment();
      this.stopCatalogRefresh();
      this.store?.pauseLexical();
      this.runtimeController.abort();
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
      this.engine.stop();
      this.reranker.stop();
      if (this.rerankerIdle) clearTimeout(this.rerankerIdle);
      return;
    }
    this.store?.resumeLexical();
    this.prepareSearchKeywords();
    if (this.rerankerEnabled())
      void this.prepareReranker()
        .then(() => this.releaseReranker())
        .catch(() => undefined);
    if (getSettings().main.smartSearchRefreshInterval === 'manual') {
      this.stopKeywordEnrichment();
      this.stopCatalogRefresh();
      void this.open().catch((error) => {
        this.error = String(error);
      });
      return;
    }
    // Cold browsing takes priority over optional catalog/keyword maintenance.
    this.scheduleKeywordEnrichment(30_000);
    this.scheduleCatalogRefresh(60_000);
    if (!this.controller && !this.timer) {
      this.inFlight = this.refresh().catch((error) => {
        logger.error('Smart search failed', {
          label: 'Smart Search',
          errorMessage: String(error),
        });
      });
    }
  }

  reconfigure(): void {
    this.discovery.stop();
    this.recommendationLists.clear();
    this.catalogCandidates.clear();
    this.similarLists.clear();
    this.clearRerankScores();
    this.clearDenseCache();
    this.relatedEmbeddings.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextRefreshAt = undefined;
    this.controller?.abort();
    this.runtimeController.abort();
    this.stopCatalogRefresh();
    this.engine.stop();
    this.reranker.stop();
    if (this.rerankerIdle) clearTimeout(this.rerankerIdle);
    if (!this.controller) this.start();
  }

  refreshNow(rescan = false): boolean {
    if (!this.enabled() || this.controller) return false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextRefreshAt = undefined;
    this.inFlight = this.refresh(rescan, true);
    this.enrichKeywords();
    this.refreshCatalog();
    return true;
  }

  private scheduleCatalogRefresh(wait: number) {
    if (
      !this.enabled() ||
      this.closing ||
      !this.source.fetchRecommendations ||
      this.catalogTimer ||
      this.catalogWork ||
      getSettings().main.smartSearchRefreshInterval === 'manual'
    )
      return;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = undefined;
      this.refreshCatalog();
    }, wait);
    this.catalogTimer.unref();
  }

  private stopCatalogRefresh() {
    if (this.catalogTimer) clearTimeout(this.catalogTimer);
    this.catalogTimer = undefined;
    this.catalogController?.abort();
  }

  private refreshCatalog() {
    if (
      !this.enabled() ||
      this.closing ||
      !this.source.fetchRecommendations ||
      this.catalogWork
    )
      return;
    this.stopCatalogRefresh();
    const controller = new AbortController();
    this.catalogController = controller;
    this.catalogWork = this.open()
      .then((store) =>
        refreshCatalogRecommendations(store, this.source, controller.signal)
      )
      .catch(() => {
        if (!controller.signal.aborted)
          logger.warn('Could not refresh catalog recommendations', {
            label: 'Smart Search',
          });
      })
      .finally(() => {
        this.catalogController = undefined;
        this.catalogWork = undefined;
        this.scheduleCatalogRefresh(30 * 60 * 1000);
      });
  }

  private scheduleKeywordEnrichment(wait: number): void {
    if (
      this.closing ||
      !this.enabled() ||
      !this.source.fetchKeywords ||
      this.keywordWork ||
      this.keywordTimer ||
      getSettings().main.smartSearchRefreshInterval === 'manual'
    )
      return;
    this.keywordTimer = setTimeout(() => {
      this.keywordTimer = undefined;
      this.enrichKeywords();
    }, wait);
    this.keywordTimer.unref();
  }

  private prepareSearchKeywords(): void {
    const settings = getSettings().main;
    if (settings.smartSearchLiveKeywords !== false)
      this.source.prepareSearchKeywords?.(
        settings.smartSearchRefreshInterval !== 'manual'
      );
  }

  private stopKeywordEnrichment(): void {
    if (this.keywordTimer) clearTimeout(this.keywordTimer);
    this.keywordTimer = undefined;
    this.keywordController?.abort();
  }

  private enrichKeywords(): void {
    const fetchKeywords = this.source.fetchKeywords?.bind(this.source);
    if (!fetchKeywords || this.keywordWork || this.closing || !this.enabled())
      return;
    if (this.keywordTimer) clearTimeout(this.keywordTimer);
    this.keywordTimer = undefined;
    const controller = new AbortController();
    this.keywordController = controller;
    const { signal } = controller;
    const batchSize = 32;
    let retryAfter = retryInterval;
    this.keywordWork = (async () => {
      const store = await this.open();
      const entries = await store.nextKeywordEnrichment(
        this.source.id,
        batchSize
      );
      let stored = 0;
      for (let offset = 0; offset < entries.length; offset += 4) {
        signal.throwIfAborted();
        const results = await Promise.allSettled(
          entries
            .slice(offset, offset + 4)
            .map(async ({ mediaType, sourceId }) => {
              const keywords = await fetchKeywords(mediaType, sourceId, signal);
              signal.throwIfAborted();
              if (keywords === undefined) return;
              await store.setKeywords(
                this.source.id,
                mediaType,
                sourceId,
                keywords
              );
              stored++;
            })
        );
        if (results.every((result) => result.status === 'rejected')) break;
      }
      if (stored) this.relatedContent.clear();
      if (entries.length === batchSize && stored > 0) retryAfter = 15000;
    })()
      .catch((error) => {
        if (!signal.aborted)
          logger.warn('Local plot keyword enrichment failed', {
            label: 'Smart Search',
            errorMessage: String(error),
          });
      })
      .finally(() => {
        this.keywordWork = undefined;
        this.keywordController = undefined;
        this.scheduleKeywordEnrichment(retryAfter);
      });
  }

  private schedule(delay: number): void {
    this.nextRefreshAt = new Date(Date.now() + delay).toISOString();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.nextRefreshAt = undefined;
      this.start();
    }, delay);
    this.timer.unref();
  }

  private async startEngine(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.runtimeController.signal.aborted)
      this.runtimeController = new AbortController();
    await this.engine.start(
      this.controller?.signal ?? this.runtimeController.signal
    );
  }

  private unloadWhenIdle(): void {
    if (this.controller || !this.enabled()) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = undefined;
        this.engine.stop();
      },
      15 * 60 * 1000
    );
    this.idleTimer.unref();
  }

  private async open(): Promise<SmartStore> {
    if (this.store) return this.store;
    if (this.opening) return this.opening;
    const store = this.createStore();
    this.opening = (async () => {
      try {
        this.count = await store.initialize();
        const saved = await store.getState('cursor');
        this.cursor = saved ? (JSON.parse(saved) as Cursor) : undefined;
        const popular = await store.getState('popularBootstrapCursor');
        this.popularCursor =
          popular && popular !== 'complete'
            ? { ...JSON.parse(popular), totalPages: 25 }
            : undefined;
        this.store = store;
        if (!this.enabled()) store.pauseLexical();
        return store;
      } catch (error) {
        await store.close().catch(() => undefined);
        throw error;
      }
    })();
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  private async indexDocuments(
    store: SmartStore,
    mediaType: SmartMediaType,
    documents: SmartDocument[],
    signal: AbortSignal
  ): Promise<void> {
    if (!documents.length) return;
    const previous = await store.existing(
      this.source.id,
      mediaType,
      documents.map((doc) => doc.sourceId)
    );
    const prepared = documents.map((document) => {
      const text = documentText(document);
      return { document, text, hash: embeddingTextHash(text) };
    });
    const changed = prepared.filter(
      ({ document, hash }) => previous.get(document.sourceId)?.hash !== hash
    );
    if (changed.length && this.engine.phase !== 'ready')
      await this.startEngine();
    const fresh = new Map<string, Buffer>();
    const batchSize = this.engine.activeDevice?.startsWith('MTL') ? 16 : 8;
    for (let offset = 0; offset < changed.length; offset += batchSize) {
      signal.throwIfAborted();
      const part = changed.slice(offset, offset + batchSize);
      const embeddings = await this.engine.embed(
        part.map(({ text }) => text),
        signal
      );
      signal.throwIfAborted();
      for (let i = 0; i < part.length; i++)
        fresh.set(part[i].document.sourceId, quantize(embeddings[i]));
    }
    signal.throwIfAborted();
    await store.upsertBatch(
      prepared.map(({ document, hash }) => ({
        document,
        hash,
        vector:
          fresh.get(document.sourceId) ??
          previous.get(document.sourceId)!.vector,
      }))
    );
  }

  private async updateCount(store: SmartStore, force = false): Promise<void> {
    if (!force && performance.now() < this.nextCountAt) return;
    this.count = await store.count();
    this.nextCountAt = performance.now() + 1000;
  }

  private async updateChanges(
    store: SmartStore,
    since: string,
    signal: AbortSignal,
    duringBackfill = false
  ): Promise<void> {
    if (!this.source.fetchChanges)
      throw new Error('Source does not support incremental updates');
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = shiftDay(today, -1);
    // Reconcile settled days a page at a time while the historical scan runs.
    const deadline = duringBackfill ? yesterday : today;
    if (since > deadline) return;
    const firstPage = (date: string): ChangesCursor => {
      const cursor: ChangesCursor = { date, mediaType: 'movie', page: 1 };
      if (duringBackfill || date >= yesterday) return cursor;
      const end = shiftDay(date, changeWindowDays - 1);
      return { ...cursor, through: end < yesterday ? end : yesterday };
    };
    const saved = await store.getState('changesCursor');
    let cursor: ChangesCursor = saved ? JSON.parse(saved) : firstPage(since);
    // Today is still changing. Resume it from page one because a page number
    // can point to different titles after new changes arrive.
    if (cursor.date === today) cursor = firstPage(today);
    signal.throwIfAborted();
    // Older checkpoints without a range still describe one calendar day.
    await store.setState('changesCursor', JSON.stringify(cursor));
    while (cursor.date <= deadline) {
      signal.throwIfAborted();
      const end = cursor.through ?? cursor.date;
      const openDay = cursor.date === today;
      const batch = await this.source.fetchChanges(
        cursor.mediaType,
        cursor.date,
        end,
        cursor.page,
        signal
      );
      if (batch.totalPages > maxChangePages) {
        if (end > cursor.date) {
          const days = (Date.parse(end) - Date.parse(cursor.date)) / interval;
          cursor = {
            ...cursor,
            through: shiftDay(cursor.date, Math.floor(days / 2)),
            page: 1,
          };
          await store.setState('changesCursor', JSON.stringify(cursor));
          continue;
        }
        throw new Error(
          `Too many changes for ${cursor.date}; use Rescan catalog to reconcile the index.`
        );
      }
      const documents: SmartDocument[] = [];
      const removed: string[] = [];
      const ids = [...new Set(batch.ids)];
      for (
        let offset = 0;
        offset < ids.length;
        offset += changeFetchConcurrency
      ) {
        signal.throwIfAborted();
        const wave = ids.slice(offset, offset + changeFetchConcurrency);
        // Allow requests in a wave to overlap without turning a catch-up scan
        // into a burst of detail calls. Wait for the wave before retrying.
        const started = performance.now();
        const results = await Promise.allSettled(
          wave.map((id) => this.source.fetchOne(cursor.mediaType, id, signal))
        );
        signal.throwIfAborted();
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') {
            const error = result.reason;
            if (error?.response?.status !== 404) throw error;
            removed.push(wave[index]);
          } else if (result.value) documents.push(result.value);
          else removed.push(wave[index]);
        }
        const remaining = changeFetchInterval - (performance.now() - started);
        if (remaining > 0 && offset + wave.length < ids.length)
          await delay(remaining, undefined, { signal });
      }
      await this.indexDocuments(store, cursor.mediaType, documents, signal);
      await store.removeBatch(this.source.id, cursor.mediaType, removed);
      if (cursor.page < batch.totalPages)
        cursor = { ...cursor, page: cursor.page + 1 };
      else if (cursor.mediaType === 'movie')
        cursor = { ...cursor, mediaType: 'tv', page: 1 };
      else cursor = firstPage(shiftDay(end, 1));
      // A settled window is stable across restarts. Keep today's checkpoint
      // at its first page while advancing through it in memory.
      if (!openDay)
        await store.setState('changesCursor', JSON.stringify(cursor));
      await this.updateCount(store);
      if (duringBackfill && cursor.date <= deadline) return;
    }
    await store.setStates({ lastUpdated: today, changesCursor: '' });
  }

  private async indexPopular(
    store: SmartStore,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.source.fetchPopular) return;
    const saved = await store.getState('popularBootstrapCursor');
    if (saved === 'complete') return;
    let cursor: { type: SmartMediaType; page: number } = saved
      ? JSON.parse(saved)
      : { type: 'movie', page: 1 };
    // A small independent first pass makes well-known older films discoverable
    // without resetting the existing chronological scan or embedding data.
    while (!signal.aborted) {
      this.popularCursor = { ...cursor, totalPages: 25 };
      const batch = await this.source.fetchPopular(
        cursor.type,
        cursor.page,
        signal
      );
      signal.throwIfAborted();
      await this.indexDocuments(store, cursor.type, batch.documents, signal);
      await this.updateCount(store);
      if (cursor.page < Math.min(25, batch.totalPages))
        cursor = { ...cursor, page: cursor.page + 1 };
      else if (cursor.type === 'movie') cursor = { type: 'tv', page: 1 };
      else {
        await store.setState('popularBootstrapCursor', 'complete');
        this.popularCursor = undefined;
        return;
      }
      await store.setState('popularBootstrapCursor', JSON.stringify(cursor));
    }
  }

  private async reconcileLibraryIndex(
    store: SmartStore,
    signal: AbortSignal
  ): Promise<number | undefined> {
    try {
      // Bound one pass so a very large library does not monopolize startup.
      for (let page = 0; page < 20; page++) {
        const result = await reconcileLibrary({
          store,
          source: this.source,
          signal,
          indexDocuments: (type, documents) =>
            this.indexDocuments(store, type, documents, signal),
        });
        if (result.indexed) {
          this.recommendationLists.clear();
          this.similarLists.clear();
          await this.updateCount(store);
        }
        if (result.complete) return undefined;
        if (!result.scanned && result.retryable) return retryInterval;
      }
      return 30_000;
    } catch (error) {
      signal.throwIfAborted();
      logger.warn('Could not reconcile the smart search library index', {
        label: 'Smart Search',
        errorMessage: String(error),
      });
      return retryInterval;
    }
  }

  private async reconcileHistoryIndex(store: SmartStore, signal: AbortSignal) {
    try {
      return await this.historyReconciliation.run({
        store,
        source: this.source,
        signal,
        indexDocuments: async (type, documents, requestSignal) => {
          await this.indexDocuments(store, type, documents, requestSignal);
          this.recommendationLists.clear();
          this.similarLists.clear();
          await this.updateCount(store);
        },
      });
    } catch {
      signal.throwIfAborted();
      logger.warn('Could not reconcile opted-in watch history', {
        label: 'Smart Search',
      });
      return retryInterval;
    }
  }

  private async refresh(rescan = false, force = false): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    this.error = undefined;
    let failed = false;
    let nextRun: number | undefined;
    let store: SmartStore | undefined;
    let pendingPage:
      | {
          controller: AbortController;
          result: Promise<PromiseSettledResult<CatalogPage>>;
        }
      | undefined;
    try {
      store = await this.open();
      nextRun = await this.reconcileLibraryIndex(store, controller.signal);
      const historyWait = await this.reconcileHistoryIndex(
        store,
        controller.signal
      );
      if (historyWait !== undefined)
        nextRun = Math.min(nextRun ?? Infinity, historyWait);
      try {
        await this.indexPopular(store, controller.signal);
      } catch (error) {
        controller.signal.throwIfAborted();
        logger.warn(
          'Popular search bootstrap failed; continuing the existing scan',
          { label: 'Smart Search', errorMessage: String(error) }
        );
      }
      const lastUpdated = await store.getState('lastUpdated');
      const saved = await store.getState('cursor');
      if (!rescan && !saved && lastUpdated && this.source.fetchChanges) {
        const checked = Date.parse(
          (await store.getState('lastRefreshAt')) || ''
        );
        const age = Date.now() - checked;
        const cadence =
          getSettings().main.smartSearchRefreshInterval === 'weekly'
            ? interval * 7
            : interval;
        if (
          !force &&
          age >= 0 &&
          age < cadence &&
          !(await store.getState('changesCursor'))
        ) {
          nextRun = Math.min(nextRun ?? Infinity, cadence - age);
          return;
        }
        await this.updateChanges(store, lastUpdated, controller.signal);
        await store.setState('lastRefreshAt', new Date().toISOString());
        return;
      }
      // Warm the engine on a first build. Rescans and incremental updates
      // can reuse every vector, so start it only when their text changes.
      if (!rescan && !saved && !lastUpdated) await this.startEngine();
      let scanStarted = await store.getState('scanStarted');
      if (!saved || !scanStarted) {
        scanStarted = new Date().toISOString().slice(0, 10);
        await store.setStates({
          scanStarted,
          lastUpdated: '',
          changesCursor: '',
        });
      }
      this.cursor = saved
        ? (JSON.parse(saved) as Cursor)
        : {
            year: new Date().getUTCFullYear() + 1,
            mediaType: 'movie',
            month: 0,
            page: 1,
          };
      let nextChangeCheck = 0;
      let nextLibraryCheck = Date.now() + (nextRun ?? interval);
      let nextHistoryCheck = Date.now() + (historyWait ?? interval);
      while (this.cursor.year >= firstYear) {
        controller.signal.throwIfAborted();
        if (Date.now() >= nextLibraryCheck) {
          const wait = await this.reconcileLibraryIndex(
            store,
            controller.signal
          );
          nextLibraryCheck = Date.now() + (wait ?? interval);
        }
        if (this.historyRefreshRequested || Date.now() >= nextHistoryCheck) {
          this.historyRefreshRequested = false;
          const wait = await this.reconcileHistoryIndex(
            store,
            controller.signal
          );
          nextHistoryCheck = Date.now() + (wait ?? interval);
        }
        if (this.source.fetchChanges && Date.now() >= nextChangeCheck) {
          pendingPage?.controller.abort();
          pendingPage = undefined;
          nextChangeCheck = Date.now() + 30000;
          try {
            const since = (await store.getState('lastUpdated')) || scanStarted;
            await this.updateChanges(store, since, controller.signal, true);
          } catch (error) {
            controller.signal.throwIfAborted();
            nextChangeCheck = Date.now() + retryInterval;
            logger.warn('Deferring recent changes while backfill continues', {
              label: 'Smart Search',
              errorMessage: String(error),
            });
          }
        }
        const cursor: Cursor = this.cursor;
        const { year, month, page, mediaType } = cursor;
        const day = cursor.day ?? 0;
        const from = month
          ? `${year}-${String(month).padStart(2, '0')}-${String(day || 1).padStart(2, '0')}`
          : `${year}-01-01`;
        const last = month
          ? new Date(Date.UTC(year, month, 0)).getUTCDate()
          : 31;
        const to = month
          ? `${year}-${String(month).padStart(2, '0')}-${String(day || last).padStart(2, '0')}`
          : `${year}-12-31`;
        let batch: CatalogPage;
        if (pendingPage) {
          const result = await pendingPage.result;
          pendingPage = undefined;
          if (result.status === 'rejected') throw result.reason;
          batch = result.value;
        } else {
          batch = await this.source.fetchPage(
            mediaType,
            from,
            to,
            page,
            controller.signal
          );
        }
        controller.signal.throwIfAborted();
        if (batch.totalPages > 500 && month === 0) {
          this.cursor = { year, month: 1, page: 1, mediaType };
          await store.setState('cursor', JSON.stringify(this.cursor));
          continue;
        }
        if (batch.totalPages > 500 && month && !day) {
          this.cursor = { year, month, day: 1, page: 1, mediaType };
          await store.setState('cursor', JSON.stringify(this.cursor));
          continue;
        }
        if (batch.totalPages > 500)
          throw new Error(
            `TMDB returned more than 500 pages for ${mediaType} ${from}–${to}; indexing stopped to avoid missing titles.`
          );
        // Keep one page in flight while this page is embedded and committed.
        // Only consume it after the current page's checkpoint is durable.
        if (page < batch.totalPages) {
          const next = new AbortController();
          const abort = () => next.abort(controller.signal.reason);
          controller.signal.addEventListener('abort', abort, { once: true });
          pendingPage = {
            controller: next,
            result: this.source
              .fetchPage(mediaType, from, to, page + 1, next.signal)
              .then(
                (value) => ({ status: 'fulfilled' as const, value }),
                (reason) => ({ status: 'rejected' as const, reason })
              )
              .finally(() =>
                controller.signal.removeEventListener('abort', abort)
              ),
          };
        }
        await this.indexDocuments(
          store,
          mediaType,
          batch.documents,
          controller.signal
        );
        if (page < Math.min(batch.totalPages, 500))
          this.cursor = { year, mediaType, month, day, page: page + 1 };
        else if (day && day < last)
          this.cursor = { year, mediaType, month, day: day + 1, page: 1 };
        else if (month && month < 12)
          this.cursor = { year, mediaType, month: month + 1, page: 1 };
        else if (mediaType === 'movie')
          this.cursor = { year, mediaType: 'tv', month: 0, page: 1 };
        else
          this.cursor = {
            year: year - 1,
            mediaType: 'movie',
            month: 0,
            page: 1,
          };
        await store.setState('cursor', JSON.stringify(this.cursor));
        await this.updateCount(store);
      }
      await store.setStates({
        cursor: '',
        lastUpdated: (await store.getState('lastUpdated')) || scanStarted,
        scanStarted: '',
      });
      this.cursor = undefined;
    } catch (error) {
      if (!controller.signal.aborted) {
        failed = true;
        this.error = error instanceof Error ? error.message : String(error);
        logger.warn('Smart search indexing failed', {
          label: 'Smart Search',
          errorMessage: this.error,
        });
      }
    } finally {
      pendingPage?.controller.abort();
      if (this.historyRefreshRequested) {
        nextRun = Math.min(nextRun ?? Infinity, 30_000);
        this.historyRefreshRequested = false;
      }
      if (store) await this.updateCount(store, true).catch(() => undefined);
      this.controller = undefined;
      this.unloadWhenIdle();
      if (this.enabled() && !this.closing) {
        if (controller.signal.aborted) this.start();
        else {
          const schedule = getSettings().main.smartSearchRefreshInterval;
          if (schedule !== 'manual')
            this.schedule(
              failed
                ? retryInterval
                : (nextRun ?? (schedule === 'weekly' ? interval * 7 : interval))
            );
        }
      }
    }
  }

  private async searchDense(
    vector: Buffer,
    filters: SmartFilters,
    limit: number,
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    signal?.throwIfAborted();
    const store = this.store;
    if (!store) throw new Error('Local semantic search is unavailable');
    const requestedVector = Buffer.from(vector);
    const requestedFilters = { ...filters };
    const cacheKey = JSON.stringify([
      requestedVector.toString('base64'),
      limit,
      requestedFilters.mediaType,
      requestedFilters.language,
      requestedFilters.yearFrom,
      requestedFilters.yearTo,
      requestedFilters.genre,
      requestedFilters.minRating,
      requestedFilters.minVotes,
    ]);
    const cacheable =
      Number.isFinite(limit) &&
      [
        requestedFilters.yearFrom,
        requestedFilters.yearTo,
        requestedFilters.genre,
        requestedFilters.minRating,
        requestedFilters.minVotes,
      ].every((value) => value === undefined || Number.isFinite(value));
    const generation = this.denseCacheGeneration;
    const version = async () => {
      try {
        return await store.documentVersion();
      } catch {
        // An unavailable version must never make the optimization fail a
        // search or return an unverified cached result.
        this.denseCache.clear();
        return undefined;
      }
    };
    const findCached = async () => {
      const current = await version();
      if (
        !cacheable ||
        !current ||
        generation !== this.denseCacheGeneration ||
        this.store !== store
      )
        return { current: undefined, matches: undefined };
      const entry = this.denseCache.get(cacheKey);
      if (
        !entry ||
        entry.version !== current ||
        entry.expiresAt <= performance.now()
      ) {
        this.denseCache.delete(cacheKey);
        return { current, matches: undefined };
      }
      try {
        const matches = structuredClone(entry.matches);
        const after = await version();
        if (
          after !== current ||
          entry.expiresAt <= performance.now() ||
          generation !== this.denseCacheGeneration ||
          this.store !== store
        ) {
          if (this.denseCache.get(cacheKey) === entry)
            this.denseCache.delete(cacheKey);
          return { current: undefined, matches: undefined };
        }
        this.denseCache.delete(cacheKey);
        this.denseCache.set(cacheKey, entry);
        return { current, matches };
      } catch {
        this.denseCache.delete(cacheKey);
        return { current, matches: undefined };
      }
    };
    let lookup = await findCached();
    if (lookup.matches) return lookup.matches;
    const waited = this.denseBusy;
    return this.runDenseScan(async () => {
      if (waited) {
        lookup = await findCached();
        if (lookup.matches) return lookup.matches;
      }
      const matches = await store.search(
        requestedVector,
        requestedFilters,
        limit,
        signal
      );
      if (
        lookup.current &&
        generation === this.denseCacheGeneration &&
        this.store === store &&
        !this.closing
      ) {
        const after = await version();
        if (
          after === lookup.current &&
          generation === this.denseCacheGeneration &&
          this.store === store &&
          !this.closing
        ) {
          try {
            this.denseCache.delete(cacheKey);
            this.denseCache.set(cacheKey, {
              version: after,
              expiresAt: performance.now() + denseCacheTtl,
              matches: structuredClone(matches),
            });
            while (this.denseCache.size > denseCacheLimit)
              this.denseCache.delete(this.denseCache.keys().next().value!);
          } catch {
            this.denseCache.delete(cacheKey);
          }
        }
      }
      return matches;
    }, signal);
  }

  private async runDenseScan<T>(
    scan: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted();
    while (this.denseBusy) {
      if (this.denseWaiters >= 2 || !this.denseDone)
        throw new Error('Local semantic search is busy');
      this.denseWaiters++;
      try {
        await Promise.race([
          this.denseDone,
          delay(1000, undefined, { signal }),
        ]);
      } finally {
        this.denseWaiters--;
      }
      if (this.denseBusy) throw new Error('Local semantic search is busy');
    }
    this.denseBusy = true;
    let finish: () => void = () => undefined;
    this.denseDone = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      return await scan();
    } finally {
      this.denseBusy = false;
      finish();
      this.denseDone = undefined;
    }
  }

  async search(
    query: string,
    filters: SmartFilters,
    language?: string,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    if (!this.enabled()) return [];
    // Loading an idle model takes time; start it alongside retrieval rather
    // than waiting until the ranking stage to initiate the load.
    this.warmReranker();
    this.prepareSearchKeywords();
    const store = await this.open().catch((error) => {
      this.retrievalWarning = String(error);
      return undefined;
    });
    const descriptive = isDiscoveryQuery(query);
    const discover =
      store && getSettings().main.smartSearchDiscovery && descriptive;
    let provideCandidates: (matches?: SmartMatch[]) => void = () => undefined;
    const discovery = discover
      ? this.discovery.search(
          query,
          {
            original: new Promise<SmartMatch[] | undefined>((resolve) => {
              provideCandidates = resolve;
            }),
            store,
            filters,
            embed: async (phrases, discoverySignal) => {
              await this.startEngine();
              return this.engine.embed(phrases, discoverySignal, 1500);
            },
            scan: (vectors, discoverySignal) =>
              this.runDenseScan(
                () => store.searchMany(vectors, filters, 12, discoverySignal),
                discoverySignal
              ),
          },
          signal
        )
      : undefined;
    // Keep the exact same query and shortlist used by the final rerank. The
    // leading dense hits are protected there, so they can be scored while
    // independent text searches are still in flight.
    const wordCount = [...wordSegmenter.segment(query)].filter(
      (part) => part.isWordLike
    ).length;
    const rerankQuery =
      wordCount > 0 &&
      wordCount <= 4 &&
      Array.from(query).length <= 60 &&
      !/\b(?:movies?|films?|series|tv shows?)\b/iu.test(query)
        ? `A film or series about ${query}`
        : query;
    const budget = rerankLimit(maxRerankLimit);
    const preloadLimit = Math.min(budget, wordCount <= 4 ? 20 : 12);
    let textPending = 2;
    const densePromise = (async () => {
      if (!store) return [];
      await withDeadline(this.startEngine(), 2000);
      signal?.throwIfAborted();
      const [vector] = await this.engine.embed(
        [query.replace(/\s+/gu, ' ').trim()],
        signal ?? AbortSignal.timeout(3000),
        3000
      );
      return this.searchDense(quantize(vector), filters, 500, signal);
    })();
    const lexicalPromise = (
      store
        ? store.searchLexical(query, filters, 500, signal)
        : Promise.resolve([])
    ).finally(() => textPending--);
    const keywordsPromise = (
      store
        ? store.searchKeywords(query, filters, 80, signal)
        : Promise.resolve([])
    ).finally(() => textPending--);
    const pendingDense = Promise.allSettled([densePromise]);
    const speculativePreload = densePromise
      .then((dense) =>
        textPending && !discovery
          ? this.preloadSearchRerank(
              rerankQuery,
              dense.map((item) => ({
                ...item,
                methods: ['semantic'] as SmartMatch['methods'],
              })),
              budget,
              preloadLimit,
              signal
            )
          : undefined
      )
      .catch(() => undefined);
    try {
      const [lexicalResult, keywordsResult] = await Promise.allSettled([
        lexicalPromise,
        keywordsPromise,
      ]);
      signal?.throwIfAborted();
      const lexical =
        lexicalResult.status === 'fulfilled' ? lexicalResult.value : [];
      const keywords =
        keywordsResult.status === 'fulfilled' ? keywordsResult.value : [];
      const evidence = localSearchEvidence(query, lexical, keywords);
      const allowFallback =
        !!this.source.searchRelated &&
        getSettings().main.smartSearchLiveKeywords !== false &&
        this.source.canSearchRelated?.(query) !== false;
      // Without text evidence, a vector hit cannot satisfy the confidence
      // rule. Begin an already required lookup while the vector scan finishes.
      const earlyFallback =
        allowFallback && !evidence.size
          ? this.startSearchFallback(query, filters, language, signal)
          : undefined;
      const [denseResult] = await pendingDense;
      signal?.throwIfAborted();
      const dense = denseResult.status === 'fulfilled' ? denseResult.value : [];
      const denseMatches = dense.map((item) => ({
        ...item,
        methods: ['semantic'] as SmartMatch['methods'],
      }));
      let remote: SmartDocument[] = [];
      let fallbackFailed = false;
      if (allowFallback && !hasStrongLocalResults(dense, evidence)) {
        const fallback =
          earlyFallback ??
          this.startSearchFallback(query, filters, language, signal);
        const [result] = await Promise.all([
          fallback.result,
          (async () => {
            await speculativePreload;
            if (fallback.pending && !discovery)
              await this.preloadSearchRerank(
                rerankQuery,
                denseMatches,
                budget,
                preloadLimit,
                signal
              );
          })(),
        ]);
        signal?.throwIfAborted();
        remote = result.documents;
        fallbackFailed = result.failed;
      }
      this.retrievalWarning =
        fallbackFailed ||
        [denseResult, lexicalResult, keywordsResult].some(
          (result) => result.status === 'rejected'
        )
          ? 'Some search sources are unavailable; showing available results.'
          : undefined;
      const remoteMatches = remote
        .filter((doc) => matchesFilters(doc, filters))
        .map((document) => ({
          document,
          score: 0,
          methods: ['tmdb-keyword'] as SmartMatch['methods'],
        }));
      const keywordMatches = remoteMatches.length ? remoteMatches : keywords;
      const fused = fuseSmartCandidates(
        [denseMatches, lexical, keywordMatches],
        1000
      );
      // Reserve room for both strong dense candidates and high-ranked
      // on-demand metadata candidates; RRF alone over-rewards overlap and
      // can hide an older film that is not yet in the vector index.
      const protectedKeys = new Set(
        [...denseMatches.slice(0, 20), ...keywordMatches.slice(0, 5)].map(
          matchKey
        )
      );
      const protectedItems = fused.filter((item) =>
        protectedKeys.has(matchKey(item))
      );
      const extras = fused.filter((item) => !protectedKeys.has(matchKey(item)));
      const firstPageKeys = new Set(
        [
          ...protectedItems,
          ...extras.slice(0, searchShortlistSize - protectedItems.length),
        ].map(matchKey)
      );
      const audienceKeys = new Set(
        denseMatches
          .filter((item) => !firstPageKeys.has(matchKey(item)))
          .map((item) => ({
            item,
            rank:
              item.score +
              0.1 *
                Math.min(
                  1,
                  Math.log1p(Math.max(0, item.document.voteCount)) /
                    Math.log(10001)
                ),
          }))
          .sort((a, b) => b.rank - a.rank)
          .slice(0, 10)
          .map(({ item }) => matchKey(item))
      );
      const candidates = [
        ...fused.filter((item) => firstPageKeys.has(matchKey(item))),
        ...fused.filter((item) => audienceKeys.has(matchKey(item))),
        ...fused.filter(
          (item) =>
            !firstPageKeys.has(matchKey(item)) &&
            !audienceKeys.has(matchKey(item))
        ),
      ].slice(0, 100);
      // When both original retrieval channels already identify the premise,
      // keep that evidence ahead of generated suggestions.
      if (
        evidence.size >= 2 &&
        dense.slice(0, 12).some((item) => evidence.has(matchKey(item)))
      )
        provideCandidates();
      else provideCandidates(candidates);
      const discovered = await discovery;
      signal?.throwIfAborted();
      if (discovered?.length) return discovered;
      const shortlist = searchRerankShortlist(
        candidates,
        denseMatches,
        wordCount,
        budget
      );
      await speculativePreload;
      signal?.throwIfAborted();
      const reranked = await this.rerank(
        rerankQuery,
        shortlist.candidates,
        shortlist.limit,
        6000,
        'search',
        signal
      );
      if (!reranked.some((item) => item.reranked)) {
        // The deeper audience-selected candidates are safe to promote only
        // after the reranker has assessed them. Keep the original retrieval
        // order when the model is disabled, busy, starting, or failed.
        const firstPage = candidates
          .filter((item) => firstPageKeys.has(matchKey(item)))
          .slice(0, searchShortlistSize);
        if (!descriptive) return firstPage;
        const shorts = await shortFilmsForSearch(
          query,
          firstPage.map(({ document }) => document),
          store,
          signal
        );
        if (!shorts.size) return firstPage;
        return firstPage
          .map((item) =>
            shorts.has(item.document)
              ? { ...item, score: item.score * shortFilmWeight }
              : item
          )
          .sort((a, b) => b.score - a.score);
      }
      // Audience evidence only nudges a relevance ranking; it is capped so
      // unrated and less-known work remains eligible. These scores are ranks,
      // not calibrated probabilities.
      const shorts = descriptive
        ? await shortFilmsForSearch(
            query,
            reranked.map(({ document }) => document),
            store,
            signal
          )
        : new Set<SmartDocument>();
      const ranked = reranked
        .map((item, order) => ({
          item,
          order,
          rank:
            (item.score +
              0.03 *
                relevanceStrength(item.relevanceScore ?? 0) *
                Math.min(
                  1,
                  Math.log1p(Math.max(0, item.document.voteCount)) /
                    Math.log(5001)
                ) +
              0.004 *
                ratingEvidence(item.document) *
                relevanceStrength(item.relevanceScore ?? 0)) *
            (shorts.has(item.document) ? shortFilmWeight : 1),
        }))
        .sort((a, b) => b.rank - a.rank || a.order - b.order)
        .map(({ item, rank }) => ({ ...item, score: rank }));
      return ranked.slice(0, searchShortlistSize);
    } finally {
      provideCandidates();
      this.unloadWhenIdle();
    }
  }

  private startSearchFallback(
    query: string,
    filters: SmartFilters,
    language?: string,
    signal?: AbortSignal
  ) {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(searchFallbackTimeout);
    const abort = () => controller.abort(signal?.reason);
    const timeout = () => controller.abort(deadline.reason);
    signal?.addEventListener('abort', abort, { once: true });
    deadline.addEventListener('abort', timeout, { once: true });
    let pending = true;
    const result = (async () => {
      try {
        const documents = await withDeadline(
          this.source.searchRelated?.(
            query,
            filters,
            language,
            controller.signal
          ) ?? Promise.resolve([]),
          searchFallbackTimeout + 50
        );
        return { documents, failed: false };
      } catch {
        return { documents: [], failed: !deadline.aborted };
      } finally {
        pending = false;
        signal?.removeEventListener('abort', abort);
        deadline.removeEventListener('abort', timeout);
      }
    })();
    return {
      result,
      get pending() {
        return pending;
      },
    };
  }

  private async preloadSearchRerank(
    query: string,
    dense: SmartMatch[],
    budget: number,
    limit: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (
      budget < defaultRerankLimit ||
      dense.length < 8 ||
      this.rerankerBusy ||
      this.reranker.phase !== 'ready' ||
      !this.reranker.activeDevice?.startsWith('MTL')
    )
      return;
    // These leading vector hits are already protected in the final shortlist.
    // Score them while TMDB runs so the final batch can reuse their scores.
    await this.rerank(
      query,
      dense.slice(0, limit),
      limit,
      6000,
      'search',
      signal
    );
  }

  async indexedTitleCards(
    type: SmartMediaType,
    ids: string[],
    locale: string
  ): Promise<SmartDocument[]> {
    if (
      !this.enabled() ||
      !this.store ||
      this.source.id !== 'tmdb' ||
      !/^en(?:-us)?$/i.test(locale)
    )
      return [];
    return this.store.findDocuments('tmdb', type, ids);
  }

  private async seed(
    type: SmartMediaType,
    id: string,
    localOnly = false,
    onMissing?: () => void
  ) {
    if (!this.store || this.closing || !this.enabled()) return undefined;
    let seed = await this.store.find(this.source.id, type, id);
    if (this.closing || !this.enabled()) return undefined;
    if (seed) {
      this.seedCache.delete(`${type}:${id}`);
      return seed;
    }
    const cached = this.seedCache.get(`${type}:${id}`);
    if (cached) return cached;
    onMissing?.();
    if (localOnly) return undefined;
    try {
      if (!seed) {
        const [document] = await Promise.all([
          this.source.fetchOne(type, id, AbortSignal.timeout(2000)),
          this.startEngine(),
        ]);
        if (document) {
          const [embedding] = await this.engine.embed(
            [documentText(document)],
            AbortSignal.timeout(2000)
          );
          seed = { document, vector: quantize(embedding) };
          // This lookup was explicitly requested for a title. Reuse its
          // public metadata and vector on subsequent requests and restarts.
          try {
            if (!this.closing && this.enabled()) {
              const alreadyIndexed = await this.store?.find(
                this.source.id,
                type,
                id
              );
              if (!alreadyIndexed && this.store) {
                await this.store.upsert(document, seed.vector);
                await this.updateCount(this.store);
                this.recommendationLists.clear();
                this.similarLists.clear();
              }
            }
          } catch (error) {
            logger.warn('Could not cache title metadata for smart search', {
              label: 'Smart Search',
              errorMessage: String(error),
            });
          }
          this.seedCache.set(`${type}:${id}`, seed);
          if (this.seedCache.size > 50)
            this.seedCache.delete(this.seedCache.keys().next().value!);
        }
      }
      return seed;
    } finally {
      this.unloadWhenIdle();
    }
  }

  private async embedRelated(
    store: SmartStore,
    type: SmartMediaType,
    documents: SmartDocument[],
    allowInference: boolean
  ): Promise<(Buffer | undefined)[]> {
    const runtime = this.runtimeController.signal;
    // Indexed vectors are reusable only for the same input, including its
    // synopsis language and genres. Prefer them when a title has since been
    // indexed, then reuse previously computed embeddings for the rest.
    const indexed = await store
      .existing(
        this.source.id,
        type,
        documents.map((doc) => doc.sourceId)
      )
      .catch(() => undefined);
    const hashes = documents.map(documentHash);
    const vectors = documents.map((doc, index) => {
      const entry =
        doc.source === this.source.id ? indexed?.get(doc.sourceId) : undefined;
      const hash = hashes[index];
      return entry?.hash === hash
        ? entry.vector
        : this.relatedEmbeddings.get(hash);
    });
    const missing = new Map<string, SmartDocument>();
    for (const [index, doc] of documents.entries()) {
      if (!vectors[index] && doc.overview.trim())
        missing.set(hashes[index], doc);
    }
    if (
      !missing.size ||
      !allowInference ||
      this.engine.phase !== 'ready' ||
      runtime.aborted
    )
      return vectors;

    const embeddings = await this.engine
      .embed([...missing.values()].map(documentText), AbortSignal.timeout(900))
      .catch(() => []);
    if (embeddings.length !== missing.size || runtime.aborted) return vectors;

    const generated = new Map(
      [...missing.keys()].map((hash, index) => [
        hash,
        quantize(embeddings[index]),
      ])
    );
    for (const [hash, vector] of generated)
      this.relatedEmbeddings.set(hash, vector);
    return vectors.map(
      (vector, index) => vector ?? generated.get(hashes[index])!
    );
  }

  async similar(
    type: SmartMediaType,
    id: string,
    filters: SmartFilters,
    language?: string,
    {
      preview = false,
      limit = 30,
      mode = 'similar',
      indexedOnly = false,
    }: {
      preview?: boolean;
      limit?: number;
      mode?: Extract<RecommendationMode, 'similar' | 'related'>;
      indexedOnly?: boolean;
    } = {}
  ): Promise<SmartMatch[]> {
    const applied = { ...filters, mediaType: filters.mediaType ?? type };
    const key = JSON.stringify([
      type,
      id,
      applied,
      language,
      this.enabled(),
      mode,
      indexedOnly,
    ]);
    let plan = this.similarLists.get(key);
    if (!plan) {
      plan = this.prepareSimilar(
        type,
        id,
        applied,
        language,
        mode,
        indexedOnly
      );
      this.similarLists.set(key, plan);
      const pending = plan;
      void pending.then(
        ({ complete, contentComplete }) => {
          if (
            complete &&
            contentComplete === false &&
            this.similarLists.peek(key) === pending
          )
            this.similarLists.set(key, pending, { ttl: partialContentTtl });
        },
        () => undefined
      );
    }
    const pending = plan;
    const drop = () => {
      if (this.similarLists.peek(key) === pending)
        this.similarLists.delete(key);
    };
    try {
      const { take, complete } = await pending;
      const matches = await take(limit, preview);
      if (!matches.length || !complete) drop();
      return matches;
    } catch (error) {
      drop();
      throw error;
    }
  }

  private async prepareSimilar(
    type: SmartMediaType,
    id: string,
    filters: SmartFilters,
    language: string | undefined,
    mode: Extract<RecommendationMode, 'similar' | 'related'>,
    indexedOnly: boolean
  ) {
    const eligible = (doc: SmartDocument) =>
      matchesFilters(doc, filters) &&
      (doc.mediaType !== type || doc.sourceId !== id);
    const loadRelated = async () => {
      if (!this.source.fetchRelated) return [];
      const deadline = AbortSignal.timeout(relatedFallbackTimeout);
      // Let the source return any completed feed after it cancels the slow
      // one. Keep an outer bound for sources that don't implement cancellation.
      const related = await withDeadline(
        this.source.fetchRelated(type, id, language, deadline),
        relatedFallbackTimeout + 25
      );
      return related.filter(eligible);
    };
    let relatedLookup: Promise<RelatedDocument[]> | undefined;
    const relatedFromSource = () =>
      (relatedLookup ??= loadRelated().catch(() => []));
    // Related mode always uses the provider for an indexed seed. Fetch it
    // while local retrieval runs rather than putting the network behind it.
    if (mode === 'related' && !indexedOnly) void relatedFromSource();
    const seed =
      this.enabled() && !this.closing
        ? await withDeadline(
            this.open().then((store) =>
              indexedOnly
                ? store.find(this.source.id, type, id)
                : this.seed(type, id, this.engine.phase !== 'ready', () => {
                    void relatedFromSource();
                    // Return provider results promptly when inference is cold,
                    // while preparing this explicitly requested title for
                    // later local recommendations.
                    if (this.engine.phase !== 'ready')
                      void this.seed(type, id).catch(() => undefined);
                  })
            ),
            1800
          ).catch(() => undefined)
        : undefined;
    const store = this.store;
    if (!seed || !store) {
      const remote = indexedOnly ? [] : await relatedFromSource();
      const rank = createRecommendationRanker(
        [{ recency: 0, local: [], remote }],
        new Map(),
        [],
        mode
      );
      return {
        take: async (limit: number) => rank(limit),
        complete: !this.enabled(),
      };
    }

    if (mode === 'related' && !indexedOnly) void relatedFromSource();
    const neighborhood = store
      .searchNeighbors(
        [seed.vector],
        filters,
        extendedRecommendationNeighbors,
        {
          retain: extendedRecommendationNeighbors,
          fullScan: (scan) => this.runDenseScan(scan),
        }
      )
      .then(
        ([matches]) => matches,
        () => undefined
      );
    const localLinks = readCatalogRecommendations(
      store,
      this.source.id,
      type,
      id
    ).then(
      (matches) => matches.filter(({ document }) => eligible(document)),
      () => []
    );
    const localText = this.findRelatedContent(store, seed.document, filters);
    const keep = ({ document }: SmartMatch) => eligible(document);
    const localNeighbors = neighborhood.then((matches) =>
      (matches ?? []).slice(0, similarPreviewNeighbors).filter(keep)
    );
    const needsProvider = async () => {
      if (indexedOnly || !this.source.fetchRelated) return false;
      if (mode === 'related') return true;
      const [local, catalog] = await Promise.all([localNeighbors, localLinks]);
      if (catalog.filter(({ direct }) => direct).length >= 6) return false;
      const score = local[19]?.score ?? -Infinity;
      // Below this threshold, text hits cannot make the local pool strong
      // enough. The network can overlap text retrieval using the same gate.
      if (!(score >= 0.46)) return true;
      if (
        score >= 0.56 &&
        local.slice(0, 20).filter(({ document }) => document.voteCount >= 30)
          .length >= 10
      )
        return false;
      const content = await localText;
      return content.keywords.length < 5 && content.lexical.length < 5;
    };
    const provider = (async () => {
      const remote = (await needsProvider()) ? await relatedFromSource() : [];
      const vectors = remote.length
        ? await this.embedRelated(store, type, remote, true).catch(() => [])
        : [];
      return { remote, vectors };
    })();
    const [indexedNeighbors, local, catalog, content] = await Promise.all([
      neighborhood,
      localNeighbors,
      localLinks,
      localText,
    ]);
    const wider = (indexedNeighbors ?? [])
      .slice(similarPreviewNeighbors)
      .filter(keep);
    const pool: RecommendationPool = {
      seed,
      recency: 0,
      local,
      wider,
      remote: [],
      catalog,
      lexical: content.lexical.filter(({ document }) => eligible(document)),
      keywords: content.keywords.filter(({ document }) => eligible(document)),
    };
    const [vectors, related] = await Promise.all([
      this.candidateVectors(store, [pool]).catch(
        () => new Map<string, Buffer>()
      ),
      provider,
    ]);
    pool.remote = related.remote;
    related.remote.forEach((doc, index) => {
      const vector = related.vectors[index];
      if (vector)
        vectors.set(recommendationKey(doc.mediaType, doc.sourceId), vector);
    });

    const hydrated = await this.hydrateRecommendationPools(store, [pool]);
    const rank = createRecommendationRanker(hydrated.pools, vectors, [], mode);
    let refinement: Promise<SmartMatch[]> | undefined;
    const prefix = recommendationPreviewLimit;
    const budget = 8;
    const take = async (limit: number, preview: boolean) => {
      const candidates = rank(limit);
      const accelerated =
        !!this.reranker.activeDevice &&
        !/cpu|accelerate/i.test(this.reranker.activeDevice);
      if (
        preview ||
        !accelerated ||
        !seed.document.overview ||
        !this.rerankerEnabled() ||
        this.reranker.phase !== 'ready' ||
        candidates.length < prefix + budget
      )
        return candidates;
      // The carousel and browse page share the strongest deterministic
      // matches. The model can refine the next group once, on demand.
      refinement ??= (async () => {
        const block = rank(prefix + budget).slice(prefix);
        if (this.rerankerBusy || block[0].score - block.at(-1)!.score > 0.1)
          return block;
        const query = `Find a similar story with a comparable premise, central conflict and tone. ${documentText(seed.document)}`;
        const inferred = (
          await this.rerank(query, block, budget, 700, 'similar')
        ).filter(({ reranked }) => reranked);
        if (!inferred.length) return block;
        const order = new Map(
          inferred.map((item, index) => [matchKey(item), index])
        );
        return block
          .slice(0, inferred.length)
          .map((item, index) => ({
            item,
            score:
              item.score +
              (0.07 * (index - (order.get(matchKey(item)) ?? index))) / budget,
          }))
          .sort((a, b) => b.score - a.score)
          .map(({ item }): SmartMatch => ({ ...item, reranked: true }))
          .concat(block.slice(inferred.length));
      })();
      return [
        ...candidates.slice(0, prefix),
        ...(await refinement),
        ...candidates.slice(prefix + budget),
      ].slice(0, limit);
    };
    return {
      take,
      complete: !!indexedNeighbors,
      contentComplete: content.complete && hydrated.complete,
    };
  }

  private async findRelatedContent(
    store: SmartStore,
    doc: SmartDocument,
    filters: SmartFilters
  ) {
    const key = JSON.stringify([
      doc.mediaType,
      doc.sourceId,
      doc.overview,
      doc.keywords,
      filters,
    ]);
    const cached = this.relatedContent.get(key);
    if (cached) return cached;
    // Filtering before the FTS shortlist can examine more rows on a large
    // catalog. Allow enough time for selective language and genre requests.
    const deadline = AbortSignal.timeout(
      Object.values(filters).some((value) => value !== undefined) ? 4000 : 1600
    );
    const work = Promise.allSettled([
      Promise.resolve().then(() =>
        store.searchRelatedPlots(doc, filters, deadline)
      ),
      Promise.resolve().then(() =>
        store.searchRelatedKeywords(doc, filters, deadline)
      ),
    ]).then(([plots, tags]) => {
      const result = {
        lexical: plots.status === 'fulfilled' ? plots.value : [],
        keywords: tags.status === 'fulfilled' ? tags.value : [],
        complete: plots.status === 'fulfilled' && tags.status === 'fulfilled',
      };
      if (!result.complete && this.relatedContent.peek(key) === work)
        this.relatedContent.set(key, Promise.resolve(result), {
          ttl: partialContentTtl,
        });
      return result;
    });
    this.relatedContent.set(key, work);
    return work;
  }

  private async candidateVectors(
    store: SmartStore,
    pools: RecommendationPool[],
    additional: readonly RecommendationSeed[] = []
  ) {
    const ids = { movie: new Set<string>(), tv: new Set<string>() };
    const vectors = new Map<string, Buffer>();
    for (const { type, id } of additional) ids[type].add(id);
    const add = (doc: SmartDocument) => {
      const { mediaType, sourceId } = doc;
      const key = recommendationKey(mediaType, sourceId);
      const vector =
        doc.source === this.source.id
          ? store.vectorForNeighbor(doc)
          : undefined;
      if (vector) {
        vectors.set(key, vector);
        ids[mediaType].delete(sourceId);
      } else if (!vectors.has(key)) {
        ids[mediaType].add(sourceId);
      }
    };
    for (const { local, remote, catalog, lexical, keywords, wider } of pools) {
      for (const { document } of local) add(document);
      for (const { document } of wider ?? []) add(document);
      for (const document of remote) add(document);
      for (const { document } of catalog ?? []) add(document);
      for (const { document } of lexical ?? []) add(document);
      for (const { document } of keywords ?? []) add(document);
    }
    await Promise.all(
      (['movie', 'tv'] as const).map(async (type) => {
        if (!ids[type].size) return;
        const entries = await store.existing(this.source.id, type, [
          ...ids[type],
        ]);
        for (const [id, { vector }] of entries)
          vectors.set(recommendationKey(type, id), vector);
      })
    );
    return vectors;
  }

  /** Keep shared neighbor caches immutable while applying current sidecar tags. */
  private async hydrateRecommendationPools(
    store: SmartStore,
    pools: RecommendationPool[]
  ): Promise<{ pools: RecommendationPool[]; complete: boolean }> {
    const documents = new Map<SmartDocument, SmartDocument>();
    const copy = <T extends SmartDocument>(document: T): T => {
      const previous = documents.get(document);
      if (previous) return previous as T;
      const cloned = { ...document };
      documents.set(document, cloned);
      return cloned;
    };
    const copied = pools.map((pool) => ({
      ...pool,
      local: pool.local.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
      remote: pool.remote.map(copy),
      wider: pool.wider?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
      catalog: pool.catalog?.map((entry) => ({
        ...entry,
        document: copy(entry.document),
      })),
      lexical: pool.lexical?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
      keywords: pool.keywords?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
    }));
    try {
      await withDeadline(
        store.hydrateKeywords(
          [...documents.values()],
          AbortSignal.timeout(1000)
        ),
        1025
      );
      return { pools: copied, complete: true };
    } catch {
      // A stalled read may finish later. Keep its copies separate from the
      // already-served plan and retry on the shorter TTL.
      return { pools, complete: false };
    }
  }

  async recommendations(
    seeds: RecommendationSeed[],
    filters: SmartFilters,
    language?: string,
    {
      localOnly = false,
      dismissed = [],
      exclude = [],
      supplemental = [],
      limit = recommendationLimit,
    }: {
      localOnly?: boolean;
      dismissed?: readonly RecommendationSeed[];
      exclude?: readonly RecommendationSeed[];
      supplemental?: readonly RecommendationSeed[];
      preview?: boolean;
      limit?: number;
    } = {}
  ): Promise<SmartMatch[]> {
    if (!seeds.length || !this.enabled() || this.closing) return [];
    const key = JSON.stringify([
      seeds,
      filters,
      language,
      localOnly,
      dismissed,
      exclude,
      supplemental,
    ]);
    let work = this.recommendationLists.get(key);
    if (!work) {
      work = this.rankRecommendations(
        seeds,
        filters,
        language,
        localOnly,
        dismissed,
        exclude,
        supplemental
      );
      this.recommendationLists.set(key, work);
      const pending = work;
      const drop = () => {
        if (this.recommendationLists.peek(key) === pending)
          this.recommendationLists.delete(key);
      };
      void pending.then(({ complete, contentComplete }) => {
        if (!complete) drop();
        else if (
          contentComplete === false &&
          this.recommendationLists.peek(key) === pending
        )
          this.recommendationLists.set(key, pending, {
            ttl: partialContentTtl,
          });
      }, drop);
    }
    const { take } = await work;
    return take(limit);
  }

  private async rankRecommendations(
    seeds: RecommendationSeed[],
    filters: SmartFilters,
    language: string | undefined,
    localOnly: boolean,
    dismissed: readonly RecommendationSeed[],
    exclude: readonly RecommendationSeed[],
    supplemental: readonly RecommendationSeed[]
  ) {
    // The HTTP server can accept Discover requests before the startup
    // task opens the index. Join its in-progress open instead of reporting
    // that there are no recommendations.
    const store = await this.open().catch(() => undefined);
    if (!store) return { take: () => [], complete: false };
    const rejected = new Set(
      dismissed.map(({ type, id }) => recommendationKey(type, id))
    );
    const unique = new Map<string, RecommendationSeed>();
    for (const seed of seeds) {
      const key = recommendationKey(seed.type, seed.id);
      if (rejected.has(key)) continue;
      const previous = unique.get(key);
      if (!previous) {
        unique.set(key, seed);
        continue;
      }
      const latest = Math.max(
        previous.viewedAt ?? 0,
        previous.recordedAt ?? 0,
        seed.viewedAt ?? 0,
        seed.recordedAt ?? 0
      );
      if (latest) unique.set(key, { ...previous, recordedAt: latest });
    }
    const excluded = new Set([
      ...unique.keys(),
      ...rejected,
      ...exclude.map(({ type, id }) => recommendationKey(type, id)),
    ]);
    const supplementalSeeds = new Map<string, RecommendationSeed>();
    for (const title of supplemental) {
      const key = recommendationKey(title.type, title.id);
      if (!unique.has(key) && !rejected.has(key))
        supplementalSeeds.set(key, title);
      excluded.add(key);
    }
    const primary = [...unique.values()].slice(0, recommendationSeedLookback);
    const entries = [
      ...primary,
      ...[...supplementalSeeds.values()].slice(
        0,
        2 * recommendationSeedLookback
      ),
    ];
    const indexed = await store.findSeeds(this.source.id, entries);
    const resolved = entries.map((entry, index) => ({
      ...entry,
      indexed: indexed[index],
    }));
    const recent = resolved.slice(0, primary.length);
    const additional = resolved.slice(primary.length);
    const personal = selectRecommendationSeeds(recent, 7);
    const discovery = selectRecommendationSeeds(
      additional.filter(({ indexed }) => indexed),
      Math.min(2, 8 - personal.length)
    );
    const sources = [
      ...personal.map((entry) => ({ ...entry, discoveryOnly: false })),
      ...discovery.map((entry) => ({
        ...entry,
        basis: entry.basis ?? ('requests' as const),
        discoveryOnly: true,
      })),
    ];
    const catalogByType = (type: SmartMediaType) => {
      const ids = sources
        .filter((entry) => entry.type === type)
        .map(({ id }) => id);
      return readCatalogRecommendationsForTitles(
        store,
        this.source.id,
        type,
        ids
      )
        .catch(() => [])
        .then(
          (lists) => new Map(ids.map((id, index) => [id, lists[index] ?? []]))
        );
    };
    const catalog = { movie: catalogByType('movie'), tv: catalogByType('tv') };
    const supplements = Promise.all(
      sources.map(async ({ type, id, indexed }) => {
        const [links, content] = await Promise.all([
          catalog[type],
          indexed
            ? this.findRelatedContent(store, indexed.document, filters)
            : { lexical: [], keywords: [], complete: true },
        ]);
        return { catalog: links.get(id) ?? [], ...content };
      })
    );
    const remote = Promise.all(
      sources.map(({ type, id }, index) =>
        !localOnly && index < 3 && this.source.fetchRelated
          ? withDeadline(this.source.fetchRelated(type, id, language)).catch(
              () => []
            )
          : []
      )
    );
    const seedsBySource = await Promise.all(
      sources.map(
        ({ type, id, indexed }, index) =>
          indexed ??
          (!localOnly && index < 3
            ? withDeadline(this.seed(type, id), 2000).catch(() => undefined)
            : undefined)
      )
    );
    const vectors = seedsBySource.flatMap((seed) =>
      seed ? [seed.vector] : []
    );
    let complete = true;
    const localPools = vectors.length
      ? await store
          .searchNeighbors(vectors, filters, extendedRecommendationNeighbors, {
            retain: extendedRecommendationNeighbors,
            fullScan: (scan) => this.runDenseScan(scan),
          })
          .catch(() => {
            complete = false;
            return [];
          })
      : [];
    const remotePools = await remote;
    const localSupplements = await supplements;
    const eligible = (doc: SmartDocument) =>
      !excluded.has(recommendationKey(doc.mediaType, doc.sourceId)) &&
      matchesFilters(doc, filters);
    let localIndex = 0;
    const pools = sources.map(({ recency, basis, discoveryOnly }, index) => {
      const seed = seedsBySource[index];
      const neighbors = seed ? (localPools[localIndex++] ?? []) : [];
      const keep = ({ document }: SmartMatch) => eligible(document);
      const local = neighbors
        .slice(0, standardRecommendationNeighbors)
        .filter(keep);
      const wider = neighbors
        .slice(standardRecommendationNeighbors)
        .filter(keep);
      const remote = remotePools[index].filter(eligible);
      const { catalog, lexical, keywords } = localSupplements[index];
      return {
        seed,
        basis,
        recency,
        discoveryOnly,
        local,
        wider,
        remote,
        catalog: catalog.filter(({ document }) => eligible(document)),
        lexical: lexical.filter(({ document }) => eligible(document)),
        keywords: keywords.filter(({ document }) => eligible(document)),
      };
    });

    const negative = dismissed.slice(0, 12);
    const [candidateVectors, hydrated] = await Promise.all([
      this.candidateVectors(store, pools, negative).catch(() => {
        complete = false;
        return new Map<string, Buffer>();
      }),
      this.hydrateRecommendationPools(store, pools),
    ]);
    const negativeVectors = this.dismissedVectors(candidateVectors, negative);
    return {
      take: createRecommendationRanker(
        hydrated.pools,
        candidateVectors,
        negativeVectors
      ),
      complete,
      contentComplete:
        hydrated.complete && localSupplements.every(({ complete }) => complete),
    };
  }

  private dismissedVectors(
    vectors: ReadonlyMap<string, Buffer>,
    dismissed: readonly RecommendationSeed[]
  ): Buffer[] {
    return dismissed.flatMap(({ type, id }) => {
      const vector = vectors.get(recommendationKey(type, id));
      return vector ? [vector] : [];
    });
  }

  async catalogDiscovery(
    filters: SmartFilters,
    language: string | undefined,
    exclude: readonly RecommendationSeed[],
    limit: number,
    dismissed: readonly RecommendationSeed[] = []
  ): Promise<SmartMatch[]> {
    if (!this.enabled() || this.closing) return [];
    const rejected = new Set(
      [...exclude, ...dismissed].map(({ type, id }) =>
        recommendationKey(type, id)
      )
    );
    const negatives = dismissed.slice(0, 12);
    const preferred = language?.split(/[-_]/u, 1)[0].toLowerCase();
    const cohortKey = JSON.stringify([filters, preferred]);
    const key = JSON.stringify([
      'catalog',
      cohortKey,
      [...rejected].sort(),
      negatives,
    ]);
    let work = this.recommendationLists.get(key);
    if (!work) {
      work = (async () => {
        const store = await this.open();
        const formats = filters.mediaType
          ? [filters.mediaType]
          : smartMediaTypes;
        const lanes = formats.flatMap((mediaType) => {
          const format = { ...filters, mediaType };
          return preferred && !filters.language
            ? [format, { ...format, language: preferred }]
            : [format];
        });
        let cohort = this.catalogCandidates.get(cohortKey);
        if (!cohort) {
          cohort = Promise.all(
            lanes.map((lane) =>
              store.catalogDiscoveryCandidates(this.source.id, lane)
            )
          );
          this.catalogCandidates.set(cohortKey, cohort);
          const pending = cohort;
          void pending.catch(() => {
            if (this.catalogCandidates.peek(cohortKey) === pending)
              this.catalogCandidates.delete(cohortKey);
          });
        }
        const groups = await cohort;
        const byId = new Map<string, SmartMatch>();
        for (const doc of groups.flat()) {
          const id = recommendationKey(doc.mediaType, doc.sourceId);
          if (!rejected.has(id))
            byId.set(id, {
              document: doc,
              score: catalogRelevance(doc, preferred),
            });
        }
        const pool: RecommendationPool = {
          basis: 'catalog',
          recency: 0,
          local: [...byId.values()],
          remote: [],
        };
        const vectors = negatives.length
          ? await this.candidateVectors(store, [pool], negatives).catch(
              () => new Map<string, Buffer>()
            )
          : new Map<string, Buffer>();
        return {
          complete: true,
          take: createRecommendationRanker(
            [pool],
            vectors,
            this.dismissedVectors(vectors, negatives),
            'catalog'
          ),
        };
      })();
      this.recommendationLists.set(key, work);
      const pending = work;
      void pending.catch(() => {
        if (this.recommendationLists.peek(key) === pending)
          this.recommendationLists.delete(key);
      });
    }
    return work.then(
      ({ take }) => take(limit),
      () => []
    );
  }

  async close(): Promise<void> {
    this.discovery.stop();
    this.clearRerankScores();
    this.clearDenseCache();
    this.relatedEmbeddings.clear();
    this.relatedContent.clear();
    this.recommendationLists.clear();
    this.catalogCandidates.clear();
    this.similarLists.clear();
    this.closing = true;
    this.unsubscribeHistoryEnabled();
    this.historyReconciliation.close();
    if (this.timer) clearTimeout(this.timer);
    this.stopKeywordEnrichment();
    this.stopCatalogRefresh();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.controller?.abort();
    this.runtimeController.abort();
    this.engine.stop();
    this.reranker.stop();
    if (this.rerankerIdle) clearTimeout(this.rerankerIdle);
    await this.inFlight;
    await this.keywordWork;
    await this.catalogWork;
    await this.opening?.catch(() => undefined);
    await this.store?.close();
    this.store = undefined;
  }
}
export default new SmartSearchService();
