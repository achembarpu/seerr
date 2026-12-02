import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readDecisionAnswers, type DecisionEngine } from './decisionEngine';
import { understandSearchQuery } from './queryIntent';

function mockMetadata(
  format: string,
  wording: string,
  verified: string,
  genre = 'none',
  genreWording?: string,
  uncertain = false,
  missingGenreText = false,
  genreConfidence = 0.9
): Pick<DecisionEngine, 'decide' | 'decideWithText'> {
  const probabilities = (
    criteria: Readonly<Record<string, string>>,
    pick: string
  ) =>
    Object.fromEntries(
      Object.keys(criteria).map((id) => [id, id === pick ? 0.9 : 0])
    );
  const choice = (
    criteria: Readonly<Record<string, string>>,
    pick: string
  ) => ({
    type: 'choice',
    choice: pick,
    confidence: 0.9,
    probabilities: probabilities(criteria, pick),
  });
  return {
    async decide(state, questions) {
      assert.equal(state, wording);
      return readDecisionAnswers(
        {
          answers: { format: choice(questions.format.criteria, verified) },
        },
        questions,
        state
      );
    },
    async decideWithText(state, questions) {
      assert.equal(typeof state, 'string');
      if (typeof state !== 'string')
        throw new Error('Expected the literal query');
      const rawChoices = Object.fromEntries(
        Object.entries(questions).map(([field, question]) => {
          if (question.type === 'text') {
            const start = genreWording ? state.indexOf(genreWording) : -1;
            return [
              field,
              start >= 0 && genreWording
                ? {
                    type: 'text',
                    text: genreWording,
                    found: 0.94,
                    span: [
                      Array.from(state.slice(0, start)).length,
                      Array.from(state.slice(0, start) + genreWording).length,
                    ],
                  }
                : {
                    type: 'text',
                    text: null,
                    found: missingGenreText ? 0.94 : 0.2,
                    span: null,
                  },
            ];
          }
          const pick =
            field === 'format'
              ? format
              : field === 'genre'
                ? genre
                : (Object.keys(question.criteria).find(
                    (key) => question.criteria[key] === wording
                  ) ?? 'none');
          if (field === 'format' && uncertain) {
            return [
              field,
              {
                type: 'choice',
                choice: 'short',
                confidence: 0.46,
                probabilities: { any: 0.21, movie: 0.3, tv: 0.03, short: 0.46 },
              },
            ];
          }
          return [
            field,
            {
              ...choice(question.criteria, pick),
              ...(field === 'genre' ? { confidence: genreConfidence } : {}),
            },
          ];
        })
      );
      return readDecisionAnswers({ answers: rawChoices }, questions, state);
    },
  };
}

it('uses the same topic for grounded singular and plural format wording', async () => {
  for (const word of ['movie', 'movies', 'film', 'films']) {
    const phrase = `animated ${word}`;
    const result = await understandSearchQuery(
      `cozy ${phrase}`,
      mockMetadata(
        'movie',
        phrase,
        'movie',
        '16',
        'animated',
        word.endsWith('s')
      )
    );
    assert.deepEqual(result, {
      topic: 'cozy animated',
      format: 'movie',
      genreHint: 16,
    });
  }
});

it('can ground format and genre in a query in another language', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      '心温まるアニメ映画',
      mockMetadata('movie', 'アニメ映画', 'movie', '16', 'アニメ')
    ),
    { topic: '心温まる アニメ', format: 'movie', genreHint: 16 }
  );
});

it('keeps the query intact when the selected wording contradicts the request', async () => {
  const query = 'Filme über Menschen, die eine Serie drehen';
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('movie', 'eine Serie', 'tv')
    ),
    { topic: query }
  );
});

it('leaves both formats eligible when the model finds an alternative', async () => {
  const query = 'Either a movie or a series about chefs';
  assert.deepEqual(
    await understandSearchQuery(query, mockMetadata('any', 'series', 'tv')),
    { topic: query }
  );
});

it('does not boost an inferred genre without a matching span in the query', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      'a story about a village',
      mockMetadata('any', '', 'any', '16', undefined, false, true)
    ),
    { topic: 'a story about a village' }
  );
});

it('can verify a viewing format at the end of a long description', async () => {
  const topic =
    'a ' + Array.from({ length: 50 }, (_, i) => `detail${i}`).join(' ');
  assert.deepEqual(
    await understandSearchQuery(
      topic + ' series',
      mockMetadata('tv', 'series', 'tv')
    ),
    { topic, format: 'tv' }
  );
});

it('preserves genre wording within a format when the genre classification is uncertain', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      '心温まるアニメ映画',
      mockMetadata(
        'movie',
        'アニメ映画',
        'movie',
        '16',
        'アニメ',
        false,
        false,
        0.64
      )
    ),
    { topic: '心温まる アニメ', format: 'movie' }
  );
});
