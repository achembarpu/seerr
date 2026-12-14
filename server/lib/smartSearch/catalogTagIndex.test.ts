import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { serialize } from 'node:v8';
import { CatalogTagIndex } from './catalogTagIndex';
import { embeddingModel } from './embeddingModel';
import { SmartStore } from './store';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const film = (
  sourceId: string,
  overrides: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId,
  mediaType: 'movie',
  title: `Film ${sourceId}`,
  overview: 'A young person goes on an adventure.',
  originalLanguage: 'en',
  year: 2020,
  genreIds: [16],
  voteCount: 150,
  voteAverage: 7.5,
  popularity: 2,
  card: { id: Number(sourceId) },
  ...overrides,
});

it('restores a legacy tag snapshot without re-encoding its tags', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const { signal } = new AbortController();
  const vector = quantize([1, 0]);
  const document = film('1', { keywords: ['rainy'] });
  await store.upsert(document, vector);
  const current = new CatalogTagIndex();
  await current.refresh(store, async () => [[1, 0]], signal);
  const expected = await current.search(store, { vector }, {});
  assert.equal(expected.length, 1);
  const id = expected[0].document.sourceId;
  assert.equal(id, '1');
  const [stored] = (await store.catalogTagRows(signal)).rows;
  const {
    keywords: _keywords,
    synopsis: _synopsis,
    genres: _genres,
    ...metadata
  } = stored;
  const legacy = {
    labels: new Map([
      [
        'rainy',
        {
          id: 0,
          vector: {
            values: Int8Array.from(vector),
            squaredNorm: vector[0] ** 2,
          },
          frequency: 1,
          seedWeight: 1,
        },
      ],
    ]),
    documents: [
      {
        ...metadata,
        genreIds: [16],
        tagIds: Uint16Array.of(0),
        synopsis: Int8Array.from(vector),
        synopsisInverseNorm: 1 / vector[0],
        quality: 0,
        audience: 0,
      },
    ],
    genreAdjustments: new Map(),
  };
  await store.publishCatalogTagSnapshot(
    `tag-snapshot-1:${embeddingModel.hash}:${embeddingModel.retained}`,
    await store.catalogTagRevision(signal),
    serialize(legacy),
    signal
  );
  const restored = new CatalogTagIndex();
  assert.equal(
    await restored.refresh(
      store,
      async () => assert.fail('encoded restored tags'),
      signal
    ),
    true
  );
  const [result] = await restored.search(store, { vector }, {});
  assert.equal(result.document.sourceId, id);
  assert.equal(result.relevanceScore, expected[0].relevanceScore);
  const packedFormat = `tag-snapshot-2:${embeddingModel.hash}:${embeddingModel.retained}`;
  assert.equal(
    (await store.readCatalogTagSnapshot(packedFormat, signal))?.format,
    packedFormat
  );
});

it('does not reuse tag similarities after changing catalogs', async (t) => {
  const first = new SmartStore(':memory:');
  const second = new SmartStore(':memory:');
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
  });
  const vector = quantize([1, 0]);
  const quiet = film('1', { keywords: ['quiet'] });
  const loud = film('1', { keywords: ['loud'] });
  await Promise.all([first.initialize(), second.initialize()]);
  await Promise.all([first.upsert(quiet, vector), second.upsert(loud, vector)]);
  const index = new CatalogTagIndex();
  const { signal } = new AbortController();
  const embed = async (labels: string[]) =>
    labels.map((label) => (label === 'quiet' ? [1, 0] : [0, 1]));
  assert.equal(await index.refresh(first, embed, signal), true);
  assert.equal(index.scoring(vector)?.(quiet).strength, 1);
  assert.equal(index.scoring(Buffer.from(vector))?.(quiet).strength, 1);
  assert.equal(await index.refresh(second, embed, signal), true);
  assert.equal(index.scoring(vector)?.(loud).strength, 0);
});

