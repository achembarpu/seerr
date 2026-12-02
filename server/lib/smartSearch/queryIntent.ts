import type { QueryFormat } from './types';

export interface SearchQuery {
  topic: string;
  format?: Exclude<QueryFormat, 'any'>;
  genre?: number;
}

const storyBoundary =
  /\s+(?:about|with|for|set in|where|in which|sobre|without|except|excluding)\b/iu;
const filmOrSeries =
  /^(.*?)\b((?:feature(?:-length)? )?(?:movies?|films?)|(?:tv|television) (?:shows?|series)|series)$/iu;
const animated = /\b(?:animated|animation)\b/iu;
const documentary = /\bdocumentar(?:y|ies)\b/iu;
const exclusion = /\b(?:not|without|exclude|except|excluding|no)\b/iu;
const shortFilm =
  /\b(?:(?:animated )?short (?:animated )?films?|animated shorts?|cortometrajes?|kurzfilme?|courts?[- ]métrages?|curtas?[- ]metragens?)\b|短編|ショートフィルム/iu;

function topicWithoutFormat(before: string, after: string, fallback: string) {
  const descriptor = before.trim().replace(/^(?:a|an|some)(?:\s+|$)/iu, '');
  const content = after.trim();
  return (
    [descriptor, descriptor ? content : content.replace(/^about\s+/iu, '')]
      .filter(Boolean)
      .join(' ') || fallback
  );
}

/** Read requested format after the original text has been checked for an exact title. */
export function parseSearchQuery(query: string): SearchQuery {
  const text = query.trim().replace(/\s+/gu, ' ');
  if (/[“”"「」『』]|(?:除く|以外|なし|抜き)/u.test(text))
    return { topic: text };

  const animeFilm =
    /^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]*アニメ)映画[。！？]?$/u.exec(
      text
    );
  if (animeFilm) return { topic: animeFilm[1], format: 'movie', genre: 16 };

  const boundary = storyBoundary.exec(text);
  const position = boundary?.index ?? text.length;
  const head = text.slice(0, position).replace(/[.!?]$/u, '');
  const story = text.slice(position);
  const short = shortFilm.exec(head) ?? /^shorts\b/iu.exec(head);
  if (short && !exclusion.test(head) && !/\b(?:and|or)\b/iu.test(head)) {
    const [, descriptor = ''] = /\b(animated)\b/iu.exec(short[0]) ?? [];
    const before = [
      head.slice(0, short.index).trim(),
      descriptor,
      head.slice(short.index + short[0].length).trim(),
    ]
      .filter(Boolean)
      .join(' ');
    return {
      format: 'short',
      genre: animated.test(head) ? 16 : undefined,
      topic: topicWithoutFormat(before, story, text),
    };
  }

  if (exclusion.test(text)) return { topic: text };
  const match = filmOrSeries.exec(head);
  if (match) {
    const [, prefix, format] = match;
    if (/\b(?:and|or)\b/iu.test(prefix)) return { topic: text };
    return {
      format: /^(?:movie|film|feature)/iu.test(format) ? 'movie' : 'tv',
      genre: documentary.test(prefix)
        ? 99
        : animated.test(prefix)
          ? 16
          : undefined,
      topic: topicWithoutFormat(prefix, story, text),
    };
  }
  if (/\bdocumentar(?:y|ies)$/iu.test(head) && !/\b(?:and|or)\b/iu.test(head))
    return { topic: text, genre: 99 };
  return { topic: text };
}
