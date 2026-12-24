import jaro from 'wink-jaro-distance';

// Marks and joiners are meaningful in many scripts and must not be stripped.
export const normalizeTitle = (value: string): string =>
  value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\u200c\u200d]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');

export const splitTitleYear = (query: string) => {
  const suffix = /\s+\(((?:18[7-9]|19\d|20\d|21\d)\d)\)$/.exec(query);
  return suffix
    ? { title: query.slice(0, suffix.index), year: suffix[1] }
    : { title: query };
};

// Apply accent folding only to Latin letters; marks in other scripts can
// distinguish entirely different words. Collapse repeated letters for common
// spelling/transliteration variants, but keep the exact spelling as a signal.
const foldLatin = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC');

const collapseRepeatedLetters = (value: string): string => {
  let result = '';
  let previous = '';
  for (const char of value) {
    if (char !== previous || !/\p{L}/u.test(char)) result += char;
    previous = char;
  }
  return result;
};

interface TitleFeatures {
  folded: string;
  collapsed: string;
}

/** Reuse candidate normalization across nearby searches without retaining the catalog. */
export class TitleSimilarityCache {
  private readonly entries = new Map<string, TitleFeatures>();

  constructor(private readonly maxEntries = 10000) {}

  public get(title: string): TitleFeatures {
    let features = this.entries.get(title);
    if (features) {
      this.entries.delete(title);
      this.entries.set(title, features);
      return features;
    }

    const folded = foldLatin(title);
    features = { folded, collapsed: collapseRepeatedLetters(folded) };
    // Avoid retaining unexpectedly long strings from imported catalogs.
    if (title.length <= 256 && this.maxEntries > 0) {
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      this.entries.set(title, features);
    }
    return features;
  }
}

/** Prepare query normalization once when ranking a candidate list. */
export const prepareTitleSimilarity = (
  query: string,
  cache?: TitleSimilarityCache
) => {
  const foldedQuery = foldLatin(query);
  const collapsedQuery = collapseRepeatedLetters(foldedQuery);
  const queryLength = Array.from(foldedQuery).length;
  const queryWords = foldedQuery.split(' ');
  const wordCount = queryWords.length;
  return (title: string): number => {
    if (!query || !title) return 0;
    if (query === title) return 1;
    const features = cache?.get(title);
    const foldedTitle = features?.folded ?? foldLatin(title);
    if (foldedQuery === foldedTitle) return 1;
    if (
      collapsedQuery ===
      (features?.collapsed ?? collapseRepeatedLetters(foldedTitle))
    )
      return 0.98;
    let score = jaro(foldedQuery, foldedTitle).similarity;
    if (foldedTitle.includes(foldedQuery)) score = Math.max(score, 0.9);
    if (wordCount > 1 && foldedQuery.length >= 7) {
      // Match a misspelled phrase even when an article or sequel number
      // surrounds it. Prefer a title that ends with the matched phrase.
      const words = foldedTitle.split(' ');
      for (
        let start = 0;
        words.length > wordCount && start + wordCount <= words.length;
        start++
      ) {
        const end = start + wordCount;
        if (
          start > 0 &&
          words[start] !== queryWords[0] &&
          words[end - 1] !== queryWords[wordCount - 1]
        )
          continue;
        const phrase = words.slice(start, end).join(' ');
        const phraseScore = jaro(foldedQuery, phrase).similarity;
        if (phraseScore >= 0.94) {
          const suffixPenalty = end < words.length ? 0.01 : 0;
          score = Math.max(score, Math.min(phraseScore, 0.99) - suffixPenalty);
        }
      }
    }
    // A one-word title was already compared above; comparing it to itself
    // again with a lower weight cannot increase the score.
    if (wordCount === 1 && foldedTitle.includes(' ')) {
      for (const word of foldedTitle.split(' ')) {
        if (Array.from(word).length < queryLength * 0.6) continue;
        if (word === foldedQuery) {
          score = Math.max(score, 0.94);
          continue;
        }
        const wordScore = jaro(foldedQuery, word).similarity;
        score = Math.max(score, wordScore * 0.88);
      }
    }
    return score;
  };
};

export const titleSimilarity = (query: string, title: string): number =>
  prepareTitleSimilarity(query)(title);

export const titleRank = (score: number, popularity: number): number =>
  // An exact title must stay ahead of inexact matches regardless of votes.
  (score === 1 ? 1 : 0) +
  score +
  Math.min(0.06, Math.log10(Math.max(0, popularity) + 1) * 0.015);
