import Alert from '@app/components/Common/Alert';
import Button from '@app/components/Common/Button';
import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import SearchFilterControl, {
  emptySearchFilters,
} from '@app/components/Search/SearchFilterControl';
import { serializeSmartSearchParams } from '@app/components/Search/smartSearchQuery';
import type { SearchItem } from '@app/components/Search/titleResults';
import useSearchResponse from '@app/components/Search/useSearchResponse';
import useSettings from '@app/hooks/useSettings';
import { Permission, useUser } from '@app/hooks/useUser';
import globalMessages from '@app/i18n/globalMessages';
import defineMessages from '@app/utils/defineMessages';
import {
  ArrowPathIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/24/outline';
import { MediaStatus } from '@server/constants/media';
import type { QueryFormat } from '@server/lib/smartSearch/types';
import axios from 'axios';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.Search', {
  search: 'Search',
  matches: 'Matches',
  smartPlaceholder: 'Search by description, mood, or genre',
  smartDisabled: 'Smart Search is disabled in Search Settings.',
  noSmartMatches: 'No matches found.',
  descriptionUnavailable: 'Description search is temporarily unavailable.',
  smartLoading: 'The search index is still getting ready.',
  smartSearching: 'Searching descriptions…',
  inferredMovie: 'Movies',
  inferredSeries: 'Series',
  inferredShorts: 'Short films',
  inferredFilters: 'Interpreted as:',
  removeInferredFilter: 'Remove inferred filter: {filter}',
});

const formatLabels = {
  movie: messages.inferredMovie,
  tv: messages.inferredSeries,
  short: messages.inferredShorts,
} satisfies Record<Exclude<QueryFormat, 'any'>, unknown>;

interface SmartSearchResponse {
  enabled: boolean;
  ready: boolean;
  inferredFormat?: QueryFormat;
  results: SearchItem[];
}

