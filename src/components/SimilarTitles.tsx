import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import PageTitle from '@app/components/Common/PageTitle';
import useDiscover from '@app/hooks/useDiscover';
import useSettings from '@app/hooks/useSettings';
import { Permission, useUser } from '@app/hooks/useUser';
import ErrorPage from '@app/pages/_error';
import { MediaStatus } from '@server/constants/media';
import type { MovieDetails } from '@server/models/Movie';
import type { MovieResult, TvResult } from '@server/models/Search';
import type { TvDetails } from '@server/models/Tv';
import Link from 'next/link';
import useSWR from 'swr';

interface SimilarTitlesProps {
  id: string;
  mediaType: 'movie' | 'tv';
  title: string;
}

const SimilarTitles = ({ id, mediaType, title }: SimilarTitlesProps) => {
  const { currentSettings } = useSettings();
  const { hasPermission } = useUser();
  const { data: source } = useSWR<MovieDetails | TvDetails>(
    `/api/v1/${mediaType}/${id}`
  );
  const { error, fetchMore, isLoadingMore, isReachingEnd, titles } =
    useDiscover<MovieResult | TvResult>(
      '/api/v1/search/smart/similar',
      { mediaType, id },
      {
        initialSize: 1,
        hideBlocklisted: false,
        continueThroughHiddenPages: true,
      }
    );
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
  const sourceTitle =
    source && ('title' in source ? source.title : source.name);

  if (error) {
    return <ErrorPage statusCode={500} />;
  }

  return (
    <>
      <PageTitle title={[title, sourceTitle]} />
      <div className="mb-5 mt-1">
        <Header
          subtext={
            sourceTitle && (
              <Link href={`/${mediaType}/${id}`} className="hover:underline">
                {sourceTitle}
              </Link>
            )
          }
        >
          {title}
        </Header>
      </div>
      <ListView
        items={visibleTitles}
        isEmpty={isReachingEnd && visibleTitles.length === 0}
        isLoading={isLoadingMore}
        isReachingEnd={isReachingEnd}
        onScrollBottom={fetchMore}
        stableItemKeys
      />
    </>
  );
};

export default SimilarTitles;
