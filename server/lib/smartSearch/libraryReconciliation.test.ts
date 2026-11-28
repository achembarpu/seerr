import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileLibrary } from './libraryReconciliation';
import type { MetadataSource, SmartDocument, SmartMediaType } from './types';

const doc = (type: SmartMediaType, id: string): SmartDocument => ({
  source: 'tmdb',
  sourceId: id,
  mediaType: type,
  title: `Title ${id}`,
  overview: 'A synopsis',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [],
  voteAverage: 0,
  voteCount: 0,
  popularity: 0,
  card: {},
});

function harness(rows: { rowId: number; type: string; id: number }[]) {
  const states = new Map<string, string>();
  const indexed = new Set<string>();
  const calls: string[] = [];
  const store = {
    async getState(key: string) {
      return states.get(key);
    },
    async setState(key: string, value: string) {
      states.set(key, value);
    },
    async existing(_source: string, type: SmartMediaType, ids: string[]) {
      return new Map(
        ids
          .filter((id) => indexed.has(`${type}:${id}`))
          .map((id) => [id, { hash: '', vector: Buffer.alloc(0) }])
      );
    },
  };
  const source: Pick<MetadataSource, 'id' | 'fetchOne'> = {
    id: 'tmdb',
    async fetchOne(type, id) {
      calls.push(`${type}:${id}`);
      return doc(type, id);
    },
  };
  const options = {
    store,
    source,
    async indexDocuments(type: SmartMediaType, documents: SmartDocument[]) {
      documents.forEach(({ sourceId }) => indexed.add(`${type}:${sourceId}`));
    },
    signal: new AbortController().signal,
    async loadPage(after: number, limit: number) {
      return rows.filter(({ rowId }) => rowId > after).slice(0, limit);
    },
    interval: 0,
  };
  return { options, indexed, calls, states };
}

test('pages through available IDs, deduplicates, and skips indexed or invalid titles', async () => {
  const rows = Array.from({ length: 43 }, (_, index) => ({
    rowId: index + 1,
    type: 'movie',
    id: index + 1,
  }));
  rows.push({ rowId: 44, type: 'movie', id: 1 });
  rows.push({ rowId: 45, type: 'tv', id: 1 });
  rows.push({ rowId: 46, type: 'movie', id: -1 });
  rows.push({ rowId: 47, type: 'person', id: 2 });
  const { options, indexed, calls } = harness(rows);
  indexed.add('movie:2');
  assert.deepEqual(await reconcileLibrary(options), {
    scanned: 40,
    indexed: 39,
    retryable: 0,
    complete: false,
  });
  assert.deepEqual(await reconcileLibrary(options), {
    scanned: 7,
    indexed: 4,
    retryable: 0,
    complete: true,
  });
  assert.equal(calls.filter((id) => id === 'movie:1').length, 1);
  assert.ok(calls.includes('tv:1'));
  assert.ok(!calls.includes('movie:2'));
});

test('continues past missing and failing metadata and retries only transient failures', async () => {
  const rows = Array.from({ length: 42 }, (_, index) => ({
    rowId: index + 1,
    type: 'movie',
    id: index + 1,
  }));
  const { options, calls, indexed } = harness(rows);
  let failed = true;
  options.source.fetchOne = async (type, id) => {
    calls.push(id);
    if (id === '1' && failed) throw new Error('temporary error');
    if (id === '2') throw { response: { status: 404 } };
    if (id === '3') return undefined;
    return doc(type, id);
  };
  const first = await reconcileLibrary(options);
  assert.equal(first.retryable, 1);
  assert.ok(indexed.has('movie:40'));
  failed = false;
  const second = await reconcileLibrary(options);
  assert.deepEqual(second, {
    scanned: 2,
    indexed: 3,
    retryable: 0,
    complete: true,
  });
  assert.equal(calls.filter((id) => id === '1').length, 2);
  assert.equal(calls.filter((id) => id === '2').length, 1);
  assert.equal(calls.filter((id) => id === '3').length, 1);
  assert.ok(indexed.has('movie:42'));
});

test('aborting leaves the checkpoint unchanged', async () => {
  const { options, states } = harness([{ rowId: 1, type: 'movie', id: 1 }]);
  const controller = new AbortController();
  options.signal = controller.signal;
  options.source.fetchOne = async () => {
    controller.abort();
    return doc('movie', '1');
  };
  await assert.rejects(reconcileLibrary(options), { name: 'AbortError' });
  assert.equal(states.size, 0);
});
