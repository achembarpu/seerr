import assert from 'node:assert/strict';
import { it } from 'node:test';

import { scheduledJobs, startJobs } from '@server/job/schedule';
import ImageProxy from '@server/lib/imageproxy';

it('cleans image caches sequentially and continues after a cache fails', async (t) => {
  const calls: string[] = [];
  let active = 0;
  let maximum = 0;
  t.mock.method(ImageProxy, 'clearCache', async (key: string) => {
    calls.push(key);
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    if (key === 'tmdb') throw new Error('unavailable');
  });

  startJobs();
  try {
    const cleanup = scheduledJobs.find(
      (job) => job.id === 'image-cache-cleanup'
    );
    assert.ok(cleanup);
    await (cleanup.job.invoke() as unknown as Promise<void>);
    assert.deepEqual(calls, ['tmdb', 'tvdb', 'avatar']);
    assert.equal(maximum, 1);
  } finally {
    scheduledJobs.forEach(({ job }) => job.cancel());
    scheduledJobs.length = 0;
  }
});
