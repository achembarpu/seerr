import ShowMoreCard from '@app/components/MediaSlider/ShowMoreCard';
import PersonCard from '@app/components/PersonCard';
import Slider from '@app/components/Slider';
import TitleCard from '@app/components/TitleCard';
import useSettings from '@app/hooks/useSettings';
import { useUser } from '@app/hooks/useUser';
import { isMediaAvailable } from '@app/utils/mediaAvailability';
import {
  ArrowPathIcon,
  ArrowRightCircleIcon,
} from '@heroicons/react/24/outline';
import { MediaStatus } from '@server/constants/media';
import { Permission } from '@server/lib/permissions';
import type {
  MatchExplanation,
  MovieResult,
  PersonResult,
  TvResult,
} from '@server/models/Search';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import useSWRInfinite from 'swr/infinite';

interface MixedResult {
  page: number;
  totalResults: number;
  totalPages: number;
  results: (TvResult | MovieResult | PersonResult)[];
  basis?: MatchExplanation['basis'] | 'none';
}

interface MediaSliderProps {
  title: string;
  url: string;
  linkUrl?: string;
  sliderKey: string;
  hideWhenEmpty?: boolean;
  maxItems?: number;
  initialSize?: number;
  extraParams?: string;
  onNewTitles?: (titleCount: number) => void;
  emptyMessage?: (basis: MixedResult['basis']) => string;
  errorMessage?: string;
  loadingMessage?: string;
  recommendationFeedback?: boolean;
}

