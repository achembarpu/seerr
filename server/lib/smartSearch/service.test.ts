import { getSettings } from '@server/lib/settings';
import { mkdtemp, rm } from 'fs/promises';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'os';
import path from 'path';
import {
  SmartSearchService,
  hasStrongLocalKeywords,
  hasStrongLocalResults,
  localKeywordEvidence,
  localSearchEvidence,
} from './service';
import type { SmartMatch } from './store';
import { SmartStore, documentHash, ratingEvidence } from './store';
import type { MetadataSource, SmartDocument, SmartFilters } from './types';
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

it('starts required fallback before local retrieval finishes for a one-term description', async () => {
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
    searchLexical: async () => {
      await pendingDense;
      return [];
    },
    searchKeywords: async () => [],
  });
  internal.searchDense = async () => {
    await pendingDense;
    return [];
  };
  const search = service.search('traveller', {});
  try {
    await waitFor(() => started);
    finishDense();
    const { matches } = await search;
    assert.equal(matches[0]?.document.sourceId, document.sourceId);
  } finally {
    finishDense();
    await search.catch(() => undefined);
    await service.close();
  }
});

it('skips the live provider when exact local tags and semantic search agree', async () => {
  const dense = Array.from({ length: 10 }, (_, i) => ({
    document: { ...document, sourceId: String(i + 30) },
    score: 0.7 - 0.005 * i,
  }));
  const tags = dense.slice(0, 2).map((match) => ({
    ...match,
    document: { ...match.document, keywords: ['hidden valley'] },
  }));
  let keywordResults = tags;
  let calls = 0;
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {},
      stop() {},
      async embed() {
        return [[1, 0]];
      },
    },
    {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
      async searchRelated() {
        calls++;
        return [];
      },
    }
  );
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<SmartMatch[]>;
      searchKeywords: () => Promise<SmartMatch[]>;
    }>;
    searchDense: () => Promise<SmartMatch[]>;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => keywordResults,
  });
  internal.searchDense = async () => dense;
  try {
    assert.equal(
      hasStrongLocalKeywords(
        dense,
        localKeywordEvidence('hidden valley', tags)
      ),
      true
    );
    await service.search('hidden valley', {});
    assert.equal(calls, 0);
    keywordResults = tags.map((match) => ({
      ...match,
      document: { ...match.document, keywords: ['hidden valleys'] },
    }));
    await service.search('hidden valley', {});
    assert.equal(calls, 1);
  } finally {
    await service.close();
  }
});

it('backfills an indexed search result below the regular keyword vote floor', async (t) => {
  const settings = getSettings().main;
  const refresh = settings.smartSearchRefreshInterval;
  settings.smartSearchRefreshInterval = 'daily';
  t.after(() => {
    settings.smartSearchRefreshInterval = refresh;
  });
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsert({ ...document, voteCount: 12 }, quantize([1, 0]));
  const fetched: string[] = [];
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 1,
      async start() {},
      stop() {},
      async embed() {
        return [[1, 0]];
      },
    },
    {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
      async fetchKeywords(_type, id) {
        fetched.push(id);
        return ['hidden valley'];
      },
    }
  );
  const worker = service as unknown as {
    open: () => Promise<SmartStore>;
    searchDense: () => Promise<SmartMatch[]>;
    enrichKeywords: () => void;
    keywordWork?: Promise<void>;
  };
  worker.open = async () => store;
  worker.searchDense = async () => store.search(quantize([1, 0]));
  try {
    assert.deepEqual(await store.nextKeywordEnrichment('tmdb', 8), []);
    assert.equal(
      (await service.search('hidden valley', {})).matches[0]?.document.sourceId,
      document.sourceId
    );
    assert.deepEqual(fetched, []);
    worker.enrichKeywords();
    await worker.keywordWork;
    assert.deepEqual(fetched, [document.sourceId]);
    assert.equal(
      (await store.searchKeywords('hidden valley'))[0]?.document.sourceId,
      document.sourceId
    );
  } finally {
    await service.close();
    await store.close();
  }
});

