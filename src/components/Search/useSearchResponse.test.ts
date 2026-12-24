import axios, { AxiosError, type AxiosResponse } from 'axios';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { requestSearchResponse } from './useSearchResponse';

const unavailable = new AxiosError(
  'Title search unavailable',
  undefined,
  undefined,
  undefined,
  { status: 503 } as AxiosResponse
);
const key = '/api/v1/search/suggestions?query=mandla';

it('retries a temporarily unavailable title search once and publishes the results', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results: unknown[] = [];
  const get = t.mock.method(axios, 'get', async () => ({ data: ['Mandela'] }));
  get.mock.mockImplementationOnce(async () => {
    throw unavailable;
  });
  const cancel = requestSearchResponse(
    key,
    (result) => results.push(result),
    true
  );
  try {
    await Promise.resolve();
    assert.deepEqual(results, [{ error: true }]);
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.deepEqual(results, [{ error: true }, { data: ['Mandela'] }]);
    assert.equal(get.mock.callCount(), 2);
  } finally {
    cancel();
  }
});

it('does not retry after the query changes or keep retrying an unavailable service', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const get = t.mock.method(axios, 'get', async () => {
    throw unavailable;
  });
  const cancel = requestSearchResponse(key, () => undefined, true);
  await Promise.resolve();
  cancel();
  t.mock.timers.tick(1000);
  assert.equal(get.mock.callCount(), 1);

  const cancelNext = requestSearchResponse(key, () => undefined, true);
  try {
    await Promise.resolve();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    t.mock.timers.tick(2000);
    assert.equal(get.mock.callCount(), 3);
  } finally {
    cancelNext();
  }
});