const MediaSlider = ({
  title,
  url,
  linkUrl,
  extraParams,
  sliderKey,
  hideWhenEmpty = false,
  maxItems = 20,
  initialSize = 1,
  onNewTitles,
  emptyMessage,
  errorMessage,
  loadingMessage,
  recommendationFeedback = false,
}: MediaSliderProps) => {
  const settings = useSettings();
  const { hasPermission } = useUser();
  const requestKey = `${url}?${extraParams ?? ''}`;
  const [nearEndKey, setNearEndKey] = useState<string>();
  const nearEnd = nearEndKey === requestKey;
  const onNearEnd = useCallback(() => setNearEndKey(requestKey), [requestKey]);
  const { data, error, isValidating, mutate, setSize, size } =
    useSWRInfinite<MixedResult>(
      (pageIndex: number, previousPageData: MixedResult | null) => {
        if (previousPageData && pageIndex + 1 > previousPageData.totalPages) {
          return null;
        }
        return `${url}?page=${pageIndex + 1}${
          extraParams ? `&${extraParams}` : ''
        }`;
      },
      {
        initialSize,
        revalidateFirstPage: false,
      }
    );

  let titles = (data ?? []).reduce(
    (a, v) => [...a, ...v.results],
    [] as (MovieResult | TvResult | PersonResult)[]
  );

  if (settings.currentSettings.hideAvailable) {
    titles = titles.filter(
      (i) =>
        !(i.mediaType === 'movie' || i.mediaType === 'tv') ||
        !isMediaAvailable(i.mediaInfo)
    );
  }

  if (settings.currentSettings.hideBlocklisted) {
    titles = titles.filter(
      (i) =>
        !(i.mediaType === 'movie' || i.mediaType === 'tv') ||
        i.mediaInfo?.status !== MediaStatus.BLOCKLISTED
    );
  }

  if (settings.currentSettings.hideRequested) {
    titles = titles.filter((i) => {
      if (i.mediaType !== 'movie' && i.mediaType !== 'tv') {
        return true;
      }

      return !i.mediaInfo?.hasActiveRequest;
    });
  }

  const blocklistVisibility = hasPermission(
    [Permission.MANAGE_BLOCKLIST, Permission.VIEW_BLOCKLIST],
    { type: 'or' }
  );

  const visibleTitles = titles.filter(
    (title) =>
      blocklistVisibility ||
      (title as TvResult | MovieResult).mediaInfo?.status !==
        MediaStatus.BLOCKLISTED
  );
  const visibleCount = visibleTitles.length;
  useEffect(() => {
    if (
      data &&
      data.length === size &&
      (visibleCount < maxItems ||
        (!!linkUrl && nearEnd && visibleCount < maxItems + 4)) &&
      size < 5 &&
      !isValidating &&
      !error &&
      (data[data.length - 1]?.totalPages ?? 0) > size
    ) {
      setSize(size + 1);
    }

    if (onNewTitles) {
      // We aren't reporting all titles. We just want to know if there are any titles
      // at all for our purposes.
      onNewTitles(visibleCount);
    }
  }, [
    visibleCount,
    maxItems,
    linkUrl,
    nearEnd,
    error,
    isValidating,
    setSize,
    size,
    data,
    onNewTitles,
  ]);
  if (hideWhenEmpty && !visibleTitles.length) return null;
  const isLoading =
    !error &&
    (!data ||
      (!!emptyMessage &&
        !visibleCount &&
        (data[0]?.totalPages ?? 0) > data.length &&
        data.length < 5));
  const refreshRecommendations = recommendationFeedback ? mutate : undefined;

  const finalTitles = visibleTitles.slice(0, maxItems).map((title) => {
    switch (title.mediaType) {
      case 'movie':
        return (
          <TitleCard
            key={`${title.mediaType}:${title.id}`}
            id={title.id}
            isAddedToWatchlist={title.mediaInfo?.watchlists?.length ?? 0}
            image={title.posterPath}
            status={title.mediaInfo?.status}
            summary={title.overview}
            matchExplanation={title.matchExplanation}
            onRecommendationFeedbackChanged={refreshRecommendations}
            title={title.title}
            userScore={title.voteAverage}
            year={title.releaseDate}
            mediaType={title.mediaType}
            inProgress={(title.mediaInfo?.downloadStatus ?? []).length > 0}
          />
        );
      case 'tv':
        return (
          <TitleCard
            key={`${title.mediaType}:${title.id}`}
            id={title.id}
            isAddedToWatchlist={title.mediaInfo?.watchlists?.length ?? 0}
            image={title.posterPath}
            status={title.mediaInfo?.status}
            summary={title.overview}
            matchExplanation={title.matchExplanation}
            onRecommendationFeedbackChanged={refreshRecommendations}
            title={title.name}
            userScore={title.voteAverage}
            year={title.firstAirDate}
            mediaType={title.mediaType}
            inProgress={(title.mediaInfo?.downloadStatus ?? []).length > 0}
          />
        );
      case 'person':
        return (
          <PersonCard
            personId={title.id}
            name={title.name}
            profilePath={title.profilePath}
          />
        );
    }
  });

  if (linkUrl && visibleTitles.length > maxItems) {
    finalTitles.push(
      <ShowMoreCard
        url={linkUrl}
        posters={visibleTitles
          .slice(maxItems, maxItems + 4)
          .map((title) =>
            title.mediaType !== 'person' ? title.posterPath : undefined
          )}
      />
    );
  }

  return (
    <>
      <div className="slider-header items-center gap-3 pr-16">
        {linkUrl ? (
          <Link href={linkUrl} className="slider-title min-w-0">
            <span className="truncate">{title}</span>
            <ArrowRightCircleIcon />
          </Link>
        ) : (
          <div className="slider-title">
            <span>{title}</span>
          </div>
        )}
        {isLoading && loadingMessage && (
          <span
            role="status"
            className="flex items-center gap-1.5 text-sm text-gray-400"
          >
            <ArrowPathIcon
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span className="sr-only sm:not-sr-only">{loadingMessage}</span>
          </span>
        )}
      </div>
      <div
        className={
          emptyMessage ? 'min-h-[13.5rem] md:min-h-[16.5rem]' : undefined
        }
      >
        {error && !data && errorMessage ? (
          <p role="status" className="py-6 text-sm text-gray-400">
            {errorMessage}
          </p>
        ) : (
          <Slider
            sliderKey={sliderKey}
            isLoading={isLoading}
            isEmpty={
              !!emptyMessage && !isLoading && !!data && finalTitles.length === 0
            }
            emptyMessage={emptyMessage?.(data?.[0]?.basis)}
            items={finalTitles}
            onNearEnd={linkUrl ? onNearEnd : undefined}
          />
        )}
      </div>
    </>
  );
};

export default MediaSlider;
