import Alert from '@app/components/Common/Alert';
import Button from '@app/components/Common/Button';
import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import useDiscover, { encodeURIExtraParams } from '@app/hooks/useDiscover';
import { Permission, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/24/outline';
import { MediaStatus } from '@server/constants/media';
import { useRouter } from 'next/router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useIntl } from 'react-intl';
import SearchFilterControl, {
  emptySearchFilters,
  type SearchFilters,
} from './SearchFilterControl';
import {
  isDirectLookup,
  rankTitleResults,
  type SearchItem,
} from './titleResults';
import useSearchResponse from './useSearchResponse';

const messages = defineMessages('components.Search', {
  search: 'Search',
  searchresults: 'Search Results',
  matches: 'Matches',
  moreMatches: 'Show more matches',
  fewerResults: 'Show fewer',
  noTitleMatches: 'No matching titles.',
  titleUnavailable: 'Some title matches are temporarily unavailable.',
  imdbAttribution:
    'Information courtesy of IMDb (https://www.imdb.com). Used with permission.',
});

const resultsPerPage = 20;

const ResultControls = ({
  moreLabel,
  onMore,
  onFewer,
  isLoading,
}: {
  moreLabel: string;
  onMore?: () => void;
  onFewer?: () => void;
  isLoading?: boolean;
}) => {
  const intl = useIntl();
  const primary = useRef<HTMLButtonElement>(null);
  if (!onMore && !onFewer) return null;

  const fewerLabel = intl.formatMessage(messages.fewerResults);
  const collapse = () => {
    onFewer?.();
    // Return to the controls after the removed rows leave the layout.
    requestAnimationFrame(() => {
      primary.current?.focus({ preventScroll: true });
      primary.current?.scrollIntoView({ block: 'nearest' });
    });
  };

  return (
    <div className="mt-4 flex flex-wrap items-center gap-2">
      <Button
        ref={primary}
        buttonType="ghost"
        buttonSize="sm"
        onClick={onMore ?? collapse}
        disabled={!!onMore && isLoading}
      >
        {onMore ? <ChevronDownIcon /> : <ChevronUpIcon />}
        <span>{onMore ? moreLabel : fewerLabel}</span>
      </Button>
      {onMore && onFewer && (
        <Button buttonType="ghost" buttonSize="sm" onClick={collapse}>
          <ChevronUpIcon />
          <span>{fewerLabel}</span>
        </Button>
      )}
    </div>
  );
};

const SearchResults = ({
  query,
  filters,
}: {
  query: string;
  filters: SearchFilters;
}) => {
  const intl = useIntl();
  const { hasPermission } = useUser();
  const [matchLimit, setMatchLimit] = useState(resultsPerPage);
  const directLookup = isDirectLookup(query);

  const {
    firstResultData,
    isLoadingInitialData,
    isLoadingMore,
    isReachingEnd,
    titles,
    fetchMore,
    error,
  } = useDiscover<SearchItem>(
    '/api/v1/search',
    { query },
    {
      hideAvailable: false,
      hideBlocklisted: false,
      hideRequested: false,
      initialSize: 1,
      continueThroughHiddenPages: true,
    }
  );
  const suggestionKey =
    !directLookup && filters.type !== 'person' && Array.from(query).length >= 2
      ? `/api/v1/search/suggestions?query=${encodeURIExtraParams(query)}`
      : null;
  const latestSuggestion = useSearchResponse<{
    results: SearchItem[];
    incomplete?: boolean;
  }>(suggestionKey, { retryUnavailable: true });
  const fuzzy = latestSuggestion?.data;
  const unavailable = !!(error || latestSuggestion?.error || fuzzy?.incomplete);
  const fuzzyLoading = !!suggestionKey && !latestSuggestion;
  const canViewBlocklisted = hasPermission(
    [Permission.MANAGE_BLOCKLIST, Permission.VIEW_BLOCKLIST],
    { type: 'or' }
  );
  const visible = useCallback(
    (items: SearchItem[]) =>
      items.filter(
        (item) =>
          canViewBlocklisted ||
          item.mediaType === 'person' ||
          item.mediaInfo?.status !== MediaStatus.BLOCKLISTED
      ),
    [canViewBlocklisted]
  );
  const ranked = useMemo(
    () =>
      rankTitleResults(
        query,
        visible(titles),
        visible(fuzzy?.results ?? []),
        filters
      ),
    [query, titles, fuzzy?.results, filters, visible]
  );
  const titlesLoading =
    (isLoadingInitialData && !firstResultData) || fuzzyLoading;

  const shownTitles = ranked.slice(0, matchLimit).map(({ item }) => item);
  const hasMoreTitlePages = !isReachingEnd && !!firstResultData;
  const showMoreMatches = () => {
    const nextLimit = matchLimit + resultsPerPage;
    setMatchLimit(nextLimit);
    if (nextLimit > ranked.length && hasMoreTitlePages) fetchMore();
  };

  return (
    <section aria-labelledby="title-matches">
      <div className="slider-header flex-wrap items-baseline gap-x-4 gap-y-1">
        <h3 id="title-matches" className="slider-title">
          {intl.formatMessage(messages.matches)}
        </h3>
      </div>
      {unavailable && (
        <Alert type="warning">
          {intl.formatMessage(messages.titleUnavailable)}
        </Alert>
      )}
      {!shownTitles.length && !titlesLoading && !unavailable && (
        <p className="text-sm text-gray-400">
          {intl.formatMessage(messages.noTitleMatches)}
        </p>
      )}
      <ListView
        items={shownTitles}
        stableItemKeys
        placeholderCount={6}
        isLoading={!shownTitles.length && titlesLoading}
      />
      <ResultControls
        moreLabel={intl.formatMessage(messages.moreMatches)}
        onMore={
          ranked.length > shownTitles.length || hasMoreTitlePages
            ? showMoreMatches
            : undefined
        }
        onFewer={
          matchLimit > resultsPerPage
            ? () => setMatchLimit(resultsPerPage)
            : undefined
        }
        isLoading={isLoadingMore}
      />
      {!!fuzzy?.results.length && (
        <p className="mt-4 text-xs text-gray-400">
          {intl.formatMessage(messages.imdbAttribution)}
        </p>
      )}
    </section>
  );
};

const Search = () => {
  const intl = useIntl();
  const router = useRouter();
  const [filters, setFilters] = useState(emptySearchFilters);
  const query =
    typeof router.query.query === 'string' ? router.query.query.trim() : '';
  return (
    <>
      <PageTitle title={intl.formatMessage(messages.search)} />
      <div className="mb-5 mt-1">
        <Header>{intl.formatMessage(messages.searchresults)}</Header>
      </div>
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <SearchFilterControl
          filters={filters}
          onChange={(changes) =>
            setFilters((previous) => ({ ...previous, ...changes }))
          }
        />
      </div>
      {query && <SearchResults key={query} query={query} filters={filters} />}
    </>
  );
};
export default Search;
