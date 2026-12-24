import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { SearchFilters } from './SearchFilterControl';
import {
  isDirectLookup,
  matchesFilters,
  rankTitleResults,
  type SearchItem,
} from './titleResults';

const filters: SearchFilters = {
  type: '',
  language: '',
  yearFrom: '',
  yearTo: '',
  rating: '',
  votes: '',
  genre: '',
};
const movie = (id: number, title: string, extra: object = {}): SearchItem => ({
  id,
  mediaType: 'movie',
  title,
  originalTitle: title,
  popularity: 1,
  voteCount: 100,
  voteAverage: 8,
  genreIds: [18],
  overview: '',
  originalLanguage: 'en',
  releaseDate: '2020-01-01',
  adult: false,
  video: false,
  ...extra,
});
const person: SearchItem = {
  id: 1,
  mediaType: 'person',
  name: 'Maveran Person',
  popularity: 1,
  adult: false,
  knownFor: [],
};

it('ranks the close title ahead of people and deduplicates regular and alias results', () => {
  const localized = movie(1, 'Maaveeran', { posterPath: '/poster.jpg' });
  const result = rankTitleResults(
    'maveran',
    [person, localized, movie(2, 'Another Film')],
    [movie(1, 'Maaveeran', { matchScore: 0.98 })],
    filters
  );
  assert.equal(result[0].item, localized);
  assert.equal(result.length, 3);
});

it('applies filters and deduplication to regular and approximate title results', () => {
  const applied = { ...filters, language: 'en', rating: '7' };
  const title = movie(1, 'Maaveeran');
  assert.equal(matchesFilters(person, applied), false);
  assert.equal(matchesFilters(title, { ...filters, yearFrom: '2021' }), false);

  const other = movie(2, 'Another story');
  const results = rankTitleResults(
    'maveran',
    [title, person],
    [title, other, other, movie(3, 'French title', { originalLanguage: 'fr' })],
    applied
  );
  assert.deepEqual(
    results.map(({ item }) => item),
    [title, other]
  );
});

it('keeps exact titles ahead of broader text matches', () => {
  const longer = movie(1, 'The Mad Barber');
  const exact = movie(2, 'Barber');
  const titles = rankTitleResults('barber', [longer, exact], [], filters);
  assert.deepEqual(
    titles.map(({ item }) => item.id),
    [2, 1]
  );
});

it('retains compact non-Latin matches and partial title matches', () => {
  const parasite = movie(496243, 'Parasite', {
    originalTitle: '기생충',
    matchScore: 0.778,
  });
  const ranked = rankTitleResults('기생총', [], [parasite], filters);
  assert.equal(ranked[0].item, parasite);
  const matrix = movie(603, 'The Matrix');
  assert.equal(
    rankTitleResults('matr', [matrix], [], filters)[0].evidence,
    0.9
  );
});

it('recognizes direct ID searches and year lookups', () => {
  for (const lookup of [
    'IMDb:tt0133093',
    'TMDB:603',
    'tvdb:121361',
    'year:1999',
  ])
    assert.equal(isDirectLookup(lookup), true);
  assert.equal(isDirectLookup('a film set in 1999'), false);
});

it('recognizes a typo in the main title when the catalog title has a subtitle', () => {
  const result = movie(13885, 'Sweeney Todd: The Demon Barber of Fleet Street');
  const ranked = rankTitleResults('sweeny todd', [result], [], filters);
  assert.equal(ranked[0].item, result);
});

it('puts a sequel beside the original for a misspelled title', () => {
  const original = movie(350, 'The Devil Wears Prada');
  const sequel = movie(1314481, 'The Devil Wears Prada 2');
  const other = movie(489689, 'Devi Sri Prasad');
  const ranked = rankTitleResults(
    'devli wears prada',
    [original, other],
    [other, sequel, original],
    filters
  );
  assert.deepEqual(
    ranked.map(({ item }) => item),
    [original, sequel, other]
  );
});

it('uses a parenthesized release year to distinguish films with similar titles', () => {
  const original = movie(557, 'Spider-Man', { releaseDate: '2002-05-03' });
  const sequel = movie(558, 'Spider-Man 2', { releaseDate: '2004-06-30' });
  const ranked = rankTitleResults(
    'Spidr-Man (2002)',
    [original],
    [sequel, original],
    filters
  );
  assert.deepEqual(
    ranked.map(({ item }) => item),
    [original]
  );
});