it('applies inferred, edited, and cleared genres before scanning vectors', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsertBatch(
    [16, 18].map((genre) => ({
      document: { ...document, sourceId: String(genre), genreIds: [genre] },
      vector: quantize([1, 0]),
    }))
  );
  const genres: (number | undefined)[] = [];
  const scan = store.search.bind(store);
  t.mock.method(store, 'search', (...args: Parameters<typeof scan>) => {
    genres.push(args[1]?.genre);
    return scan(...args);
  });
  const query = 'an animated story';
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed() {
        return [[1, 0]];
      },
    },
    {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
    },
    () => store,
    {
      available: true,
      async describe() {
        return { topic: query, genreHint: 16 };
      },
      async rerank(_query, matches) {
        return matches;
      },
      stop() {},
    }
  );
  t.after(() => service.close());
  const inferred = await service.search(query, {});
  const edited = await service.search(query, { genre: 18 });
  const cleared = await service.search(query, {}, undefined, undefined, {
    ignoreInferred: ['genre'],
  });
  const ids = ({ matches }: typeof inferred) =>
    matches.map(({ document }) => document.sourceId).sort();
  assert.deepEqual(genres, [16, 18, undefined]);
  assert.deepEqual(ids(inferred), ['16']);
  assert.deepEqual(ids(edited), ['18']);
  assert.deepEqual(ids(cleared), ['16', '18']);
});

it('coalesces warmup and stops both models when disabled', async () => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsert(document, quantize([1, 0]));
  let enabled = false;
  const started: AbortSignal[] = [];
  let stopped = 0;
  let finish: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const start = async (signal: AbortSignal) => {
    started.push(signal);
    await pending;
  };
  const stop = () => {
    stopped++;
    finish();
  };
  const engine = {
    phase: 'idle' as const,
    downloadBytes: 0,
    downloadTotal: 1,
    start,
    stop,
    async embed() {
      return [[1, 0]];
    },
  };
  const service = new SmartSearchService(
    () => enabled,
    engine,
    undefined,
    () => store,
    {
      available: true,
      async describe() {
        return undefined;
      },
      async rerank(_query, matches) {
        return matches;
      },
      async warmUp(signal) {
        assert.ok(signal);
        await start(signal);
      },
      stop,
    }
  );
  const settings = getSettings().main;
  const liveKeywords = settings.smartSearchLiveKeywords;
  settings.smartSearchLiveKeywords = false;
  try {
    service.warmUp();
    assert.equal(started.length, 0);
    enabled = true;
    service.warmUp();
    service.warmUp();
    await waitFor(() => started.length === 2);
    service.warmUp();
    assert.equal(started.length, 2);
    assert.ok(started.every((signal) => !signal.aborted));
    const { matches } = await service.search(document.overview, {});
    assert.equal(matches[0]?.document.sourceId, document.sourceId);
    assert.ok(started.every((signal) => !signal.aborted));
    enabled = false;
    service.start();
    assert.ok(started.every((signal) => signal.aborted));
    assert.equal(stopped, 2);
  } finally {
    settings.smartSearchLiveKeywords = liveKeywords;
    finish();
    await service.close();
  }
});

it('runs the submitted search during warmup and reuses it on the next request', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsert(document, quantize([1, 0]));
  let described = 0;
  let embedded = 0;
  const engine = {
    phase: 'idle' as 'idle' | 'ready',
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {
      this.phase = 'ready';
    },
    stop() {},
    async embed() {
      embedded++;
      return [[1, 0]];
    },
  };
  const service = new SmartSearchService(
    () => true,
    engine,
    {
      id: 'tmdb',
      fetchOne: async () => undefined,
      fetchPage: async () => ({ documents: [], totalPages: 0 }),
    },
    () => store,
    {
      available: true,
      async describe(query) {
        described++;
        return { topic: query };
      },
      async rerank(_query, matches) {
        return matches;
      },
      stop() {},
    }
  );
  t.after(() => service.close());
  const filters = { language: 'fr' };
  const options = {};
  await service.warmUp(document.title, 'fr', {
    filters,
    options,
    deadline: performance.now() + 1750,
  });
  await waitFor(() => embedded === 1);
  const prepared = await service.search(
    document.title,
    filters,
    'fr',
    undefined,
    options
  );
  assert.equal(embedded, 1);
  assert.equal(described, 1);
  assert.equal(prepared.matches[0]?.document.sourceId, document.sourceId);
  const otherLanguage = await service.search(
    document.title,
    { language: 'ja' },
    'fr',
    undefined,
    options
  );
  assert.deepEqual(otherLanguage.matches, []);
});