const SmartSearchForm = () => {
  const intl = useIntl();
  const router = useRouter();
  const { hasPermission } = useUser();
  const query =
    typeof router.query.query === 'string'
      ? router.query.query.trim().slice(0, 500)
      : '';
  const [draft, setDraft] = useState(query);
  const [filters, setFilters] = useState(emptySearchFilters);
  const [dismissedFormat, setDismissedFormat] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const warmingRequested = useRef(false);

  useEffect(() => {
    if (warmingRequested.current) return;
    warmingRequested.current = true;
    // Search still works with the normal deadline if the warmup fails.
    void axios.post('/api/v1/search/smart/warmup').catch(() => undefined);
  }, []);

  useEffect(() => setDraft(query), [query]);

  const formatDismissed = dismissedFormat === query;
  const params = new URLSearchParams({ query });
  for (const [key, value] of Object.entries({
    mediaType: filters.type,
    originalLanguage: filters.language,
    yearFrom: filters.yearFrom,
    yearTo: filters.yearTo,
    minRating: filters.rating,
    minVotes: filters.votes,
    genre: filters.genre,
  }))
    if (value) params.set(key, value);
  if (formatDismissed) params.set('inferMediaType', 'false');
  const descriptionKey = query
    ? `/api/v1/search/smart?${serializeSmartSearchParams(params)}`
    : null;
  const response = useSearchResponse<SmartSearchResponse>(
    descriptionKey,
    attempt
  );
  const results = response?.data;
  const isSearching = !!descriptionKey && !response;
  const inferredFormat = !formatDismissed ? results?.inferredFormat : undefined;
  const inferredLabel =
    inferredFormat && inferredFormat !== 'any'
      ? intl.formatMessage(formatLabels[inferredFormat])
      : undefined;
  const showBlocked = hasPermission(
    [Permission.MANAGE_BLOCKLIST, Permission.VIEW_BLOCKLIST],
    { type: 'or' }
  );
  const titles = results?.results.filter(
    (item) =>
      item.mediaType !== 'person' &&
      (showBlocked || item.mediaInfo?.status !== MediaStatus.BLOCKLISTED)
  );

  return (
    <>
      <div className="mb-6 flex max-w-3xl flex-col items-start gap-3 sm:flex-row sm:items-center">
        <form
          role="search"
          aria-label={intl.formatMessage(globalMessages.smartSearch)}
          className="flex w-full min-w-0 flex-1 items-stretch gap-2 sm:w-auto"
          onSubmit={(event) => {
            event.preventDefault();
            const nextQuery = draft.trim();
            if (!nextQuery) return;
            if (nextQuery === query) {
              setAttempt((previous) => previous + 1);
            } else {
              setDismissedFormat(undefined);
              void router.push(
                { pathname: router.pathname, query: { query: nextQuery } },
                undefined,
                { shallow: true, scroll: false }
              );
            }
          }}
        >
          <label htmlFor="smart-search-field" className="sr-only">
            {intl.formatMessage(globalMessages.smartSearch)}
          </label>
          <input
            id="smart-search-field"
            type="search"
            autoComplete="off"
            maxLength={500}
            placeholder={intl.formatMessage(messages.smartPlaceholder)}
            className="min-w-0 flex-1 rounded-md border border-gray-600 bg-gray-900/80 px-3 py-2 text-sm text-white placeholder-gray-300 focus:border-indigo-500 focus:ring-indigo-500 sm:text-base"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" buttonType="primary" disabled={!draft.trim()}>
            <MagnifyingGlassIcon aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">
              {intl.formatMessage(messages.search)}
            </span>
          </Button>
        </form>
        <SearchFilterControl
          filters={filters}
          setFilters={setFilters}
          showPeople={false}
        />
      </div>
      {query && (
        <section aria-label={intl.formatMessage(messages.matches)}>
          {isSearching && (
            <p
              role="status"
              className="mb-3 inline-flex items-center gap-2 text-sm text-gray-400"
            >
              <ArrowPathIcon
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {intl.formatMessage(messages.smartSearching)}
            </p>
          )}
          {inferredLabel && (
            <div className="mb-3 flex flex-wrap gap-2">
              <span className="self-center text-sm text-gray-400">
                {intl.formatMessage(messages.inferredFilters)}
              </span>
              <button
                type="button"
                className="rounded-full bg-gray-700 px-3 py-1 text-sm text-gray-100 hover:bg-gray-600"
                aria-label={intl.formatMessage(messages.removeInferredFilter, {
                  filter: inferredLabel,
                })}
                onClick={() => setDismissedFormat(query)}
              >
                {inferredLabel} ×
              </button>
            </div>
          )}
          {response?.error && (
            <Alert type="warning">
              {intl.formatMessage(messages.descriptionUnavailable)}
            </Alert>
          )}
          {results?.enabled === false && (
            <Alert type="info">
              {intl.formatMessage(messages.smartDisabled)}
            </Alert>
          )}
          {results?.enabled && !titles?.length && (
            <p role="status" className="mb-3 text-sm text-gray-400">
              {intl.formatMessage(
                results.ready ? messages.noSmartMatches : messages.smartLoading
              )}
            </p>
          )}
          <ListView
            items={titles}
            stableItemKeys
            placeholderCount={6}
            isLoading={isSearching}
          />
        </section>
      )}
    </>
  );
};

const SmartSearch = () => {
  const intl = useIntl();
  const { currentSettings } = useSettings();
  const title = intl.formatMessage(globalMessages.smartSearch);

  return (
    <>
      <PageTitle title={title} />
      <div className="mb-5 mt-1">
        <Header>{title}</Header>
      </div>
      {currentSettings.smartSearch ? (
        <SmartSearchForm />
      ) : (
        <Alert type="info">{intl.formatMessage(messages.smartDisabled)}</Alert>
      )}
    </>
  );
};

export default SmartSearch;
