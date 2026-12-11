import type { SearchQuery } from './queryIntent';
import { namedLanguage, requestedLanguage } from './queryMetadata';
import { formatGenres, type SmartMediaType } from './types';

const movieOnlyGenres = new Set([27, 36, 53, 10402, 10749]);
const year = '((?:18|19|20|21)\\d{2})';
const ranges = new RegExp(
  String.raw`\b(?:released\s+|premiered\s+|came out\s+)?(?:between|from)\s+${year}\s+(?:and|to|through)\s+${year}\b`,
  'iu'
);
const decades = new RegExp(
  String.raw`\b(?:released|premiered|came out)\s+(?:in|during)\s+(?:the\s+)?${year}s\b|${year}年代に公開`,
  'iu'
);
const release = new RegExp(
  String.raw`\b(?:released|premiered|came out|estrenad\p{L}*|sorti\p{L}*)\s+(?:(before|after|since|through|in|después de|depuis|après|avant|en)\s+)?${year}\b|${year}年に公開`,
  'iu'
);
const alternatives = new RegExp(
  String.raw`${year}s?\b[^.!?]{0,40}\bor\b[^.!?]{0,40}${year}`,
  'iu'
);
const splitHead =
  /\b(?:about|where|with|set in|in which|featuring|sobre|qui raconte)\b/iu;
const alternativeWording = /\b(?:or|either|preferably|ideally)\b/iu;

function years(query: string) {
  const text = query.normalize('NFKC');
  if (alternatives.test(text)) return {};
  const range = text.match(ranges);
  if (range && Number(range[1]) <= Number(range[2]))
    return { a: Number(range[1]), b: Number(range[2]) };
  const decade = text.match(decades);
  if (decade) {
    const first = Number(decade[1] ?? decade[2]);
    return { a: first, b: first + 9 };
  }
  const date = text.match(release);
  if (!date) return {};
  const y = Number(date[2] ?? date[3]);
  switch (date[1]?.toLowerCase()) {
    case 'before':
    case 'avant':
      return { b: y - 1 };
    case 'after':
    case 'después de':
    case 'après':
      return { a: y + 1 };
    case 'since':
    case 'depuis':
      return { a: y };
    case 'through':
      return { b: y };
    default:
      return { a: y, b: y };
  }
}
export function explicitFields(query: string, locale: string) {
  const head = query
    .split(splitHead, 1)[0]
    .split(/(?:[,;]\s*(?:with|set)|\b(?:dubbed|subtitled))\b/iu, 1)[0];
  const original = query
    .match(/\boriginally\s+in\s+([^;.!?]+)/iu)?.[1]
    .split(splitHead, 1)[0]
    .split(/\b(?:dubbed|subtitled)\b/iu, 1)[0];
  const originalMarker =
    /\b(?:original\s+(?:audio|language)|[\p{L}]+[- ]language|(?:movies?|films?|shows?|series)\s+in)\b|語の|語で/iu.test(
      head
    );
  const languageText =
    original?.split(',', 1)[0] ?? (originalMarker ? head : undefined);
  const ambiguous = alternativeWording.test(head);
  const literalLanguage =
    languageText &&
    !ambiguous &&
    !alternativeWording.test(original ?? '') &&
    !/\b(?:subtitles?|dubs?|dubbing)\b/iu.test(languageText) &&
    !/\b(?:not|without|avoid)\s+originally\s+in\b/iu.test(query)
      ? requestedLanguage({ text: languageText, found: 1, span: null }, locale)
      : undefined;
  const explicitShort =
    /(?:\b(?:animated shorts?|short films?|short animated films?|cortos|cortometrajes)\b|短編映画)/iu.test(
      head
    );
  const { a, b } = years(query);
  return {
    originalLanguage: literalLanguage,
    format: explicitShort && !ambiguous ? ('short' as const) : undefined,
    yearFrom: a,
    yearTo: b,
  };
}

