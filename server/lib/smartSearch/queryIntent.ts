/** Conservative interpretations of descriptive discovery queries.
 * Leave ambiguous titles, exclusions and mixed media requests untouched.
 */
export const inferSearchIntent = (query: string) => {
  const text = query.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (
    /[“”"「」『』]|(?:除く|以外|なし|抜き)/u.test(text) ||
    /\b(?:not|without|exclude|except|no)\b/u.test(text)
  )
    return {};

  if (
    /^(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\s)*アニメ映画[。！？]?$/u.test(
      text
    )
  ) {
    return { mediaType: 'movie', genre: 16 } as const;
  }

  // This fallback only recognizes requested format words. Leave bare singular
  // phrases ambiguous when they could be a title.
  const head = text
    .split(/\s+(?:about|with|for|set in|where|in which)\b/u, 1)[0]
    .replace(/[.!?]$/u, '');
  const match =
    /^(.*?)\b(movies?|films?|tv shows?|television shows?|series)$/u.exec(head);
  const qualifiers = /\b(?:animated|animation|documentary|feature)\b/u;
  if (match) {
    const [, prefix, format] = match;
    const requestedFormat =
      !prefix ||
      /^(?:a |an |some )/u.test(prefix) ||
      qualifiers.test(prefix) ||
      (/s$/u.test(format) && format !== 'series') ||
      /^(?:tv|television) /u.test(format);
    if (!requestedFormat || /\b(?:and|or)\b/u.test(prefix)) return {};
    return {
      mediaType: /^(?:movie|film)/u.test(format) ? 'movie' : 'tv',
      genre: /\bdocumentary\b/u.test(prefix)
        ? 99
        : /\b(?:animated|animation)\b/u.test(prefix)
          ? 16
          : undefined,
    } as const;
  }

  if (/\bdocumentar(?:y|ies)$/u.test(head) && !/\b(?:and|or)\b/u.test(head))
    return { genre: 99 } as const;
  return {};
};
