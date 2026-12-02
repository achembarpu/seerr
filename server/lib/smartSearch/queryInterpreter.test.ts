import assert from 'node:assert/strict';
import { it } from 'node:test';
import { decodeQueryPlan, QueryInterpreter } from './queryInterpreter';

it('requires a quote from the query before applying a model-suggested format', () => {
  const output = {
    format: 'short',
    evidence: 'cortometraje',
    genres: ['animation', 'unknown'],
    plot: ['Stray cat'],
    mood: ['sweet', 'stray-cat'],
  };
  assert.deepEqual(
    decodeQueryPlan(
      'Un cortometraje animado sobre un gato',
      JSON.stringify(output)
    ),
    { format: 'short', genreIds: [16], tags: ['Stray cat', 'sweet'] }
  );
  assert.equal(
    decodeQueryPlan('Una historia sobre un gato', JSON.stringify(output))
      ?.format,
    'any'
  );
  assert.equal(decodeQueryPlan('short films', '{"format":"short"}'), undefined);
});

it('does not use a quoted story subject as a format filter', () => {
  const plan = decodeQueryPlan(
    'a heist in a gallery or museum',
    '{"format":"movie","evidence":"heist","genres":[],"plot":["art theft","heist"],"mood":[]}'
  );
  assert.equal(plan?.format, 'any');
  assert.deepEqual(plan?.tags, ['art theft', 'heist']);
});

it('caches a successful interpretation without starting another inference', async () => {
  let calls = 0;
  const interpreter = new QueryInterpreter({
    start: async () => undefined,
    stop: () => undefined,
    async complete() {
      calls++;
      return '{"format":"tv","evidence":"serie","genres":[],"plot":["lighthouse"],"mood":[]}';
    },
  });
  try {
    assert.equal(
      (await interpreter.interpret('una serie sobre un faro'))?.format,
      'tv'
    );
    assert.deepEqual(
      (await interpreter.interpret('una  serie sobre un faro'))?.tags,
      ['lighthouse']
    );
    assert.equal(calls, 1);
  } finally {
    interpreter.stop();
  }
});
