import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  catalogRelevance,
  createRecommendationRanker,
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

it('leaves a shelf short when candidates lack viewing fit or supporting evidence', () => {
  const seed = document('seed', { runtime: 95 });
  const sparseStrong = document('little-known', {
    voteAverage: 0,
    voteCount: 0,
    runtime: 90,
  });
  const sparseWeak = document('unsubstantiated', {
    voteAverage: 0,
    voteCount: 0,
  });
  const poor = document('poor reception', {
    voteAverage: 4,
    voteCount: 600,
    runtime: 98,
  });
  const shortlist = rankRecommendationPools(
    [
      {
        seed: { document: seed, vector: quantize([1, 0]) },
        recency: 1,
        local: [
          { document: sparseStrong, score: 0.85 },
          { document: document('good feature', { runtime: 110 }), score: 0.71 },
          { document: poor, score: 0.51 },
          { document: sparseWeak, score: 0.47 },
        ],
        remote: [],
      },
    ],
    new Map(),
    12,
    [],
    'similar'
  );
  assert.deepEqual(
    shortlist.map(({ document }) => document.sourceId),
    ['little-known', 'good feature']
  );
});

it('prefers a corroborated, well-rated seed fit to an isolated tag-vector hit', () => {
  const seed = document('seed', { genreIds: [12, 16, 10751, 14] });
  const compatible = document('compatible', {
    genreIds: [12, 16, 10751, 878],
    voteAverage: 8.2,
    voteCount: 1500,
  });
  const tagHit = document('tag-hit', {
    genreIds: [16, 10751, 35],
    voteAverage: 7.0,
    voteCount: 160,
  });
  const shortlist = rankRecommendationPools(
    [
      {
        seed: { document: seed, vector: quantize([1, 0]) },
        recency: 1,
        local: [{ document: compatible, score: 0.69 }],
        tagNeighbors: [{ document: tagHit, score: 0.78 }],
        remote: [],
      },
    ],
    new Map([['movie:tag-hit', quantize([0.6, 0.8])]]),
    12,
    [],
    'similar'
  );
  assert.deepEqual(
    shortlist.map(({ document }) => document.sourceId),
    ['compatible', 'tag-hit']
  );
});

it('prefers the anchor’s viewing format when story matches are close', () => {
  const rank = (runtime: number) =>
    rankRecommendationPools(
      [
        {
          seed: {
            document: document('seed', { runtime }),
            vector: quantize([1, 0]),
          },
          recency: 1,
          local: [
            { document: document('short', { runtime: 12 }), score: 0.75 },
            { document: document('feature', { runtime: 95 }), score: 0.73 },
          ],
          remote: [],
        },
      ],
      new Map(),
      1,
      [],
      'similar'
    )[0].document.sourceId;
  assert.equal(rank(100), 'feature');
  assert.equal(rank(12), 'short');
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

it('uses related catalog tags for a compatible story even without a literal tag match', () => {
  const vector = quantize([1, 0, 0]);
  const seed = document('seed', {
    genreIds: [16, 10751],
    keywords: ['whimsical'],
  });
  const plot = document('plot', { genreIds: [16, 10751] });
  const gentle = document('gentle', {
    genreIds: [16, 10751],
    keywords: ['gentle'],
  });
  const filming = document('filming', {
    genreIds: [99],
    keywords: ['whimsical'],
  });
  const ranked = rankRecommendationPools(
    [
      {
        seed: { document: seed, vector },
        recency: 1,
        local: [{ document: plot, score: 0.62 }],
        remote: [],
        tagNeighbors: [
          { document: gentle, score: 0.91, relevanceScore: 0.85 },
          { document: filming, score: 1, relevanceScore: 0.95 },
        ],
      },
    ],
    new Map([
      ['movie:gentle', quantize([0.55, 0.835, 0])],
      ['movie:filming', quantize([0.55, 0.835, 0])],
    ]),
    10,
    [],
    'similar'
  );
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['gentle', 'plot']
  );
  assert.ok(ranked[0].methods?.includes('tmdb-keyword'));
  assert.equal(ranked[0].topics, undefined);
});

it('does not count the same exact and semantic tag evidence twice', () => {
  const vector = quantize([1, 0, 0]);
  const seed = document('seed', { keywords: ['small town conspiracy'] });
  const candidate = document('candidate', {
    keywords: ['small town conspiracy'],
  });
  const pool = {
    seed: { document: seed, vector },
    recency: 1,
    local: [{ document: candidate, score: 0.62 }],
    remote: [],
    keywords: [
      { document: candidate, score: 0.8, topics: ['small town conspiracy'] },
    ],
  };
  const baseline = rankRecommendationPools(
    [pool],
    new Map(),
    10,
    [],
    'similar'
  );
  const augmented = rankRecommendationPools(
    [{ ...pool, tagNeighbors: [{ document: candidate, score: 0.85 }] }],
    new Map(),
    10,
    [],
    'similar'
  );
  assert.deepEqual(augmented, baseline);
});

it('recovers a compatible story beyond the synopsis shortlist', () => {
  const seed = document('seed');
  const close = document('close', { voteCount: 85 });
  const overlooked = document('overlooked', { voteCount: 800 });
  const unrelated = document('unrelated', { voteCount: 6000 });
  const pool = {
    seed: { document: seed, vector: quantize([1, 0]) },
    recency: 1,
    local: [{ document: close, score: 0.62 }],
    remote: [],
    audienceNeighbors: [
      { document: overlooked, score: 0.5 },
      { document: unrelated, score: 0.22 },
    ],
  };
  const ranked = rankRecommendationPools([pool], new Map(), 12, [], 'similar');
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['overlooked', 'close']
  );
});

