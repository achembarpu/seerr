import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  DecisionEngine,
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