const formatWords = [
  [
    'short',
    /\b(?:animated\s+short(?:\s+films?|s\b)|shorts|short(?:\s+animated)?\s+films?|cortos|cortometrajes)\b|短編映画/iu,
  ],
  [
    'tv',
    /\b(?:tv(?![- ]movies?\b)(?:\s+(?:shows?|series|comedies|dramas))?|miniseries|television(?:\s+series)?|(?:zeichentrick|fernseh|mini)?serien?|series|shows?)\b|テレビシリーズ/iu,
  ],
  ['movie', /\b(?:movies?|films?|pel[ií]culas?)\b|映画/iu],
] as const;
const genreWords: [number, RegExp][] = [
  [
    16,
    /\b(?:animated|animation|anime|animad[oa]s?|zeichentrick(?:filme?|serien?))\b|アニメ/iu,
  ],
  [
    99,
    /\b(?:documentar(?:y|ies)|documentales|documentaire)\b|ドキュメンタリー/iu,
  ],
  [35, /\b(?:comed(?:y|ies)|comedias?|com[eé]dies?)\b/iu],
  [80, /\b(?:crime|policier)\b/iu],
  [18, /\bdramas?\b/iu],

  [14, /\bfantasy\b/iu],
  [36, /\bhistorical\b/iu],
  [27, /\bhorror\b/iu],
  [10402, /\bmusicals?\b/iu],
  [9648, /\bmystery\b/iu],
  [10749, /\b(?:romance|romantic)\b/iu],
  [878, /\b(?:sci[- ]fi|science[- ]fiction|ciencia ficci[oó]n)\b/iu],
  [53, /\bthrillers?\b/iu],
  [37, /\bwesterns?\b/iu],
  [28, /\baction\b/iu],
  [12, /\badventure\b/iu],
  [10752, /\bwar\b/iu],
];
const narrative =
  /\b(?:about|where|with|in which|featuring|following|centered on|centred on|involving|focused on|focusing on|set (?:in|during)|that|sobre|qui raconte)\b/iu;
const alternative = /\b(?:or|either|any format|preferably|ideally)\b/iu;
const languageBeforeFormat =
  /(?<![\p{L}\p{M}-])([\p{L}\p{M}]+)\s+(?:animated\s+)?(?:movies?|films?|shows?|series)\b/iu;
const negativeEnd =
  /\b(?:no|not|without|avoid|except)\s+(?:(?:too|any|a|an|the)\s+)?$/iu;
const clean = (t: string) => t.trim().replace(/\s+/gu, ' ');
function evidence(pattern: RegExp, head: string) {
  const hit = head.match(pattern);
  return hit && !negativeEnd.test(head.slice(0, hit.index ?? 0))
    ? hit
    : undefined;
}

export function planGemmaSearch(
  query: string,
  locale: string,
  mediaType?: SmartMediaType
): SearchQuery {
  const plan = explicitFields(query, locale);
  const head = query.split(narrative, 1)[0];
  const ambiguous = alternative.test(head);
  const language =
    !ambiguous && !plan.originalLanguage
      ? evidence(languageBeforeFormat, head)?.[1]
      : undefined;
  const episodic = evidence(formatWords[1][1], head);
  const short = evidence(formatWords[0][1], head);
  const film = evidence(formatWords[2][1], head);
  const format = ambiguous
    ? undefined
    : episodic
      ? 'tv'
      : short
        ? 'short'
        : film
          ? 'movie'
          : undefined;
  const word =
    format === 'tv'
      ? episodic
      : format === 'short'
        ? short
        : format === 'movie'
          ? film
          : undefined;
  const genres = genreWords.flatMap(([n, pattern]) => {
    const match = evidence(pattern, head);
    return match ? [[n, match[0]] as const] : [];
  });
  const selected = ambiguous
    ? undefined
    : (genres.find(([n]) => n === 16) ??
      (genres.length === 1 ? genres[0] : undefined));
  const genre = selected?.[0];
  const tvGenre =
    genre === undefined
      ? undefined
      : ([...formatGenres].find(([, movies]) => movies.includes(genre))?.[0] ??
        (movieOnlyGenres.has(genre) ? undefined : genre));
  const genreHint = (mediaType ?? format) === 'tv' ? tvGenre : genre;
  let topic = clean(query);
  if (word?.index !== undefined) {
    const animationWord = word[0].match(/\banimated\b/i)?.[0];
    topic = clean(
      query.slice(0, word.index) +
        ' ' +
        (animationWord ? animationWord + ' ' : '') +
        query.slice(word.index + word[0].length)
    );
  }
  return {
    ...plan,
    format,
    preferredOriginalLanguage: language
      ? namedLanguage(language, locale)
      : undefined,
    genreHint,
    genreWording: genreHint === undefined ? undefined : selected?.[1],
    topic: topic || clean(query),
  };
}