it('admits a related feature with public audience evidence and checks story and format', () => {
  const seed = document('seed', { runtime: 105 });
  const connected = document('connected', { runtime: 94 });
  const unrelated = document('unrelated', { runtime: 107 });
  const short = document('companion', { runtime: 7 });
  const pool = {
    seed: { document: seed, vector: quantize([1, 0]) },
    recency: 1,
    local: [],
    remote: [],
    audienceAffinity: [
      { document: connected, score: 0.72 },
      { document: unrelated, score: 0.98 },
      { document: short, score: 0.92 },
    ],
  };
  const vectors = new Map([
    ['movie:connected', quantize([0.38, 0.925])],
    ['movie:unrelated', quantize([0.14, 0.99])],
    ['movie:companion', quantize([0.94, 0.34])],
  ]);
  const ranked = rankRecommendationPools([pool], vectors, 12, [], 'similar');
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['connected']
  );
});

it('uses audience affinity from a viewer’s TV history without using it for discovery-only seeds', () => {
  const seed = document('seed', { mediaType: 'tv' });
  const related = document('related', { mediaType: 'tv' });
  const pool = {
    seed: { document: seed, vector: quantize([1, 0]) },
    recency: 1,
    local: [],
    remote: [],
    audienceAffinity: [{ document: related, score: 0.9 }],
  };
  const vectors = new Map([['tv:related', quantize([0.38, 0.925])]]);
  const rank = (basis: 'history' | 'requests', discoveryOnly = false) =>
    rankRecommendationPools(
      [{ ...pool, basis, discoveryOnly }],
      vectors,
      12,
      [],
      'discover'
    );
  assert.deepEqual(
    rank('history').map(({ document }) => document.sourceId),
    ['related']
  );
  assert.deepEqual(rank('history', true), []);
  assert.deepEqual(rank('requests'), []);
});

it('calibrates 19 and 20 similar neighbors consistently', () => {
  const vector = quantize([1, 0]);
  const pool = (
    name: string,
    best: number,
    neighbor: number,
    count: number
  ) => ({
    seed: { document: document(`${name} seed`), vector },
    recency: 1,
    remote: [],
    local: [
      { document: document(`${name} best`), score: best },
      ...Array.from({ length: count - 1 }, (_, index) => ({
        document: document(`${name} filler ${index}`),
        score: neighbor,
      })),
    ],
  });
  const ranked = (count: number) =>
    rankRecommendationPools(
      [pool('A', 0.74, 0.66, count), pool('B', 0.61, 0.52, 24)],
      new Map(),
      50
    );
  const small = ranked(19);
  const large = ranked(20);
  assert.equal(small[0].document.sourceId, 'A best');
  assert.equal(large[0].document.sourceId, 'A best');
  const score = (matches: typeof small) =>
    matches.find(({ document }) => document.sourceId === 'A best')!
      .relevanceScore!;
  assert.ok(Math.abs(score(small) - score(large)) < 0.01);
});

it('shrinks neighborhood calibration smoothly when very few matches exist', () => {
  const seed = {
    document: document('seed'),
    vector: quantize([1, 0]),
  };
  const score = (count: number) => {
    const matches = rankRecommendationPools(
      [
        {
          seed,
          recency: 1,
          remote: [],
          local: Array.from({ length: count }, (_, index) => ({
            document: document(`candidate ${index}`),
            score: 0.9,
          })),
        },
      ],
      new Map(),
      count,
      [],
      'similar'
    );
    return matches.find(({ document }) => document.sourceId === 'candidate 0')!
      .relevanceScore!;
  };
  const one = score(1);
  const two = score(2);
  const twenty = score(20);
  assert.ok(one > two && one - two < 0.01);
  assert.ok(one - twenty > 0.1 && one - twenty < 0.12);
});

