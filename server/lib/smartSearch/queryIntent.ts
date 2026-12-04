import type { DecisionEngine, DecisionQuestion } from './decisionEngine';
import type { QueryFormat } from './types';

export interface SearchQuery {
  topic: string;
  format?: Exclude<QueryFormat, 'any'>;
  genreHint?: number;
}

const formats = {
  any: 'No single viewing format explicitly required; any type is acceptable',
  movie: 'Feature film or movie',
  tv: 'TV show or episodic series, including a miniseries',
  short: 'Short film or animated short',
};

const genres = {
  none: 'No explicit genre requirement',
  16: 'Animation',
  99: 'Documentary',
  35: 'Comedy',
  80: 'Crime',
  18: 'Drama',
  10751: 'Family',
  14: 'Fantasy',
  36: 'History',
  27: 'Horror',
  10402: 'Music',
  9648: 'Mystery',
  10749: 'Romance',
  878: 'Science fiction',
  53: 'Thriller',
  37: 'Western',
  28: 'Action',
  12: 'Adventure',
  10752: 'War',
};

const viewingFormat: DecisionQuestion = {
  type: 'choice',
  instructions:
    'Which viewing format does the viewer explicitly ask for? Choose any if no single viewing format is required, or if a format is mentioned only as part of the subject.',
  criteria: formats,
};

const catalogGenre: DecisionQuestion = {
  type: 'choice',
  instructions:
    'Which genre does the viewer explicitly request? Mentioning a theme, mood, setting, or a genre inside the story does not request that genre. Choose none if no genre is expressly named.',
  criteria: genres,
};

const genreWording = {
  type: 'text',
  instructions:
    'Read the exact shortest words that explicitly name a requested genre. Do not select story details or infer a genre from tone, subjects or plot. If there are no explicit genre words, do not extract anything.',
} as const;

const shortWording = {
  type: 'text',
  instructions:
    "Extract the exact shortest words that explicitly require a film that is explicitly short in duration as the viewing format. Return no wording if a film that is explicitly short in duration is not directly requested, is only mentioned in the story, or alternatives are allowed. Preserve the wording in the user's language.",
} as const;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

interface Wording {
  text: string;
  start: number;
  end: number;
}

export const searchTopic = (text: string): string =>
  text.trim().replace(/\s+/gu, ' ');

function possibleWording(query: string): Map<string, Wording> {
  const tokens = [...segmenter.segment(query)].filter(
    (token) => token.isWordLike
  );
  const items = new Map<string, Wording>();
  const seen = new Set<string>();
  const limit = 115;
  const starts = tokens.map((_, index) =>
    tokens.length * 3 <= limit
      ? index
      : index % 2 === 0
        ? index / 2
        : tokens.length - 1 - (index - 1) / 2
  );
  for (const first of starts) {
    if (items.size >= limit) break;
    for (
      let last = first;
      last < first + 3 && last < tokens.length && items.size < limit;
      last++
    ) {
      const start = tokens[first].index;
      const end = tokens[last].index + tokens[last].segment.length;
      const text = query.slice(start, end);
      if (
        text.length > 34 ||
        !/^[\p{L}\p{M}\p{N}\s-]+$/u.test(text) ||
        seen.has(text)
      )
        continue;
      seen.add(text);
      items.set(`s${items.size}`, { text, start, end });
    }
  }
  return items;
}

function topicalWording(
  query: string,
  wording: Wording,
  genreText: string | null
) {
  if (query.indexOf(wording.text) !== query.lastIndexOf(wording.text))
    return query;
  // Preserve a compound that the separate genre read cannot safely split.
  if (genreText === wording.text) return query;
  const genre = genreText && wording.text.includes(genreText) ? genreText : '';
  return (
    searchTopic(
      [query.slice(0, wording.start), genre, query.slice(wording.end)].join(' ')
    ) || query
  );
}

export async function understandSearchQuery(
  query: string,
  model: Pick<DecisionEngine, 'decideWithText'>,
  signal?: AbortSignal
): Promise<SearchQuery> {
  const topic = searchTopic(query);
  const options = possibleWording(topic);
  if (!options.size) return { topic };
  const { format, formatWord, genre, genreWords, shortWords } =
    await model.decideWithText(
      topic,
      {
        format: viewingFormat,
        genre: catalogGenre,
        genreWords: genreWording,
        formatWord: {
          type: 'choice',
          instructions:
            'Which exact option names the viewing format the user requests? Choose the smallest wording that expresses the format. Exclude genre and mood. Choose none if no listed wording limits what they want to watch.',
          criteria: {
            none: 'No exact requested format in the query',
            ...Object.fromEntries(
              [...options].map(([key, { text }]) => [key, text])
            ),
          },
        },
        shortWords: shortWording,
      },
      signal
    );
  signal?.throwIfAborted();
  // It takes stronger evidence to boost a genre than to leave its words intact.
  const genreText =
    genreWords.found >= 0.78 &&
    genre.confidence >= 0.5 &&
    Object.hasOwn(genres, genre.choice) &&
    genre.choice !== 'none'
      ? genreWords.text
      : null;
  const base: SearchQuery = {
    topic,
    ...(genreText && genre.confidence >= 0.78
      ? { genreHint: Number(genre.choice) }
      : {}),
  };
  const evidence = options.get(formatWord.choice);
  if (
    format.choice === 'any' ||
    !evidence ||
    formatWord.confidence < 0.25 ||
    formatWord.confidence <= 1.1 * formatWord.probabilities.none
  )
    return base;

  const { any, movie, tv } = format.probabilities;
  const kind = movie >= tv ? 'movie' : 'tv';
  const confidence = format.probabilities[kind];
  // The format classifier can confuse animation or tone with short duration.
  // Use a separate literal reading in the same model call to verify shorts.
  const duration = shortWords.found >= 0.78 ? shortWords.text : null;
  if (duration) {
    if (
      format.choice !== 'short' ||
      format.confidence < 0.6 ||
      (!evidence.text.includes(duration) && !duration.includes(evidence.text))
    )
      return base;
    return {
      ...base,
      format: 'short',
      topic: topicalWording(topic, evidence, genreText),
    };
  }
  if (
    confidence < 0.28 ||
    confidence < 1.15 * Math.max(any, Math.min(movie, tv))
  )
    return base;

  return {
    ...base,
    format: kind,
    topic: topicalWording(topic, evidence, genreText),
  };
}
