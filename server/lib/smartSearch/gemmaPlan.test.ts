import assert from 'node:assert/strict';
import { it } from 'node:test';
import { catalogSearchQuery } from './catalogSearch';
import { planGemmaSearch } from './gemmaPlan';

it('uses the catalog genre belonging to the selected media type', () => {
  const tv = catalogSearchQuery(
    planGemmaSearch(
      'recent science fiction series about rebuilding after a disaster',
      'en'
    ),
    {}
  );
  assert.equal(tv.filters.mediaType, 'tv');
  assert.equal(tv.filters.genre, 10765);
  assert.equal(
    planGemmaSearch('science fiction films about friendship', 'en').genreHint,
    878
  );
  assert.equal(
    planGemmaSearch('romantic series about friendship', 'en').genreHint,
    undefined
  );
  assert.equal(
    planGemmaSearch('science fiction about friendship', 'en', 'tv').genreHint,
    10765
  );
});