it('keeps the 20th-neighbor calibration when a full sample is available', () => {
  const seed = { document: document('seed'), vector: quantize([1, 0]) };
  const score = (tail: number) => {
    const values = [0.9, ...Array(18).fill(0.7), 0.6, ...Array(4).fill(tail)];
    const matches = rankRecommendationPools(
      [
        {
          seed,
          recency: 1,
          remote: [],
          local: values.map((value, index) => ({
            document: document(`candidate ${index}`),
            score: value,
          })),
        },
      ],
      new Map(),
      1,
      [],
      'similar'
    );
    return matches[0].relevanceScore!;
  };
  assert.equal(score(0.5), score(0.2));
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
    ['small', 'both']
  );
  assert.deepEqual(ranked[1].methods, ['semantic', 'tmdb-recommendation']);
});

it('recovers a related but midrange plot and prefers evidence from compatible genres', () => {
  const vector = quantize([1, 0, 0]);
  const good = document('investigators');
  const weak = document('haunted', { genreIds: [27] });
  const ranked = rankRecommendationPools(
    [
      {
        seed: { document: document('source'), vector },
        recency: 1,
        basis: 'feedback',
        local: [{ document: document('ordinary match'), score: 0.55 }],
        remote: [],
        lexical: [
          { document: good, score: 0.9 },
          { document: weak, score: 0.95 },
        ],
        catalog: [{ document: good, strength: 0.68, direct: true }],
      },
    ],
    new Map([
      ['movie:investigators', quantize([0.5, 0.86, 0])],
      ['movie:haunted', quantize([0.4, 0.916, 0])],
    ])
  );
  assert.equal(ranked[0].document.sourceId, 'investigators');
  assert.equal(ranked[0].seedBasis, 'feedback');
  assert.deepEqual(ranked[0].methods, [
    'semantic',
    'lexical',
    'tmdb-recommendation',
  ]);
});

it('negative feedback demotes near duplicates without penalizing other strong plots', () => {
  const near = quantize([1, 0, 0]);
  const far = quantize([0.4, 0.85, 0]);
  const pools = [
    {
      recency: 1,
      remote: [],
      local: [
        { document: document('near'), score: 0.82 },
        { document: document('far'), score: 0.8 },
      ],
    },
  ];
  const vectors = new Map([
    ['movie:near', near],
    ['movie:far', far],
  ]);
  assert.equal(
    rankRecommendationPools(pools, vectors, 1)[0].document.sourceId,
    'near'
  );
  assert.equal(
    rankRecommendationPools(pools, vectors, 1, [near])[0].document.sourceId,
    'far'
  );
});

it('prioritizes an explicit positive and blends it with other evidence across the row', () => {
  const matches = (prefix: string, score: number) =>
    Array.from({ length: 8 }, (_, i) => ({
      document: document(`${prefix}-${i}`),
      score,
    }));
  const ranked = rankRecommendationPools(
    [
      {
        basis: 'feedback',
        recency: 1,
        local: matches('liked', 0.6),
        remote: [],
      },
      {
        basis: 'history',
        recency: 1,
        local: matches('watched', 0.63),
        remote: [],
      },
    ],
    new Map(),
    4
  );
  assert.equal(ranked[0].seedBasis, 'feedback');
  assert.ok(ranked.some((match) => match.seedBasis === 'history'));
});

it('does not let repeated seeds or derivative specials crowd out either interest', () => {
  const first = quantize([1, 0, 0]);
  const second = quantize([0, 1, 0]);
  const shared = [
    {
      document: document('special', { title: 'The Office Story Reunion' }),
      score: 0.81,
    },
    { document: document('strong'), score: 0.78 },
    { document: document('related'), score: 0.77 },
  ];
  const ranked = rankRecommendationPools(
    [
      {
        seed: {
          document: document('seed1', { title: 'The Office Story' }),
          vector: first,
        },
        recency: 1,
        local: shared,
        remote: [],
      },
      {
        seed: {
          document: document('seed2', { title: 'The Office Story' }),
          vector: first,
        },
        recency: 1,
        local: shared,
        remote: [],
      },
      {
        seed: { document: document('seed3'), vector: second },
        recency: 1,
        local: [{ document: document('distinct'), score: 0.74 }],
        remote: [],
      },
    ],
    new Map(),
    3
  );
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['strong', 'distinct', 'related']
  );
});

