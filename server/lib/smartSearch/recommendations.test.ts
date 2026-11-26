import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  rankRecommendationPools,
  selectRecommendationSeeds,
} from './recommendations';
import type { SmartDocument } from './types';
import { quantize } from './vectors';

const document = (
  sourceId: string,
  fields: Partial<SmartDocument> = {}
): SmartDocument => ({
  source: 'tmdb',
  sourceId,
  mediaType: 'movie',
  title: sourceId,
  overview: 'A rookie detective investigates a string of disappearances.',
  originalLanguage: 'ko',
  year: 2020,
  genreIds: [80, 9648],
  voteAverage: 7.5,
  voteCount: 100,
  popularity: 10,
  card: { posterPath: '/cover.jpg' },
  ...fields,
});

it('samples distinct recent interests when several similar titles arrived together', () => {
  const vector = quantize([1, 0, 0]);
  const sources = ['first', 'sequel', 'spinoff', 'series'].map((id, index) => {
    const type = index < 3 ? ('movie' as const) : ('tv' as const);
    return {
      type,
      id,
      indexed: {
        document: document(id, { mediaType: type }),
        vector: index < 3 ? vector : quantize([0, 1, 0]),
      },
    };
  });
  assert.deepEqual(
    selectRecommendationSeeds(sources, 2).map(({ id }) => id),
    ['first', 'series']
  );
});

it('uses a second interest and demotes near-identical plots without forcing weak picks', () => {
  const vector = quantize([1, 0, 0]);
  const first = { document: document('first'), score: 0.85 };
  const sequel = { document: document('sequel'), score: 0.84 };
  const different = { document: document('different'), score: 0.78 };
  const weak = { document: document('weak'), score: 0.4 };
  const ranked = rankRecommendationPools(
    [
      {
        seed: { document: document('first interest'), vector },
        recency: 1,
        local: [first, sequel],
        remote: [],
      },
      {
        seed: { document: document('second interest'), vector },
        recency: 0.9,
        local: [different, weak, { ...first, score: 0.7 }],
        remote: [],
      },
    ],
    new Map([
      ['movie:first', vector],
      ['movie:sequel', vector],
      ['movie:different', quantize([0, 1, 0])],
    ])
  );
  assert.deepEqual(
    ranked.map(({ document, seedTitle }) => [document.sourceId, seedTitle]),
    [
      ['first', 'first interest'],
      ['different', 'second interest'],
      ['sequel', 'first interest'],
      ['weak', 'second interest'],
    ]
  );
});

it('compares good neighbors across seeds with different cosine baselines', () => {
  const pool = (name: string, nearest: number, neighborhood: number) => ({
    recency: 1,
    local: [
      { document: document(name), score: nearest },
      ...Array.from({ length: 19 }, (_, index) => ({
        document: document(`${name}-${index}`),
        score: neighborhood,
      })),
    ],
    remote: [],
  });
  const ranked = rankRecommendationPools(
    [pool('generic-neighbors', 0.77, 0.73), pool('distinct-match', 0.73, 0.6)],
    new Map(),
    2
  );
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['distinct-match', 'generic-neighbors']
  );
});

it('checks upstream candidates against indexed plots and keeps strong sparse matches', () => {
  const ranked = rankRecommendationPools(
    [
      {
        seed: { document: document('seed'), vector: quantize([1, 0, 0]) },
        recency: 1,
        local: [
          {
            document: document('small', {
              originalLanguage: 'ja',
              voteCount: 0,
              voteAverage: 0,
            }),
            score: 0.91,
          },
          { document: document('both'), score: 0.75 },
        ],
        remote: [
          document('unrelated', { voteCount: 10_000, voteAverage: 9 }),
          document('both'),
        ],
      },
    ],
    new Map([['movie:unrelated', quantize([0, 1, 0])]])
  );
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['small', 'both', 'unrelated']
  );
  assert.deepEqual(ranked[1].methods, ['semantic', 'tmdb-recommendation']);
});
