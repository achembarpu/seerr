import Button from '@app/components/Common/Button';
import Tooltip from '@app/components/Common/Tooltip';
import { genres } from '@app/i18n/mediaGenres';
import defineMessages from '@app/utils/defineMessages';
import { InformationCircleIcon } from '@heroicons/react/24/outline';
import type { MatchExplanation } from '@server/models/Search';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.TitleCard.MatchReason', {
  label: 'Why did {title} match?',
  recommendationLabel: 'Why was {title} recommended?',
  requested: 'Based on your request for {title}',
  watchlist: 'Because {title} is on your watchlist',
  catalog: 'Based on catalog ratings and popularity',
  watched: 'Because you watched {title}',
  preferred: 'Because you asked for more like {title}',
  library: 'Similar to {title} in your library',
  similar: 'Similar to {title}',
  description: 'The story matches your search',
  lexical: 'The title or synopsis contains your search terms',
  keywords: 'Its topics match your search',
  related: 'Recommended by TMDB',
  mentions: 'The synopsis mentions {terms}',
  topics: 'Shared topics include {topics}',
  genres: 'Both share {genres}',
});

const genreNames = new Map<number, string>(genres);
const seedReasons = {
  requests: messages.requested,
  watchlist: messages.watchlist,
  catalog: messages.catalog,
  library: messages.library,
  history: messages.watched,
  feedback: messages.preferred,
};

const MatchReason = ({
  explanation,
  title,
  isTouch,
}: {
  explanation: MatchExplanation;
  title: string;
  isTouch: boolean;
}) => {
  const intl = useIntl();
  const { seedTitle, basis, terms, topics, description, lexical, tmdb } =
    explanation;
  const isRecommendation = !!(seedTitle || basis || tmdb === 'related');
  const reason = seedTitle
    ? intl.formatMessage(basis ? seedReasons[basis] : messages.similar, {
        title: seedTitle,
      })
    : basis === 'catalog'
      ? intl.formatMessage(messages.catalog)
      : terms?.length
        ? intl.formatMessage(messages.mentions, {
            terms: intl.formatList(
              terms.slice(0, 2).map((term) => `“${term}”`)
            ),
          })
        : description
          ? intl.formatMessage(messages.description)
          : lexical
            ? intl.formatMessage(messages.lexical)
            : tmdb
              ? intl.formatMessage(
                  tmdb === 'related' ? messages.related : messages.keywords
                )
              : undefined;
  if (!reason) return null;

  let clue: string | undefined;
  if (seedTitle && topics?.length) {
    clue = intl.formatMessage(messages.topics, {
      topics: intl.formatList(topics.slice(0, 2)),
    });
  } else if (seedTitle) {
    const commonGenres = (explanation.sharedGenreIds ?? [])
      // Drama alone offers little insight into why two titles match.
      .filter((id) => id !== 18)
      .flatMap((id) => genreNames.get(id)?.replace(/ \(TV\)$/u, '') ?? [])
      .slice(0, 2);
    if (commonGenres.length)
      clue = intl.formatMessage(messages.genres, {
        genres: intl.formatList(commonGenres),
      });
  }

  return (
    <Tooltip
      tooltipConfig={{
        followCursor: false,
        placement: 'bottom-end',
        offset: [0, 8],
        trigger: isTouch ? 'click' : ['hover', 'focus'],
      }}
      content={
        <div className="max-w-56 whitespace-normal break-words leading-snug">
          <p className="font-medium">{reason}</p>
          {clue && <p className="mt-1 text-xs text-gray-400">{clue}</p>}
        </div>
      }
    >
      <Button
        type="button"
        buttonSize="sm"
        aria-label={intl.formatMessage(
          isRecommendation ? messages.recommendationLabel : messages.label,
          { title }
        )}
        className="relative z-40 size-7 rounded-full p-0"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ')
            event.stopPropagation();
        }}
      >
        <InformationCircleIcon className="size-4" aria-hidden="true" />
      </Button>
    </Tooltip>
  );
};

export default MatchReason;