it('credits specific shared themes but does not let a graph edge override an unrelated plot', () => {
  const seed = document('source', { genreIds: [18, 27] });
  const strong = document('specific', { genreIds: [18, 27] });
  const mismatch = document('mismatch', { genreIds: [99], voteCount: 2000 });
  const vector = quantize([1, 0]);
  const [match] = rankRecommendationPools(
    [
      {
        seed: { document: seed, vector },
        recency: 0,
        local: [
          {
            document: document('baseline', { genreIds: [18, 27] }),
            score: 0.6,
          },
        ],
        remote: [],
        keywords: [
          {
            document: strong,
            score: 0.82,
            topics: ['haunted house', 'family secrets'],
          },
        ],
        catalog: [{ document: mismatch, strength: 1, direct: false }],
      },
    ],
    new Map([
      ['movie:specific', quantize([0.54, 0.84])],
      ['movie:mismatch', quantize([0.4, 0.92])],
    ]),
    1,
    [],
    'similar'
  );
  assert.equal(match.document.sourceId, 'specific');
  assert.deepEqual(match.topics, ['haunted house', 'family secrets']);
});

it('preserves the personal shelf and uses both request interests and wider evidence deeper', () => {
  const ranked = rankRecommendationPools(
    [
      {
        recency: 1,
        basis: 'history',
        remote: [],
        local: Array.from({ length: 14 }, (_, index) => ({
          document: document(`watched-${index}`),
          score: 0.65 - index * 0.01,
        })),
        wider: [{ document: document('possible-hidden-gem'), score: 0.75 }],
      },
      {
        recency: 1,
        basis: 'requests',
        discoveryOnly: true,
        remote: [],
        local: [{ document: document('requested-theme'), score: 0.94 }],
      },
    ],
    new Map(),
    16
  );
  assert.deepEqual(
    ranked.slice(0, 12).map(({ document }) => document.sourceId),
    Array.from({ length: 12 }, (_, index) => `watched-${index}`)
  );
  assert.equal(ranked[12].seedBasis, 'requests');
  assert.equal(ranked[13].document.sourceId, 'possible-hidden-gem');
});

it('continues a browse ranking from the exact preview with no duplicate positions', () => {
  const docs = Array.from({ length: 36 }, (_, index) => ({
    document: document(String(index + 10), {
      title: index % 4 ? `Title ${index}` : `Franchise: ${index}`,
    }),
    score: 0.87 - index / 100,
  }));
  const vectors = new Map(
    docs.map(({ document }, index) => [
      `movie:${document.sourceId}`,
      quantize([Math.sin(index), Math.cos(index), 1]),
    ])
  );
  const pools = [{ recency: 1, remote: [], local: docs }];
  const take = createRecommendationRanker(pools, vectors);
  const preview = take(12);
  const full = take(32);
  assert.deepEqual(preview, full.slice(0, 12));
  assert.deepEqual(full, rankRecommendationPools(pools, vectors, 32));
  assert.equal(new Set(full.map(({ document }) => document.sourceId)).size, 32);
});

it('prefers a distinct established story ahead of a derivative title in More Like This', () => {
  const seed = {
    document: document('1', { title: 'A Silent Night' }),
    vector: quantize([1, 0]),
  };
  const matches = [
    {
      document: document('2', {
        title: 'A Silent Night: The Stage Show',
        voteCount: 6,
      }),
      score: 0.88,
    },
    {
      document: document('3', { title: 'A Distinct Story', voteCount: 700 }),
      score: 0.81,
    },
    ...Array.from({ length: 12 }, (_, index) => ({
      document: document(String(index + 10)),
      score: 0.55,
    })),
  ];
  const ranked = rankRecommendationPools(
    [{ seed, local: matches, recency: 0, remote: [] }],
    new Map(),
    2,
    [],
    'similar'
  );
  assert.equal(ranked[0].document.sourceId, '3');
});

it('keeps agreement from both provider lists when synopsis evidence is missing', () => {
  const remote = [
    {
      ...document('from-similar', { overview: '' }),
      providerRanks: { similar: 0 },
    },
    {
      ...document('from-recommended', { overview: '' }),
      providerRanks: { recommendation: 0 },
    },
    {
      ...document('consensus', { overview: '' }),
      providerRanks: { recommendation: 1, similar: 1 },
    },
  ];
  const [first, second] = rankRecommendationPools(
    [{ recency: 0, local: [], remote }],
    new Map(),
    3,
    [],
    'related'
  );
  assert.equal(first.document.sourceId, 'consensus');
  assert.deepEqual(first.methods, ['tmdb-recommendation', 'tmdb-similar']);
  assert.equal(second.document.sourceId, 'from-recommended');
});

