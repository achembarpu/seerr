/** Conservative interpretations of descriptive English discovery queries.
 * Leave ambiguous titles, exclusions and mixed media requests untouched.
 */
export const inferSearchIntent = (query: string) => {
  const text = query.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (
    /["“”]/u.test(text) ||
    /\b(?:not|without|exclude|except|no)\b/u.test(text)
  )
    return {};

  const descriptors =
    '(?:cozy|cosy|comforting|heartwarming|wholesome|gentle|relaxing|animated|animation|family|fantasy|funny|romantic|comedy|adventure)';
  const prefix = `(?:${descriptors}\\s+)*`;
  const pattern = new RegExp(
    `^(?:a |an |some )?(${prefix})(movies?|films?|tv shows?|television shows?|series)(?:\\s+(?:about|with|for|set in)\\b.*)?[.!?]?$`,
    'u'
  );
  const match = pattern.exec(text);
  if (!match) return {};
  const mediaType = /^(?:movie|film)/u.test(match[2]) ? 'movie' : 'tv';
  return {
    mediaType,
    genre: /\b(?:animated|animation)\b/u.test(match[1]) ? 16 : undefined,
  } as const;
};
