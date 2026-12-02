import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseSearchQuery } from './queryIntent';

it('separates equivalent format wording from the topic', () => {
  for (const query of [
    'cozy animated movie',
    'cozy animated movies',
    'a cozy animated film',
    'some cozy animated films',
  ]) {
    assert.deepEqual(parseSearchQuery(query), {
      format: 'movie',
      genre: 16,
      topic: 'cozy animated',
    });
  }
  assert.deepEqual(
    parseSearchQuery('cozy movie'),
    parseSearchQuery('cozy movies')
  );
  assert.deepEqual(parseSearchQuery('Animated films about a family'), {
    format: 'movie',
    genre: 16,
    topic: 'Animated about a family',
  });
  assert.deepEqual(parseSearchQuery('a cozy TV show'), {
    format: 'tv',
    genre: undefined,
    topic: 'cozy',
  });
  assert.deepEqual(parseSearchQuery('movie about an animator'), {
    format: 'movie',
    genre: undefined,
    topic: 'an animator',
  });
  assert.deepEqual(
    parseSearchQuery('a low budget movie where two friends get lost'),
    {
      format: 'movie',
      genre: undefined,
      topic: 'low budget where two friends get lost',
    }
  );
  assert.deepEqual(parseSearchQuery('space exploration documentary'), {
    genre: 99,
    topic: 'space exploration documentary',
  });
  assert.deepEqual(parseSearchQuery('documentary film about the moon'), {
    format: 'movie',
    genre: 99,
    topic: 'documentary about the moon',
  });
  assert.deepEqual(parseSearchQuery('心温まるアニメ映画'), {
    format: 'movie',
    genre: 16,
    topic: '心温まるアニメ',
  });
});

it('preserves format words inside a story and recognizes explicit shorts', () => {
  assert.deepEqual(parseSearchQuery('feature films about making short films'), {
    format: 'movie',
    genre: undefined,
    topic: 'making short films',
  });
  assert.deepEqual(
    parseSearchQuery('cozy animated short films about friendship'),
    {
      format: 'short',
      genre: 16,
      topic: 'cozy animated about friendship',
    }
  );
  assert.deepEqual(
    parseSearchQuery('cozy short animated films about friendship'),
    parseSearchQuery('cozy animated shorts about friendship')
  );
  assert.deepEqual(parseSearchQuery('animated shorts without a sad ending'), {
    format: 'short',
    genre: 16,
    topic: 'animated without a sad ending',
  });
  assert.deepEqual(parseSearchQuery('cortometrajes animados sobre amistad'), {
    format: 'short',
    genre: undefined,
    topic: 'animados sobre amistad',
  });
});

it('keeps quoted wording, exclusions, and mixed formats intact', () => {
  for (const query of [
    'movies without animation',
    'not short films',
    'movies and tv shows',
    '"animated movie"',
    'animated movies and documentaries',
    '心温まるアニメ映画以外',
  ]) {
    assert.deepEqual(parseSearchQuery(query), { topic: query }, query);
  }
});
