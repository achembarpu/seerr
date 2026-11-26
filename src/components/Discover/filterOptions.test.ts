import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countActiveFilters, prepareFilterValues } from './filterOptions';

describe('discover filter options', () => {
  it('keeps supported values and infers the certification mode', () => {
    assert.deepEqual(
      prepareFilterValues({
        genre: '28,12',
        certification: 'PG-13',
        certificationCountry: 'US',
        keywords: '',
        ignored: 'value',
      }),
      {
        genre: '28,12',
        certification: 'PG-13',
        certificationCountry: 'US',
        certificationMode: 'exact',
      }
    );
    assert.equal(
      prepareFilterValues({ certificationGte: 'PG' }).certificationMode,
      'range'
    );
  });

  it('counts grouped ranges and certification as single filters', () => {
    assert.equal(
      countActiveFilters({
        voteAverageGte: '6',
        voteAverageLte: '9',
        certification: 'PG-13',
        certificationCountry: 'US',
        certificationMode: 'exact',
        genre: '28',
      }),
      3
    );
  });

  it('rejects non-string query values', () => {
    assert.throws(() => prepareFilterValues({ genre: ['28', '12'] }));
  });
});
