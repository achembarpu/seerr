import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { it } from 'node:test';
import {
  DecisionEngine,
  DecisionWorker,
  readDecisionAnswers,
  type DecisionQuestion,
} from './decisionEngine';

const questions = {
  format: {
    type: 'choice',
    instructions: 'Which catalog format fits the request?',
    criteria: { any: 'Any format', movie: 'Feature film' },
  },
} satisfies Record<string, DecisionQuestion>;

it('shares a pending decision and allows one cancellable queued decision', async (t) => {
  const child = spawn(process.execPath, [
    '-e',
    `const {createInterface} = require('node:readline');
      let sequence = 0;
      let release;
      createInterface({input: process.stdin}).on('line', (request) => {
        if (request === 'release') return release();
        const order = ++sequence;
        const finish = () => console.log(JSON.stringify({request, order}));
        if (request === 'first') release = finish;
        else finish();
      });
      console.log(JSON.stringify({ready: true}));`,
  ]);
  const worker = new DecisionWorker(child, () => undefined);
  t.after(() => worker.stop());
  assert.deepEqual(await worker.exchange(1_000), { ready: true });

  const first = worker.decide('first\n');
  const duplicate = worker.decide('first\n');
  const request = new AbortController();
  const cancelled = worker.decide('cancelled\n', request.signal);
  await assert.rejects(worker.decide('extra\n'), /busy/);
  request.abort(new Error('Superseded'));
  await assert.rejects(cancelled, /Superseded/);
  const next = worker.decide('next\n');
  child.stdin.write('release\n');

  const firstAnswer = { request: 'first', order: 1 };
  assert.deepEqual(await first, firstAnswer);
  assert.deepEqual(await duplicate, firstAnswer);
  assert.deepEqual(await next, { request: 'next', order: 2 });
});

it('uses only validated probabilities for the supplied catalog choices', () => {
  const format = {
    choice: 'movie',
    confidence: 0.9,
    probabilities: { any: 0.1, movie: 0.9, extra: 0.5 },
  };
  assert.deepEqual(readDecisionAnswers({ answers: { format } }, questions), {
    format: { ...format, probabilities: { any: 0.1, movie: 0.9 } },
  });
  assert.throws(
    () =>
      readDecisionAnswers(
        { answers: { format: { ...format, choice: 'extra' } } },
        questions
      ),
    /Invalid MLX decision/
  );
  assert.throws(
    () =>
      readDecisionAnswers(
        { answers: { format: { ...format, probabilities: { movie: 2 } } } },
        questions
      ),
    /Invalid MLX probability/
  );
  assert.throws(
    () =>
      readDecisionAnswers(
        { error: 'Decision context exceeds 8192 tokens' },
        questions
      ),
    /Decision context exceeds/
  );
});

it('preserves deterministic fallback when MLX is unavailable or cancelled', async () => {
  const engine = new DecisionEngine(() => 'cpu');
  assert.equal(engine.available, false);
  await assert.rejects(
    engine.decide({ request: 'animated movie' }, questions),
    /MLX is unavailable/
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    engine.decide({ request: 'animated movie' }, questions, controller.signal),
    { name: 'AbortError' }
  );
  assert.equal(engine.phase, 'idle');
});

it('reads an exact Unicode span alongside a choice answer', () => {
  const request = '🎬 une série le soir';
  const mixed = {
    ...questions,
    evidence: { type: 'text', instructions: 'Quote the screen format' },
  } as const;
  const result = readDecisionAnswers(
    {
      answers: {
        format: {
          choice: 'movie',
          confidence: 0.9,
          probabilities: { any: 0.1, movie: 0.9 },
        },
        evidence: {
          type: 'text',
          text: 'une série',
          found: 0.97,
          span: [2, 11],
        },
      },
    },
    mixed,
    request
  );
  assert.equal(result.format.choice, 'movie');
  assert.equal(result.evidence.text, 'une série');
  assert.equal(result.evidence.found, 0.97);
  assert.deepEqual(result.evidence.span, [2, 11]);
});

it('preserves abstention and rejects malformed or ungrounded text spans', () => {
  const extract = {
    evidence: { type: 'text', instructions: 'Quote the screen format' },
  } as const;
  const read = (evidence: object) =>
    readDecisionAnswers({ answers: { evidence } }, extract, 'a brief series')
      .evidence;
  assert.deepEqual(
    read({ type: 'text', text: null, found: 0.25, span: null }),
    {
      text: null,
      found: 0.25,
      span: null,
    }
  );
  const extracted = {
    type: 'text',
    text: 'series',
    found: 0.97,
    span: [8, 14],
  };
  assert.deepEqual(read(extracted), {
    text: 'series',
    found: 0.97,
    span: [8, 14],
  });
  assert.throws(
    () => read({ ...extracted, found: Infinity }),
    /Invalid MLX text/
  );
  assert.throws(
    () => read({ ...extracted, span: [8, 8] }),
    /Invalid MLX text span/
  );
  assert.throws(
    () => read({ ...extracted, span: [8, 14.5] }),
    /Invalid MLX text span/
  );
  assert.throws(
    () => read({ ...extracted, text: null }),
    /Invalid MLX text span/
  );
  assert.throws(() => read({ ...extracted, span: [8, 20] }), /does not match/);
  assert.throws(() => read({ ...extracted, text: 'film' }), /does not match/);
});
