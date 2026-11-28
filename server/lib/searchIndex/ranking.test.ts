import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  normalizeTitle,
  prepareTitleSimilarity,
  TitleSimilarityCache,
} from './ranking';

describe('title similarity cache', () => {
  it('keeps one-word and exact-word ranking scores', () => {
    for (const [query, title, expected] of [
      ['matrix', 'matrik', 0.888888888888889],
      ['matrix', 'movie matrix', 0.94],
      ['matrix', 'matricide', 0.7962962962962963],
      ['kiyomi', 'kiyomiwa', 0.9166666666666666],
      ['кино', 'кинa', 0.8333333333333334],
      ['élan', 'élans', 0.9333333333333332],
    ] as const) {
      assert.equal(prepareTitleSimilarity(query)(title), expected);
      assert.equal(
        prepareTitleSimilarity(query, new TitleSimilarityCache())(title),
        expected
      );
    }
  });

  it('preserves scores across queries, scripts and evictions', () => {
    const cache = new TitleSimilarityCache(3);
    const queries = [
      'leon',
      'bathha',
      'மாவீரன்',
      '기생총',
      '無間到',
      'the matrix',
    ];
    const titles = [
      'Léon',
      'Baththa',
      'மாவீரன்',
      '기생충',
      '無間道',
      'The Matrix Reloaded',
      `${'long '.repeat(60)}title`,
    ].map(normalizeTitle);

    for (const query of queries.map(normalizeTitle)) {
      const uncached = prepareTitleSimilarity(query);
      const cached = prepareTitleSimilarity(query, cache);
      for (const title of titles) {
        const expected = uncached(title);
        assert.equal(cached(title), expected, `${query}: ${title}`);
        assert.equal(cached(title), expected, `${query}: ${title} (repeat)`);
      }
    }
    const entries = (cache as unknown as { entries: Map<string, unknown> })
      .entries;
    assert.equal(entries.size, 3);
    assert.equal(entries.has(titles[titles.length - 1]), false);
    assert.equal(prepareTitleSimilarity('leon', cache)('léon'), 1);
    assert.equal(prepareTitleSimilarity('bathha', cache)('batha'), 0.98);
  });
});
