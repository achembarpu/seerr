const shortFilmFormat =
  /\b(?:short (?:animated )?films?|animated shorts?|cortometrajes?|kurzfilme?|courts?[- ]métrages?|curtas?[- ]metragens?)\b|短編|ショートフィルム/iu;

/** Match the requested format before any details about the story. */
export function asksForShortFilms(query: string): boolean {
  const format = query
    .split(/\b(?:about|without|except|excluding)\b/iu, 1)[0]
    .trim();
  return /^shorts\b/iu.test(format) || shortFilmFormat.test(format);
}