it('signals readiness once both models have started', async () => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsert(document, quantize([1, 0]));
  let finishEmbedding!: () => void;
  let finishDecision!: () => void;
  let decisionReady = false;
  const interpreted: [string, string | undefined][] = [];
  const embedding = new Promise<void>((resolve) => (finishEmbedding = resolve));
  const decision = new Promise<void>((resolve) => (finishDecision = resolve));
  const engine = {
    phase: 'idle' as 'idle' | 'ready',
    downloadBytes: 0,
    downloadTotal: 1,
    async start() {
      await embedding;
      this.phase = 'ready';
    },
    stop() {},
    async embed() {
      return [[1, 0]];
    },
  };
  const service = new SmartSearchService(
    () => true,
    engine,
    {
      id: 'tmdb',
      async fetchOne() {
        return undefined;
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
    },
    () => store,
    {
      available: true,
      get needsWarmup() {
        return !decisionReady;
      },
      async warmUp() {
        await decision;
        decisionReady = true;
      },
      async describe(query, _signal, language) {
        interpreted.push([query, language]);
        return undefined;
      },
      async rerank(_query, matches) {
        return matches;
      },
      stop() {},
    }
  );
  try {
    assert.equal(service.searchNeedsWarmup(), true);
    const pending = service.warmUp();
    assert.equal(service.warmUp(document.title, 'fr'), pending);
    assert.equal(service.warmUp(document.title, 'fr'), pending);
    await waitFor(() => interpreted.length > 0);
    assert.deepEqual(interpreted, [[document.title, 'fr']]);
    finishEmbedding();
    await embedding;
    assert.equal(service.searchNeedsWarmup(), true);
    finishDecision();
    await pending;
    assert.equal(service.searchNeedsWarmup(), false);
    await service.search(document.overview, {});
  } finally {
    finishEmbedding();
    finishDecision();
    await service.close();
  }
});

it('uses the first real ranking and reuses a query submitted before readiness', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  await store.upsert(document, quantize([1, 0]));
  await store.upsert(
    { ...document, sourceId: '34', title: 'Another mystery' },
    quantize([1, 0])
  );
  const configuration = {
    SEERR_SMART_SEARCH_GEMMA: '1',
    SEERR_EMBEDDING_URL: 'http://localhost:46000',
    SEERR_EMBEDDING_API_KEY: 'a'.repeat(32),
  };
  for (const [key, value] of Object.entries(configuration)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const embedding = Promise.withResolvers<void>();
  const embeddingStarted = Promise.withResolvers<void>();
  const chat = Promise.withResolvers<Response>();
  const fetchChat = t.mock.method(globalThis, 'fetch', () => chat.promise);
  let embedded = 0;
  const actualTime = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => actualTime() + elapsed);
  const engine = {
    phase: 'idle' as 'idle' | 'ready',
    downloadBytes: 0,
    downloadTotal: 0,
    async start() {
      embeddingStarted.resolve();
      await embedding.promise;
      this.phase = 'ready';
    },
    stop() {},
    async embed() {
      embedded++;
      return [[1, 0]];
    },
  };
  const service = new SmartSearchService(
    () => true,
    engine,
    {
      id: 'tmdb',
      fetchOne: async () => undefined,
      fetchPage: async () => ({ documents: [], totalPages: 0 }),
    },
    () => store
  );
  try {
    const warming = service.warmUp(document.overview, 'en', {
      filters: {},
      options: {},
      deadline: performance.now() + 30_000,
    });
    await embeddingStarted.promise;
    assert.equal(fetchChat.mock.callCount(), 0);
    assert.equal(service.searchNeedsWarmup(), true);
    assert.equal(service.warmUp(), warming);
    elapsed = 8_000;
    embedding.resolve();
    await warming;
    await waitFor(() => fetchChat.mock.callCount() === 1);
    assert.equal(service.searchNeedsWarmup(), false);
    const request = fetchChat.mock.calls[0].arguments[1] as RequestInit;
    assert.match(String(request.body), /Request: A mystery/);
    const result = service.search(document.overview, {}, 'en', undefined, {});
    chat.resolve(
      Response.json({
        choices: [{ message: { content: '["A","B"]' } }],
      })
    );
    const ranked = await result;
    assert.equal(ranked.ranking, 'gemma');
    assert.equal(ranked.matches.length, 2);
    assert.equal(embedded, 1);
    assert.equal(fetchChat.mock.callCount(), 1);
  } finally {
    embedding.resolve();
    chat.resolve(Response.json({}));
    await service.close();
  }
});

