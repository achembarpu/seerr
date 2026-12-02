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
    /^(?:心温まる|ほのぼの(?:した|とした)?|癒される|家族で(?:見|観)る)\s*アニメ映画[。！？]?$/u.test(
      text
    )
  )
    return { mediaType: 'movie', genre: 16 } as const;

  const descriptors =
    '(?:cozy|cosy|comforting|heartwarming|wholesome|gentle|relaxing|animated|animation|family|fantasy|funny|romantic|comedy|documentary|adventure)';
  const prefix = `(?:${descriptors}\\s+)*`;
  const pattern = new RegExp(
    `^(?:a |an |some )?(${prefix})(movies?|films?|tv shows?|television shows?|series)(?:\\s+(?:about|with|for|set in)\\b.*)?[.!?]?$`,
    'u'
  );
  const match = pattern.exec(text);
  if (!match) {
    // Documentary is a genre for both movies and TV. A topic or an explicit
    // request distinguishes it from a bare title or lookup term.
    if (
      !/\b(?:and|or)\b/u.test(text) &&
      /^(?:(?:a |some )?documentar(?:y|ies) (?:about|on) .+|[\p{L}\p{M}][\p{L}\p{M}\s-]+ documentar(?:y|ies))[.!?]?$/u.test(
        text
      )
    )
      return { genre: 99 } as const;
    return {};
  }
  const mediaType = /^(?:movie|film)/u.test(match[2]) ? 'movie' : 'tv';
  return {
    mediaType,
    genre: /\bdocumentary\b/u.test(match[1])
      ? 99
      : /\b(?:animated|animation)\b/u.test(match[1])
        ? 16
        : undefined,
  } as const;
};
