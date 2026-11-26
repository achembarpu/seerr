import SimilarTitles from '@app/components/SimilarTitles';
import defineMessages from '@app/utils/defineMessages';
import { useRouter } from 'next/router';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MovieDetails', {
  moreLikeThis: 'More like this',
});

const MovieSimilar = () => {
  const { query } = useRouter();
  const intl = useIntl();

  return typeof query.movieId === 'string' ? (
    <SimilarTitles
      key={query.movieId}
      id={query.movieId}
      mediaType="movie"
      title={intl.formatMessage(messages.moreLikeThis)}
    />
  ) : null;
};

export default MovieSimilar;
