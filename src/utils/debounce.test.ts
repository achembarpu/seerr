import assert from 'node:assert/strict';
import { it } from 'node:test';
import { debounce } from './debounce';

it('runs once after activity stops and cancels pending work on cleanup', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const update = debounce(() => calls++, 50);

  update();
  t.mock.timers.tick(40);
  update();
  t.mock.timers.tick(49);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);

  update();
  update.cancel();
  t.mock.timers.tick(50);
  assert.equal(calls, 1);
});
