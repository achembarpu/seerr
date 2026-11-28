import { MediaStatus } from '@server/constants/media';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isMediaAvailable } from './mediaAvailability';

it('recognizes available and partially available titles in either library', () => {
  for (const status of [
    MediaStatus.AVAILABLE,
    MediaStatus.PARTIALLY_AVAILABLE,
  ]) {
    assert.equal(isMediaAvailable({ status }), true);
    assert.equal(isMediaAvailable({ status4k: status }), true);
  }
  assert.equal(
    isMediaAvailable({
      status: MediaStatus.PENDING,
      status4k: MediaStatus.PROCESSING,
    }),
    false
  );
  assert.equal(isMediaAvailable(undefined), false);
});
