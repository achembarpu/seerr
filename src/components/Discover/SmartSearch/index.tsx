import Alert from '@app/components/Common/Alert';
import Button from '@app/components/Common/Button';
import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import SearchFilterControl, {
  emptySearchFilters,
  type SearchFilters,
} from '@app/components/Search/SearchFilterControl';
import { serializeSmartSearchParams } from '@app/components/Search/smartSearchQuery';
import type { SearchItem } from '@app/components/Search/titleResults';
import useSearchResponse from '@app/components/Search/useSearchResponse';
import useDebouncedSearchInput from '@app/hooks/useDebouncedSearchInput';
import useSettings from '@app/hooks/useSettings';
import { Permission, useUser } from '@app/hooks/useUser';
import globalMessages from '@app/i18n/globalMessages';
import defineMessages from '@app/utils/defineMessages';
import {
  ArrowPathIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/24/outline';
import { MediaStatus } from '@server/constants/media';
import type {
  InferredFilterKey,
  InferredSearchFilters,
} from '@server/lib/smartSearch/types';
import axios from 'axios';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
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
  smartWarming: 'Warming up Smart Search…',
});

type SmartSearchResponse =
  | { enabled: true; warming: true }
  | {
      enabled: boolean;
      warming?: false;
      ready: boolean;
      inferredFilters?: InferredSearchFilters;
      results: SearchItem[];
    };

const inferredKeys = {
  type: 'mediaType',
  language: 'originalLanguage',
  genre: 'genre',
  yearFrom: 'yearFrom',
  yearTo: 'yearTo',
} as const satisfies Partial<Record<keyof SearchFilters, InferredFilterKey>>;
const inferredFields = Object.entries(inferredKeys) as [
  keyof typeof inferredKeys,
  InferredFilterKey,
][];
const validYear = (year: string) =>
  !year ||
  (/^[0-9]{4}$/.test(year) && Number(year) >= 1870 && Number(year) <= 2200);

const SmartSearchForm = () => {
  const intl = useIntl();
  const router = useRouter();
  const { hasPermission } = useUser();
  const query =
    typeof router.query.query === 'string'
      ? router.query.query.trim().slice(0, 500)
      : '';
  const [filters, setFilters] = useState(emptySearchFilters);
  const [ignored, setIgnored] = useState<{
    query: string;
    keys: InferredFilterKey[];
  }>();
  const [inferred, setInferred] = useState<{
    query: string;
    values?: InferredSearchFilters;
  }>();
  const [attempt, setAttempt] = useState(0);
  const [warming, setWarming] = useState(true);

  const ignoredKeys = ignored?.query === query ? ignored.keys : [];
  useEffect(() => {
    setIgnored((previous) =>
      previous?.query === query ? previous : undefined
    );
  }, [query]);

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
  if (ignoredKeys.length) params.set('ignoreInferred', ignoredKeys.join(','));
  const validYears =
    validYear(filters.yearFrom) &&
    validYear(filters.yearTo) &&
    (!filters.yearFrom ||
      !filters.yearTo ||
      filters.yearFrom <= filters.yearTo);
  const descriptionKey =
    query && validYears
      ? `/api/v1/search/smart?${serializeSmartSearchParams(params)}`
      : null;
  const response = useSearchResponse<SmartSearchResponse>(
    descriptionKey,
    attempt
  );
  const data = response?.data;
  const waiting = data?.warming === true;
  const results = data && 'results' in data ? data : undefined;
  const isSearching = !!descriptionKey && !response;
  const hasSearch = descriptionKey !== null;
  const isPreparing = (!hasSearch && warming) || waiting;
  useEffect(() => {
    if (hasSearch ? !waiting : !warming) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const ready = () => {
      if (controller.signal.aborted) return;
      if (waiting) setAttempt((previous) => previous + 1);
      setWarming(false);
    };
    const prepare = async () => {
      try {
        const { status } = await axios.post(
          '/api/v1/search/smart/warmup',
          null,
          {
            signal: controller.signal,
          }
        );
        if (controller.signal.aborted) return;
        if (status === 202) {
          timer = setTimeout(() => void prepare(), 250);
          return;
        }
        ready();
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(ready, 500);
      }
    };
    void prepare();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [hasSearch, waiting, warming]);
  useEffect(() => {
    if (results?.ready) setInferred({ query, values: results.inferredFilters });
  }, [query, results]);

  const inferredValues =
    inferred?.query === query ? inferred.values : undefined;
  const displayFilters = { ...filters };
  for (const [field, key] of inferredFields) {
    if (!filters[field] && !ignoredKeys.includes(key))
      displayFilters[field] = String(inferredValues?.[key] ?? '');
  }

  const updateFilters = (changes: Partial<SearchFilters>) => {
    setFilters((previous) => ({ ...previous, ...changes }));
    setIgnored((previous) => {
      const keys = new Set(previous?.query === query ? previous.keys : []);
      for (const [field, key] of inferredFields) {
        if (changes[field] === '') keys.add(key);
        else if (changes[field]) keys.delete(key);
      }
      return { query, keys: [...keys].sort() };
    });
  };
  const { input, submit } = useDebouncedSearchInput(
    query,
    router.asPath,
    (nextQuery) => {
      if (nextQuery === query) {
        if (
          !isPreparing &&
          query &&
          response &&
          (response.error || !results?.ready)
        )
          setAttempt((previous) => previous + 1);
        return;
      }
      void router.replace(
        {
          pathname: router.pathname,
          query: nextQuery ? { query: nextQuery } : {},
        },
        undefined,
        { shallow: true, scroll: false }
      );
    }
  );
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
            submit();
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
            {...input}
          />
          <Button
            type="submit"
            buttonType="primary"
            disabled={!input.value.trim()}
          >
            <MagnifyingGlassIcon aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">
              {intl.formatMessage(messages.search)}
            </span>
          </Button>
        </form>
        <SearchFilterControl
          filters={displayFilters}
          onChange={updateFilters}
          showPeople={false}
          showShorts
        />
      </div>
      {(query || isPreparing) && (
        <section aria-label={intl.formatMessage(messages.matches)}>
          {(isPreparing || isSearching) && (
            <p
              role="status"
              className="mb-3 inline-flex items-center gap-2 text-sm text-gray-400"
            >
              <ArrowPathIcon
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {intl.formatMessage(
                isPreparing ? messages.smartWarming : messages.smartSearching
              )}
            </p>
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
