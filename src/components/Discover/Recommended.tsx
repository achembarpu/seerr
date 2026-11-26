import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import { sliderTitles } from '@app/components/Discover/constants';
import recommendationMessages from '@app/components/Discover/recommendationMessages';
import useDiscover from '@app/hooks/useDiscover';
import useSettings from '@app/hooks/useSettings';
import { Permission, useUser } from '@app/hooks/useUser';
import { MediaStatus } from '@server/constants/media';
import type {
  MatchExplanation,
  MovieResult,
  TvResult,
} from '@server/models/Search';
import { useIntl } from 'react-intl';

const RecommendedList = () => {
  const intl = useIntl();
  const { currentSettings } = useSettings();
  const { hasPermission } = useUser();
  const {
    error,
    fetchMore,
    firstResultData,
    isLoadingMore,
    isReachingEnd,
    mutate,
    titles,
  } = useDiscover<
    MovieResult | TvResult,
    { basis: MatchExplanation['basis'] | 'none' }
  >('/api/v1/search/smart/recommendations', undefined, {
    initialSize: 1,
    hideBlocklisted: false,
    continueThroughHiddenPages: true,
  });
  const showBlocklisted =
    !currentSettings.hideBlocklisted &&
    hasPermission([Permission.MANAGE_BLOCKLIST, Permission.VIEW_BLOCKLIST], {
      type: 'or',
    });
  const visibleTitles = showBlocklisted
    ? titles
    : titles.filter(
        ({ mediaInfo }) => mediaInfo?.status !== MediaStatus.BLOCKLISTED
      );

  if (error) {
    return (
      <p role="status" className="py-6 text-sm text-gray-400">
        {intl.formatMessage(recommendationMessages.recommendationsUnavailable)}
      </p>
    );
  }

  return (
    <ListView
      items={visibleTitles}
      isEmpty={isReachingEnd && visibleTitles.length === 0}
      emptyMessage={intl.formatMessage(
        firstResultData?.basis === 'none'
          ? recommendationMessages.noRecommendationSeeds
          : recommendationMessages.noVisibleRecommendations
      )}
      isLoading={isLoadingMore}
      isReachingEnd={isReachingEnd}
      onScrollBottom={fetchMore}
      onRecommendationFeedbackChanged={mutate}
      stableItemKeys
    />
  );
};

const Recommended = () => {
  const intl = useIntl();
  const { currentSettings } = useSettings();
  const title = intl.formatMessage(sliderTitles.smartRecommendations);

  return (
    <>
      <PageTitle title={title} />
      <div className="mb-5 mt-1">
        <Header>{title}</Header>
      </div>
      {currentSettings.smartSearch ? (
        <RecommendedList />
      ) : (
        <ListView
          isEmpty
          emptyMessage={intl.formatMessage(
            recommendationMessages.recommendationsDisabled
          )}
        />
      )}
    </>
  );
};

export default Recommended;
