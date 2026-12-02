import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { collectCatalogRatings } from './refreshSmartRatings';

it('joins real providers by identifier and selects the latest whole-work critic score', async () => {
  const movies = [
    '?item\t?movie\t?imdb',
    '<http://www.wikidata.org/entity/Q1>\t"1"\t"tt123"',
    '<http://www.wikidata.org/entity/Q2>\t"2"\t"tt456"',
    '<http://www.wikidata.org/entity/Q3>\t"2"\t"tt789"',
  ].join('\n');
  const television = [
    '?item\t?tv\t?imdb',
    '<http://www.wikidata.org/entity/Q4>\t"1"\t"tt999"',
  ].join('\n');
  const critics = [
    '?item\t?score\t?reviews\t?date\t?rank',
    '<http://www.wikidata.org/entity/Q1>\t"91%"\t80.0\t"2024-01-01T00:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>\t<http://wikiba.se/ontology#NormalRank>',
    '<http://www.wikidata.org/entity/Q1>\t"94%"\t100.0\t"2026-01-01T00:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>\t<http://wikiba.se/ontology#NormalRank>',
    '<http://www.wikidata.org/entity/Q4>\t"60%"\t\t\t<http://wikiba.se/ontology#NormalRank>',
  ].join('\n');
  const imdb = Readable.from([
    gzipSync(
      'tconst\taverageRating\tnumVotes\ntt123\t8.1\t1500\ntt456\t5.5\t800\ntt999\t7.4\t1234\n'
    ),
  ]);
  assert.deepEqual(
    await collectCatalogRatings(movies, television, critics, imdb),
    [
      {
        key: 'movie:1',
        imdbId: 'tt123',
        imdbRating: 8.1,
        imdbVotes: 1500,
        tomatoScore: 94,
        tomatoReviews: 100,
        tomatoDate: '2026-01-01',
      },
      {
        key: 'tv:1',
        imdbId: 'tt999',
        imdbRating: 7.4,
        imdbVotes: 1234,
        tomatoScore: 60,
        tomatoReviews: null,
        tomatoDate: null,
      },
    ]
  );
});