it('uses actual sidecar tags for both a query and a seed, independently of plot', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['whimsical'] });
  const target = film('2', { keywords: ['outdated'] });
  const distant = film('3', { keywords: ['gory'] });
  const series = film('4', { mediaType: 'tv', keywords: ['gentle'] });
  const synopsis = quantize([0, 0, 1]);
  await store.upsertBatch(
    [seed, target, distant, series].map((document) => ({
      document,
      vector: synopsis,
    }))
  );
  const before = await store.catalogTagRevision();
  await store.setKeywords('tmdb', 'movie', '2', ['gentle']);
  const updated = await store.catalogTagRevision();
  assert.notEqual(updated, before);
  await store.setKeywords('tmdb', 'movie', '2', ['gentle']);
  assert.equal(await store.catalogTagRevision(), updated);
  const embeddings = new Map([
    ['whimsical', [1, 0.1, 0]],
    ['gentle', [1, 0, 0]],
    ['gory', [0, 1, 0]],
  ]);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  let requests = 0;
  const embed = async (labels: string[]) => {
    requests++;
    return labels.map((label) => {
      const vector = embeddings.get(label);
      assert.ok(vector, `Unexpected label ${label}`);
      return vector;
    });
  };
  assert.equal(index.ready, false);
  const initial = index.refresh(store, embed, signal);
  assert.equal(index.refresh(store, embed, signal), initial);
  assert.equal(await initial, true);
  assert.equal(index.ready, true);
  assert.equal(requests, 1);
  assert.equal(await index.refresh(store, embed, signal), false);

  const query = quantize([1, 0, 0]);
  const matches = await index.search(
    store,
    { vector: query },
    {
      mediaType: 'movie',
      language: 'en',
      genre: 16,
      yearFrom: 2019,
      minRating: 7,
      minVotes: 100,
    }
  );
  assert.equal(matches[0].document.sourceId, '2');
  assert.equal(matches[0].relevanceScore, 1);
  assert.deepEqual(matches[0].document.keywords, ['gentle']);
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['2', '1']
  );
  const related = await index.search(store, { seed }, { mediaType: 'movie' });
  assert.equal(related[0].document.sourceId, '2');
  assert.ok(related.every(({ document }) => document.sourceId !== '1'));

  const warm = new CatalogTagIndex();
  assert.equal(await warm.refresh(store, embed, signal), true);
  assert.equal(requests, 1);

  await store.upsert({ ...target, voteAverage: 5 }, synopsis);
  const filtered = await index.search(
    store,
    { vector: query },
    { minRating: 7 }
  );
  assert.ok(filtered.every(({ document }) => document.sourceId !== '2'));
});

it('keeps new labels from a canceled build invisible until refresh resumes', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  await store.upsert(film('1', { keywords: ['curling'] }), quantize([1, 0]));
  const index = new CatalogTagIndex();
  const canceled = new AbortController();
  const pending = index.refresh(
    store,
    async () => {
      canceled.abort();
      return [[1, 0]];
    },
    canceled.signal
  );
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(index.ready, false);
  const signal = new AbortController().signal;
  assert.deepEqual(await store.catalogTagEmbeddings(signal), new Map());
  assert.equal(await index.refresh(store, async () => [[1, 0]], signal), true);
  assert.equal(index.ready, true);
});

it('restores the same query and seed ranking after reopening the catalog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'seerr-tag-snapshot-'));
  const filename = join(directory, 'catalog.sqlite3');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const seed = film('1', { keywords: ['rainy'] });
  const candidate = film('2', { keywords: ['gentle', 'animation'] });
  const vector = quantize([1, 0, 0]);
  const store = new SmartStore(filename);
  let original;
  try {
    await store.initialize();
    await store.upsertBatch(
      [seed, candidate].map((document) => ({ document, vector }))
    );
    const index = new CatalogTagIndex();
    const embed = async (labels: string[]) =>
      labels.map((label) => (label === 'animation' ? [0, 1, 0] : [1, 0, 0]));
    assert.equal(await index.refresh(store, embed, signal), true);
    original = await index.searchMany(
      store,
      [{ vector, genreHint: 16 }, { seed }],
      { genre: 16 },
      64,
      signal
    );
    assert.ok(original.every((matches) => matches.length > 0));
  } finally {
    await store.close();
  }
  const restarted = new SmartStore(filename);
  try {
    await restarted.initialize();
    const index = new CatalogTagIndex();
    assert.equal(await index.restore(restarted, signal), true);
    assert.deepEqual(
      await index.searchMany(
        restarted,
        [{ vector, genreHint: 16 }, { seed }],
        { genre: 16 },
        64,
        signal
      ),
      original
    );
    assert.equal(
      await index.refresh(
        restarted,
        async () => assert.fail('restored tags should not be re-encoded'),
        signal
      ),
      false
    );
    const revision = await restarted.catalogTagRevision(signal);
    await restarted.upsert(
      { ...candidate, card: { ...candidate.card, posterPath: '/poster.jpg' } },
      vector
    );
    assert.equal(await restarted.catalogTagRevision(signal), revision);
    await restarted.upsert(
      { ...candidate, overview: 'A new overview for the indexed film.' },
      quantize([0, 0, 1])
    );
    const changed = await restarted.catalogTagRevision(signal);
    assert.notEqual(changed, revision);
    await restarted.remove(
      candidate.source,
      candidate.mediaType,
      candidate.sourceId
    );
    assert.notEqual(await restarted.catalogTagRevision(signal), changed);
  } finally {
    await restarted.close();
  }
});

