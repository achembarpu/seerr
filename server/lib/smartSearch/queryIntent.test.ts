import assert from 'node:assert/strict';
import { it } from 'node:test';
import { inferSearchIntent } from './queryIntent';

it('extracts format and animation from descriptive discovery requests', () => {
  assert.deepEqual(inferSearchIntent('cozy animated movie'), {
    mediaType: 'movie',
    genre: 16,
  });
  assert.deepEqual(inferSearchIntent('Animated films about a family'), {
    mediaType: 'movie',
    genre: 16,
  });
  assert.deepEqual(inferSearchIntent('a cozy TV show'), {
    mediaType: 'tv',
    genre: undefined,
  });
  assert.deepEqual(inferSearchIntent('wholesome animated series'), {
    mediaType: 'tv',
    genre: 16,
  });
  assert.deepEqual(inferSearchIntent('movie about an animator'), {
    mediaType: 'movie',
    genre: undefined,
  });
  assert.deepEqual(
    inferSearchIntent('a low budget movie where two friends get lost'),
    {
      mediaType: 'movie',
      genre: undefined,
    }
  );
  assert.deepEqual(inferSearchIntent('space exploration documentary'), {
    genre: 99,
  });
  assert.deepEqual(inferSearchIntent('documentary film about the moon'), {
    mediaType: 'movie',
    genre: 99,
  });
  assert.deepEqual(inferSearchIntent('心温まるアニメ映画'), {
    mediaType: 'movie',
    genre: 16,
  });
});

it('does not turn titles, exclusions, or mixed requests into filters', () => {
  for (const query of [
    'Scary Movie',
    'The Lego Movie',
    'movies without animation',
    'movies and tv shows',
    '"animated movie"',
    'animated movies and documentaries',
    '心温まるアニメ映画以外',
  ]) {
    assert.deepEqual(inferSearchIntent(query), {}, query);
  }
});
