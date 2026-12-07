import assert from 'node:assert/strict';
import { it } from 'node:test';
import { catalogKeywordTopic, catalogSearchQuery } from './catalogSearch';
import { readDecisionAnswers, type DecisionEngine } from './decisionEngine';
import { understandSearchQuery } from './queryIntent';

function mockMetadata(
  format: string,
  wording: string,
  {
    genre = 'none',
    genreWording,
    shortWording,
    formatConfidence = 0.9,
    formatWordConfidence = 0.9,
    missingGenreText = false,
    genreConfidence = 0.9,
    language,
    languageScope = 'none',
    year,
    yearKind = 'none',
    yearScope = 'none',
    yearScopeConfidence = 0.9,
  }: {
    genre?: string;
    genreWording?: string;
    shortWording?: string;
    formatConfidence?: number;
    formatWordConfidence?: number;
    missingGenreText?: boolean;
    genreConfidence?: number;
    language?: string;
    languageScope?: string;
    year?: string;
    yearKind?: string;
    yearScope?: string;
    yearScopeConfidence?: number;
  } = {}
): Pick<DecisionEngine, 'decideWithText'> {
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
  let calls = 0;
  return {
    async decideWithText(state, questions) {
      assert.equal(++calls, 1, 'Intent must be interpreted in one decision');
      assert.equal(typeof state, 'string');
      if (typeof state !== 'string')
        throw new Error('Expected the literal query');
      const rawChoices = Object.fromEntries(
        Object.entries(questions).map(([field, question]) => {
          if (question.type === 'text') {
            const textByField: Record<string, string | undefined> = {
              shortWords: shortWording,
              genreWords: genreWording,
              originalLanguage: language,
              releasePeriod: year,
            };
            const text = textByField[field];
            const start = text ? state.indexOf(text) : -1;
            return [
              field,
              start >= 0 && text
                ? {
                    type: 'text',
                    text,
                    found: 0.94,
                    span: [
                      Array.from(state.slice(0, start)).length,
                      Array.from(state.slice(0, start) + text).length,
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
          const choices: Record<string, string> = {
            format,
            genre,
            languageScope,
            releaseScope: yearScope,
            releaseKind: yearKind,
          };
          const pick =
            choices[field] ??
            Object.keys(question.criteria).find(
              (key) => question.criteria[key] === wording
            ) ??
            'none';
          return [
            field,
            {
              ...choice(question.criteria, pick),
              ...(field === 'genre' ? { confidence: genreConfidence } : {}),
              ...(field === 'format' ? { confidence: formatConfidence } : {}),
              ...(field === 'releaseScope'
                ? { confidence: yearScopeConfidence }
                : {}),
              ...(field === 'formatWord'
                ? { confidence: formatWordConfidence }
                : {}),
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
      mockMetadata('movie', phrase, { genre: '16', genreWording: 'animated' })
    );
    assert.deepEqual(result, {
      topic: 'cozy animated',
      format: 'movie',
      genreHint: 16,
      genreWording: 'animated',
    });
  }
});

it('can ground format and genre in a query in another language', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      '心温まるアニメ映画',
      mockMetadata('movie', 'アニメ映画', {
        genre: '16',
        genreWording: 'アニメ',
      })
    ),
    {
      topic: '心温まる アニメ',
      format: 'movie',
      genreHint: 16,
      genreWording: 'アニメ',
    }
  );
});

it('keeps the query intact when the format answer has no grounded wording', async () => {
  const query = 'Filme über Menschen, die eine Serie drehen';
  assert.deepEqual(
    await understandSearchQuery(query, mockMetadata('movie', 'not in query')),
    { topic: query }
  );
});

it('preserves plot details when the wording read is uncertain', async () => {
  const query = 'films about someone making a TV series';
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('movie', 'a TV series', { formatWordConfidence: 0.23 })
    ),
    { topic: query }
  );
});

it('requires stronger evidence before treating a request as a short film', async () => {
  const query = 'animated movies about snow';
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('short', 'animated movies', { formatConfidence: 0.75 })
    ),
    { topic: query }
  );
});

it('allows shorts when a literal duration reading supports the chosen phrase', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      'short films about unusual friendships',
      mockMetadata('short', 'short films', { shortWording: 'short films' })
    ),
    { topic: 'about unusual friendships', format: 'short' }
  );
});

it('recognizes explicit shorts when the duration appears separately', async () => {
  const query = 'short animated films about helping a friend, under 20 minutes';
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('short', 'short animated', {
        formatWordConfidence: 0.18,
        shortWording: 'under 20 minutes',
      })
    ),
    { topic: query, format: 'short' }
  );
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('short', 'short animated', {
        formatConfidence: 0.7,
        formatWordConfidence: 0.18,
        shortWording: 'under 20 minutes',
      })
    ),
    { topic: query }
  );
});