it('deduplicates translated title families and leaves out weak matches', () => {
  const local = [
    {
      document: document('original', {
        title: 'Spirited Away',
        card: { originalTitle: '千と千尋の神隠し' },
      }),
      score: 0.9,
    },
    {
      document: document('duplicate', {
        title: '千と千尋の神隠し: Anniversary Cut',
      }),
      score: 0.86,
    },
    {
      document: document('alternative', { title: 'Princess Mononoke' }),
      score: 0.82,
    },
    {
      document: document('long-shot', {
        title: 'A documentary',
        originalLanguage: 'en',
        genreIds: [99],
      }),
      score: 0.3,
    },
  ];
  const ranked = rankRecommendationPools(
    [{ recency: 1, local, remote: [] }],
    new Map(),
    4,
    [],
    'similar'
  );
  assert.deepEqual(
    ranked.map(({ document }) => document.sourceId),
    ['original', 'alternative', 'duplicate']
  );
  assert.ok(ranked[2].relevanceScore! > ranked[1].relevanceScore!);
});

it('does not treat unrelated titles with the same colon prefix as duplicates', () => {
  const first = document('airbender', { title: 'Avatar: The Last Airbender' });
  const second = document('water', { title: 'Avatar: The Way of Water' });
  const weaker = document('other', { title: 'Another story' });
  const matches = rankRecommendationPools(
    [
      {
        recency: 1,
        local: [
          { document: first, score: 0.9 },
          { document: second, score: 0.86 },
          { document: weaker, score: 0.72 },
        ],
        remote: [],
      },
    ],
    new Map([
      ['movie:airbender', quantize([1, 0, 0])],
      ['movie:water', quantize([0, 1, 0])],
      ['movie:other', quantize([0, 0, 1])],
    ]),
    3,
    [],
    'similar'
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['airbender', 'water', 'other']
  );
});

it('does not infer a duplicate family from a very short shared title', () => {
  const first = document('first', { title: 'Up' });
  const second = document('second', { title: 'Up' });
  const weaker = document('other');
  const matches = rankRecommendationPools(
    [
      {
        recency: 1,
        local: [
          { document: first, score: 0.9 },
          { document: second, score: 0.86 },
          { document: weaker, score: 0.72 },
        ],
        remote: [],
      },
    ],
    new Map([
      ['movie:first', quantize([1, 0, 0])],
      ['movie:second', quantize([0, 1, 0])],
      ['movie:other', quantize([0, 0, 1])],
    ]),
    3,
    [],
    'similar'
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['first', 'second', 'other']
  );
});

it('does not demote a similar-title candidate solely for sharing a colon prefix with the seed', () => {
  const seed = {
    document: document('airbender', { title: 'Avatar: The Last Airbender' }),
    vector: quantize([1, 0]),
  };
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        local: [
          {
            document: document('water', { title: 'Avatar: The Way of Water' }),
            score: 0.8,
          },
          { document: document('other'), score: 0.7 },
        ],
        remote: [],
      },
    ],
    new Map(),
    2,
    [],
    'similar'
  );
  assert.equal(matches[0].document.sourceId, 'water');
});

it('does not penalize distinct seed titles solely for sharing a colon prefix', () => {
  const seeds = [
    {
      type: 'movie' as const,
      id: 'airbender',
      basis: 'history' as const,
      viewedAt: 100,
      indexed: {
        document: document('airbender', {
          title: 'Avatar: The Last Airbender',
        }),
        vector: quantize([1, 0, 0]),
      },
    },
    {
      type: 'movie' as const,
      id: 'water',
      basis: 'history' as const,
      viewedAt: 100,
      indexed: {
        document: document('water', { title: 'Avatar: The Way of Water' }),
        vector: quantize([0, 1, 0]),
      },
    },
    {
      type: 'movie' as const,
      id: 'other',
      basis: 'history' as const,
      indexed: { document: document('other'), vector: quantize([0, 0, 1]) },
    },
  ];
  assert.deepEqual(
    selectRecommendationSeeds(seeds, 2).map(({ id }) => id),
    ['airbender', 'water']
  );
  seeds[1].indexed.document.title = seeds[0].indexed.document.title;
  assert.deepEqual(
    selectRecommendationSeeds(seeds, 2).map(({ id }) => id),
    ['airbender', 'other']
  );
  seeds[0].indexed.document.title = 'Up';
  seeds[1].indexed.document.title = 'Up';
  assert.deepEqual(
    selectRecommendationSeeds(seeds, 2).map(({ id }) => id),
    ['airbender', 'water']
  );
});

it('recognizes exact translated aliases of the seed even when both have a colon', () => {
  const seed = {
    document: document('seed', {
      title: 'English: A Story',
      card: { originalTitle: 'Original: A Story' },
    }),
    vector: quantize([1, 0]),
  };
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        local: [
          {
            document: document('duplicate', { title: 'Original: A Story' }),
            score: 0.9,
          },
          { document: document('distinct'), score: 0.83 },
        ],
        remote: [],
      },
    ],
    new Map(),
    2,
    [],
    'similar'
  );
  assert.equal(matches[0].document.sourceId, 'distinct');
});

