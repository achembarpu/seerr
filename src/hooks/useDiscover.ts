import useToasts from '@app/hooks/useToasts';
import globalMessages from '@app/i18n/globalMessages';
import { isMediaAvailable } from '@app/utils/mediaAvailability';
import { MediaStatus } from '@server/constants/media';
import { useEffect, useMemo, useRef } from 'react';
import { useIntl } from 'react-intl';
import useSWRInfinite from 'swr/infinite';
import { usePageCountRestoration } from './useScrollRestoration';
import useSettings from './useSettings';
import { Permission, useUser } from './useUser';

export interface BaseSearchResult<T> {
  page: number;
  totalResults: number;
  totalPages: number;
  results: T[];
}

interface BaseMedia {
  id: number;
  mediaType: string;
  mediaInfo?: {
    status: MediaStatus;
    status4k?: MediaStatus;
    hasActiveRequest?: boolean;
  };
}

interface DiscoverResult<T, S> {
  isLoadingInitialData: boolean;
  isLoadingMore: boolean;
  fetchMore: () => void;
  isEmpty: boolean;
  isReachingEnd: boolean;
  error: unknown;
  titles: T[];
  firstResultData?: BaseSearchResult<T> & S;
  mutate: () => Promise<unknown>;
}

const extraEncodes: [RegExp, string][] = [
  [/\(/g, '%28'],
  [/\)/g, '%29'],
  [/!/g, '%21'],
  [/\*/g, '%2A'],
];

export const encodeURIExtraParams = (string: string): string => {
  let finalString = encodeURIComponent(string);

  extraEncodes.forEach((encode) => {
    finalString = finalString.replace(encode[0], encode[1]);
  });

  return finalString;
};

const useDiscover = <
  T extends BaseMedia,
  S = Record<string, never>,
  O = Record<string, unknown>,
>(
  endpoint: string,
  options?: O,
  {
    hideAvailable = true,
    hideBlocklisted = true,
    hideRequested = true,
    initialSize = 1,
    continueThroughHiddenPages = false,
  } = {}
): DiscoverResult<T, S> => {
  const settings = useSettings();
  const { hasPermission } = useUser();
  const { addToast } = useToasts();
  const intl = useIntl();
  const { data, error, size, setSize, mutate } = useSWRInfinite<
    BaseSearchResult<T> & S
  >(
    (pageIndex: number, previousPageData) => {
      if (previousPageData && pageIndex + 1 > previousPageData.totalPages) {
        return null;
      }

      const params: Record<string, unknown> = {
        page: pageIndex + 1,
        ...options,
      };

      const finalQueryString = Object.keys(params)
        .map(
          (paramKey) =>
            `${paramKey}=${encodeURIExtraParams(params[paramKey] as string)}`
        )
        .join('&');

      return `${endpoint}?${finalQueryString}`;
    },
    {
      initialSize,
      revalidateFirstPage: false,
      dedupingInterval: 30000,
      revalidateOnFocus: false,
    }
  );

  const fetchingMore = useRef(false);

  const isLoadingFirstPage = !data && !error;
  const isLoadingMore =
    isLoadingFirstPage ||
    (!error &&
      !!data &&
      size > data.length &&
      (data[data.length - 1]?.totalPages ?? 0) > data.length);

  usePageCountRestoration(size, setSize, isLoadingMore);

  const shouldHideAvailable =
    settings.currentSettings.hideAvailable && hideAvailable;
  const shouldHideBlocklisted =
    settings.currentSettings.hideBlocklisted &&
    hideBlocklisted &&
    hasPermission(Permission.MANAGE_BLOCKLIST);
  const shouldHideRequested =
    settings.currentSettings.hideRequested && hideRequested;
  const titles = useMemo(() => {
    const resultIds = new Set<string>();
    const results: T[] = [];
    for (const page of data ?? []) {
      for (const item of page.results) {
        const key = `${item.mediaType}:${item.id}`;
        if (resultIds.has(key)) continue;
        resultIds.add(key);
        if (item.mediaType === 'movie' || item.mediaType === 'tv') {
          if (shouldHideAvailable && isMediaAvailable(item.mediaInfo)) continue;
          if (
            shouldHideBlocklisted &&
            item.mediaInfo?.status === MediaStatus.BLOCKLISTED
          )
            continue;
          if (shouldHideRequested && item.mediaInfo?.hasActiveRequest) continue;
        }
        results.push(item);
      }
    }
    return results;
  }, [data, shouldHideAvailable, shouldHideBlocklisted, shouldHideRequested]);

  const isReachingEnd =
    (!continueThroughHiddenPages &&
      !!data &&
      (data[data.length - 1]?.results.length ?? 0) < 20) ||
    (!!data && (data[data.length - 1]?.totalPages ?? 0) <= data.length);
  const isLoadingInitialData =
    isLoadingFirstPage || (titles.length === 0 && isLoadingMore);
  const isEmpty = !isLoadingInitialData && titles.length === 0 && isReachingEnd;

  const fetchMore = () => {
    if (fetchingMore.current || isLoadingMore || isReachingEnd || error) return;
    fetchingMore.current = true;
    void setSize(size + 1).then(
      () => {
        fetchingMore.current = false;
      },
      () => {
        fetchingMore.current = false;
      }
    );
  };

  useEffect(() => {
    if (error && titles.length) {
      addToast(intl.formatMessage(globalMessages.error), {
        appearance: 'error',
        autoDismiss: true,
      });
      console.error('Error while fetching discover titles:', error);
    }
  }, [data, error, addToast, intl, titles.length]);

  return {
    isLoadingInitialData,
    isLoadingMore,
    fetchMore,
    isEmpty,
    isReachingEnd,
    error: error && titles.length ? null : error,
    titles,
    firstResultData: data?.[0],
    mutate,
  };
};

export default useDiscover;
