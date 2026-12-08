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
      assert.match(String(state), /Format of every title: movie/);
      assert.match(
        String(state),
        /r0: A \| Fishing boats head through rough waters\. \|/
      );
      assert.match(String(state), /r1: B .*\| fishing/);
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

it('can promote the seventeenth candidate without reranking the whole list', async () => {
  const candidates = Array.from({ length: 24 }, (_, i) =>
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
      assert.equal(ids.length, 18);
      return {
        fit: {
          choice: 'r16',
          confidence: 0.7,
          probabilities: Object.fromEntries(
            ids.map((id) => [id, id === 'r16' ? 0.7 : 0.02])
          ),
        },
      };
    },
  });
  const ranked = await decisions.rerank('quiet slow film', candidates);
  assert.equal(ranked[0], candidates[16]);
  assert.deepEqual(ranked.slice(18), candidates.slice(18));
});

it('preserves a useful wider slate as a rerank budget gets tighter', async () => {
  const candidates = Array.from({ length: 20 }, (_, i) => {
    const row = match(`Fishing Adventure ${i}`, 0.8 - i * 0.002);
    row.document.keywords = ['sailing', 'family bonds'];
    row.topics = ['family bonds'];
    return row;
  });
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(state, questions) {
      const ids = Object.keys(questions.fit.criteria);
      assert.equal(ids.length, 18);
      assert.match(String(state), /r17: Fishing Adventure 17.*family bonds/);
      return {
        fit: {
          choice: 'r17',
          confidence: 1,
          probabilities: Object.fromEntries(
            ids.map((id) => [id, Number(id === 'r17')])
          ),
        },
      };
    },
  });
  const ranked = await decisions.rerank(
    'quiet films about sailing',
    candidates,
    undefined,
    445
  );
  assert.equal(ranked[0], candidates[17]);
});

it('shortens evidence and then candidate count as the rerank budget shrinks', async () => {
  const candidates = Array.from({ length: 16 }, (_, index) => {
    const candidate = match(`Fishing Story ${index}`, 0.6 - index * 0.001);
    candidate.document.overview = candidate.document.overview.repeat(12);
    candidate.document.keywords = ['boats', 'water', 'rescue', 'short film'];
    if (index % 2 === 0) candidate.document.runtime = 20;
    candidate.topics = ['rescue'];
    return candidate;
  });
  const prompts: { text: string; titles: number }[] = [];
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(state, questions) {
      assert.match(String(state), /rescue, boats/);
      assert.match(String(state), /Format of every title: short film/);
      prompts.push({
        text: String(state),
        titles: Object.keys(questions.fit.criteria).length,
      });
      return {
        fit: {
          choice: 'r0',
          confidence: 1,
          probabilities: Object.fromEntries(
            Object.keys(questions.fit.criteria).map((id) => [
              id,
              id === 'r0' ? 1 : 0,
            ])
          ),
        },
      };
    },
  });
  await decisions.rerank(
    'stories about rescues at sea',
    candidates,
    undefined,
    1_100
  );
  await decisions.rerank(
    'stories about rescues at sea',
    candidates,
    undefined,
    500
  );
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].titles, candidates.length);
  assert.equal(prompts[1].titles, candidates.length);
  assert.ok(prompts[1].text.length < prompts[0].text.length);
  await decisions.rerank(
    'stories about rescues at sea',
    candidates,
    undefined,
    360
  );
  assert.equal(prompts.length, 3);
  assert.ok(prompts[2].text.length < prompts[1].text.length);
  assert.equal(
    await decisions.rerank(
      'stories about rescues at sea',
      candidates,
      undefined,
      200
    ),
    candidates
  );
  assert.equal(prompts.length, 3);
});

it('keeps catalog tags in the smallest rerank budget', async () => {
  const candidates = Array.from({ length: 10 }, (_, index) =>
    match(`Fishing Story ${index}`, 0.6 - index * 0.001)
  );
  let prompt: string | undefined;
  const decisions = new CatalogDecisions({
    available: true,
    stop() {},
    async decideWithText() {
      throw new Error('Unexpected interpretation');
    },
    async decide(state, questions) {
      prompt = String(state);
      return {
        fit: {
          choice: 'r0',
          confidence: 1,
          probabilities: Object.fromEntries(
            Object.keys(questions.fit.criteria).map((id) => [
              id,
              id === 'r0' ? 1 : 0,
            ])
          ),
        },
      };
    },
  });
  await decisions.rerank(
    'stories about rescues at sea',
    candidates,
    undefined,
    310
  );
  assert.match(prompt ?? '', /r0: Fishing Story 0\|fishing/);
  assert.doesNotMatch(prompt ?? '', /rough waters/);
});

it('removes repeated field labels only for a mixed-genre slate', async () => {
  const cases = [
    { genres: [[28], [18]], compact: true },
    { genres: [[28], [28, 18]], compact: false },
  ];
  for (const { genres, compact } of cases) {
    const candidates = [match('A', 0.6), match('B', 0.59)];
    candidates.forEach(({ document }, index) => {
      document.genreIds = genres[index];
    });
    let prompt: string | undefined;
    const decisions = new CatalogDecisions({
      available: true,
      stop() {},
      async decideWithText() {
        throw new Error('Unexpected interpretation');
      },
      async decide(state) {
        prompt = String(state);
        return {
          fit: {
            choice: 'r0',
            confidence: 1,
            probabilities: { r0: 1, r1: 0 },
          },
        };
      },
    });
    await decisions.rerank('storms at sea', candidates);
    assert.ok(prompt);
    assert.match(prompt, /action/);
    assert.match(prompt, /fishing/);
    assert.equal(prompt.includes('Genres: '), !compact);
  }
});
