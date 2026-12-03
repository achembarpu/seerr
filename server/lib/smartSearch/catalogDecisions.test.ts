import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CatalogDecisions } from './catalogDecisions';
import type { SmartMatch } from './store';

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

it('holds eligibility and scores constant when the decision model reorders a list', async () => {
  const candidates = [match('A', 0.65), match('B', 0.63)];
  let calls = 0;
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(state, questions) {
      calls++;
      assert.equal(typeof state, 'string');
      assert.match(
        String(state),
        /r0: A \(movie\) \| Fishing boats head through rough waters\. \| fishing/
      );
      assert.match(String(state), /r1: B \(movie\).*\| fishing/);
      assert.deepEqual(Object.keys(questions.fit.criteria), ['r0', 'r1']);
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

it('can promote a candidate beyond the previous twelve-title cutoff', async () => {
  const candidates = Array.from({ length: 20 }, (_, i) =>
    match(`Candidate ${i}`, 0.8 - i * 0.003)
  );
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(_state, questions) {
      const ids = Object.keys(questions.fit.criteria);
      assert.equal(ids.length, 16);
      return {
        fit: {
          choice: 'r15',
          confidence: 0.7,
          probabilities: Object.fromEntries(
            ids.map((id) => [id, id === 'r15' ? 0.7 : 0.02])
          ),
        },
      };
    },
  });
  const ranked = await decisions.rerank('quiet slow film', candidates);
  assert.equal(ranked[0], candidates[15]);
  assert.deepEqual(ranked.slice(16), candidates.slice(16));
});