it('returns catalog tags when the dense scan runs out of time', async () => {
  const match = { document, score: 0.8 };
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
  const service = new SmartSearchService(
    () => true,
    engine,
    source,
    undefined,
    undefined,
    {
      ready: true,
      async search() {
        return [match];
      },
      async searchMany() {
        return [[match]];
      },
      async refresh() {
        return false;
      },
    }
  );
  const internal = service as unknown as {
    open: () => Promise<{
      searchLexical: () => Promise<SmartMatch[]>;
      searchKeywords: () => Promise<SmartMatch[]>;
    }>;
    searchDense: (
      vector: Buffer,
      filters: SmartFilters,
      limit: number,
      stage?: AbortSignal
    ) => Promise<SmartMatch[]>;
  };
  internal.open = async () => ({
    searchLexical: async () => [],
    searchKeywords: async () => [],
  });
  let interrupted = false;
  internal.searchDense = async (_vector, _filters, _limit, stage) =>
    new Promise((resolve) => {
      assert.ok(stage);
      stage.addEventListener(
        'abort',
        () => {
          interrupted = true;
          resolve([]);
        },
        { once: true }
      );
    });
  const deadline = performance.now() + 320;
  try {
    const { matches } = await service.search(
      'a quiet story about close friends',
      {},
      undefined,
      undefined,
      undefined,
      deadline
    );
    assert.equal(matches[0]?.document.sourceId, document.sourceId);
    assert.equal(interrupted, true);
    assert.match(
      service.status().retrievalWarning ?? '',
      /Some search sources/
    );
  } finally {
    await service.close();
  }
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
        (await service.search('mystery', { language: 'fr' })).matches.length,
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
      const { matches: results } = await service.search('barber murder', {});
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
      const { matches: local } = await service.search('barber murder', {});
      assert.equal(liveLookups, 1);
      assert.deepEqual(
        local.map(({ document, methods }) => [document.sourceId, methods]),
        [['20', ['lexical', 'tmdb-keyword']]]
      );
      providerCanHelp = true;
      settings.smartSearchLiveKeywords = false;
      assert.deepEqual(
        (await service.search('barber murder', {})).matches,
        local
      );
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
});

it('uses ratings among close library matches and leaves out weak plot matches', async () => {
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
  assert.ok(result.every(({ document }) => document.sourceId !== 'weak'));
});

it('uses an established rating to break close similar-title ties', async () => {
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
  const result = await service.similar('movie', 'seed', {});
  assert.equal(result[0].document.sourceId, 'higher');
});

it('keeps a stronger obscure similar title ahead of a weaker popular one', async () => {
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
  const result = await service.similar('movie', 'seed', {});
  assert.equal(result[0].document.sourceId, 'relevant');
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
    .similar('movie', seed.sourceId, {}, 'en', { limit: 12 })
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
  const result = await service.similar('movie', '1', {});
  assert.deepEqual(
    result.map((item) => item.document.sourceId),
    ['3']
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
    limit: 12,
  });
  const browse = await service.similar('movie', '1', {}, 'en', { limit: 31 });
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(browse.length, 31);
  assert.deepEqual(preview, browse.slice(0, 12));
});

