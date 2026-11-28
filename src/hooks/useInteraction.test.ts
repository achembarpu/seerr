import assert from 'node:assert/strict';
import { it } from 'node:test';
import { trackInteraction } from './useInteraction';

it('limits mouse timers and switches only after touch activity settles', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');
  const target = Object.assign(new EventTarget(), { ontouchstart: null });
  const changes: boolean[] = [];
  const cleanup = trackInteraction(target as unknown as Window, (value) =>
    changes.push(value)
  );

  t.mock.timers.tick(1100);
  for (let i = 0; i < 500; i++) target.dispatchEvent(new Event('mousemove'));
  assert.equal(setTimeoutSpy.mock.callCount(), 1);

  target.dispatchEvent(new Event('touchstart'));
  t.mock.timers.tick(1000);
  assert.deepEqual(changes, [true]);

  t.mock.timers.tick(101);
  target.dispatchEvent(new Event('mousemove'));
  t.mock.timers.tick(1000);
  assert.deepEqual(changes, [true, false]);

  target.dispatchEvent(new Event('touchstart'));
  t.mock.timers.tick(1100);
  target.dispatchEvent(new Event('mousemove'));
  cleanup();
  t.mock.timers.tick(1000);
  assert.deepEqual(changes, [true, false, true]);
});

it('tracks touch and mouse pointer events on devices without touch events', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const target = new EventTarget();
  const changes: boolean[] = [];
  const cleanup = trackInteraction(target as unknown as Window, (value) =>
    changes.push(value)
  );
  const pointer = (type: string, pointerType: string) =>
    Object.assign(new Event(type), { pointerType });

  target.dispatchEvent(pointer('pointerdown', 'touch'));
  t.mock.timers.tick(1100);
  target.dispatchEvent(pointer('pointermove', 'mouse'));
  t.mock.timers.tick(1000);

  assert.deepEqual(changes, [false, true, false]);
  cleanup();
  target.dispatchEvent(pointer('pointerdown', 'touch'));
  assert.deepEqual(changes, [false, true, false]);
});
