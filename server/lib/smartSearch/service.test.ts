import { getSettings } from '@server/lib/settings';
import { mkdtemp, rm } from 'fs/promises';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'os';
import path from 'path';
import { ratingEvidence } from './recommendations';
import {
  SmartSearchService,
  hasStrongLocalResults,
  localSearchEvidence,
  searchRerankShortlist,
} from './service';
import type { SmartMatch } from './store';
import { SmartStore, documentHash } from './store';
import type { MetadataSource, SmartDocument } from './types';
import { quantize } from './vectors';

const document: SmartDocument = {
  source: 'tmdb',
  sourceId: '12',
  mediaType: 'movie',
  title: 'Example',
  overview: 'A mystery',
  originalLanguage: 'fr',
  year: 2020,
  genreIds: [9648],
  voteAverage: 7,
  voteCount: 100,
  popularity: 1,
  card: { id: 12 },
};
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for indexing');
};

it('requires both retrieval agreement and plot evidence to skip fallback', () => {
  const query = 'a lonely traveller discovers a hidden valley during winter';
  const strong = {
    document: {
      ...document,
      overview: 'A lonely traveller discovers a hidden valley in winter.',
    },
    score: 0.7,
  };
  const dense = [
    strong,
    ...Array.from({ length: 9 }, (_, i) => ({
      document: { ...document, sourceId: String(i + 20) },
      score: 0.6,
    })),
  ];
  const evidence = localSearchEvidence(query, [strong], []);
  assert.equal(hasStrongLocalResults(dense, evidence), true);
  assert.equal(
    hasStrongLocalResults(dense, localSearchEvidence(query, [], [strong])),
    false
  );
  assert.equal(localSearchEvidence('hidden valley', [strong], []).size, 0);
  assert.equal(
    localSearchEvidence(query, [{ ...strong, document }], []).size,
    0
  );
  assert.equal(
    hasStrongLocalResults(
      dense.map((match) => ({ ...match, score: 0.7 })),
      evidence
    ),
    false
  );
});

it('starts required fallback before the vector scan finishes', async () => {
  let finishDense: () => void = () => undefined;
  const pendingDense = new Promise<void>((resolve) => {
    finishDense = resolve;
  });
  let started = false;
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async searchRelated() {
      started = true;
      return [document];
    },
  };
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<SmartMatch[]>;
      searchKeywords: () => Promise<SmartMatch[]>;
    }>;
    searchDense: () => Promise<SmartMatch[]>;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => {
    await pendingDense;
    return [];
  };
  const search = service.search(
    'a detective searches for a missing traveller',
    {}
  );
  try {
    await waitFor(() => started);
    finishDense();
    const matches = await search;
    assert.equal(matches[0]?.document.sourceId, document.sourceId);
  } finally {
    finishDense();
    await search.catch(() => undefined);
    await service.close();
  }
});

it('keeps independently strong plot matches and spends the full budget on short queries', () => {
  const candidates: SmartMatch[] = Array.from({ length: 45 }, (_, index) => ({
    document: { ...document, sourceId: String(index) },
    score: 1 / (index + 1),
    methods: ['semantic'],
  }));
  candidates[26].methods = ['semantic', 'lexical'];
  candidates[27].methods = ['tmdb-keyword'];
  candidates[28].methods = ['lexical'];
  const dense = [candidates[29]];
  const plot = searchRerankShortlist(candidates, dense, 8, 40);
  const judged = plot.candidates.slice(0, plot.limit);

  assert.equal(plot.limit, 30);
  for (const item of candidates.slice(26, 40)) assert.ok(judged.includes(item));
  assert.equal(judged.includes(candidates[25]), false);
  assert.deepEqual(new Set(plot.candidates), new Set(candidates));
  assert.deepEqual(searchRerankShortlist(candidates, dense, 2, 40), {
    candidates,
    limit: 40,
  });
  assert.deepEqual(searchRerankShortlist(candidates, dense, 8, 24), {
    candidates,
    limit: 24,
  });
});

it('treats missing ratings as neutral and shrinks ratings with few votes', () => {
  assert.equal(
    ratingEvidence({ ...document, voteAverage: 0, voteCount: 0 }),
    0
  );
  const veryFew = ratingEvidence({
    ...document,
    voteAverage: 10,
    voteCount: 1,
  });
  const established = ratingEvidence({
    ...document,
    voteAverage: 8,
    voteCount: 1000,
  });
  assert.ok(veryFew > 0 && veryFew < established);
  assert.ok(
    ratingEvidence({ ...document, voteAverage: 4, voteCount: 1000 }) < 0
  );
});