it('shrinks sparse ratings and gives the cold catalog a soft locale preference', () => {
  const noisy = document('noisy', { voteAverage: 10, voteCount: 1 });
  const english = document('english', {
    originalLanguage: 'en',
    voteCount: 500,
  });
  const korean = document('korean', { voteCount: 480 });
  const local = [noisy, english, korean].map((document) => ({
    document,
    score: catalogRelevance(document, 'ko'),
  }));
  const matches = rankRecommendationPools(
    [{ recency: 0, local, remote: [], basis: 'catalog' }],
    new Map(),
    3,
    [],
    'catalog'
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['korean', 'english', 'noisy']
  );
  assert.ok(
    matches.every(
      ({ methods, seedBasis }) => !methods?.length && seedBasis === 'catalog'
    )
  );
});

it('boosts a close match to a second independent taste without counting copies of a seed', () => {
  const make = (title: string, vector: Buffer, score: number) => ({
    basis: 'history' as const,
    recency: 1,
    seed: { document: document(title), vector },
    remote: [],
    local: [
      { document: document('one-interest'), score },
      { document: document('both-interests'), score: score - 0.03 },
    ],
  });
  const first = make('first', quantize([1, 0]), 0.8);
  const copy = make('copy', quantize([1, 0]), 0.8);
  const second = make('second', quantize([0, 1]), 0.79);
  second.local.shift();
  assert.equal(
    rankRecommendationPools([first, copy], new Map(), 1)[0].document.sourceId,
    'one-interest'
  );
  assert.equal(
    rankRecommendationPools([first, second], new Map(), 1)[0].document.sourceId,
    'both-interests'
  );
});

it('limits a lone weakly supported theme without suppressing multiple shared themes', () => {
  const seed = {
    document: document('seed'),
    vector: quantize([1, 0]),
  };
  const incidental = document('incidental');
  const corroborated = document('corroborated');
  const hiddenTheme = document('hidden theme');
  const closer = document('closer');
  const fillers = Array.from({ length: 19 }, (_, index) => ({
    document: document(`filler ${index}`),
    score: 0.65,
  }));
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        remote: [],
        local: [
          ...fillers,
          { document: closer, score: 0.67 },
          { document: incidental, score: 0.46 },
          { document: corroborated, score: 0.46 },
          { document: hiddenTheme, score: 0.46 },
        ],
        keywords: [
          { document: incidental, score: 0.7, topics: ['american abroad'] },
          {
            document: corroborated,
            score: 0.7,
            topics: ['family business', 'media empire'],
          },
          {
            document: hiddenTheme,
            score: 0.7,
            topics: ['workplace comedy'],
            sharedThemeCount: 2,
          },
        ],
      },
    ],
    new Map(),
    30,
    [],
    'similar'
  );
  const score = (id: string) =>
    matches.find(({ document }) => document.sourceId === id)!.relevanceScore!;
  assert.ok(score('corroborated') > score('closer'));
  assert.ok(score('hidden theme') > score('closer'));
  assert.ok(score('closer') > score('incidental'));
});

it('prefers an exact premise tag over a high-scoring synopsis overlap', () => {
  const seed = {
    document: document('detective series'),
    vector: quantize([1, 0]),
  };
  const generic = document('generic procedural', {
    genreIds: [80, 9648, 35],
    voteCount: 16,
  });
  const related = document('unconventional consultant', { voteCount: 500 });
  const pool = {
    seed,
    recency: 1,
    remote: [],
    local: [
      { document: generic, score: 0.57 },
      { document: related, score: 0.56 },
    ],
    lexical: [{ document: generic, score: 0.97 }],
    keywords: [
      { document: related, score: 0.27, topics: ['criminal consultant'] },
    ],
  };
  const withoutTag = rankRecommendationPools(
    [{ ...pool, keywords: [] }],
    new Map(),
    1,
    [],
    'similar'
  );
  assert.equal(withoutTag[0].document.sourceId, 'generic procedural');
  const matches = rankRecommendationPools([pool], new Map(), 2, [], 'similar');
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['unconventional consultant', 'generic procedural']
  );
  assert.deepEqual(matches[0].topics, ['criminal consultant']);
});

