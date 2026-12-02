import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CatalogDecisions } from './catalogDecisions';
import type { SmartMatch } from './store';

it('grounds expansion in offered tags and caches the result for equivalent topics', async () => {
  let calls = 0;
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(state, questions) {
      calls++;
      assert.equal(questions.tags.criteria.t0, 'city at night');
      assert.deepEqual(state, { request: 'cities after dark' });
      return {
        tags: {
          choice: 't0',
          confidence: 0.68,
          probabilities: { t0: 0.68, t1: 0.02, invented: 0.99, none: 0.3 },
        },
      };
    },
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      await decisions.selectTags('cities after dark', [
        'city at night',
        'night vision',
      ]),
      ['city at night']
    );
  }
  assert.equal(calls, 1);
});

it('holds eligibility and scores constant when the decision model reorders a list', async () => {
  const match = (title: string, score: number): SmartMatch => ({
    document: {
      source: 'tmdb',
      sourceId: title,
      title,
      overview: 'Fishing boats head through rough waters.',
      year: 2005,
      mediaType: 'movie',
      genreIds: [],
      keywords: ['fishing'],
      voteAverage: 6,
      voteCount: 20,
      originalLanguage: 'en',
      popularity: 2,
      card: {},
    },
    score,
  });
  const candidates = [match('A', 0.65), match('B', 0.63)];
  let calls = 0;
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(_state, questions) {
      calls++;
      assert.match(questions.fit.criteria.r0, /Fishing boats/);
      assert.match(questions.fit.criteria.r1, /"tags":\["fishing"\]/);
      return {
        fit: {
          choice: 'r1',
          confidence: 0.98,
          probabilities: { r0: 0.02, r1: 0.98 },
        },
      };
    },
  });
  assert.deepEqual(await decisions.rerank('films about fishing', candidates), [
    candidates[1],
    candidates[0],
  ]);
  assert.equal(candidates[0].score, 0.65);
  const rescored = candidates.map((candidate) => ({
    ...candidate,
    score: candidate.score + 0.01,
  }));
  assert.deepEqual(await decisions.rerank('films about fishing', rescored), [
    rescored[1],
    rescored[0],
  ]);
  assert.equal(calls, 1);

  const revised = [
    { ...candidates[0], document: { ...candidates[0].document, keywords: [] } },
    candidates[1],
  ];
  await decisions.rerank('films about fishing', revised);
  const clearLeader = [candidates[0], match('C', 0.5)];
  assert.equal(
    await decisions.rerank('films about fishing', clearLeader),
    clearLeader
  );
  assert.equal(calls, 2);
});