describe('smart search lifecycle', () => {
  it('opens the existing index for the first Discover request', async () => {
    const store = new SmartStore(':memory:');
    await store.initialize();
    await store.upsert(document, quantize([1, 0]));
    await store.upsert(
      { ...document, sourceId: '13', title: 'Related' },
      quantize([1, 0])
    );
    const engine = {
      phase: 'idle' as const,
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed() {
        throw new Error('Indexed seeds do not need new embeddings');
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => store
    );
    try {
      const matches = await service.recommendations(
        [{ type: 'movie', id: '12' }],
        {}
      );
      assert.deepEqual(
        matches.map((match) => match.document.sourceId),
        ['13']
      );
    } finally {
      await service.close();
    }
  });

  it('restarts an in-progress index when the inference device changes', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'smart-reconfigure-')
    );
    let enabled = true;
    let starts = 0;
    let stops = 0;
    let pages = 0;
    const engine = {
      phase: 'idle' as 'idle' | 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        starts++;
        this.phase = 'ready';
      },
      stop() {
        stops++;
        this.phase = 'idle';
      },
      async embed() {
        return [];
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return document;
      },
      async fetchPage(_type, _from, _to, _page, signal) {
        assert.ok(signal);
        pages++;
        if (pages > 1) throw new Error('stop test');
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener('abort', () => resolve(), { once: true });
        });
        signal.throwIfAborted();
        return { documents: [], totalPages: 0 };
      },
    };
    const service = new SmartSearchService(
      () => enabled,
      engine,
      source,
      () => new SmartStore(path.join(directory, 'index.sqlite'))
    );
    try {
      service.start();
      await waitFor(() => pages === 1);
      service.reconfigure();
      await waitFor(() => pages > 1);
      assert.equal(starts, 2);
      assert.equal(stops, 1);
    } finally {
      enabled = false;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('starts only when enabled and resumes after a failed page', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-service-'));
    const filename = path.join(directory, 'index.sqlite');
    let enabled = false,
      calls = 0,
      embeds = 0;
    const engine = {
      phase: 'idle' as 'idle' | 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        this.phase = 'ready';
      },
      stop() {
        this.phase = 'idle';
      },
      async embed(texts: string[]) {
        embeds += texts.length;
        return texts.map(() => [1, 0]);
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return document;
      },
      async fetchPage() {
        calls++;
        if (calls > 1) throw new Error('offline');
        return {
          documents: [
            document,
            { ...document, sourceId: '13', title: 'Another film' },
          ],
          totalPages: 1,
        };
      },
    };
    const service = new SmartSearchService(
      () => enabled,
      engine,
      source,
      () => new SmartStore(filename)
    );
    try {
      service.start();
      assert.equal(calls, 0);
      enabled = true;
      service.start();
      await waitFor(() => !!service.status().error);
      assert.equal(service.status().count, 2);
      assert.equal(embeds, 2);
      assert.equal(
        (await service.search('mystery', { language: 'fr' })).length,
        2
      );
      const recommendations = await service.recommendations(
        [{ type: 'movie', id: '12' }],
        {}
      );
      assert.deepEqual(
        recommendations.map((item) => item.document.sourceId),
        ['13']
      );
      enabled = false;
      service.start();
      await service.close();
      const store = new SmartStore(filename);
      await store.initialize();
      assert.equal(
        JSON.parse((await store.getState('cursor'))!).mediaType,
        'tv'
      );
      await store.close();
    } finally {
      enabled = false;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('updates changed metadata without recomputing an unchanged description', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-update-'));
    const filename = path.join(directory, 'index.sqlite');
    const store = new SmartStore(filename);
    await store.initialize();
    await store.upsert(document, quantize([1, 0]));
    await store.setState('lastUpdated', new Date().toISOString().slice(0, 10));
    await store.close();
    let enabled = true,
      embeds = 0,
      starts = 0;
    const engine = {
      phase: 'idle' as 'idle' | 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        starts++;
        this.phase = 'ready';
      },
      stop() {
        this.phase = 'idle';
      },
      async embed(texts: string[]) {
        embeds += texts.length;
        return texts.map(() => [1, 0]);
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchPage() {
        throw new Error('unexpected full scan');
      },
      async fetchOne() {
        return { ...document, voteAverage: 9 };
      },
      async fetchChanges(type) {
        return { ids: type === 'movie' ? ['12'] : [], totalPages: 1 };
      },
    };
    const service = new SmartSearchService(
      () => enabled,
      engine,
      source,
      () => new SmartStore(filename)
    );
    try {
      service.start();
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, undefined);
      assert.equal(embeds, 0);
      assert.equal(starts, 0);
      enabled = false;
      service.start();
      await service.close();
      const saved = new SmartStore(filename);
      await saved.initialize();
      assert.equal(
        (await saved.find('tmdb', 'movie', '12'))?.document.voteAverage,
        9
      );
      await saved.close();
    } finally {
      enabled = false;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('prefetches a rescan page, reuses unchanged embeddings, and resumes after failure', async () => {
    const store = new SmartStore(':memory:');
    await store.initialize();
    await store.upsert(document, quantize([1, 0]));
    await store.setState('lastUpdated', new Date().toISOString().slice(0, 10));
    const calls: number[] = [];
    const save = store.upsertBatch.bind(store);
    store.upsertBatch = async (items) => {
      assert.deepEqual(calls, [1, 2]);
      await save(items);
    };
    const engine = {
      phase: 'idle' as const,
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        throw new Error('Unchanged rows do not need an embedding engine');
      },
      stop() {},
      async embed() {
        throw new Error('Unexpected embedding');
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage(_type, _from, _to, page) {
        calls.push(page);
        if (page === 2) throw new Error('Page unavailable');
        return { documents: [document], totalPages: 2 };
      },
      async fetchChanges() {
        return { ids: [], totalPages: 1 };
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => store
    );
    try {
      assert.equal(service.refreshNow(true), true);
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, 'Page unavailable');
      assert.equal(service.status().count, 1);
      assert.equal(JSON.parse((await store.getState('cursor'))!).page, 2);
      assert.equal(service.refreshNow(), true);
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, 'Page unavailable');
      assert.deepEqual(calls, [1, 2, 2]);
    } finally {
      await service.close();
    }
  });

  it('splits large change windows, resumes settled pages, and replays an interrupted current day', async () => {
    const store = new SmartStore(':memory:');
    await store.initialize();
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const from = day(-3);
    const splitThrough = day(-2);
    const yesterday = day(-1);
    const today = day(0);
    await store.setState('lastUpdated', from);
    const calls: [string, string, string, number][] = [];
    let failSettled = true;
    let failToday = true;
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        throw new Error('No details expected');
      },
      async fetchPage() {
        throw new Error('Unexpected historical scan');
      },
      async fetchChanges(mediaType, start, end, page) {
        calls.push([mediaType, start, end, page]);
        if (start === from && end === yesterday)
          return { totalPages: 501, ids: [] };
        if (mediaType === 'movie' && page === 2) {
          if (start === from && failSettled) {
            failSettled = false;
            throw new Error('Settled page unavailable');
          }
          if (start === today && failToday) {
            failToday = false;
            throw new Error('Current page unavailable');
          }
        }
        return {
          totalPages:
            mediaType === 'movie' && (start === from || start === today)
              ? 2
              : 1,
          ids: [],
        };
      },
    };
    const engine = {
      phase: 'idle' as const,
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed() {
        throw new Error('Unexpected embedding');
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => store
    );
    try {
      assert.equal(service.refreshNow(), true);
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, 'Settled page unavailable');
      assert.deepEqual(calls.splice(0), [
        ['movie', from, yesterday, 1],
        ['movie', from, splitThrough, 1],
        ['movie', from, splitThrough, 2],
      ]);

      assert.equal(service.refreshNow(), true);
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, 'Current page unavailable');
      assert.deepEqual(calls.splice(0), [
        ['movie', from, splitThrough, 2],
        ['tv', from, splitThrough, 1],
        ['movie', yesterday, yesterday, 1],
        ['tv', yesterday, yesterday, 1],
        ['movie', today, today, 1],
        ['movie', today, today, 2],
      ]);

      assert.equal(service.refreshNow(), true);
      await waitFor(() => !service.status().indexing);
      assert.equal(service.status().error, undefined);
      assert.deepEqual(calls, [
        ['movie', today, today, 1],
        ['movie', today, today, 2],
        ['tv', today, today, 1],
      ]);
      assert.equal(await store.getState('changesCursor'), '');
      assert.equal(await store.getState('lastUpdated'), today);
    } finally {
      await service.close();
    }
  });

  it('reconciles one settled change page before resuming a historical scan', async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), 'smart-backfill-changes-')
    );
    const store = new SmartStore(path.join(directory, 'index.sqlite'));
    await store.initialize();
    const yesterday = new Date(Date.now() - 86400000)
      .toISOString()
      .slice(0, 10);
    const cursor = { year: 1978, mediaType: 'movie', month: 0, page: 81 };
    await store.setState('cursor', JSON.stringify(cursor));
    await store.setState('scanStarted', yesterday);
    const calls: string[] = [];
    const engine = {
      phase: 'ready' as const,
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {},
      stop() {},
      async embed() {
        return [];
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchChanges(type, from, to, page) {
        calls.push(`changes:${type}:${from}:${page}`);
        assert.equal(from, to);
        return { ids: [], totalPages: 1 };
      },
      async fetchPage(type, from, _to, page) {
        calls.push(`backfill:${type}:${from}:${page}`);
        throw new Error('stop after checking the historical cursor');
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => store
    );
    try {
      assert.equal(service.refreshNow(), true);
      await waitFor(() => !service.status().indexing);
      assert.deepEqual(calls, [
        `changes:movie:${yesterday}:1`,
        'backfill:movie:1978-01-01:81',
      ]);
      assert.deepEqual(JSON.parse((await store.getState('changesCursor'))!), {
        date: yesterday,
        mediaType: 'tv',
        page: 1,
      });
      assert.deepEqual(JSON.parse((await store.getState('cursor'))!), cursor);
    } finally {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not restart an enabled index while closing', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-close-'));
    let pages = 0;
    let starts = 0;
    const engine = {
      phase: 'idle' as 'idle' | 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        starts++;
        this.phase = 'ready';
      },
      stop() {
        this.phase = 'idle';
      },
      async embed() {
        return [];
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage(_type, _from, _to, _page, signal) {
        pages++;
        assert.ok(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        );
        signal.throwIfAborted();
        return { documents: [], totalPages: 0 };
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => new SmartStore(path.join(directory, 'index.sqlite'))
    );
    try {
      service.start();
      await waitFor(() => pages === 1);
      await service.close();
      await delay(20);
      assert.equal(starts, 1);
      assert.equal(pages, 1);
      assert.equal(service.status().indexing, false);
    } finally {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight source request when disabled', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-cancel-'));
    let enabled = true;
    let receivedSignal = false;
    let aborted = false;
    const engine = {
      phase: 'idle' as 'idle' | 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        this.phase = 'ready';
      },
      stop() {
        this.phase = 'idle';
      },
      async embed(texts: string[]) {
        return texts.map(() => [1, 0]);
      },
    };
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage(_type, _from, _to, _page, signal) {
        receivedSignal = !!signal;
        return new Promise((_resolve, reject) =>
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('cancelled'));
            },
            { once: true }
          )
        );
      },
    };
    const service = new SmartSearchService(
      () => enabled,
      engine,
      source,
      () => new SmartStore(path.join(directory, 'index.sqlite'))
    );
    try {
      service.start();
      await waitFor(() => receivedSignal);
      enabled = false;
      service.start();
      await waitFor(() => aborted && !service.status().indexing);
      assert.equal(service.status().phase, 'idle');
    } finally {
      enabled = false;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('hybrid retrieval resilience', () => {
  it('uses the requested local or live keywords when embedding startup fails', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'smart-hybrid-'));
    const filename = path.join(directory, 'index.sqlite3');
    const store = new SmartStore(filename);
    await store.initialize();
    await store.upsert(
      {
        ...document,
        sourceId: '20',
        title: 'Barber drama',
        overview: 'A barber unravels a murder mystery',
        keywords: ['barber', 'murder'],
        card: { id: 20 },
      },
      quantize([1, 0])
    );
    await store.close();
    const settings = getSettings().main;
    const original = settings.smartSearchRefreshInterval;
    const originalLiveKeywords = settings.smartSearchLiveKeywords;
    settings.smartSearchRefreshInterval = 'manual';
    settings.smartSearchLiveKeywords = true;
    let liveLookups = 0;
    let providerCanHelp = true;
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
      async searchRelated() {
        liveLookups++;
        return [{ ...document, sourceId: '21', card: { id: 21 } }];
      },
      canSearchRelated: () => providerCanHelp,
    };
    const engine = {
      phase: 'idle' as const,
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {
        throw new Error('offline');
      },
      stop() {},
      async embed() {
        return [];
      },
    };
    const service = new SmartSearchService(
      () => true,
      engine,
      source,
      () => new SmartStore(filename)
    );
    try {
      service.start();
      await waitFor(() => service.status().count === 1);
      const results = await service.search('barber murder', {});
      assert.ok(
        results.some(
          (result) =>
            result.document.sourceId === '20' &&
            result.methods?.includes('lexical')
        )
      );
      assert.ok(results.some((result) => result.document.sourceId === '21'));
      assert.ok(service.status().retrievalWarning);
      providerCanHelp = false;
      const local = await service.search('barber murder', {});
      assert.equal(liveLookups, 1);
      assert.deepEqual(
        local.map(({ document, methods }) => [document.sourceId, methods]),
        [['20', ['lexical', 'tmdb-keyword']]]
      );
      providerCanHelp = true;
      settings.smartSearchLiveKeywords = false;
      assert.deepEqual(await service.search('barber murder', {}), local);
      assert.equal(liveLookups, 1);
    } finally {
      await service.close();
      settings.smartSearchRefreshInterval = original;
      settings.smartSearchLiveKeywords = originalLiveKeywords;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('serves TMDB related candidates with local smart search disabled', async () => {
    const source: MetadataSource = {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
      async fetchRelated(_type, _id, language) {
        assert.equal(language, 'fr');
        return [{ ...document, sourceId: '21', card: { id: 21 } }];
      },
    };
    const service = new SmartSearchService(() => false, undefined, source);
    const results = await service.similar('movie', '12', {}, 'fr');
    assert.equal(results[0]?.document.sourceId, '21');
    await service.close();
  });
});

