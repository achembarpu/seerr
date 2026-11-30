import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HistoryReconciliation } from './historyReconciliation';
import type { SmartDocument, SmartMediaType } from './types';

const document = (id: string): SmartDocument => ({
  source: 'tmdb',
  sourceId: id,
  mediaType: 'movie',
  title: id,
  overview: 'A story.',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [],
  voteAverage: 0,
  voteCount: 0,
  popularity: 0,
  card: {},
});
const watched = (id: string) => ({ type: 'movie' as const, id, viewedAt: 1 });

it('only fetches opted-in missing titles and advances past transient failures', async () => {
  const indexed = new Set(['1']);
  const calls: string[] = [];
  let listener: (userId: number) => void = () => undefined;
  const history = new HistoryReconciliation({
    async indexingUsers() {
      return [7];
    },
    async indexableTitles() {
      return [watched('1'), watched('2'), watched('3')];
    },
    onIndexingRevoked(callback) {
      listener = callback;
      return () => undefined;
    },
  });
  const options = {
    store: {
      async existing(_source: string, _type: SmartMediaType, ids: string[]) {
        return new Map(
          ids
            .filter((id) => indexed.has(id))
            .map((id) => [id, { hash: '', vector: Buffer.alloc(0) }])
        );
      },
    },
    source: {
      id: 'tmdb',
      async fetchOne(_type: SmartMediaType, id: string) {
        calls.push(id);
        if (id === '2') throw new Error('temporary outage');
        return document(id);
      },
    },
    async indexDocuments(_type: SmartMediaType, docs: SmartDocument[]) {
      docs.forEach((doc) => indexed.add(doc.sourceId));
    },
    signal: new AbortController().signal,
    interval: 0,
  };
  try {
    assert.ok(await history.run(options));
    assert.deepEqual(calls, ['2', '3']);
    assert.ok(indexed.has('3'));
    await history.run(options);
    assert.deepEqual(calls, ['2', '3']);
    listener(7);
    await history.run(options);
    assert.deepEqual(calls, ['2', '3', '2']);
  } finally {
    history.close();
  }
});

it('cancels outstanding requests and does not index after consent is revoked', async () => {
  let revoke: (userId: number) => void = () => undefined;
  let started: () => void = () => undefined;
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const history = new HistoryReconciliation({
    async indexingUsers() {
      return [7];
    },
    async indexableTitles() {
      return [watched('2')];
    },
    onIndexingRevoked(callback) {
      revoke = callback;
      return () => undefined;
    },
  });
  let writes = 0;
  try {
    const work = history.run({
      store: {
        async existing() {
          return new Map();
        },
      },
      source: {
        id: 'tmdb',
        async fetchOne(_type, id, signal) {
          started();
          await new Promise<void>((resolve) =>
            signal?.addEventListener('abort', () => resolve(), { once: true })
          );
          return document(id);
        },
      },
      async indexDocuments() {
        writes++;
      },
      signal: new AbortController().signal,
      interval: 0,
    });
    await requestStarted;
    revoke(7);
    await work;
    assert.equal(writes, 0);
  } finally {
    history.close();
  }
});

it('rechecks consent immediately before each provider request', async () => {
  let reads = 0;
  let fetches = 0;
  const history = new HistoryReconciliation({
    async indexingUsers() {
      return [7];
    },
    async indexableTitles() {
      return ++reads === 1 ? [watched('2')] : [];
    },
    onIndexingRevoked() {
      return () => undefined;
    },
  });
  try {
    await history.run({
      store: {
        async existing() {
          return new Map();
        },
      },
      source: {
        id: 'tmdb',
        async fetchOne() {
          fetches++;
          return document('2');
        },
      },
      async indexDocuments() {
        throw new Error('Unexpected write');
      },
      signal: new AbortController().signal,
      interval: 0,
    });
    assert.equal(fetches, 0);
  } finally {
    history.close();
  }
});

it('shares concurrent consent reads but checks again before the next fetch wave', async () => {
  const titles = Array.from({ length: 8 }, (_, index) =>
    watched(String(index + 1))
  );
  let reads = 0;
  const fetched: string[] = [];
  const indexed: string[] = [];
  const history = new HistoryReconciliation({
    async indexingUsers() {
      return [7];
    },
    async indexableTitles() {
      return ++reads < 3 ? titles : [];
    },
    onIndexingRevoked() {
      return () => undefined;
    },
  });
  try {
    await history.run({
      store: {
        async existing() {
          return new Map();
        },
      },
      source: {
        id: 'tmdb',
        async fetchOne(_type, id) {
          fetched.push(id);
          return document(id);
        },
      },
      async indexDocuments(_type, docs) {
        indexed.push(...docs.map(({ sourceId }) => sourceId));
      },
      signal: new AbortController().signal,
      interval: 0,
    });
    assert.equal(reads, 3);
    assert.deepEqual(fetched, ['1', '2', '3', '4']);
    assert.deepEqual(indexed, fetched);
  } finally {
    history.close();
  }
});

it('continues a large opted-in history across bounded passes', async () => {
  const titles = Array.from({ length: 85 }, (_, i) => watched(String(i + 1)));
  const indexed = new Set<string>();
  let calls = 0;
  const history = new HistoryReconciliation({
    async indexingUsers() {
      return [7];
    },
    async indexableTitles() {
      return titles;
    },
    onIndexingRevoked() {
      return () => undefined;
    },
  });
  const options = {
    store: {
      async existing(_source: string, _type: SmartMediaType, ids: string[]) {
        return new Map(
          ids
            .filter((id) => indexed.has(id))
            .map((id) => [id, { hash: '', vector: Buffer.alloc(0) }])
        );
      },
    },
    source: {
      id: 'tmdb',
      async fetchOne(_type: SmartMediaType, id: string) {
        calls++;
        return document(id);
      },
    },
    async indexDocuments(_type: SmartMediaType, docs: SmartDocument[]) {
      docs.forEach((doc) => indexed.add(doc.sourceId));
    },
    signal: new AbortController().signal,
    interval: 0,
  };
  try {
    assert.equal(await history.run(options), 30_000);
    assert.equal(calls, 40);
    assert.equal(await history.run(options), 30_000);
    assert.equal(calls, 80);
    assert.equal(await history.run(options), undefined);
    assert.equal(calls, 85);
  } finally {
    history.close();
  }
});
