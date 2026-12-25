import plexWatchHistory from '@server/lib/plexWatchHistory';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { appDataPath } from '@server/utils/appDataVolume';
import { LRUCache } from 'lru-cache';
import { performance } from 'node:perf_hooks';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { CatalogDecisions } from './catalogDecisions';
import {
  readCatalogRecommendations,
  readCatalogRecommendationsForTitles,
  readSeriesAffinity,
  readSeriesRecommendations,
  refreshCatalogRecommendations,
} from './catalogRecommendations';
import {
  catalogKeywordTopic,
  catalogSearchQuery,
  rankCatalogMatches,
  type SearchInferenceOptions,
} from './catalogSearch';
import { CatalogTagIndex } from './catalogTagIndex';
import { DecisionEngine } from './decisionEngine';
import {
  documentEmbeddingText,
  embeddingCatalog,
  queryEmbeddingText,
  tagEmbeddingText,
} from './embeddingModel';
import { EmbeddingEngine } from './engine';
import { filmAffinityFilename, readFilmAffinity } from './filmAffinity';
import { planGemmaSearch } from './gemmaPlan';
import {
  gemmaSearchBudgetMs,
  gemmaSearchEnabled,
  rankWithGemma,
} from './gemmaSearch';
import { HistoryReconciliation } from './historyReconciliation';
import { reconcileLibrary } from './libraryReconciliation';
import { searchTopic } from './queryIntent';
import {
  catalogRelevance,
  createRecommendationRanker,
  extendedRecommendationNeighbors,
  isPersonalRecommendation,
  recommendationKey,
  recommendationLimit,
  recommendationSeedLookback,
  selectRecommendationSeeds,
  standardRecommendationNeighbors,
  type RecommendationMode,
  type RecommendationPool,
  type RecommendationSeed,
} from './recommendations';
import {
  SmartStore,
  documentHash,
  embeddingTextHash,
  foldText,
  plotSearchWords,
  type SmartMatch,
} from './store';
import { TmdbMetadataSource } from './tmdb';
import {
  smartMediaTypes,
  type InferredSearchFilters,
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
const searchShortlistSize = 30;
const similarPreviewNeighbors = 80;
const similarMovieTagNeighbors = 120;
const similarMovieAudienceNeighbors = 180;
const similarMovieAudienceBudget = 350;
const audienceAffinityBudget = 250;
const personalizedAffinitySeeds = 5;
const relatedFallbackTimeout = 850;
const interactiveSeedTimeout = 700;
const partialContentTtl = 30_000;
const similarRankingReserve = 350;
const similarResponseReserve = 110;
const tagRefreshInterval = 15 * 60 * 1000;

const shiftDay = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * interval)
    .toISOString()
    .slice(0, 10);
const searchFallbackTimeout = 550;
const minimumPlotEvidenceTerms = 5;
const searchKeywordBackfillLimit = 64;
const searchKeywordBackfillBatch = 8;
const keywordBatchInterval = 15_000;

const plotEvidenceTerms = (query: string) => [
  ...new Set(plotSearchWords(query).map(foldText)),
];

const matchKey = ({ document }: SmartMatch) =>
  `${document.mediaType}:${document.source}:${document.sourceId}`;