it('keeps corroborated TV matches when the public lists load slowly', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const seed = {
    ...document,
    mediaType: 'tv' as const,
    sourceId: '1',
    title: 'The Informant',
  };
  const nearby = { ...seed, sourceId: '2', title: 'Undercover' };
  const peer = { ...seed, sourceId: '3', title: 'The Witness' };
  await store.upsertBatch(
    [seed, nearby, peer].map((document) => ({
      document,
      vector: quantize([1, 0]),
    }))
  );
  const list = JSON.stringify({ refreshedAt: Date.now(), ids: ['40', '50'] });
  await store.setStates({
    'catalogRecommendations:tmdb:tv:1': list,
    'catalogRecommendations:tmdb:tv:3': list,
  });
  const readLists = store.catalogRecommendationLists.bind(store);
  const lists = t.mock.method(
    store,
    'catalogRecommendationLists',
    async (prefix: string, refreshedAfter: number) => {
      await delay(300);
      return readLists(prefix, refreshedAfter);
    }
  );
  const titles = t.mock.method(store, 'findDocuments');
  t.mock.method(store, 'searchNeighbors', async () => [
    [{ document: nearby, score: 0.6 }],
  ]);
  t.mock.method(store, 'searchRelatedPlots', async () => []);
  t.mock.method(store, 'searchRelatedKeywords', async () => []);
  const service = new SmartSearchService(() => true, undefined, {
    id: 'tmdb',
    fetchOne: async () => undefined,
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
  });
  (service as unknown as { store: SmartStore }).store = store;
  t.after(() => service.close());

  const preview = await service.similar('tv', seed.sourceId, {}, 'en', {
    limit: 1,
  });
  const browse = await service.similar('tv', seed.sourceId, {}, 'en');

  assert.ok(browse.some(({ document }) => document.sourceId === peer.sourceId));
  assert.deepEqual(preview, browse.slice(0, 1));
  assert.equal(lists.mock.callCount(), 1);
  assert.equal(titles.mock.callCount(), 1);
});

it('serves available TV matches while cold retrieval waits and keeps the Browse prefix', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const seed = {
    ...document,
    mediaType: 'tv' as const,
    sourceId: '1',
    title: 'The Informant',
  };
  const neighbor = { ...seed, sourceId: '2', title: 'Undercover' };
  const peer = { ...seed, sourceId: '3', title: 'The Witness' };
  await store.upsertBatch(
    [seed, neighbor, peer].map((document) => ({
      document,
      vector: quantize([1, 0]),
    }))
  );
  const list = JSON.stringify({ refreshedAt: Date.now(), ids: ['40', '50'] });
  await store.setStates({
    'catalogRecommendations:tmdb:tv:1': list,
    'catalogRecommendations:tmdb:tv:3': list,
  });
  let release!: () => void;
  const cold = new Promise<void>((resolve) => (release = resolve));
  const scans = t.mock.method(store, 'searchNeighbors', async () => {
    await cold;
    return [[{ document: neighbor, score: 0.8 }]];
  });
  t.mock.method(store, 'ratingsVersion', async () => 'published-ratings');
  t.mock.method(store, 'searchRelatedPlots', async () => []);
  t.mock.method(store, 'searchRelatedKeywords', async () => []);
  const service = new SmartSearchService(
    () => true,
    undefined,
    {
      id: 'tmdb',
      fetchOne: async () => undefined,
      fetchPage: async () => ({ documents: [], totalPages: 0 }),
    },
    () => store
  );
  Object.assign(service, { restoringTags: cold });
  const now = performance.now.bind(performance);
  let advance = 0;
  const clock = t.mock.method(performance, 'now', () => now() + advance);
  t.after(async () => {
    clock.mock.restore();
    release();
    await service.close();
  });

  const deadline = () => performance.now() + 700;
  const preview = await service.similar('tv', seed.sourceId, {}, 'en', {
    limit: 1,
    deadline: deadline(),
  });
  assert.deepEqual(
    preview.map(({ document }) => document.sourceId),
    ['3']
  );
  release();
  const browse = await service.similar('tv', seed.sourceId, {}, 'en', {
    limit: 30,
    deadline: deadline(),
  });
  assert.deepEqual(preview, browse.slice(0, 1));
  assert.equal(scans.mock.callCount(), 1);

  advance = 30_001;
  await delay(5);
  const refreshed = await service.similar('tv', seed.sourceId, {}, 'en');
  assert.equal(scans.mock.callCount(), 2);
  assert.ok(refreshed.some(({ document }) => document.sourceId === '2'));
});