it('limits the boost for widely shared and adaptation-only compound tags', () => {
  const seed = {
    document: document('superhero series'),
    vector: quantize([1, 0]),
  };
  const topical = { document: document('specific match'), score: 0.6 };
  const adaptations = Array.from({ length: 12 }, (_, index) => ({
    document: document(`another adaptation ${index}`),
    score: 0.54,
  }));
  const general = { document: document('shared generic tag'), score: 0.6 };
  const genericTags = Array.from({ length: 14 }, (_, index) => ({
    document: document(`other broad match ${index}`),
    score: 0.51,
  }));
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        remote: [],
        local: [topical, general, ...adaptations, ...genericTags],
        keywords: [
          { ...topical, score: 0.3, topics: ['masked vigilante'] },
          { ...general, score: 0.55, topics: ['dysfunctional family'] },
          ...adaptations.map((match) => ({
            ...match,
            score: 0.7,
            topics: ['based on graphic novel'],
          })),
          ...genericTags.map((match) => ({
            ...match,
            score: 0.4,
            topics: ['dysfunctional family'],
          })),
        ],
      },
    ],
    new Map(),
    2,
    [],
    'similar'
  );
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['specific match', 'shared generic tag']
  );
});

it('keeps companion features below distinct Discover picks but browsable', () => {
  const seed = {
    document: document('workplace show', { title: 'Life in City Hall' }),
    vector: quantize([1, 0]),
  };
  const extras = [
    {
      document: document('special', { title: 'A Life in City Hall Special' }),
      score: 1,
    },
    {
      document: document('ordinary sequel', {
        title: 'Life in City Hall: Next Term',
      }),
      score: 0.93,
    },
  ];
  const alternatives = Array.from({ length: 12 }, (_, index) => ({
    document: document(`Another comedy ${index}`),
    score: 0.62 - index * 0.002,
  }));
  const take = createRecommendationRanker(
    [{ seed, recency: 1, local: [...extras, ...alternatives], remote: [] }],
    new Map()
  );
  const preview = take(12);
  assert.ok(
    preview.some(({ document }) => document.sourceId === 'ordinary sequel')
  );
  assert.ok(preview.every(({ document }) => document.sourceId !== 'special'));
  assert.ok(take(14).some(({ document }) => document.sourceId === 'special'));
  assert.deepEqual(preview, take(14).slice(0, 12));
});

it('limits combined weak context in More Like This while retaining co-interest in Recommendations', () => {
  const seed = {
    document: document('sports comedy'),
    vector: quantize([1, 0]),
  };
  const popular = document('another sport');
  const closer = document('same sport', { originalLanguage: 'fr' });
  const pool = {
    seed,
    recency: 1,
    remote: [],
    local: [
      { document: popular, score: 0.48 },
      { document: closer, score: 0.56 },
    ],
    lexical: [
      { document: popular, score: 0.61 },
      { document: closer, score: 0.55 },
    ],
    catalog: [{ document: popular, strength: 0.68, direct: true }],
  };
  assert.equal(
    rankRecommendationPools([pool], new Map(), 1, [], 'similar')[0].document
      .sourceId,
    'same sport'
  );
  assert.equal(
    rankRecommendationPools([pool], new Map(), 1, [], 'related')[0].document
      .sourceId,
    'another sport'
  );
});

it('preserves highly corroborated synopsis matches when exact tags are sparse', () => {
  const seed = {
    document: document('fantasy adventure'),
    vector: quantize([1, 0]),
  };
  const lexical = document('parallel-world quest');
  const dense = document('general fantasy');
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        remote: [],
        local: [
          { document: lexical, score: 0.5 },
          { document: dense, score: 0.64 },
        ],
        lexical: [{ document: lexical, score: 0.91 }],
      },
    ],
    new Map(),
    1,
    [],
    'similar'
  );
  assert.equal(matches[0].document.sourceId, 'parallel-world quest');
});

it('recovers a sparse title whose synopsis expresses the seed’s distinctive compound theme', () => {
  const seed = {
    document: document('dynasty', {
      keywords: ['media empire', 'based on a comic'],
    }),
    vector: quantize([1, 0]),
  };
  const themed = document('media dynasty', {
    overview:
      'A family owns several media outlets. A succession dispute threatens its empire.',
  });
  const incidental = document('other dynasty', {
    overview:
      'A family nearly loses its empire and its inheritance after a succession dispute.',
  });
  const matches = rankRecommendationPools(
    [
      {
        seed,
        recency: 1,
        remote: [],
        local: [
          { document: themed, score: 0.51 },
          { document: incidental, score: 0.55 },
        ],
        lexical: [
          { document: themed, score: 0.93 },
          { document: incidental, score: 0.93 },
        ],
      },
    ],
    new Map(),
    2,
    [],
    'similar'
  );
  assert.equal(matches[0].document.sourceId, 'media dynasty');
  assert.equal(matches[0].topics, undefined);
});

