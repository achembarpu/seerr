import type {
  DecisionEngine,
  DecisionQuestion,
  DecisionTextQuestion,
} from './decisionEngine';
import {
  hasLanguageWording,
  hasYearWording,
  releaseYears,
  requestedLanguage,
  requestedYears,
} from './queryMetadata';
import type { InferredSearchFilters, QueryFormat } from './types';

export interface SearchQuery extends Pick<
  InferredSearchFilters,
  'originalLanguage' | 'yearFrom' | 'yearTo'
> {
  topic: string;
  preferredOriginalLanguage?: string;
  format?: Exclude<QueryFormat, 'any'>;
  genreHint?: number;
  genreWording?: string;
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
  const genreStart = genreText ? query.indexOf(genreText) : -1;
  const genre =
    genreStart < 0 || !genreText
      ? ''
      : query.slice(
          Math.max(genreStart, wording.start),
          Math.min(genreStart + genreText.length, wording.end)
        );
  return (
    searchTopic(
      [query.slice(0, wording.start), genre, query.slice(wording.end)].join(' ')
    ) || query
  );
}

export async function understandSearchQuery(
  query: string,
  model: Pick<DecisionEngine, 'decideWithText'>,
  signal?: AbortSignal,
  locale = 'en'
): Promise<SearchQuery> {
  const topic = searchTopic(query);
  const options = possibleWording(topic);
  if (!options.size) return { topic };
  const questions = {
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
  } as const;
  const languageQuestions = {
    originalLanguage: {
      type: 'text',
      instructions:
        "Extract the exact word or shortest phrase naming one required original language of the works. A language or national adjective describing the requested works counts. Return nothing for optional languages, a location in the story, the viewer's own language, or dubbing or subtitles.",
    },
    languageScope: {
      type: 'choice',
      instructions:
        'Does the query require one original language for the media itself?',
      criteria: {
        required:
          'Yes, one language or national adjective modifies the requested movies or shows.',
        alternatives:
          'Two or more alternative languages or national origins are allowed.',
        story:
          'The language or nationality describes characters, where the story takes place, or subtitles or dubbing.',
        none: 'No original language constraint.',
      },
    },
  } as const;
  const yearQuestions = {
    releasePeriod: {
      type: 'text',
      instructions:
        'Extract the exact year, decade or range when it limits when the requested works were released. Do not select years mentioned only in the title, plot, setting or subject.',
    },
    releaseScope: {
      type: 'choice',
      instructions:
        'Does the date constrain the release date of the media requested?',
      criteria: {
        release: 'The date limits when the requested movies or shows came out.',
        setting:
          'The date concerns when the story takes place or describes an event in the subject. It does not limit when a film was released.',
        none: 'No unambiguous date constraint or a number from the title.',
      },
    },
    releaseKind: {
      type: 'choice',
      instructions:
        'What kind of release period is requested? Distinguish inclusive boundaries (from a year onward, since a year, through a year) from strictly before or after a year.',
      criteria: releaseYears,
    },
  } as const;
  const includeLanguage = hasLanguageWording(topic, locale);
  const decide = <
    Q extends Readonly<Record<string, DecisionQuestion | DecisionTextQuestion>>,
  >(
    base: Q
  ) =>
    includeLanguage
      ? model.decideWithText(topic, { ...base, ...languageQuestions }, signal)
      : model.decideWithText(topic, base, signal).then((answers) => ({
          ...answers,
          originalLanguage: undefined,
          languageScope: undefined,
        }));
  const dates = hasYearWording(topic)
    ? await decide({ ...questions, ...yearQuestions })
    : undefined;
  const answers = dates ?? (await decide(questions));
  const {
    format,
    formatWord,
    genre,
    genreWords,
    shortWords,
    originalLanguage,
    languageScope,
  } = answers;
  signal?.throwIfAborted();
  // It takes stronger evidence to boost a genre than to leave its words intact.
  const genreText =
    genreWords.found >= 0.78 &&
    genre.confidence >= 0.5 &&
    Object.hasOwn(genres, genre.choice) &&
    genre.choice !== 'none'
      ? genreWords.text
      : null;
  const language =
    originalLanguage &&
    languageScope?.choice === 'required' &&
    languageScope.confidence >= 0.52
      ? requestedLanguage(originalLanguage, locale)
      : undefined;
  const base: SearchQuery = {
    topic,
    ...(language && { originalLanguage: language }),
    ...(dates &&
      dates.releaseScope.choice === 'release' &&
      // A clear span and release period can corroborate an otherwise
      // borderline scope. Setting and title answers still abstain.
      (dates.releaseScope.confidence >= 0.58 ||
        (dates.releaseScope.confidence >= 0.5 &&
          dates.releasePeriod.found >= 0.9 &&
          dates.releaseKind.confidence >= 0.8)) &&
      requestedYears(dates.releasePeriod, dates.releaseKind)),
    ...(genreText && genre.confidence >= 0.78
      ? {
          genreHint: Number(genre.choice),
          // Only a complete phrase can be removed from keyword lookup.
          genreWording: [...options.values()].find(
            ({ text }) => text === genreText
          )?.text,
        }
      : {}),
  };
  const phrase = options.get(formatWord.choice);
  const evidence =
    formatWord.confidence >= 0.25 &&
    formatWord.confidence > 1.1 * formatWord.probabilities.none
      ? phrase
      : undefined;
  // A requested duration can be stated separately from the format phrase.
  // Keep the topic intact when the two strong reads confirm shorts but the
  // wording choice is too uncertain to remove from the search.
  const duration = shortWords.found >= 0.78 ? shortWords.text : null;
  if (duration) {
    if (format.choice !== 'short' || format.confidence < 0.6) return base;
    if (
      evidence &&
      (evidence.text.includes(duration) || duration.includes(evidence.text))
    )
      return {
        ...base,
        format: 'short',
        topic: topicalWording(topic, evidence, genreText),
      };
    return format.confidence >= 0.85 && shortWords.found >= 0.9
      ? { ...base, format: 'short' }
      : base;
  }
  if (format.choice === 'any' || !evidence) return base;
  const { any, movie, tv } = format.probabilities;
  const kind = movie >= tv ? 'movie' : 'tv';
  const confidence = format.probabilities[kind];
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
