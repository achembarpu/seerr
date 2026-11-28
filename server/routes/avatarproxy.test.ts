import assert from 'node:assert/strict';
import { after, beforeEach, describe, it, mock } from 'node:test';

import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import ImageProxy from '@server/lib/imageproxy';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import request from 'supertest';
import avatarproxyRoutes from './avatarproxy';

setupTestDb();

const userId = '0123456789abcdef0123456789abcdef';
let imageBuffer = Buffer.from('first avatar');
const getImage = mock.method(ImageProxy.prototype, 'getImage', async () => ({
  imageBuffer,
  meta: {
    revalidateAfter: 3600,
    curRevalidate: 3600,
    isStale: false,
    etag: '',
    extension: 'jpeg',
    cacheKey: 'avatar',
    cacheMiss: false,
  },
}));
after(() => getImage.mock.restore());

const app = express();
app.use('/avatarproxy', avatarproxyRoutes);

beforeEach(async () => {
  imageBuffer = Buffer.from('first avatar');
  const user = await getRepository(User).findOneByOrFail({ id: 1 });
  user.jellyfinUserId = userId;
  user.avatarVersion = 'version-1';
  await getRepository(User).save(user, { listeners: false });
});

describe('avatar cache validation', () => {
  it('returns cache metadata and honors weak validators on versioned URLs', async () => {
    const url = `/avatarproxy/${userId}?v=version-1`;
    const first = await request(app).get(url).expect(200);
    assert.equal(first.headers['cache-control'], 'public, max-age=3600');
    assert.ok(first.headers.etag);
    const cached = await request(app)
      .get(url)
      .set('If-None-Match', `"other", W/${first.headers.etag}`)
      .expect(304);
    assert.equal(cached.headers.etag, first.headers.etag);
    assert.equal(cached.headers['cache-control'], 'public, max-age=3600');
  });

  it('returns changed bytes even when upstream provides no validator', async () => {
    const url = `/avatarproxy/${userId}`;
    const first = await request(app).get(url).expect(200);
    imageBuffer = Buffer.from('changed avatar');
    const updated = await request(app)
      .get(url)
      .set('If-None-Match', first.headers.etag)
      .expect(200);
    assert.notEqual(updated.headers.etag, first.headers.etag);
    assert.deepEqual(updated.body, imageBuffer);
  });
});