it('returns ready personalized evidence when a cold scan would exhaust the route budget', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const seed = { ...document, sourceId: '1', title: 'Seed' };
  const dense = { ...document, sourceId: '2', title: 'Dense' };
  const topical = { ...document, sourceId: '3', title: 'Topical' };
  const vector = quantize([1, 0]);
  await store.upsertBatch(
    [seed, dense, topical].map((row) => ({ document: row, vector }))
  );
  let release!: () => void;
  const cold = new Promise<void>((resolve) => (release = resolve));
  const scan = t.mock.method(store, 'searchNeighbors', async () => {
    await cold;
    return [[{ document: dense, score: 0.8 }]];
  });
  t.mock.method(store, 'searchRelatedPlots', async () => [
    { document: topical, score: 0.9 },
  ]);
  const service = new SmartSearchService(
    () => true,
    undefined,
    {
      id: 'tmdb',
      fetchOne: async () => undefined,
      fetchPage: async () => ({ documents: [], totalPages: 0 }),
    },
    () => store
  );
  t.after(async () => {
    release();
    await service.close();
  });
  const seeds = [{ type: 'movie' as const, id: seed.sourceId }];
  const first = await service.recommendations(seeds, {}, undefined, {
    localOnly: true,
    deadline: performance.now() + 700,
  });
  assert.deepEqual(
    first.map(({ document }) => document.sourceId),
    ['3']
  );
  release();
  const next = await service.recommendations(seeds, {}, undefined, {
    localOnly: true,
  });
  assert.equal(scan.mock.callCount(), 2);
  assert.ok(next.some(({ document }) => document.sourceId === '2'));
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

it('starts local related lists before tags are restored and still ranks with tags', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const peer = { ...document, sourceId: 'peer', title: 'Related title' };
  await store.upsert(document, quantize([1, 0]));
  await store.upsert(peer, quantize([1, 0]));
  let finishRestore!: () => void;
  const restoring = new Promise<void>((resolve) => (finishRestore = resolve));
  let tagsReady = false;
  let lookups = 0;
  let tagLookups = 0;
  t.mock.method(store, 'searchNeighbors', async () => {
    lookups++;
    return [[{ document: peer, score: 0.9 }]];
  });
  const tagIndex = {
    get ready() {
      return tagsReady;
    },
    async restore() {
      await restoring;
      tagsReady = true;
      return true;
    },
    async search() {
      assert.ok(tagsReady);
      tagLookups++;
      return [];
    },
    async searchMany() {
      assert.ok(tagsReady);
      tagLookups++;
      return [[]];
    },
    async refresh() {
      return false;
    },
  };
  const service = new SmartSearchService(
    () => true,
    undefined,
    {
      id: 'tmdb',
      async fetchOne() {
        throw new Error('The seed should come from the local catalog');
      },
      async fetchPage() {
        return { documents: [], totalPages: 0 };
      },
    },
    () => store,
    undefined,
    tagIndex
  );
  t.after(() => service.close());
  const type = document.mediaType;
  const id = document.sourceId;
  const results = Promise.all([
    service.similar(type, id, {}, 'en', { indexedOnly: true }),
    service.recommendations([{ type, id }], {}, 'en', { localOnly: true }),
  ]);
  try {
    await waitFor(() => lookups === 2);
    assert.equal(tagLookups, 0);
  } finally {
    finishRestore();
    await results;
  }
  assert.equal(tagLookups, 2);
  for (const list of await results) {
    assert.ok(list.some(({ document }) => document.sourceId === peer.sourceId));
  }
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

it('uses provider matches when the on-demand seed is slow', async (t) => {
  const store = new SmartStore(':memory:');
  await store.initialize();
  const peer = { ...document, sourceId: '2', title: 'Related title' };
  const source: MetadataSource = {
    id: 'tmdb',
    fetchOne: async () => new Promise<never>(() => {}),
    fetchPage: async () => ({ documents: [], totalPages: 0 }),
    fetchRelated: async () => [{ ...peer, providerRanks: { similar: 0 } }],
  };
  const service = new SmartSearchService(
    () => true,
    {
      phase: 'ready',
      downloadBytes: 0,
      downloadTotal: 0,
      async start() {},
      stop() {},
      async embed() {
        return [[1, 0]];
      },
    },
    source,
    () => store
  );
  t.after(() => service.close());
  const started = performance.now();
  const matches = await service.recommendations(
    [{ type: 'movie', id: '1', basis: 'requests' }],
    {},
    undefined
  );
  assert.ok(performance.now() - started < 1800);
  assert.equal(matches[0]?.document.sourceId, '2');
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