it('leaves both formats eligible when the model finds an alternative', async () => {
  const query = 'Either a movie or a series about chefs';
  assert.deepEqual(
    await understandSearchQuery(query, mockMetadata('any', 'series')),
    { topic: query }
  );
});

it('does not boost an inferred genre without a matching span in the query', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      'a story about a village',
      mockMetadata('any', '', { genre: '16', missingGenreText: true })
    ),
    { topic: 'a story about a village' }
  );
});

it('can ground a viewing format at the end of a long description', async () => {
  const topic =
    'a ' + Array.from({ length: 50 }, (_, i) => `detail${i}`).join(' ');
  assert.deepEqual(
    await understandSearchQuery(
      topic + ' series',
      mockMetadata('tv', 'series')
    ),
    { topic, format: 'tv' }
  );
});

it('preserves genre wording within a format when the genre classification is uncertain', async () => {
  assert.deepEqual(
    await understandSearchQuery(
      '心温まるアニメ映画',
      mockMetadata('movie', 'アニメ映画', {
        genre: '16',
        genreWording: 'アニメ',
        genreConfidence: 0.64,
      })
    ),
    { topic: '心温まる アニメ', format: 'movie' }
  );
});

it('omits language questions when no catalog language can match the request', async () => {
  const mock = mockMetadata('movie', 'movies');
  const result = await understandSearchQuery('stormy detective movies', {
    async decideWithText(state, questions, signal) {
      assert.equal(Object.hasOwn(questions, 'originalLanguage'), false);
      assert.equal(Object.hasOwn(questions, 'languageScope'), false);
      return mock.decideWithText(state, questions, signal);
    },
  });
  assert.deepEqual(result, { topic: 'stormy detective', format: 'movie' });
});

it('omits release questions for a number outside supported release periods', async () => {
  const mock = mockMetadata('any', '');
  const result = await understandSearchQuery('3 Body Problem', {
    async decideWithText(state, questions, signal) {
      assert.equal(Object.hasOwn(questions, 'releaseScope'), false);
      return mock.decideWithText(state, questions, signal);
    },
  });
  assert.deepEqual(result, { topic: '3 Body Problem' });
});

it('grounds genre, language, and a decade in the same decision', async () => {
  const request = await understandSearchQuery(
    '90s Japanese animated movies',
    mockMetadata('movie', 'animated movies', {
      genre: '16',
      genreWording: 'Japanese animated',
      language: 'Japanese',
      languageScope: 'required',
      year: '90s',
      yearKind: 'decade',
      yearScope: 'release',
      yearScopeConfidence: 0.545,
    })
  );
  assert.deepEqual(request, {
    topic: '90s Japanese animated',
    format: 'movie',
    genreHint: 16,
    genreWording: 'Japanese animated',
    originalLanguage: 'ja',
    yearFrom: 1990,
    yearTo: 1999,
  });
});

it('does not turn a story setting or language alternatives into filters', async () => {
  const query = 'either Spanish or Korean stories set in 1950';
  assert.deepEqual(
    await understandSearchQuery(
      query,
      mockMetadata('any', '', {
        language: 'Spanish or Korean',
        languageScope: 'alternatives',
        year: '1950',
        yearScope: 'setting',
        yearKind: 'exact',
      })
    ),
    { topic: query }
  );
});

it('drops only an applied, unambiguous genre from the keyword lookup', async () => {
  const request = await understandSearchQuery(
    'cozy animated movies',
    mockMetadata('movie', 'animated movies', {
      genre: '16',
      genreWording: 'animated',
    })
  );
  for (const filters of [{}, { genre: 16 }]) {
    const intent = catalogSearchQuery(request, filters);
    assert.equal(
      catalogKeywordTopic(request.topic, intent.keywordGenreWording),
      'cozy'
    );
  }
  for (const intent of [
    catalogSearchQuery(request, { genre: 18 }),
    catalogSearchQuery(request, {}, { ignoreInferred: ['genre'] }),
  ]) {
    assert.equal(
      catalogKeywordTopic(request.topic, intent.keywordGenreWording),
      'cozy animated'
    );
  }
  assert.equal(catalogKeywordTopic('animated', 'animated'), 'animated');
  assert.equal(
    catalogKeywordTopic('animated cats animated', 'animated'),
    'animated cats animated'
  );
  assert.equal(
    catalogKeywordTopic('quiet dramas without violent endings', 'dramas'),
    'quiet without violent endings'
  );
});