describe('bounded search work', () => {
  it('caches dense results only for the same vector, filters, limit and index version', async () => {
    const service = new SmartSearchService(() => true);
    let version = 'one';
    let searches = 0;
    const internal = service as unknown as {
      store: {
        documentVersion: () => Promise<string | undefined>;
        search: (
          vector: Buffer,
          filters: { minRating?: number },
          limit: number
        ) => Promise<{ document: SmartDocument; score: number }[]>;
      };
      searchDense: (
        vector: Buffer,
        filters: { minRating?: number },
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.store = {
      async documentVersion() {
        return version;
      },
      async search(_vector, filters, limit) {
        searches++;
        return [
          {
            document: {
              ...document,
              card: { ...document.card },
              title: version,
              voteAverage: 9,
            },
            score: 0.8,
          },
          {
            document: {
              ...document,
              card: { ...document.card },
              sourceId: 'other',
              title: 'other',
              voteAverage: 4,
            },
            score: 0.7,
          },
        ]
          .filter(
            (item) =>
              !filters.minRating ||
              item.document.voteAverage >= filters.minRating
          )
          .slice(0, limit);
      },
    };
    const vector = Buffer.from([1, 2]);
    const first = await internal.searchDense(vector, {}, 2);
    first[0].document.title = 'mutated by caller';
    first[0].document.card.id = 'mutated by caller';
    const cached = await internal.searchDense(vector, {}, 2);
    assert.equal(cached[0].document.title, 'one');
    assert.equal(cached[0].document.card.id, 12);
    assert.equal(searches, 1);
    assert.equal(
      (await internal.searchDense(vector, { minRating: 8 }, 2)).length,
      1
    );
    assert.equal((await internal.searchDense(vector, {}, 1)).length, 1);
    assert.equal(searches, 3);
    version = 'two';
    assert.equal(
      (await internal.searchDense(vector, {}, 2))[0].document.title,
      'two'
    );
    assert.equal(searches, 4);
  });

  it('does not cache scans when the index changes during the scan or its version is unavailable', async () => {
    const service = new SmartSearchService(() => true);
    let version: string | undefined = 'one';
    let searches = 0;
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const internal = service as unknown as {
      store: {
        documentVersion: () => Promise<string | undefined>;
        search: () => Promise<{ document: SmartDocument; score: number }[]>;
      };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.store = {
      async documentVersion() {
        return version;
      },
      async search() {
        searches++;
        if (searches === 1) {
          started();
          await gate;
        }
        return [
          {
            document: { ...document, title: version ?? 'unavailable' },
            score: 0.8,
          },
        ];
      },
    };
    const vector = Buffer.from([1, 2]);
    const inFlight = internal.searchDense(vector, {}, 1);
    await startedPromise;
    version = 'two';
    release();
    await inFlight;
    await internal.searchDense(vector, {}, 1);
    assert.equal(searches, 2);
    version = undefined;
    await internal.searchDense(vector, {}, 1);
    await internal.searchDense(vector, {}, 1);
    assert.equal(searches, 4);
  });

  it('reuses an in-flight identical scan after it completes', async () => {
    const service = new SmartSearchService(() => true);
    let searches = 0;
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const internal = service as unknown as {
      store: {
        documentVersion: () => Promise<string>;
        search: () => Promise<{ document: SmartDocument; score: number }[]>;
      };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.store = {
      async documentVersion() {
        return 'stable';
      },
      async search() {
        searches++;
        started();
        await gate;
        return [
          { document: { ...document, card: { ...document.card } }, score: 0.8 },
        ];
      },
    };
    const vector = Buffer.from([1, 2]);
    const first = internal.searchDense(vector, {}, 1);
    await startedPromise;
    const second = internal.searchDense(vector, {}, 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(searches, 1);
    a[0].document.card.id = 'changed';
    assert.equal(b[0].document.card.id, 12);
  });

  it('bounds dense cache entries and expires them on monotonic time', async () => {
    let now = 0;
    const clock = mock.method(performance, 'now', () => now);
    const service = new SmartSearchService(() => true);
    let searches = 0;
    const internal = service as unknown as {
      store: {
        documentVersion: () => Promise<string>;
        search: () => Promise<{ document: SmartDocument; score: number }[]>;
      };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.store = {
      async documentVersion() {
        return 'stable';
      },
      async search() {
        searches++;
        return [{ document, score: 0.8 }];
      },
    };
    try {
      for (let i = 0; i < 9; i++)
        await internal.searchDense(Buffer.from([i]), {}, 1);
      await internal.searchDense(Buffer.from([0]), {}, 1);
      await internal.searchDense(Buffer.from([0]), {}, 1);
      assert.equal(searches, 10);
      now = 30_001;
      await internal.searchDense(Buffer.from([0]), {}, 1);
      assert.equal(searches, 11);
    } finally {
      clock.mock.restore();
    }
  });

  it('does not serve a cached result when the index changes during a cache hit', async () => {
    const service = new SmartSearchService(() => true);
    let version = 'one';
    let readsBeforeChange = -1;
    let searches = 0;
    const internal = service as unknown as {
      store: {
        documentVersion: () => Promise<string>;
        search: () => Promise<{ document: SmartDocument; score: number }[]>;
      };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.store = {
      async documentVersion() {
        if (readsBeforeChange === 0) version = 'two';
        if (readsBeforeChange >= 0) readsBeforeChange--;
        return version;
      },
      async search() {
        searches++;
        return [{ document: { ...document, title: version }, score: 0.8 }];
      },
    };
    const vector = Buffer.from([1, 2]);
    assert.equal(
      (await internal.searchDense(vector, {}, 1))[0].document.title,
      'one'
    );
    readsBeforeChange = 1;
    assert.equal(
      (await internal.searchDense(vector, {}, 1))[0].document.title,
      'two'
    );
    assert.equal(searches, 2);
  });

  it('bypasses the cache on version errors and clears it on reconfigure and close', async () => {
    const service = new SmartSearchService(() => true);
    let searches = 0;
    let versionError = false;
    let searchError = true;
    const internal = service as unknown as {
      start: () => void;
      store: {
        documentVersion: () => Promise<string>;
        search: () => Promise<{ document: SmartDocument; score: number }[]>;
        close: () => Promise<void>;
      };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<{ document: SmartDocument; score: number }[]>;
    };
    internal.start = () => undefined;
    internal.store = {
      async documentVersion() {
        if (versionError) throw new Error('version unavailable');
        return 'stable';
      },
      async search() {
        searches++;
        if (searchError) {
          searchError = false;
          throw new Error('scan failed');
        }
        return [{ document, score: 0.8 }];
      },
      async close() {},
    };
    const vector = Buffer.from([1, 2]);
    await assert.rejects(internal.searchDense(vector, {}, 1), /scan failed/);
    await internal.searchDense(vector, {}, 1);
    await internal.searchDense(vector, {}, 1);
    assert.equal(searches, 2);
    versionError = true;
    await internal.searchDense(vector, {}, 1);
    await internal.searchDense(vector, {}, 1);
    assert.equal(searches, 4);
    versionError = false;
    await internal.searchDense(vector, {}, 1);
    service.reconfigure();
    await internal.searchDense(vector, {}, 1);
    assert.equal(searches, 6);
    await service.close();
    await assert.rejects(internal.searchDense(vector, {}, 1), /unavailable/);
  });

  it('waits briefly for an in-flight dense scan instead of dropping the next request', async () => {
    const service = new SmartSearchService(() => true);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const internal = service as unknown as {
      store: { search: () => Promise<unknown[]> };
      searchDense: (
        vector: Buffer,
        filters: object,
        limit: number
      ) => Promise<unknown[]>;
    };
    internal.store = {
      async search() {
        calls++;
        if (calls === 1) await gate;
        return [];
      },
    };
    const first = internal.searchDense(Buffer.from([1]), {}, 1);
    const second = internal.searchDense(Buffer.from([1]), {}, 1);
    release();
    await Promise.all([first, second]);
    assert.equal(calls, 2);
  });

  it('does not wait for a reranker model still downloading', async () => {
    const settings = getSettings().main;
    const original = settings.smartSearchRerank;
    settings.smartSearchRerank = true;
    const service = new SmartSearchService(() => true);
    const internal = service as unknown as {
      reranker: { phase: string };
      rerank: (
        query: string,
        candidates: { document: SmartDocument; score: number }[]
      ) => Promise<unknown[]>;
    };
    internal.reranker = { phase: 'downloading' };
    try {
      const candidates = [{ document, score: 0.5 }];
      const result = await Promise.race([
        internal.rerank('query', candidates),
        delay(500).then(() => {
          throw new Error('waited for download');
        }),
      ]);
      assert.deepEqual(result, candidates);
    } finally {
      settings.smartSearchRerank = original;
    }
  });
});

it('gives short reranker queries media context without rewriting longer multilingual descriptions', async () => {
  const embedded: string[] = [];
  const lexical: string[] = [];
  const remote: string[] = [];
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed(texts: string[]) {
      embedded.push(...texts);
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async searchRelated(query) {
      remote.push(query);
      return [];
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const seen: string[] = [];
  const dense = [{ document, score: 0.5 }];
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: (query: string) => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    rerank: (query: string, candidates: typeof dense) => Promise<typeof dense>;
    idleTimer?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchKeywords: async () => [],
    searchLexical: async (query) => {
      lexical.push(query);
      return [];
    },
  });
  internal.searchDense = async () => dense;
  internal.rerank = async (query, candidates) => {
    seen.push(query);
    return candidates;
  };
  try {
    await service.search('space cats', {});
    await service.search('cozy animated movie', {
      mediaType: 'movie',
      genre: 16,
    });
    await service.search('a family travels through space to a new home', {});
    const japanese = '第二次世界大戦中に科学者が原子爆弾を開発する映画';
    await service.search(japanese, {});
    assert.deepEqual(seen, [
      'A film or series about space cats',
      'cozy animated movie',
      'a family travels through space to a new home',
      japanese,
    ]);
    const original = [
      'space cats',
      'cozy animated movie',
      'a family travels through space to a new home',
      japanese,
    ];
    assert.deepEqual(embedded, original);
    assert.deepEqual(lexical, original);
    assert.deepEqual(remote, original);
  } finally {
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
  }
});

it('scores protected dense hits while independent text retrieval is pending', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  let releaseText: () => void = () => undefined;
  const textGate = new Promise<void>((resolve) => {
    releaseText = resolve;
  });
  let textFinished = false;
  const batches: string[][] = [];
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const dense = Array.from({ length: 40 }, (_, index) => ({
    document: {
      ...document,
      sourceId: String(index),
      title: `Film ${index}`,
      overview: `Story ${index}`,
    },
    score: 1 - index / 100,
  }));
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    reranker: {
      phase: string;
      activeDevice: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    idleTimer?: NodeJS.Timeout;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    async searchLexical() {
      await textGate;
      textFinished = true;
      return [];
    },
    async searchKeywords() {
      return [];
    },
  });
  internal.searchDense = async () => dense;
  internal.reranker = {
    phase: 'ready',
    activeDevice: 'MTL0',
    async rerank(_query, docs) {
      batches.push(docs);
      return docs.map((_, index) => 0.9 - index / 1000);
    },
  };
  try {
    const result = service.search(
      'a family discovers an ancient hidden island',
      {}
    );
    await waitFor(() => batches.length > 0);
    assert.equal(textFinished, false);
    assert.equal(batches[0].length, 12);
    releaseText();
    const matches = await result;
    assert.equal(matches.length, 30);
    assert.ok(matches.every(({ reranked }) => reranked));
    const scored = batches.flat();
    assert.equal(scored.length, new Set(scored).size);
  } finally {
    releaseText();
    settings.smartSearchRerank = original;
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
  }
});

it('starts an idle reranker alongside retrieval without waiting for a model download', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    reranker: { phase: string };
    prepareReranker: () => Promise<void>;
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<unknown[]>;
    idleTimer?: NodeJS.Timeout;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.reranker = { phase: 'idle' };
  internal.prepareReranker = async () => {
    started = true;
    await gate;
  };
  internal.open = async () => {
    assert.equal(started, true);
    return {
      async searchLexical() {
        return [];
      },
      async searchKeywords() {
        return [];
      },
    };
  };
  internal.searchDense = async () => [];
  try {
    await Promise.race([
      service.search('an adventure', {}),
      delay(500).then(() => {
        throw new Error('Search waited for model startup');
      }),
    ]);
  } finally {
    release();
    await Promise.resolve();
    settings.smartSearchRerank = original;
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
  }
});

it('keeps remote candidates and ranking unchanged when scoring overlaps retrieval', async () => {
  const settings = getSettings().main;
  const previousRerank = settings.smartSearchRerank;
  const previousLive = settings.smartSearchLiveKeywords;
  settings.smartSearchRerank = true;
  settings.smartSearchLiveKeywords = true;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const remote = { ...document, sourceId: 'remote', title: 'Remote discovery' };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async searchRelated() {
      await delay(5);
      return [remote];
    },
  };
  const dense = Array.from({ length: 40 }, (_, index) => ({
    document: {
      ...document,
      sourceId: String(index),
      title: `Film ${index}`,
      overview: `Story ${index}`,
    },
    score: 1 - index / 100,
  }));
  const create = (overlap: boolean) => {
    const service = new SmartSearchService(() => true, engine, source);
    const internal = service as unknown as {
      open: () => Promise<{
        searchLexical: () => Promise<unknown[]>;
        searchKeywords: () => Promise<unknown[]>;
      }>;
      searchDense: () => Promise<typeof dense>;
      preloadSearchRerank: () => Promise<void>;
      reranker: {
        phase: string;
        activeDevice: string;
        rerank: (query: string, docs: string[]) => Promise<number[]>;
      };
      idleTimer?: NodeJS.Timeout;
      rerankerIdle?: NodeJS.Timeout;
    };
    internal.open = async () => ({
      async searchLexical() {
        await delay(10);
        return [];
      },
      async searchKeywords() {
        return [];
      },
    });
    internal.searchDense = async () => dense;
    internal.reranker = {
      phase: 'ready',
      activeDevice: 'MTL0',
      async rerank(_query, docs) {
        return docs.map((text) =>
          text.includes('Remote discovery')
            ? 0.99
            : 0.7 - Number(/Film (\d+)/u.exec(text)?.[1] ?? 0) / 1000
        );
      },
    };
    if (!overlap) internal.preloadSearchRerank = async () => undefined;
    return { service, internal };
  };
  const baseline = create(false);
  const candidate = create(true);
  try {
    const query = 'a family discovers an ancient hidden island';
    const expected = await baseline.service.search(query, {});
    const actual = await candidate.service.search(query, {});
    assert.deepEqual(actual, expected);
    assert.ok(actual.some(({ document }) => document.sourceId === 'remote'));
  } finally {
    settings.smartSearchRerank = previousRerank;
    settings.smartSearchLiveKeywords = previousLive;
    for (const { internal } of [baseline, candidate]) {
      if (internal.idleTimer) clearTimeout(internal.idleTimer);
      if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    }
  }
});

it('blends reranking with initial retrieval so strong multilingual hits remain visible', async () => {
  const settings = getSettings().main;
  const originalRerank = settings.smartSearchRerank;
  const originalLimit = settings.smartSearchRerankCandidates;
  settings.smartSearchRerank = true;
  settings.smartSearchRerankCandidates = 40;
  const service = new SmartSearchService(() => true);
  const internal = service as unknown as {
    reranker: {
      phase: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<{ document: SmartDocument }[]>;
    rerankerIdle?: NodeJS.Timeout;
    rerankerError?: string;
  };
  internal.reranker = {
    phase: 'ready',
    async rerank(_query, docs) {
      return docs.map((_, index) => index);
    },
  };
  try {
    internal.rerankerError = 'previous timeout';
    const candidates = Array.from({ length: 40 }, (_, index) => ({
      document: { ...document, sourceId: String(index) },
      score: 1 / (index + 1),
    }));
    const result = await internal.rerank('a multilingual query', candidates);
    assert.ok(result.findIndex((item) => item.document.sourceId === '2') < 10);
    assert.equal(service.status().reranker.error, undefined);
  } finally {
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = originalRerank;
    settings.smartSearchRerankCandidates = originalLimit;
  }
});

it('reuses exact reranker scores but re-evaluates changed queries and descriptions', async () => {
  const settings = getSettings().main;
  const previous = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  const service = new SmartSearchService(() => true);
  const calls: { query: string; docs: string[] }[] = [];
  const internal = service as unknown as {
    reranker: {
      phase: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<{ document: SmartDocument; relevanceScore?: number }[]>;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.reranker = {
    phase: 'ready',
    async rerank(query, docs) {
      calls.push({ query, docs: [...docs] });
      return docs.map((doc) => (doc.includes('New description') ? 0.9 : 0.6));
    },
  };
  const candidate = (title: string, overview: string, voteAverage = 7) => ({
    document: { ...document, sourceId: title, title, overview, voteAverage },
    score: 0.5,
  });
  const a = candidate('A', 'Original description');
  const b = candidate('B', 'Another description');
  try {
    const first = await internal.rerank('a query', [a, b]);
    const second = await internal.rerank('a query', [a, b]);
    assert.deepEqual(second, first);
    assert.equal(calls.length, 1);
    const updated = await internal.rerank('a query', [
      candidate('A', 'Original description', 9),
      candidate('B', 'New description'),
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].docs.length, 1);
    assert.equal(
      updated.find((x) => x.document.title === 'A')?.document.voteAverage,
      9
    );
    assert.equal(
      updated.find((x) => x.document.title === 'B')?.relevanceScore,
      0.9
    );
    await internal.rerank('another query', [a, b]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].docs.length, 2);
  } finally {
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previous;
  }
});

it('bounds reranker score cache entries and recomputes evicted scores', async () => {
  const settings = getSettings().main;
  const previousEnabled = settings.smartSearchRerank;
  const previousLimit = settings.smartSearchRerankCandidates;
  settings.smartSearchRerank = true;
  settings.smartSearchRerankCandidates = 80;
  const service = new SmartSearchService(() => true);
  const calls: number[] = [];
  const internal = service as unknown as {
    reranker: {
      phase: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<unknown[]>;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.reranker = {
    phase: 'ready',
    async rerank(_query, docs) {
      calls.push(docs.length);
      return docs.map(() => 0.9);
    },
  };
  const candidates = Array.from({ length: 80 }, (_, index) => ({
    document: { ...document, sourceId: String(index), title: `Title ${index}` },
    score: 0.5,
  }));
  try {
    for (let i = 0; i < 13; i++)
      await internal.rerank(`query ${i}`, candidates);
    await internal.rerank('query 0', candidates);
    assert.equal(calls.length, 14);
    assert.equal(calls[13], 16);
  } finally {
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previousEnabled;
    settings.smartSearchRerankCandidates = previousLimit;
  }
});

it('retains a valid cache hit if it expires during inference for other documents', async () => {
  const settings = getSettings().main;
  const previous = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  let now = 0;
  const clock = mock.method(performance, 'now', () => now);
  const service = new SmartSearchService(() => true);
  const internal = service as unknown as {
    reranker: {
      phase: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<{ document: SmartDocument; relevanceScore?: number }[]>;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.reranker = {
    phase: 'ready',
    async rerank(_query, docs) {
      if (docs.some((doc) => doc.includes('New item'))) now += 2;
      return docs.map((doc) => (doc.includes('New item') ? 0.8 : 0.9));
    },
  };
  const a = { document: { ...document, title: 'Original item' }, score: 0.5 };
  const b = {
    document: { ...document, sourceId: 'new', title: 'New item' },
    score: 0.4,
  };
  try {
    await internal.rerank('query', [a]);
    now = 5 * 60 * 1000 - 1;
    const results = await internal.rerank('query', [a, b]);
    assert.equal(
      results.find((item) => item.document.title === 'Original item')
        ?.relevanceScore,
      0.9
    );
    assert.equal(
      results.find((item) => item.document.title === 'New item')
        ?.relevanceScore,
      0.8
    );
  } finally {
    clock.mock.restore();
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previous;
  }
});

it('reuses scores without caching filtered results or old ratings', async () => {
  const settings = getSettings().main;
  const previous = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  let calls = 0;
  const items = [
    {
      document: { ...document, sourceId: 'one', title: 'One', voteAverage: 9 },
      score: 0.8,
    },
    {
      document: { ...document, sourceId: 'two', title: 'Two', voteAverage: 5 },
      score: 0.7,
    },
  ];
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: (
      vector: Buffer,
      filters: { minRating?: number }
    ) => Promise<typeof items>;
    reranker: {
      phase: string;
      rerank: (query: string, docs: string[]) => Promise<number[]>;
    };
    idleTimer?: NodeJS.Timeout;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async (_vector, filters) =>
    items.filter(
      (item) =>
        !filters.minRating || item.document.voteAverage >= filters.minRating
    );
  internal.reranker = {
    phase: 'ready',
    async rerank(_query, docs) {
      calls++;
      return docs.map(() => 0.9);
    },
  };
  try {
    assert.equal((await service.search('a short query', {})).length, 2);
    const filtered = await service.search('a short query', { minRating: 8 });
    assert.deepEqual(
      filtered.map((item) => item.document.sourceId),
      ['one']
    );
    assert.equal(calls, 1);
    items[0].document.voteAverage = 6;
    const updated = await service.search('a short query', {});
    assert.equal(
      updated.find((item) => item.document.sourceId === 'one')?.document
        .voteAverage,
      6
    );
    assert.equal(calls, 1);
  } finally {
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previous;
  }
});

it('discards cached and in-flight scores when the runtime is reconfigured', async () => {
  const settings = getSettings().main;
  const previous = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  const service = new SmartSearchService(() => true);
  let calls = 0;
  let finish: ((scores: number[]) => void) | undefined;
  const internal = service as unknown as {
    start: () => void;
    reranker: {
      phase: string;
      stop: () => void;
      rerank: () => Promise<number[]>;
    };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<{ reranked?: boolean }[]>;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.start = () => undefined;
  internal.reranker = {
    phase: 'ready',
    stop() {},
    async rerank() {
      calls++;
      if (calls === 2)
        return await new Promise((resolve) => {
          finish = resolve;
        });
      return [0.9];
    },
  };
  try {
    const candidates = [{ document, score: 0.5 }];
    await internal.rerank('cached', candidates);
    await internal.rerank('cached', candidates);
    assert.equal(calls, 1);
    const ongoing = internal.rerank('in flight', candidates);
    await Promise.resolve();
    assert.ok(finish);
    service.reconfigure();
    finish([0.9]);
    assert.equal((await ongoing)[0].reranked, undefined);
    await internal.rerank('cached', candidates);
    await internal.rerank('in flight', candidates);
    assert.equal(calls, 4);
  } finally {
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previous;
  }
});

it('never caches failed reranker calls', async () => {
  const settings = getSettings().main;
  const previous = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  const service = new SmartSearchService(() => true);
  let calls = 0;
  const internal = service as unknown as {
    reranker: { phase: string; rerank: () => Promise<number[]> };
    rerank: (
      query: string,
      candidates: { document: SmartDocument; score: number }[]
    ) => Promise<{ reranked?: boolean }[]>;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.reranker = {
    phase: 'ready',
    async rerank() {
      calls++;
      if (calls === 1) throw new Error('temporary failure');
      return [0.9];
    },
  };
  try {
    const candidates = [{ document, score: 0.5 }];
    assert.equal(
      (await internal.rerank('query', candidates))[0].reranked,
      undefined
    );
    assert.equal(
      (await internal.rerank('query', candidates))[0].reranked,
      true
    );
    assert.equal(calls, 2);
  } finally {
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
    settings.smartSearchRerank = previous;
  }
});

it('offers a deeper relevant candidate for reranking without rebuilding embeddings', async () => {
  let embeddingCalls = 0;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      embeddingCalls++;
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const dense = Array.from({ length: 70 }, (_, index) => ({
    document: {
      ...document,
      title: `Candidate ${index}`,
      sourceId: String(index),
      voteCount: index === 50 ? 8000 : 0,
    },
    score: 0.6 - index * 0.001,
  }));
  let offered: string[] = [];
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    rerank: (query: string, candidates: typeof dense) => Promise<typeof dense>;
    idleTimer?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => dense;
  internal.rerank = async (_query, candidates) => {
    offered = candidates.slice(0, 40).map((item) => item.document.sourceId);
    return candidates;
  };
  try {
    await service.search('a plot description', {});
    assert.ok(offered.includes('0'));
    assert.ok(offered.includes('50'));
    assert.equal(embeddingCalls, 1);
  } finally {
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
  }
});

it('does not boost a popular but irrelevant result as much as a relevant one', async () => {
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const dense = [
    {
      document: {
        ...document,
        sourceId: 'unrelated',
        voteCount: 5000,
        voteAverage: 10,
      },
      score: 0.5,
    },
    {
      document: { ...document, sourceId: 'relevant', voteCount: 5000 },
      score: 0.5,
    },
  ];
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    rerank: () => Promise<
      ((typeof dense)[number] & { relevanceScore: number })[]
    >;
    idleTimer?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => dense;
  internal.rerank = async () =>
    dense.map((item, index) => ({
      ...item,
      score: 0.05,
      reranked: true,
      relevanceScore: index === 1 ? 0.95 : 0.05,
    }));
  try {
    const result = await service.search('a plot description', {});
    assert.equal(result[0].document.sourceId, 'relevant');
  } finally {
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
  }
});

it('keeps a highly relevant obscure result ahead of an unrelated popular result', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = true;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const dense = [
    {
      document: {
        ...document,
        sourceId: 'relevant',
        title: 'Relevant',
        voteCount: 0,
      },
      score: 0.8,
    },
    {
      document: {
        ...document,
        sourceId: 'unrelated',
        title: 'Unrelated',
        voteCount: 10000,
      },
      score: 0.7,
    },
  ];
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    reranker: { phase: string; rerank: () => Promise<number[]> };
    idleTimer?: NodeJS.Timeout;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => dense;
  internal.reranker = {
    phase: 'ready',
    async rerank() {
      return [0.95, 0.01];
    },
  };
  try {
    const results = await service.search('a plot description', {});
    assert.equal(results[0].document.sourceId, 'relevant');
    assert.equal(results[0].reranked, true);
  } finally {
    settings.smartSearchRerank = original;
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
  }
});

it('keeps deeper audience candidates out when reranking is disabled or fails', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const dense = Array.from({ length: 70 }, (_, index) => ({
    document: {
      ...document,
      sourceId: String(index),
      voteCount: index === 50 ? 10000 : 0,
    },
    score: index === 0 ? 0.8 : 0.6 - index * 0.001,
  }));
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<unknown[]>;
      searchKeywords: () => Promise<unknown[]>;
    }>;
    searchDense: () => Promise<typeof dense>;
    reranker: { phase: string; rerank: () => Promise<number[]> };
    idleTimer?: NodeJS.Timeout;
    rerankerIdle?: NodeJS.Timeout;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => dense;
  internal.reranker = {
    phase: 'ready',
    async rerank() {
      throw new Error('unavailable');
    },
  };
  try {
    for (const enabled of [false, true]) {
      settings.smartSearchRerank = enabled;
      const results = await service.search('a plot description', {});
      assert.equal(results[0].document.sourceId, '0');
      assert.equal(results.length, 30);
      assert.ok(!results.some((item) => item.document.sourceId === '50'));
    }
  } finally {
    settings.smartSearchRerank = original;
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    if (internal.rerankerIdle) clearTimeout(internal.rerankerIdle);
  }
});

it('uses ratings only to resolve close library-recommendation matches', async () => {
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    store: {
      findSeeds: SmartStore['findSeeds'];
      searchNeighbors: SmartStore['searchNeighbors'];
      vectorForNeighbor: SmartStore['vectorForNeighbor'];
      existing: SmartStore['existing'];
    };
  };
  internal.store = {
    vectorForNeighbor: () => undefined,
    async existing() {
      return new Map();
    },
    async findSeeds() {
      return [
        {
          document: { ...document, sourceId: 'seed' },
          vector: quantize([1, 0]),
        },
      ];
    },
    async searchNeighbors(vectors) {
      assert.equal(vectors.length, 1);
      return [
        [
          {
            document: {
              ...document,
              sourceId: 'lower',
              voteAverage: 5,
              voteCount: 1000,
            },
            score: 0.8,
          },
          {
            document: {
              ...document,
              sourceId: 'higher',
              voteAverage: 9,
              voteCount: 1000,
            },
            score: 0.79,
          },
          ...Array.from({ length: 18 }, (_, index) => ({
            document: {
              ...document,
              sourceId: `other-${index}`,
              voteAverage: 0,
              voteCount: 0,
            },
            score: 0.6 - index * 0.01,
          })),
          {
            document: {
              ...document,
              sourceId: 'weak',
              voteAverage: 10,
              voteCount: 10000,
            },
            score: 0.2,
          },
        ],
      ];
    },
  };
  const result = await service.recommendations(
    [{ type: 'movie', id: 'seed' }],
    {}
  );
  assert.equal(result[0].document.sourceId, 'higher');
  assert.ok(result.findIndex((item) => item.document.sourceId === 'weak') > 1);
});

it('uses an established rating to break close similar-title ties', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = false;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    store: {
      find: () => Promise<{ document: SmartDocument; vector: Buffer }>;
      searchNeighbors: SmartStore['searchNeighbors'];
      vectorForNeighbor: SmartStore['vectorForNeighbor'];
    };
  };
  internal.store = {
    vectorForNeighbor: () => undefined,
    async find() {
      return {
        document: { ...document, sourceId: 'seed' },
        vector: quantize([1, 0]),
      };
    },
    async searchNeighbors() {
      return [
        [
          {
            document: {
              ...document,
              sourceId: 'lower',
              voteAverage: 5,
              voteCount: 1000,
            },
            score: 0.5,
          },
          {
            document: {
              ...document,
              sourceId: 'higher',
              voteAverage: 9,
              voteCount: 1000,
            },
            score: 0.5,
          },
        ],
      ];
    },
  };
  try {
    const result = await service.similar('movie', 'seed', {});
    assert.equal(result[0].document.sourceId, 'higher');
  } finally {
    settings.smartSearchRerank = original;
  }
});

it('keeps a stronger obscure similar title ahead of a weaker popular one', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = false;
  const engine = {
    phase: 'ready' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed() {
      return [];
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    store: {
      find: () => Promise<{ document: SmartDocument; vector: Buffer }>;
      searchNeighbors: SmartStore['searchNeighbors'];
      vectorForNeighbor: SmartStore['vectorForNeighbor'];
    };
  };
  internal.store = {
    vectorForNeighbor: () => undefined,
    async find() {
      return {
        document: { ...document, sourceId: 'seed' },
        vector: quantize([1, 0]),
      };
    },
    async searchNeighbors() {
      return [
        [
          {
            document: {
              ...document,
              sourceId: 'relevant',
              voteAverage: 0,
              voteCount: 0,
            },
            score: 0.56,
          },
          {
            document: {
              ...document,
              sourceId: 'weak',
              voteAverage: 9,
              voteCount: 10000,
            },
            score: 0.5,
          },
        ],
      ];
    },
  };
  try {
    const result = await service.similar('movie', 'seed', {});
    assert.equal(result[0].document.sourceId, 'relevant');
  } finally {
    settings.smartSearchRerank = original;
  }
});

it('fills More Like This from verified topics and cached public links before asking the provider', async (t) => {
  const store = new SmartStore(':memory:');
  const title = {
    ...document,
    sourceId: '1',
    title: 'Seed show',
    keywords: ['industrial espionage', 'corporate sabotage'],
  };
  const vector = quantize([1, 0]);
  await store.initialize();
  await store.upsertBatch(
    [
      title,
      ...Array.from({ length: 6 }, (_, index) => ({
        ...document,
        sourceId: String(index + 2),
        title: `Story ${index + 2}`,
        keywords: index === 0 ? title.keywords : [],
      })),
    ].map((document) => ({ document, vector }))
  );
  await store.setState(
    'catalogRecommendations:tmdb:movie:1',
    JSON.stringify({
      refreshedAt: Date.now(),
      ids: ['2', '3', '4', '5', '6', '7'],
    })
  );
  let network = 0;
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      network++;
      return undefined;
    },
    async fetchPage() {
      throw new Error('Unexpected index refresh');
    },
    async fetchRelated() {
      network++;
      return [];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(() => service.close());
  const results = await service.similar('movie', '1', {});
  assert.equal(network, 0);
  assert.equal(results.length, 6);
  assert.equal(results[0].document.sourceId, '2');
  assert.equal(results[0].seedTitle, title.title);
  assert.deepEqual(results[0].topics, title.keywords);
});

it('starts confirmed fallback while plot matches are still being read', async (t) => {
  const store = new SmartStore(':memory:');
  const seed = { ...document, sourceId: 'seed', title: 'The Seed' };
  const plot = { ...document, sourceId: 'plot', title: 'Familiar Story' };
  const remote = { ...document, sourceId: 'provider', title: 'Provider Story' };
  await store.initialize();
  await store.upsert(seed, quantize([1, 0]));
  let finishPlots: () => void = () => undefined;
  const plots = new Promise<void>((resolve) => {
    finishPlots = resolve;
  });
  t.mock.method(store, 'searchRelatedPlots', async () => {
    await plots;
    return [{ document: plot, score: 0.9 }];
  });
  let contactedProvider = false;
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async fetchRelated() {
      contactedProvider = true;
      return [{ ...remote, providerRanks: { similar: 0, recommendation: 0 } }];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(() => service.close());
  let completed = false;
  const lookup = service
    .similar('movie', seed.sourceId, {}, 'en', { preview: true })
    .then((matches) => {
      completed = true;
      return matches;
    });
  try {
    // With fewer than 20 dense hits, plot matches cannot prevent fallback.
    await waitFor(() => contactedProvider);
    assert.equal(completed, false);
  } finally {
    finishPlots();
  }
  assert.equal((await lookup)[0]?.document.sourceId, 'provider');
});

it('reuses indexed and computed vectors only for identical remote descriptions', async () => {
  const settings = getSettings().main;
  const original = settings.smartSearchRerank;
  settings.smartSearchRerank = false;
  const seed = { ...document, sourceId: '1', title: 'Seed' };
  const remoteNoise = {
    ...document,
    sourceId: '2',
    title: 'Noise',
    overview: 'Unrelated',
  };
  const remoteMatch = {
    ...document,
    sourceId: '3',
    title: 'Match',
    overview: 'Related',
  };
  const embedded: string[] = [];
  const engine = {
    phase: 'ready' as 'ready' | 'idle',
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {},
    stop() {},
    async embed(texts: string[]) {
      embedded.push(...texts);
      return texts.map((text) =>
        text.includes('Unrelated') ? [0, 1] : [1, 0]
      );
    },
  };
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      return undefined;
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async fetchRelated() {
      return [remoteNoise, remoteMatch];
    },
  };
  const service = new SmartSearchService(() => true, engine, source);
  const internal = service as unknown as {
    store: {
      find: () => Promise<{ document: SmartDocument; vector: Buffer }>;
      searchNeighbors: SmartStore['searchNeighbors'];
      vectorForNeighbor: SmartStore['vectorForNeighbor'];
      existing: SmartStore['existing'];
    };
  };
  internal.store = {
    vectorForNeighbor: () => undefined,
    async existing() {
      return new Map([
        [
          remoteMatch.sourceId,
          { hash: documentHash(remoteMatch), vector: quantize([1, 0]) },
        ],
        [
          remoteNoise.sourceId,
          {
            hash: documentHash({ ...remoteNoise, overview: 'Old synopsis' }),
            vector: quantize([1, 0]),
          },
        ],
      ]);
    },
    async find() {
      return { document: seed, vector: quantize([1, 0]) };
    },
    async searchNeighbors() {
      return [[]];
    },
  };
  try {
    const result = await service.similar('movie', '1', {});
    assert.deepEqual(
      result.map((item) => item.document.sourceId),
      ['3', '2']
    );
    assert.equal(embedded.length, 1);
    assert.match(embedded[0], /Unrelated/);

    engine.phase = 'idle';
    assert.deepEqual(await service.similar('movie', '1', {}), result);
    assert.equal(embedded.length, 1);

    engine.phase = 'ready';
    remoteNoise.overview = 'New Unrelated synopsis';
    const { similarLists } = service as unknown as {
      similarLists: { clear(): void };
    };
    similarLists.clear();
    await service.similar('movie', '1', {});
    assert.equal(embedded.length, 2);
    assert.match(embedded[1], /New Unrelated synopsis/);
  } finally {
    settings.smartSearchRerank = original;
  }
});

it('ranks cold-start titles from the local catalog, honoring filters and dismissals', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const service = new SmartSearchService(() => true);
  (service as unknown as { store: SmartStore }).store = store;
  t.after(() => service.close());
  await store.upsertBatch([
    {
      document: { ...document, sourceId: '1', originalLanguage: 'ja' },
      vector: quantize([1, 0]),
    },
    {
      document: { ...document, sourceId: '2', originalLanguage: 'ja' },
      vector: quantize([1, 0]),
    },
    {
      document: { ...document, sourceId: '3', originalLanguage: 'ja' },
      vector: quantize([0, 1]),
    },
    {
      document: {
        ...document,
        sourceId: '4',
        originalLanguage: 'ja',
        mediaType: 'tv',
      },
      vector: quantize([0, 1]),
    },
    {
      document: { ...document, sourceId: '5', originalLanguage: 'fr' },
      vector: quantize([0, 1]),
    },
  ]);
  const filters = { language: 'ja', mediaType: 'movie' as const };
  const dismissed = [{ type: 'movie' as const, id: '1' }];
  const preview = await service.catalogDiscovery(
    filters,
    'ja-JP',
    [],
    1,
    dismissed
  );
  const matches = await service.catalogDiscovery(
    filters,
    'ja-JP',
    [],
    30,
    dismissed
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['3', '2']
  );
  assert.deepEqual(preview, matches.slice(0, 1));
});

it('shares one indexed plan across consecutive More Like This shelf and browse requests', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    Array.from({ length: 37 }, (_, index) => ({
      document: {
        ...document,
        sourceId: String(index + 1),
        title: `Title ${index + 1}`,
      },
      vector,
    }))
  );
  const service = new SmartSearchService(() => true, undefined, {
    id: 'tmdb',
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async fetchOne() {
      return undefined;
    },
  });
  (service as unknown as { store: SmartStore }).store = store;
  t.after(() => service.close());
  const scans = t.mock.method(store, 'searchNeighbors');
  const preview = await service.similar('movie', '1', {}, 'en', {
    preview: true,
    limit: 12,
  });
  const browse = await service.similar('movie', '1', {}, 'en', { limit: 31 });
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(browse.length, 31);
  assert.deepEqual(preview, browse.slice(0, 12));
});

it('retries partial personalized content after the short cache period', async (t) => {
  let now = performance.now();
  const clock = mock.method(performance, 'now', () => now);
  const store = new SmartStore(':memory:');
  await store.initialize();
  const seed = { ...document, sourceId: '1', title: 'Seed' };
  const dense = { ...document, sourceId: '2', title: 'Dense' };
  const recovered = { ...document, sourceId: '3', title: 'Recovered' };
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [seed, dense, recovered].map((item) => ({ document: item, vector }))
  );
  let keywords = 0;
  let providerCalls = 0;
  const neighbors = t.mock.method(store, 'searchNeighbors', async () => [
    [{ document: dense, score: 0.6 }],
  ]);
  t.mock.method(store, 'searchRelatedPlots', async () => []);
  t.mock.method(store, 'searchRelatedKeywords', async () => {
    if (++keywords === 1) throw new Error('temporary keyword timeout');
    return [{ document: recovered, score: 0.9 }];
  });
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => undefined,
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => {
      providerCalls++;
      return [];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(async () => {
    clock.mock.restore();
    await service.close();
  });
  const seeds = [
    { type: 'movie' as const, id: '1', basis: 'history' as const },
  ];
  const preview = await service.recommendations(seeds, {}, undefined, {
    localOnly: true,
    limit: 1,
  });
  const browse = await service.recommendations(seeds, {}, undefined, {
    localOnly: true,
    limit: 10,
  });
  assert.deepEqual(preview, browse.slice(0, 1));
  assert.equal(keywords, 1);
  assert.equal(neighbors.mock.callCount(), 1);
  assert.ok(browse.every(({ document }) => document.sourceId !== '3'));
  now += 30_001;
  await delay(5);
  const retried = await service.recommendations(seeds, {}, undefined, {
    localOnly: true,
    limit: 10,
  });
  assert.equal(keywords, 2);
  assert.ok(retried.some(({ document }) => document.sourceId === '3'));
  assert.equal(providerCalls, 0);
});

it('reuses partial title pages briefly, then retries without extra early provider calls', async (t) => {
  let now = performance.now();
  const clock = mock.method(performance, 'now', () => now);
  const store = new SmartStore(':memory:');
  await store.initialize();
  const seed = { ...document, sourceId: '1', title: 'Seed' };
  const dense = { ...document, sourceId: '2', title: 'Dense' };
  const recovered = { ...document, sourceId: '3', title: 'Recovered' };
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [seed, dense, recovered].map((item) => ({ document: item, vector }))
  );
  let plots = 0;
  let providerCalls = 0;
  const neighbors = t.mock.method(store, 'searchNeighbors', async () => [
    [{ document: dense, score: 0.6 }],
  ]);
  t.mock.method(store, 'searchRelatedPlots', async () => {
    if (++plots === 1) throw new Error('temporary plot timeout');
    return [{ document: recovered, score: 0.9 }];
  });
  t.mock.method(store, 'searchRelatedKeywords', async () => []);
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => undefined,
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => {
      providerCalls++;
      return [];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(async () => {
    clock.mock.restore();
    await service.close();
  });
  const preview = await service.similar('movie', '1', {}, undefined, {
    mode: 'related',
    limit: 1,
  });
  const browse = await service.similar('movie', '1', {}, undefined, {
    mode: 'related',
    limit: 10,
  });
  assert.deepEqual(preview, browse.slice(0, 1));
  assert.equal(plots, 1);
  assert.equal(neighbors.mock.callCount(), 1);
  assert.equal(providerCalls, 1);
  now += 30_001;
  await delay(5);
  const retried = await service.similar('movie', '1', {}, undefined, {
    mode: 'related',
    limit: 10,
  });
  assert.equal(plots, 2);
  assert.equal(providerCalls, 2);
  assert.ok(retried.some(({ document }) => document.sourceId === '3'));
});

it('starts the required related-title provider while indexed retrieval is pending', async (t) => {
  const store = new SmartStore(':memory:');
  const anchor = { ...document, sourceId: '1' };
  const peer = { ...document, sourceId: '2' };
  await store.initialize();
  await store.upsert(anchor, quantize([1, 0]));
  let providerCalled = false;
  t.mock.method(store, 'searchNeighbors', async () => {
    assert.equal(providerCalled, true);
    return [[{ document: peer, score: 0.75 }]];
  });
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => undefined,
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => {
      providerCalled = true;
      return [];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(() => service.close());
  const unknown = await service.similar('movie', '999', {}, undefined, {
    mode: 'related',
    indexedOnly: true,
  });
  assert.deepEqual(unknown, []);
  assert.equal(providerCalled, false);
  const matches = await service.similar('movie', '1', {}, undefined, {
    mode: 'related',
  });
  assert.equal(matches[0]?.document.sourceId, '2');
});

it('never fetches provider recommendations for indexed-only title lists', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const anchor = { ...document, sourceId: '1' };
  const peer = { ...document, sourceId: '2' };
  await store.upsertBatch([
    { document: anchor, vector: quantize([1, 0]) },
    { document: peer, vector: quantize([1, 0]) },
  ]);
  let requests = 0;
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => {
      requests++;
      return undefined;
    },
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => {
      requests++;
      return [];
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    source,
    () => store
  );
  t.after(() => service.close());
  for (const mode of ['similar', 'related'] as const) {
    const matches = await service.similar('movie', '1', {}, undefined, {
      mode,
      indexedOnly: true,
    });
    assert.equal(matches[0]?.document.sourceId, '2');
  }
  assert.equal(requests, 0);
});

it('recommends from local reverse links for a watched title missing from the index', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const candidate = {
    ...document,
    sourceId: 'neighbor',
    title: 'Related show',
  };
  await store.upsert(candidate, quantize([1, 0]));
  await store.setState(
    'catalogRecommendations:tmdb:movie:neighbor',
    JSON.stringify({ refreshedAt: Date.now(), ids: ['missing'] })
  );
  const source: MetadataSource = {
    id: 'tmdb',
    async fetchOne() {
      throw new Error('Private seeds must remain local');
    },
    async fetchPage() {
      return { documents: [], totalPages: 0 };
    },
    async fetchRelated() {
      throw new Error('Private seeds must remain local');
    },
  };
  const service = new SmartSearchService(() => true, undefined, source);
  (service as unknown as { store: SmartStore }).store = store;
  t.after(() => service.close());

  const matches = await service.recommendations(
    [{ type: 'movie', id: 'missing', basis: 'history' }],
    {},
    'en',
    { localOnly: true }
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['neighbor']
  );
  assert.equal(matches[0].seedBasis, 'history');
});

it('merges feedback and playback on the same title before selecting seeds', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const service = new SmartSearchService(() => true);
  (service as unknown as { store: SmartStore }).store = store;
  t.after(() => service.close());
  const read = t.mock.method(store, 'findSeeds');
  await service.recommendations(
    [
      { type: 'movie', id: 'same', basis: 'feedback', recordedAt: 10 },
      { type: 'movie', id: 'same', basis: 'history', viewedAt: 50 },
    ],
    {},
    'en',
    { localOnly: true }
  );
  assert.deepEqual(read.mock.calls[0].arguments[1], [
    { type: 'movie', id: 'same', basis: 'feedback', recordedAt: 50 },
  ]);
});
