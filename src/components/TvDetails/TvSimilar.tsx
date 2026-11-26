import SimilarTitles from '@app/components/SimilarTitles';
import defineMessages from '@app/utils/defineMessages';
import { useRouter } from 'next/router';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.TvDetails', {
  moreLikeThis: 'More like this',
});

const TvSimilar = () => {
  const { query } = useRouter();
  const intl = useIntl();

  return typeof query.tvId === 'string' ? (
    <SimilarTitles
      key={query.tvId}
      id={query.tvId}
      mediaType="tv"
      title={intl.formatMessage(messages.moreLikeThis)}
    />
  ) : null;
};

export default TvSimilar;