export function localSearchEvidence(
  query: string,
  lexical: SmartMatch[],
  keywords: SmartMatch[]
): Set<string> {
  const terms = plotEvidenceTerms(query);
  const evidence = new Set<string>();
  if (terms.length < minimumPlotEvidenceTerms || !lexical.length)
    return evidence;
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

export function localKeywordEvidence(query: string, matches: SmartMatch[]) {
  const terms = plotEvidenceTerms(query);
  const evidence = new Map<string, number>();
  if (terms.length < 2) return evidence;
  for (const [rank, match] of matches.slice(0, 30).entries()) {
    const words = new Set(
      foldText(match.document.keywords?.join(' ') ?? '').match(
        /[\p{L}\p{M}\p{N}]+/gu
      ) ?? []
    );
    if (
      terms.filter((term) => words.has(term)).length >=
      Math.ceil(terms.length * 0.75)
    )
      evidence.set(matchKey(match), rank);
  }
  return evidence;
}

export function hasStrongLocalKeywords(
  dense: SmartMatch[],
  evidence: ReadonlyMap<string, number>
): boolean {
  if (dense.length < 10 || !evidence.size) return false;
  // Dense retrieval includes a bounded audience bonus; check the raw cosine
  // too. A single corroborating title needs the stronger semantic margin.
  const head = dense
    .slice(0, 20)
    .filter(
      (match) =>
        match.score >= 0.6 &&
        dense[0].score - match.score <= 0.07 &&
        evidence.has(matchKey(match))
    );
  const sharedHead = dense
    .slice(0, 10)
    .some(
      (match) =>
        head.includes(match) && (evidence.get(matchKey(match)) ?? Infinity) < 20
    );
  return (
    sharedHead &&
    head.some((match) => dense[0].score - match.score <= 0.02) &&
    (head.length >= 2 ||
      (head.length === 1 &&
        hasStrongLocalResults(dense, new Set(evidence.keys()))))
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

interface CatalogSearchResults {
  matches: SmartMatch[];
  ranking?: 'gemma';
  inferredFilters?: InferredSearchFilters;
}

interface WarmSearchRequest {
  filters: SmartFilters;
  options: SearchInferenceOptions;
  deadline: number;
}

interface PreparedSearch {
  query: string;
  language: string;
  key?: string;
  deadline: number;
  expiresAt: number;
  controller: AbortController;
  analysis: ReturnType<CatalogDecisions['describe']>;
  results?: Promise<CatalogSearchResults | undefined>;
}

const warmSearchKey = (
  filters: SmartFilters,
  options?: SearchInferenceOptions
) => JSON.stringify([filters, options]);

export class SimilarTitlesTimeout extends Error {}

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
      new SmartStore(path.join(appDataPath(), embeddingCatalog)),
    private readonly decisions?: Pick<
      CatalogDecisions,
      'available' | 'describe' | 'rerank' | 'stop'
    > &
      Partial<Pick<CatalogDecisions, 'warmUp' | 'needsWarmup'>>,
    private readonly tagIndex?: Pick<
      CatalogTagIndex,
      'ready' | 'search' | 'searchMany' | 'refresh'
    > &
      Partial<Pick<CatalogTagIndex, 'scoring' | 'restore'>>
  ) {}
  private retrievalWarning?: string;
  private denseBusy = false;
  private denseWaiters = 0;
  private denseDone?: Promise<void>;
  private closing = false;
  private store?: SmartStore;
  private opening?: Promise<SmartStore>;
  private catalogInitialized?: Promise<number>;
  private restoringTags?: Promise<void>;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private keywordTimer?: NodeJS.Timeout;
  private keywordController?: AbortController;
  private keywordWork?: Promise<void>;
  private keywordWorkerIdle = false;
  private readonly keywordBackfill = new Map<
    string,
    Pick<SmartDocument, 'mediaType' | 'sourceId'>
  >();
  private tagRefreshTimer?: NodeJS.Timeout;
  private tagRefreshController?: AbortController;
  private tagRefreshWork?: Promise<void>;
  private catalogTimer?: NodeJS.Timeout;
  private catalogController?: AbortController;
  private catalogWork?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private warming?: Promise<void>;
  private warmupRetryAt = 0;
  private warmSearch?: PreparedSearch;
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
      take: (limit: number) => SmartMatch[];
      complete: boolean;
      contentComplete?: boolean;
      timedOut?: boolean;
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

  start(): void {
    if (this.closing) return;
    if (!this.enabled()) {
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
      this.stopTagRefresh();
      this.store?.pauseLexical();
      this.runtimeController.abort();
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
      this.engine.stop();
      this.decisions?.stop();
      return;
    }
    if (this.runtimeController.signal.aborted)
      this.runtimeController = new AbortController();
    this.store?.resumeLexical();
    this.scheduleTagRefresh(5_000);
    this.prepareSearchKeywords();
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
    this.warmupRetryAt = 0;
    this.recommendationLists.clear();
    this.catalogCandidates.clear();
    this.similarLists.clear();
    this.relatedEmbeddings.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextRefreshAt = undefined;
    this.controller?.abort();
    this.runtimeController.abort();
    this.stopCatalogRefresh();
    this.stopTagRefresh();
    this.engine.stop();
    this.decisions?.stop();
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
    this.scheduleTagRefresh(0);
    return true;
  }

  private scheduleTagRefresh(wait: number): void {
    if (
      !this.tagIndex ||
      !this.enabled() ||
      this.closing ||
      this.tagRefreshWork
    )
      return;
    if (this.tagRefreshTimer) clearTimeout(this.tagRefreshTimer);
    this.tagRefreshTimer = setTimeout(() => {
      this.tagRefreshTimer = undefined;
      this.refreshTagIndex();
    }, wait);
    this.tagRefreshTimer.unref();
  }

  private stopTagRefresh(): void {
    if (this.tagRefreshTimer) clearTimeout(this.tagRefreshTimer);
    this.tagRefreshTimer = undefined;
    this.tagRefreshController?.abort();
  }

  private refreshTagIndex(): void {
    const index = this.tagIndex;
    if (!index || this.tagRefreshWork || !this.enabled() || this.closing)
      return;
    const controller = new AbortController();
    const { signal } = controller;
    this.tagRefreshController = controller;
    let retrySoon = false;
    this.tagRefreshWork = (async () => {
      const store = await this.open();
      await this.restoringTags;
      signal.throwIfAborted();
      // The one-time text upgrade holds a SQLite writer while the old
      // index is still readable. Defer the initial snapshot publication.
      if (!index.ready && store.lexicalStatus().indexing) {
        retrySoon = true;
        return;
      }
      const changed = await index.refresh(
        store,
        async (labels, batchSignal) => {
          await this.startEngine();
          batchSignal.throwIfAborted();
          return this.engine.embed(labels.map(tagEmbeddingText), batchSignal);
        },
        signal
      );
      if (changed) {
        this.recommendationLists.clear();
        this.similarLists.clear();
      }
    })()
      .catch((error: unknown) => {
        retrySoon =
          error instanceof Error &&
          (error as NodeJS.ErrnoException).code === 'SQLITE_BUSY';
        if (!signal.aborted)
          logger.warn('Local catalog tag index refresh failed', {
            label: 'Smart Search',
            errorMessage: String(error),
          });
      })
      .finally(() => {
        this.tagRefreshWork = undefined;
        this.tagRefreshController = undefined;
        this.unloadWhenIdle();
        this.scheduleTagRefresh(
          signal.aborted || retrySoon ? 5_000 : tagRefreshInterval
        );
      });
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
    this.keywordBackfill.clear();
    this.keywordWorkerIdle = false;
  }

  private queueSearchKeywordBackfill(matches: SmartMatch[]): void {
    if (
      !this.source.fetchKeywords ||
      this.closing ||
      getSettings().main.smartSearchRefreshInterval === 'manual'
    )
      return;
    for (const match of matches.slice(0, searchKeywordBackfillBatch)) {
      const { source, mediaType, sourceId, keywords } = match.document;
      if (source !== this.source.id || keywords !== undefined) continue;
      if (this.keywordBackfill.size >= searchKeywordBackfillLimit) break;
      this.keywordBackfill.set(matchKey(match), { mediaType, sourceId });
    }
    if (this.keywordBackfill.size) {
      if (this.keywordWorkerIdle && this.keywordTimer) {
        clearTimeout(this.keywordTimer);
        this.keywordTimer = undefined;
        this.keywordWorkerIdle = false;
      }
      this.scheduleKeywordEnrichment(keywordBatchInterval);
    }
  }

  private enrichKeywords(): void {
    const fetchKeywords = this.source.fetchKeywords?.bind(this.source);
    if (!fetchKeywords || this.keywordWork || this.closing || !this.enabled())
      return;
    if (this.keywordTimer) clearTimeout(this.keywordTimer);
    this.keywordTimer = undefined;
    this.keywordWorkerIdle = false;
    const controller = new AbortController();
    this.keywordController = controller;
    const { signal } = controller;
    const batchSize = 32;
    let retryAfter = retryInterval;
    this.keywordWork = (async () => {
      const store = await this.open();
      const preferred = [...this.keywordBackfill].slice(
        0,
        searchKeywordBackfillBatch
      );
      const entries = await store.nextKeywordEnrichment(
        this.source.id,
        batchSize,
        preferred.map(([, title]) => title)
      );
      this.keywordWorkerIdle = entries.length === 0;
      for (const [key] of preferred) this.keywordBackfill.delete(key);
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
                keywords,
                true
              );
              stored++;
            })
        );
        if (results.every((result) => result.status === 'rejected')) break;
      }
      if (stored) this.relatedContent.clear();
      if (
        stored > 0 &&
        (entries.length === batchSize || this.keywordBackfill.size)
      )
        retryAfter = keywordBatchInterval;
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

  searchNeedsWarmup(): boolean {
    return (
      this.enabled() &&
      !this.closing &&
      !this.runtimeController.signal.aborted &&
      (!!this.warming ||
        (performance.now() >= this.warmupRetryAt &&
          (!this.store ||
            (this.count > 0 &&
              (!!this.restoringTags ||
                this.engine.phase !== 'ready' ||
                (!gemmaSearchEnabled() &&
                  this.decisions?.needsWarmup === true))))))
    );
  }

  warmUp(
    query?: string,
    language = 'en',
    request?: WarmSearchRequest
  ): Promise<void> {
    if (this.warming) {
      if (query) this.prepareWarmSearch(query, language, request);
      return this.warming;
    }
    if (!this.searchNeedsWarmup()) return Promise.resolve();
    const signal = this.runtimeController.signal;
    const opening = this.open();
    const initialized = this.catalogInitialized ?? this.count;
    const prepareModels = async () => {
      if (!(await initialized) || signal.aborted) return;
      if (gemmaSearchEnabled()) {
        await this.startEngine();
      } else {
        await Promise.allSettled([
          this.startEngine().catch(() => {
            if (!signal.aborted)
              this.warmupRetryAt = performance.now() + 30_000;
          }),
          this.decisions?.warmUp?.(signal),
        ]);
      }
    };
    this.warming = Promise.all([
      opening.then(() => this.restoringTags),
      prepareModels(),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        this.warmupRetryAt = performance.now() + 30_000;
        logger.debug('Local search warmup could not open the catalog', {
          label: 'Smart Search',
          errorMessage: String(error),
        });
      })
      .finally(() => {
        if (!signal.aborted) this.unloadWhenIdle();
        this.warming = undefined;
      });
    if (query) this.prepareWarmSearch(query, language, request);
    return this.warming;
  }

  private prepareWarmSearch(
    query: string,
    language: string,
    request?: WarmSearchRequest
  ): void {
    const decisions = this.decisions;
    const gemma = gemmaSearchEnabled();
    if (!gemma && !decisions?.available) return;
    const previous = this.warmSearch;
    const now = performance.now();
    const key = request && warmSearchKey(request.filters, request.options);
    if (
      previous?.query === query &&
      previous.language === language &&
      previous.key === key &&
      previous.expiresAt > now
    )
      return;
    previous?.controller.abort();
    const controller = new AbortController();
    const runtime = this.runtimeController.signal;
    if (runtime.aborted) return;
    const stop = () => controller.abort(runtime.reason);
    runtime.addEventListener('abort', stop, { once: true });
    const deadline = request?.deadline ?? now + 2000;
    const timer = setTimeout(stop, Math.max(0, deadline - now));
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      runtime.removeEventListener('abort', stop);
    };
    // Share interpretation with the request submitted while the page warms.
    const analysis = Promise.resolve(this.catalogInitialized ?? this.count)
      .then((count) =>
        count && !controller.signal.aborted
          ? gemma
            ? planGemmaSearch(query, language)
            : decisions?.describe(query, controller.signal, language)
          : undefined
      )
      .catch(() => undefined);
    const prepared: PreparedSearch = {
      query,
      language,
      key,
      deadline,
      expiresAt: gemma && request ? deadline : now + (request ? 5000 : 2000),
      controller,
      analysis,
    };
    this.warmSearch = prepared;
    if (request) {
      // Use the time between the warming response and the client's retry for
      // real query work. A model that is still starting falls back to the
      // normal search once it is ready.
      prepared.results = Promise.resolve(this.catalogInitialized ?? this.count)
        .then(async (count) => {
          if (!count || controller.signal.aborted) return undefined;
          await this.startEngine();
          if (controller.signal.aborted || deadline - performance.now() < 650)
            return undefined;
          return this.searchCatalog(
            query,
            request.filters,
            language,
            controller.signal,
            request.options,
            deadline,
            prepared
          );
        })
        .then((result) => {
          if (gemma)
            prepared.expiresAt = Math.min(deadline, performance.now() + 5000);
          return result;
        })
        .catch(() => undefined)
        .finally(cleanup);
    } else {
      void analysis.finally(cleanup);
    }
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
    const initialized = store.initialize();
    this.catalogInitialized = initialized;
    this.opening = (async () => {
      try {
        this.count = await initialized;
        const [saved, popular] = await Promise.all([
          store.getState('cursor'),
          store.getState('popularBootstrapCursor'),
        ]);
        this.cursor = saved ? (JSON.parse(saved) as Cursor) : undefined;
        this.popularCursor =
          popular && popular !== 'complete'
            ? { ...JSON.parse(popular), totalPages: 25 }
            : undefined;
        if (this.enabled() && this.tagIndex?.restore) {
          const signal = this.runtimeController.signal;
          // Title and synopsis lookups can start while SQLite reads the tags.
          this.restoringTags = this.tagIndex
            .restore(store, signal)
            .then(() => undefined)
            .catch((error: unknown) => {
              if (!signal.aborted)
                logger.warn('Local catalog tag snapshot could not be loaded', {
                  label: 'Smart Search',
                  errorMessage: String(error),
                });
            })
            .finally(() => {
              this.restoringTags = undefined;
            });
        }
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
      this.catalogInitialized = undefined;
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
      const text = documentEmbeddingText(document);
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
    return this.runDenseScan(
      () =>
        store.search(requestedVector, requestedFilters, limit, signal, true),
      signal
    );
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
    signal?: AbortSignal,
    options?: SearchInferenceOptions,
    deadline?: number
  ): Promise<CatalogSearchResults> {
    signal?.throwIfAborted();
    if (!this.enabled()) return { matches: [] };
    const prepared = this.warmSearch;
    const matchesPrepared =
      prepared?.query === query &&
      prepared.language === (language ?? 'en') &&
      prepared.expiresAt > performance.now() &&
      (prepared.key === undefined ||
        prepared.key === warmSearchKey(filters, options));
    if (matchesPrepared && prepared.results) {
      const completed = await prepared.results;
      signal?.throwIfAborted();
      if (this.warmSearch === prepared) this.warmSearch = undefined;
      if (completed) return completed;
    } else {
      this.warmSearch = undefined;
    }
    if (!matchesPrepared) prepared?.controller.abort();
    return this.searchCatalog(
      query,
      filters,
      language,
      signal,
      options,
      deadline,
      matchesPrepared && !prepared.results ? prepared : undefined
    );
  }

  private async searchCatalog(
    query: string,
    filters: SmartFilters,
    language: string | undefined,
    signal: AbortSignal | undefined,
    options: SearchInferenceOptions | undefined,
    deadline: number | undefined,
    prepared?: PreparedSearch
  ): Promise<CatalogSearchResults> {
    const firstQuery = prepared !== undefined;
    this.prepareSearchKeywords();
    const store = await this.open().catch(() => undefined);
    const optional = async <T>(
      work: (
        stageSignal: AbortSignal | undefined,
        milliseconds: number
      ) => Promise<T>,
      fallback: T,
      maximum: number,
      reserve = 100
    ): Promise<T> => {
      if (deadline === undefined) return work(signal, maximum);
      // Leave room for rank materialization and the route's card hydration.
      const timeout = Math.min(
        maximum,
        Math.floor(deadline - performance.now() - reserve)
      );
      signal?.throwIfAborted();
      if (timeout <= 0) return fallback;
      const stage = new AbortController();
      const cancel = () => stage.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        return await withDeadline(work(stage.signal, timeout), timeout);
      } catch {
        stage.abort();
        signal?.throwIfAborted();
        return fallback;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    };
    try {
      const gemma = gemmaSearchEnabled();
      const decisions = this.decisions;
      const warming =
        store &&
        performance.now() >= this.warmupRetryAt &&
        withDeadline(
          this.startEngine(),
          deadline === undefined ? 2000 : 550
        ).then(
          () => true,
          () => false
        );
      const analysis = gemma
        ? planGemmaSearch(query, language ?? 'en', filters.mediaType)
        : store && decisions
          ? await optional(
              async (stage) => {
                const warming = firstQuery
                  ? await prepared.analysis
                  : undefined;
                return warming ?? decisions.describe(query, stage, language);
              },
              undefined,
              firstQuery ? 950 : 850
            )
          : undefined;
      const originalTopic = searchTopic(query);
      const request = analysis ?? { topic: originalTopic };
      const intent = catalogSearchQuery(request, filters, options);
      const topic = intent.useFormat ? request.topic : originalTopic;
      const keywordTopic = catalogKeywordTopic(
        topic,
        intent.keywordGenreWording
      );
      const embedding = (async () => {
        if (!store) return [];
        if (!(await warming))
          throw new Error('Local embedding model is unavailable');
        signal?.throwIfAborted();
        const vectors = await optional(
          (stage, milliseconds) =>
            this.engine.embed(
              [queryEmbeddingText(topic)],
              stage ?? AbortSignal.timeout(milliseconds),
              milliseconds
            ),
          [],
          gemma ? gemmaSearchBudgetMs : 3000,
          gemma || decisions?.available ? 750 : 100
        );
        return vectors.map(quantize);
      })();
      // Leave space for a useful rerank on the first cold query. Keep
      // completed sources when a slower FTS or vector lookup runs out of time.
      const coldRetrievalMaximum =
        firstQuery && decisions?.available
          ? Math.max(115, prepared.deadline - performance.now() - 420)
          : 850;
      const retrieve = (
        work: (stage?: AbortSignal) => Promise<SmartMatch[]>,
        rerankReserve = 0,
        maximum = 850
      ) => {
        const reserve =
          deadline === undefined
            ? 220
            : Math.max(
                rerankReserve,
                Math.min(
                  220,
                  Math.max(0, Math.floor((deadline - performance.now()) / 2))
                )
              );
        return optional(work, undefined, Math.min(850, maximum), reserve).catch(
          () => undefined
        );
      };
      const constraints = intent.filters;
      const canUseFallback = () =>
        !!this.source.searchRelated &&
        getSettings().main.smartSearchLiveKeywords !== false &&
        this.source.canSearchRelated?.(topic) !== false;
      const upstream = () =>
        this.startSearchFallback(
          topic,
          constraints,
          language,
          signal,
          deadline === undefined
            ? searchFallbackTimeout
            : Math.min(400, Math.floor(deadline - performance.now() - 140))
        );
      const canUsePlotEvidence =
        plotEvidenceTerms(topic).length >= minimumPlotEvidenceTerms;
      const canUseKeywordEvidence =
        !intent.wantsShorts && plotEvidenceTerms(keywordTopic).length >= 2;
      const requiredFallback =
        !canUseKeywordEvidence && !canUsePlotEvidence && canUseFallback()
          ? upstream()
          : undefined;
      const localKeywords = store
        ? retrieve(
            (stage) =>
              store.searchKeywords(keywordTopic, constraints, 100, stage),
            0,
            coldRetrievalMaximum
          )
        : Promise.resolve([]);
      const keywordCheck = localKeywords.then((tags) => {
        const evidence = canUseKeywordEvidence
          ? localKeywordEvidence(keywordTopic, tags ?? [])
          : new Map<string, number>();
        // If plot evidence cannot change the decision, there is no need to
        // finish the lexical scan before starting a required provider lookup.
        const fallback =
          requiredFallback ??
          (!canUsePlotEvidence && !evidence.size && canUseFallback()
            ? upstream()
            : undefined);
        return { evidence, fallback };
      });
      const localText = Promise.all([
        store
          ? retrieve(
              (stage) => store.searchLexical(topic, constraints, 100, stage),
              0,
              coldRetrievalMaximum
            )
          : [],
        localKeywords,
        store && intent.wantsShorts
          ? retrieve((stage) =>
              store.searchCatalogTags(['short film'], constraints, stage, 250)
            )
          : [],
      ]);
      const tagIndex = this.tagIndex;
      const pendingSemantic = embedding
        .then(async ([vector]) => {
          if (!store || !vector) return { vector, dense: [], tagNeighbors: [] };
          const tags = tagIndex
            ? retrieve(
                async (stage) => {
                  await this.restoringTags;
                  return tagIndex.search(
                    store,
                    { vector, genreHint: intent.genreHint },
                    constraints,
                    96,
                    stage
                  );
                },
                0,
                coldRetrievalMaximum
              )
            : Promise.resolve([]);
          // On the first request the tag snapshot provides an in-memory
          // shortlist. Give it a head start before the full SQLite scan
          // competes with loading those candidates from cold pages.
          const readyTags =
            prepared?.results && tagIndex ? await tags : undefined;
          // A fresh full-catalog scan competes with the ranker for cold pages.
          // With a useful slate ready, start it only if it can finish before
          // the time reserved for ranking.
          const rankReserve = firstQuery && decisions?.available ? 660 : 0;
          const waitForDense =
            (readyTags?.length ?? 0) < searchShortlistSize ||
            deadline === undefined ||
            deadline - performance.now() >= rankReserve + 240;
          const [dense, tagNeighbors] = await Promise.all([
            waitForDense
              ? retrieve(
                  (stage) => this.searchDense(vector, constraints, 1024, stage),
                  rankReserve,
                  coldRetrievalMaximum
                )
              : Promise.resolve(undefined),
            tags,
          ]);
          return { vector, dense, tagNeighbors };
        })
        .catch(() => undefined);
      const [lexical, tags, shortTags] = await localText;
      signal?.throwIfAborted();
      const { evidence: keywordEvidence, fallback: keywordFallback } =
        await keywordCheck;
      const allowFallback = !!keywordFallback || canUseFallback();
      const evidence = localSearchEvidence(topic, lexical ?? [], tags ?? []);
      const earlyFallback =
        keywordFallback ??
        (allowFallback && !evidence.size && !keywordEvidence.size
          ? upstream()
          : undefined);
      const semantic = await pendingSemantic;
      signal?.throwIfAborted();
      const vector = semantic?.vector;
      const dense = semantic?.dense ?? [];
      const fallback =
        earlyFallback ??
        (allowFallback &&
        !hasStrongLocalResults(dense, evidence) &&
        !hasStrongLocalKeywords(dense, keywordEvidence)
          ? upstream()
          : undefined);
      const { documents, failed } = (await fallback) ?? {
        documents: [],
        failed: false,
      };
      signal?.throwIfAborted();
      this.retrievalWarning =
        !store ||
        failed ||
        [
          semantic?.dense,
          semantic?.tagNeighbors,
          lexical,
          tags,
          shortTags,
        ].some((result) => result === undefined)
          ? 'Some search sources are unavailable; showing available results.'
          : undefined;
      const ordered = await rankCatalogMatches(
        intent,
        {
          vector,
          dense,
          lexical: lexical ?? [],
          tags: tags ?? [],
          shortTags: shortTags ?? [],
          tagNeighbors: semantic?.tagNeighbors ?? [],
          scoreCatalogTags:
            vector && this.tagIndex?.scoring?.(vector, intent.genreHint),
          remote: documents
            .filter((document) => matchesFilters(document, constraints))
            .map((document) => ({ document, score: 0 })),
        },
        store,
        signal
      );
      // A query submitted during warmup has already spent part of its
      // visible time. Keep real tags and fit as much plot as it can process.
      const fitBudget =
        firstQuery && deadline !== undefined
          ? Math.max(
              310,
              Math.min(
                semantic?.vector && semantic.dense === undefined ? 510 : 630,
                prepared.deadline - performance.now()
              )
            )
          : 1100;
      // A prepared search can use more of the initial request budget for
      // inference because its retry hydrates cards. Size the prompt with
      // extra headroom so the model can finish under a tight deadline.
      const preparedFit = prepared?.results !== undefined;
      const gemmaRanking = gemma && ordered.length > 1;
      const ranked = gemma
        ? await rankWithGemma(query, constraints, ordered, signal)
        : decisions && ordered.length
          ? await optional(
              (stage, milliseconds) =>
                decisions.rerank(
                  topic,
                  ordered,
                  stage,
                  Math.min(milliseconds - (preparedFit ? 55 : 0), fitBudget)
                ),
              ordered,
              1_100,
              preparedFit ? 45 : 100
            )
          : ordered;
      signal?.throwIfAborted();
      if (store) this.queueSearchKeywordBackfill(ranked);
      return {
        matches: ranked.slice(0, searchShortlistSize),
        ranking: gemmaRanking ? 'gemma' : undefined,
        inferredFilters: intent.inferredFilters,
      };
    } finally {
      this.unloadWhenIdle();
    }
  }

  private startSearchFallback(
    query: string,
    filters: SmartFilters,
    language?: string,
    signal?: AbortSignal,
    wait = searchFallbackTimeout
  ) {
    if (wait <= 0 || signal?.aborted)
      return Promise.resolve({ documents: [], failed: false });
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(wait);
    const abort = () => controller.abort(signal?.reason);
    const timeout = () => controller.abort(deadline.reason);
    signal?.addEventListener('abort', abort, { once: true });
    deadline.addEventListener('abort', timeout, { once: true });
    return (async () => {
      try {
        const documents = await withDeadline(
          this.source.searchRelated?.(
            query,
            filters,
            language,
            controller.signal
          ) ?? Promise.resolve([]),
          wait + 50
        );
        return { documents, failed: false };
      } catch {
        return { documents: [], failed: !deadline.aborted };
      } finally {
        signal?.removeEventListener('abort', abort);
        deadline.removeEventListener('abort', timeout);
      }
    })();
  }

  async indexedTitleCards(
    type: SmartMediaType,
    ids: string[],
    locale: string,
    signal?: AbortSignal
  ): Promise<SmartDocument[]> {
    if (
      !this.enabled() ||
      !this.store ||
      this.source.id !== 'tmdb' ||
      !/^en(?:-us)?$/i.test(locale)
    )
      return [];
    return this.store.findDocuments('tmdb', type, ids, signal);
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
            [documentEmbeddingText(document)],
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
      .embed(
        [...missing.values()].map(documentEmbeddingText),
        AbortSignal.timeout(900)
      )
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
      limit = 30,
      mode = 'similar',
      indexedOnly = false,
      deadline,
    }: {
      limit?: number;
      mode?: Extract<RecommendationMode, 'similar' | 'related'>;
      indexedOnly?: boolean;
      deadline?: number;
    } = {}
  ): Promise<SmartMatch[]> {
    const applied = { ...filters, mediaType: filters.mediaType ?? type };
    const enabled = this.enabled();
    const seedDeadline = performance.now() + interactiveSeedTimeout;
    // Use the ratings version from the same store for a cold shelf and the
    // Browse request that follows it.
    const store =
      enabled && !this.closing
        ? (this.store ??
          (await withDeadline(this.open(), interactiveSeedTimeout).catch(
            () => undefined
          )))
        : undefined;
    const key = JSON.stringify([
      type,
      id,
      applied,
      language,
      enabled,
      mode,
      indexedOnly,
      await store?.ratingsVersion?.(),
    ]);
    let plan = this.similarLists.get(key);
    if (!plan) {
      plan = this.prepareSimilar(store, type, id, applied, language, {
        mode,
        indexedOnly,
        deadline,
        seedDeadline,
      });
      this.similarLists.set(key, plan);
      const pending = plan;
      void pending.then(
        ({ complete, contentComplete, timedOut }) => {
          if (
            (timedOut || (complete && contentComplete === false)) &&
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
      const { take, complete, timedOut } = await pending;
      const matches = take(limit);
      if (!matches.length || (!complete && !timedOut)) drop();
      if (!matches.length && timedOut)
        throw new SimilarTitlesTimeout('Similar-title evidence took too long');
      return matches;
    } catch (error) {
      drop();
      throw error;
    }
  }

  private async fetchRelatedWithinBudget(
    type: SmartMediaType,
    id: string,
    language?: string
  ): Promise<RelatedDocument[]> {
    if (!this.source.fetchRelated) return [];
    const deadline = AbortSignal.timeout(relatedFallbackTimeout);
    // Sources that support cancellation can return feeds that finished in time.
    return withDeadline(
      this.source.fetchRelated(type, id, language, deadline),
      relatedFallbackTimeout + 25
    );
  }

  private async audienceAffinityCandidates(
    store: SmartStore,
    seed: SmartDocument,
    limit?: number
  ): Promise<SmartMatch[]> {
    const signal = AbortSignal.timeout(audienceAffinityBudget);
    const lookup =
      seed.mediaType === 'movie'
        ? readFilmAffinity(
            path.join(appDataPath(), filmAffinityFilename),
            store,
            seed,
            signal,
            limit
          )
        : readSeriesAffinity(store, seed.source, seed.sourceId, limit, signal);
    return (
      (await withDeadline(lookup, audienceAffinityBudget).catch(
        () => undefined
      )) ?? []
    );
  }

  private async prepareSimilar(
    store: SmartStore | undefined,
    type: SmartMediaType,
    id: string,
    filters: SmartFilters,
    language: string | undefined,
    {
      mode,
      indexedOnly,
      deadline,
      seedDeadline,
    }: {
      mode: Extract<RecommendationMode, 'similar' | 'related'>;
      indexedOnly: boolean;
      deadline?: number;
      seedDeadline: number;
    }
  ) {
    let timedOut = false;
    const remaining = (reserve = similarRankingReserve) =>
      (deadline ?? Infinity) - performance.now() - reserve;
    const availableBy = async <T>(
      work: T | Promise<T>,
      fallback: T,
      reserve?: number
    ): Promise<T> => {
      if (deadline === undefined) return work;
      try {
        return await withDeadline(
          Promise.resolve(work),
          Math.max(0, remaining(reserve))
        );
      } catch {
        timedOut = true;
        return fallback;
      }
    };
    const eligible = (doc: SmartDocument) =>
      matchesFilters(doc, filters) &&
      (doc.mediaType !== type || doc.sourceId !== id);
    const loadRelated = async () =>
      (await this.fetchRelatedWithinBudget(type, id, language)).filter(
        eligible
      );
    let relatedLookup: Promise<RelatedDocument[]> | undefined;
    const relatedFromSource = () =>
      (relatedLookup ??= loadRelated().catch(() => []));
    // Related mode always uses the provider for an indexed seed. Fetch it
    // while local retrieval runs rather than putting the network behind it.
    if (mode === 'related' && !indexedOnly) void relatedFromSource();
    const seed =
      store && this.enabled() && !this.closing
        ? await withDeadline(
            indexedOnly
              ? store.find(this.source.id, type, id)
              : this.seed(type, id, this.engine.phase !== 'ready', () => {
                  if (remaining() <= 0) return;
                  void relatedFromSource();
                  // Return provider results promptly when inference is cold,
                  // while preparing this explicitly requested title for
                  // later local recommendations.
                  if (this.engine.phase !== 'ready')
                    void this.seed(type, id).catch(() => undefined);
                }),
            Math.max(0, seedDeadline - performance.now())
          ).catch(() => undefined)
        : undefined;
    if (!seed || !store) {
      const remote = indexedOnly ? [] : await relatedFromSource();
      const rank = createRecommendationRanker(
        [{ recency: 0, local: [], remote }],
        new Map(),
        [],
        mode
      );
      return {
        take: rank,
        complete: !this.enabled(),
      };
    }

    if (mode === 'related' && !indexedOnly) void relatedFromSource();
    const neighborhood = availableBy(
      store
        .searchNeighbors(
          [seed.vector],
          filters,
          extendedRecommendationNeighbors,
          {
            retain: extendedRecommendationNeighbors,
            preferAudience: true,
            fullScan: (scan) => this.runDenseScan(scan),
          }
        )
        .then(
          ([matches]) => matches,
          () => undefined
        ),
      undefined
    );
    // Both TV signals depend on the same graph read. Resolve them together so
    // a slow graph does not selectively drop the corroborating evidence.
    const series =
      mode === 'similar' && type === 'tv' && filters.mediaType === 'tv'
        ? availableBy(
            readSeriesRecommendations(store, this.source.id, id).catch(
              () => null
            ),
            null
          )
        : undefined;
    const localLinks = availableBy(
      (series
        ? series.then((result) => result?.catalog ?? [])
        : readCatalogRecommendations(store, this.source.id, type, id)
      ).then(
        (matches) => matches.filter(({ document }) => eligible(document)),
        () => []
      ),
      []
    );
    const similarMovie =
      mode === 'similar' && type === 'movie' && filters.mediaType === 'movie';
    const audienceAffinity = series
      ? series.then((result) => result?.affinity ?? [])
      : similarMovie
        ? this.audienceAffinityCandidates(store, seed.document)
        : [];
    const tagNeighbors = availableBy(
      this.tagNeighbors(
        store,
        seed.document,
        filters,
        similarMovie ? similarMovieTagNeighbors : undefined,
        () => remaining() > 0
      ),
      []
    );
    // Popularity can narrow a second scan without narrowing the main pool.
    // Start it after the main scan so optional work cannot hold that scan up.
    const audienceNeighbors = similarMovie
      ? neighborhood
          .then((matches) => {
            if (!matches?.length) return [];
            this.runtimeController.signal.throwIfAborted();
            const signal = AbortSignal.timeout(similarMovieAudienceBudget);
            return this.runDenseScan(
              () =>
                store.searchAudienceNeighbors(
                  seed.vector,
                  {
                    ...filters,
                    minVotes: Math.max(450, filters.minVotes ?? 0),
                    minRating: Math.max(6.3, filters.minRating ?? 0),
                  },
                  similarMovieAudienceNeighbors,
                  signal
                ),
              signal
            );
          })
          .catch(() => [])
      : [];
    const localText = availableBy(
      this.findRelatedContent(store, seed.document, filters),
      { lexical: [], keywords: [], complete: false }
    );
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
    const remote = availableBy(
      needsProvider().then((needed) =>
        needed && remaining() > 0 ? relatedFromSource() : []
      ),
      []
    );
    const remoteVectors = availableBy(
      remote.then((documents) =>
        documents.length && remaining() > 0
          ? this.embedRelated(store, type, documents, true).catch(() => [])
          : []
      ),
      []
    );
    const [
      indexedNeighbors,
      local,
      catalog,
      content,
      tags,
      audience,
      affinity,
    ] = await Promise.all([
      neighborhood,
      localNeighbors,
      localLinks,
      localText,
      tagNeighbors,
      availableBy(audienceNeighbors, []),
      availableBy(audienceAffinity, []),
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
      tagNeighbors: tags.filter(keep),
      audienceNeighbors: audience.filter(keep),
      audienceAffinity: affinity.filter(keep),
    };
    const [vectors, related, relatedVectors] = await Promise.all([
      availableBy(
        this.candidateVectors(store, [pool]).catch(
          () => new Map<string, Buffer>()
        ),
        new Map<string, Buffer>(),
        similarResponseReserve
      ),
      remote,
      remoteVectors,
    ]);
    pool.remote = related;
    related.forEach((doc, index) => {
      const vector = relatedVectors[index];
      if (vector)
        vectors.set(recommendationKey(doc.mediaType, doc.sourceId), vector);
    });

    const hydrated = await availableBy(
      this.hydrateRecommendationPools(store, [pool]),
      { pools: [pool], complete: false },
      similarResponseReserve
    );
    const rank = createRecommendationRanker(hydrated.pools, vectors, [], mode);
    return {
      take: rank,
      complete: !!indexedNeighbors,
      contentComplete:
        content.complete && hydrated.complete && (await series) !== null,
      timedOut,
    };
  }

  private async tagNeighbors(
    store: SmartStore,
    seed: SmartDocument,
    filters: SmartFilters,
    limit = 64,
    stillTimely: () => boolean
  ): Promise<SmartMatch[]> {
    await this.restoringTags;
    if (!stillTimely()) return [];
    return (
      this.tagIndex
        ?.search(store, { seed }, filters, limit, this.runtimeController.signal)
        .catch(() => []) ?? []
    );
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
    for (const {
      local,
      remote,
      catalog,
      lexical,
      keywords,
      tagNeighbors,
      audienceNeighbors,
      audienceAffinity,
      wider,
    } of pools) {
      for (const { document } of local) add(document);
      for (const { document } of wider ?? []) add(document);
      for (const document of remote) add(document);
      for (const { document } of catalog ?? []) add(document);
      for (const { document } of lexical ?? []) add(document);
      for (const { document } of keywords ?? []) add(document);
      for (const { document } of tagNeighbors ?? []) add(document);
      for (const { document } of audienceNeighbors ?? []) add(document);
      for (const { document } of audienceAffinity ?? []) add(document);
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
      tagNeighbors: pool.tagNeighbors?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
      audienceNeighbors: pool.audienceNeighbors?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
      audienceAffinity: pool.audienceAffinity?.map((match) => ({
        ...match,
        document: copy(match.document),
      })),
    }));
    try {
      const candidates = [...documents.values()];
      const signal = AbortSignal.timeout(1000);
      await withDeadline(
        Promise.all([
          store.hydrateKeywords(candidates, signal),
          store.hydrateRatings?.(candidates, signal),
        ]),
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
      deadline,
    }: {
      localOnly?: boolean;
      dismissed?: readonly RecommendationSeed[];
      exclude?: readonly RecommendationSeed[];
      supplemental?: readonly RecommendationSeed[];
      preview?: boolean;
      limit?: number;
      deadline?: number;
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
      await this.store?.ratingsVersion?.(),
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
        supplemental,
        deadline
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
    supplemental: readonly RecommendationSeed[],
    deadline?: number
  ) {
    // The HTTP server can accept Discover requests before the startup
    // task opens the index. Join its in-progress open instead of reporting
    // that there are no recommendations.
    const store = await this.open().catch(() => undefined);
    if (!store) return { take: () => [], complete: false };
    let complete = true;
    const availableBy = async <T>(
      work: Promise<T>,
      fallback: T,
      reserve = 350
    ): Promise<T> => {
      if (deadline === undefined) return work;
      try {
        return await withDeadline(
          work,
          Math.max(0, deadline - performance.now() - reserve)
        );
      } catch {
        // Departing requests keep completed lanes. The existing readers can
        // still fill their per-seed caches for the next request.
        complete = false;
        return fallback;
      }
    };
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
    const catalog = {
      movie: availableBy(catalogByType('movie'), undefined),
      tv: availableBy(catalogByType('tv'), undefined),
    };
    const tagSeeds = sources.flatMap(({ indexed }) =>
      indexed ? [{ seed: indexed.document }] : []
    );
    const tagIndex = this.tagIndex;
    const tagLists =
      tagSeeds.length && tagIndex
        ? availableBy(
            Promise.resolve(this.restoringTags)
              .then(() =>
                tagIndex.searchMany(
                  store,
                  tagSeeds,
                  filters,
                  64,
                  this.runtimeController.signal
                )
              )
              .then(
                (lists) =>
                  new Map(lists.map((list, i) => [tagSeeds[i].seed, list]))
              )
              .catch(() => undefined),
            undefined
          )
        : undefined;
    const supplements = Promise.all(
      sources.map(
        async ({ type, id, indexed, basis, discoveryOnly }, index) => {
          const [links, content, newTags, audienceAffinity] = await Promise.all(
            [
              catalog[type],
              indexed
                ? availableBy(
                    this.findRelatedContent(store, indexed.document, filters),
                    { lexical: [], keywords: [], complete: false }
                  )
                : { lexical: [], keywords: [], complete: true },
              tagLists,
              indexed &&
              !discoveryOnly &&
              isPersonalRecommendation(basis) &&
              index < personalizedAffinitySeeds
                ? availableBy(
                    this.audienceAffinityCandidates(
                      store,
                      indexed.document,
                      type === 'movie' ? 80 : 40
                    ),
                    []
                  )
                : [],
            ]
          );
          return {
            catalog: links?.get(id) ?? [],
            ...content,
            tagNeighbors: (indexed && newTags?.get(indexed.document)) || [],
            audienceAffinity,
          };
        }
      )
    );
    const remote = Promise.all(
      sources.map(({ type, id }, index) =>
        !localOnly && index < 3 && this.source.fetchRelated
          ? availableBy(
              this.fetchRelatedWithinBudget(type, id, language).catch(() => []),
              []
            )
          : []
      )
    );
    const seedsBySource = await Promise.all(
      sources.map(
        ({ type, id, indexed }, index) =>
          indexed ??
          (!localOnly && index < 3
            ? availableBy(
                withDeadline(this.seed(type, id), interactiveSeedTimeout).catch(
                  () => undefined
                ),
                undefined
              )
            : undefined)
      )
    );
    const vectors = seedsBySource.flatMap((seed) =>
      seed ? [seed.vector] : []
    );
    const localPools = vectors.length
      ? await availableBy(
          store
            .searchNeighbors(
              vectors,
              filters,
              extendedRecommendationNeighbors,
              {
                retain: extendedRecommendationNeighbors,
                fullScan: (scan) => this.runDenseScan(scan),
              }
            )
            .catch(() => {
              complete = false;
              return [];
            }),
          []
        )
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
      const { catalog, lexical, keywords, tagNeighbors, audienceAffinity } =
        localSupplements[index];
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
        tagNeighbors: tagNeighbors.filter(keep),
        audienceAffinity: audienceAffinity.filter(keep),
      };
    });

    const negative = dismissed.slice(0, 12);
    const [candidateVectors, hydrated] = await Promise.all([
      availableBy(
        this.candidateVectors(store, pools, negative).catch(() => {
          complete = false;
          return new Map<string, Buffer>();
        }),
        new Map<string, Buffer>(),
        110
      ),
      availableBy(
        this.hydrateRecommendationPools(store, pools),
        { pools, complete: false },
        110
      ),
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
      await this.store?.ratingsVersion?.(),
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
        const candidates = groups.flat().map((document) => ({ ...document }));
        await store.hydrateRatings?.(candidates, AbortSignal.timeout(1000));
        const byId = new Map<string, SmartMatch>();
        for (const doc of candidates) {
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
    this.stopTagRefresh();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.controller?.abort();
    this.runtimeController.abort();
    this.engine.stop();
    this.decisions?.stop();
    await this.inFlight;
    await this.keywordWork;
    await this.catalogWork;
    await this.tagRefreshWork;
    await this.warming;
    await this.opening?.catch(() => undefined);
    await this.restoringTags;
    await this.store?.close();
    this.store = undefined;
  }
}
export default new SmartSearchService(
  undefined,
  undefined,
  undefined,
  undefined,
  new CatalogDecisions(
    new DecisionEngine(() => getSettings().main.smartSearchDevice || 'auto')
  ),
  new CatalogTagIndex()
);
