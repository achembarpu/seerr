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

it('recognizes German animated series without a model call', () => {
  const intent = catalogSearchQuery(
    planGemmaSearch(
      'gemütliche Zeichentrickserien mit Tieren und kleinen Alltagsabenteuern',
      'de'
    ),
    {}
  );
  assert.equal(intent.filters.mediaType, 'tv');
  assert.equal(intent.filters.genre, 16);
});

it('keeps national cinema preferences out of hard catalog filters', () => {
  const plan = planGemmaSearch(
    'gentle Korean movies about unlikely friendship',
    'en'
  );
  const soft = catalogSearchQuery(plan, {});
  assert.equal(soft.preferredOriginalLanguage, 'ko');
  assert.equal(soft.filters.language, undefined);
  assert.equal(soft.inferredFilters.originalLanguage, undefined);

  const override = catalogSearchQuery(plan, { language: 'ja' });
  assert.equal(override.filters.language, 'ja');
  assert.equal(override.preferredOriginalLanguage, undefined);
  assert.equal(
    catalogSearchQuery(plan, {}, { ignoreInferred: ['originalLanguage'] })
      .preferredOriginalLanguage,
    undefined
  );
});

it('distinguishes explicit original audio from setting, characters and translations', () => {
  const hard = planGemmaSearch(
    'movies about a French chef, originally in Korean with Japanese subtitles',
    'en'
  );
  assert.equal(catalogSearchQuery(hard, {}).filters.language, 'ko');
  assert.equal(
    catalogSearchQuery(hard, { language: 'fr' }).filters.language,
    'fr'
  );
  assert.equal(hard.preferredOriginalLanguage, undefined);

  for (const query of [
    'films set in Korea about two friends',
    'films about Korean children who become friends',
    'Korean or American co-productions about identity',
    'Japanese or Korean movies about friendship',
    'films about a friendship, originally in Korean, or Japanese',
    'films with Korean subtitles about friendship',
    'films in Korean subtitles about friendship',
    'films dubbed in Korean about friendship',
    'films in Korean dubbing about friendship',
    'not a Korean film',
  ]) {
    const plan = planGemmaSearch(query, 'en');
    assert.equal(plan.originalLanguage, undefined, query);
    assert.equal(plan.preferredOriginalLanguage, undefined, query);
  }
});