it('keeps the previous complete snapshot when another SQLite connection changes the source during refresh', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'seerr-tag-generation-'));
  const filename = join(directory, 'catalog.sqlite3');
  const store = new SmartStore(filename);
  await store.initialize();
  const writer = new SmartStore(filename);
  t.after(async () => {
    await Promise.all([store.close(), writer.close()]);
    await rm(directory, { recursive: true, force: true });
  });
  await writer.initialize();
  const signal = new AbortController().signal;
  const filmWith = (keyword: string) => film('1', { keywords: [keyword] });
  const vector = quantize([1, 0, 0]);
  const embed = async (labels: string[]) => labels.map(() => [1, 0, 0]);
  await store.upsert(filmWith('rainy'), vector);
  const first = new CatalogTagIndex();
  assert.equal(await first.refresh(store, embed, signal), true);
  const revision = await store.catalogTagRevision(signal);
  await writer.setKeywords('tmdb', 'movie', '1', ['gentle']);
  assert.notEqual(await store.catalogTagRevision(signal), revision);

  const canceled = new AbortController();
  const refreshing = new CatalogTagIndex();
  assert.equal(await refreshing.restore(store, signal), true);
  await assert.rejects(
    refreshing.refresh(
      store,
      async () => {
        canceled.abort();
        return [[1, 0, 0]];
      },
      canceled.signal
    ),
    { name: 'AbortError' }
  );
  assert.equal(
    await refreshing.refresh(
      store,
      async () => {
        await writer.setKeywords('tmdb', 'movie', '1', ['boisterous']);
        return [[1, 0, 0]];
      },
      signal
    ),
    false
  );
  const restarted = new CatalogTagIndex();
  assert.equal(await restarted.restore(writer, signal), true);
  const oldScores = restarted.scoring(vector)!;
  assert.equal(oldScores(filmWith('rainy')).strength, 1);
  assert.equal(oldScores(filmWith('gentle')).strength, 0);
  assert.equal(oldScores(filmWith('boisterous')).strength, 0);
  assert.equal(await restarted.refresh(writer, embed, signal), true);
  assert.equal(restarted.scoring(vector)?.(filmWith('boisterous')).strength, 1);
});

it('preserves one strong catalog tag through unrelated tags in search and similar titles', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['meditative'] });
  const tagged = film('2', {
    keywords: ['mountains', 'cooking', 'competition', 'meditative', 'quiet'],
  });
  const unrelated = film('3', { keywords: ['mountains'] });
  await store.upsertBatch(
    [seed, tagged, unrelated].map((document) => ({
      document,
      vector: quantize([0, 0, 1]),
    }))
  );
  const vectors = new Map([
    ['meditative', [1, 0, 0]],
    ['quiet', [1, 0, 0]],
    ['mountains', [0, 1, 0]],
    ['cooking', [0, 1, 0]],
    ['competition', [0, 1, 0]],
  ]);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) => tags.map((tag) => vectors.get(tag)!),
    signal
  );
  const query = quantize([1, 0, 0]);
  const score = index.scoring(query);
  assert.deepEqual(score?.(tagged), {
    strength: 1,
    topics: ['meditative', 'quiet'],
  });
  assert.deepEqual(score?.(unrelated), { strength: 0, topics: [] });
  const search = await index.search(store, { vector: query }, {}, 5, signal);
  assert.deepEqual(
    search.map(({ document }) => document.sourceId),
    ['1', '2']
  );
  const similar = await index.search(store, { seed }, {}, 5, signal);
  assert.equal(similar[0]?.document.sourceId, '2');
});

it('discounts labels that repeat the requested genre and keeps distinct themes', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const genreLabel = 'animated cartoon';
  const topicalLabel = 'restful';
  const documents = [
    ...Array.from({ length: 28 }, (_, i) =>
      film(String(i + 1), { keywords: [genreLabel] })
    ),
    film('29', { keywords: [topicalLabel] }),
    film('30', { keywords: [topicalLabel], genreIds: [18] }),
  ];
  await store.upsertBatch(
    documents.map((document) => ({ document, vector: quantize([0, 0, 1]) }))
  );
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) =>
      tags.map((tag) => (tag === genreLabel ? [1, 0, 0] : [1, 0.3, 0])),
    signal
  );
  const vector = quantize([1, 0, 0]);
  const unadjusted = index.scoring(vector)!;
  const genreAdjusted = index.scoring(vector, 16)!;
  assert.ok(
    unadjusted(documents[0]).strength > unadjusted(documents[28]).strength
  );
  assert.ok(
    genreAdjusted(documents[0]).strength < genreAdjusted(documents[28]).strength
  );
  const matches = await index.search(
    store,
    { vector, genreHint: 16 },
    { genre: 16 }
  );
  assert.equal(matches[0].document.sourceId, '29');
});

it('builds a seed vector from indexed sidecar tags even if the caller has older keywords', async (t) => {
  const store = new SmartStore(':memory:');
  t.after(() => store.close());
  await store.initialize();
  const seed = film('1', { keywords: ['violent'] });
  const close = film('2', { keywords: ['quiet'] });
  const different = film('3', { keywords: ['violent'] });
  await store.upsertBatch(
    [seed, close, different].map((document) => ({
      document,
      vector: quantize([0, 0, 1]),
    }))
  );
  await store.setKeywords('tmdb', 'movie', '1', ['quiet']);
  const index = new CatalogTagIndex();
  const signal = new AbortController().signal;
  await index.refresh(
    store,
    async (tags) =>
      tags.map((tag) => (tag === 'quiet' ? [1, 0, 0] : [0, 1, 0])),
    signal
  );
  const matches = await index.search(store, { seed }, { genre: 16 });
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['2']
  );
});