it('does not treat distant incidental words as a shared compound premise', () => {
  const seed = {
    document: document('dynasty', { keywords: ['media empire'] }),
    vector: quantize([1, 0]),
  };
  const close = document('related business', {
    overview: 'A family owns media outlets and fights to control its empire.',
  });
  const distant = document('unrelated mentions', {
    overview: `A media reporter follows a family. ${'A separate story unfolds. '.repeat(12)} The ancient empire falls.`,
  });
  const pool = {
    seed,
    recency: 1,
    remote: [],
    local: [
      { document: close, score: 0.51 },
      { document: distant, score: 0.55 },
    ],
    lexical: [
      { document: close, score: 0.93 },
      { document: distant, score: 0.93 },
    ],
  };
  const matches = rankRecommendationPools([pool], new Map(), 2, [], 'similar');
  assert.equal(matches[0].document.sourceId, 'related business');
  assert.ok(
    matches.some(({ document }) => document.sourceId === 'unrelated mentions')
  );
});

it('prefers same-format near ties while allowing stronger cross-format stories', () => {
  const seed = {
    document: document('series seed', { mediaType: 'tv' }),
    vector: quantize([1, 0]),
  };
  const series = document('series', { mediaType: 'tv' });
  const movie = document('movie');
  const ranked = (movieScore: number) =>
    rankRecommendationPools(
      [
        {
          seed,
          recency: 1,
          remote: [],
          local: [
            { document: series, score: 0.6 },
            { document: movie, score: movieScore },
          ],
        },
      ],
      new Map(),
      2,
      [],
      'similar'
    );
  assert.equal(ranked(0.605)[0].document.sourceId, 'series');
  assert.equal(ranked(0.65)[0].document.sourceId, 'movie');
});

it('uses tone to separate weak neighbors without suppressing corroborated drama', () => {
  const seed = {
    document: document('seed', {
      genreIds: [18, 35],
      keywords: ['media empire'],
    }),
    vector: quantize([1, 0]),
  };
  const filler = Array.from({ length: 19 }, (_, i) => ({
    document: document(`filler-${i}`, { genreIds: [18, 35] }),
    score: 0.65,
  }));
  const candidates = [
    { document: document('same tone', { genreIds: [18, 35] }), score: 0.56 },
    { document: document('different tone', { genreIds: [18] }), score: 0.61 },
    { document: document('close drama', { genreIds: [18] }), score: 0.64 },
    {
      document: document('corroborated drama', {
        genreIds: [18],
        overview: 'The family struggles to control its media empire.',
      }),
      score: 0.6,
    },
  ];
  const pool = {
    seed,
    recency: 1,
    remote: [],
    local: [...filler, ...candidates],
    lexical: [{ document: candidates[3].document, score: 0.95 }],
  };
  const ranked = rankRecommendationPools([pool], new Map(), 23, [], 'similar');
  const pos = (id: string) =>
    ranked.findIndex(({ document }) => document.sourceId === id);
  assert.ok(pos('same tone') < pos('different tone'));
  assert.ok(pos('close drama') < pos('same tone'));
  assert.ok(pos('corroborated drama') < pos('different tone'));
});

it('uses convincing reverse catalog links for an unindexed seed', () => {
  const links = [
    {
      document: document('strong'),
      strength: 0.52,
      direct: false,
      reverse: true,
    },
    { document: document('weak'), strength: 0.2, direct: false, reverse: true },
    {
      document: document('indirect'),
      strength: 0.9,
      direct: false,
      reverse: false,
    },
  ];
  const pool = {
    basis: 'history' as const,
    recency: 1,
    local: [],
    remote: [],
    catalog: links,
  };
  const matches = rankRecommendationPools([pool], new Map(), 12);
  assert.deepEqual(
    matches.map(({ document }) => document.sourceId),
    ['strong']
  );
  assert.deepEqual(matches[0].methods, ['tmdb-recommendation']);

  // When the seed is indexed, reverse links still need a compatible plot.
  const indexed = {
    ...pool,
    seed: { document: document('seed'), vector: quantize([1, 0]) },
  };
  assert.deepEqual(rankRecommendationPools([indexed], new Map()), []);
});

it('uses the most recent activity when a seed has both watch and feedback times', () => {
  const entries = [
    {
      type: 'movie' as const,
      id: 'old',
      basis: 'feedback' as const,
      recordedAt: 1,
    },
    {
      type: 'tv' as const,
      id: 'both',
      basis: 'feedback' as const,
      viewedAt: 1,
      recordedAt: 90 * 86400,
    },
  ];
  const selected = selectRecommendationSeeds(entries, 2);
  assert.equal(selected[0].id, 'both');
  assert.ok(selected[0].recency > selected[1].recency);
});
