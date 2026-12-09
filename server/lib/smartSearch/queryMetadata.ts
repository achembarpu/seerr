import { LRUCache } from 'lru-cache';
import type { DecisionAnswer, DecisionTextAnswer } from './decisionEngine';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const normalized = (text: string) =>
  text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');

function displayLanguages(locale: string) {
  try {
    return new Intl.DisplayNames(locale, {
      type: 'language',
      fallback: 'none',
    });
  } catch {
    return undefined;
  }
}

const english = displayLanguages('en')!;
const alphabet = 'abcdefghijklmnopqrstuvwxyz';
// Use ICU's language names and endonyms for the two-letter catalog codes.
const languages = [...alphabet]
  .flatMap((a) => [...alphabet].map((b) => a + b))
  .flatMap((code) => {
    if (Intl.getCanonicalLocales(code)[0] !== code) return [];
    const name = english.of(code);
    return name
      ? [{ code, name, endonym: displayLanguages(code)?.of(code) }]
      : [];
  });

const languageAliases = new LRUCache<
  string,
  { code: string; names: string[] }[]
>({
  max: 16,
});

function aliasesFor(locale: string) {
  const cached = languageAliases.get(locale);
  if (cached) return cached;
  const local = displayLanguages(locale);
  const aliases = languages.map(({ code, name, endonym }) => ({
    code,
    names: [
      ...new Set(
        [name, endonym, local?.of(code)].flatMap((label) =>
          label ? [normalized(label)] : []
        )
      ),
    ],
  }));
  languageAliases.set(locale, aliases);
  return aliases;
}

const wordParts = (text: string) =>
  [...segmenter.segment(text)]
    .filter((token) => token.isWordLike)
    .map((token) => token.segment);

export function namedLanguage(
  text: string,
  locale: string
): string | undefined {
  const name = normalized(text);
  const matches = aliasesFor(locale).filter(({ names }) =>
    names.includes(name)
  );
  return matches.length === 1 ? matches[0].code : undefined;
}

/** An extracted span can only resolve to a language name present in the request. */
export function hasLanguageWording(text: string, locale: string): boolean {
  const raw = normalized(text);
  const phrase = wordParts(raw).join(' ');
  return aliasesFor(locale).some(({ names }) =>
    names.some((name) => raw.includes(name) || phrase.includes(name))
  );
}

export function requestedLanguage(
  { found, text }: DecisionTextAnswer,
  locale: string
): string | undefined {
  if (!text || found < 0.55) return;
  const words = wordParts(normalized(text));
  const phrase = words.join(' ');
  const matches = new Set<string>();
  const inflected = new Set<string>();
  for (const { code, names } of aliasesFor(locale)) {
    for (const term of names) {
      if (phrase === term || words.includes(term)) matches.add(code);
      // ICU generally names a language in the singular. Allow a short
      // inflection only inside a phrase the model identified as a filter.
      if (
        term.length >= 5 &&
        words.some(
          (word) => word.startsWith(term) && word.length <= term.length + 2
        )
      )
        inflected.add(code);
    }
  }
  if (matches.size === 1) return [...matches][0];
  if (!matches.size && inflected.size === 1) return [...inflected][0];
}

export const releaseYears = {
  none: 'No requested release year. Dates in the story, setting, title or subject are not release dates.',
  exact: 'Released in one specific calendar year.',
  decade: 'Released during a decade, including an abbreviated decade.',
  range: 'Released between two years, including both years.',
  before: 'Released strictly before a year.',
  through: 'Released in a year or earlier.',
  after: 'Released strictly after a year.',
  since: 'Released in a year or later.',
};

const releaseNumbers = (text: string) =>
  text.normalize('NFKC').match(/[0-9]+/g) ?? [];

const isYear = (year: number) =>
  Number.isInteger(year) && year >= 1870 && year <= 2200;

export function hasYearWording(text: string): boolean {
  return releaseNumbers(text).some((number) => {
    const year = Number(number);
    return isYear(year) || (number.length === 2 && year % 10 === 0);
  });
}

export function requestedYears(
  { found, text }: DecisionTextAnswer,
  { choice, confidence }: DecisionAnswer,
  currentYear = new Date().getUTCFullYear()
): { yearFrom?: number; yearTo?: number } {
  if (!text || found < 0.78 || confidence < 0.45) return {};
  const numbers = releaseNumbers(text);
  const [first, second] = numbers.map(Number);

  if (choice === 'range' && numbers.length === 2) {
    return isYear(first) && isYear(second) && first <= second
      ? { yearFrom: first, yearTo: second }
      : {};
  }
  if (numbers.length !== 1) return {};
  if (choice === 'decade' && first % 10 === 0) {
    const century = currentYear - (currentYear % 100);
    const start =
      numbers[0].length === 2
        ? century + first - (century + first > currentYear ? 100 : 0)
        : first;
    return isYear(start) && isYear(start + 9)
      ? { yearFrom: start, yearTo: start + 9 }
      : {};
  }
  if (!isYear(first)) return {};
  switch (choice) {
    case 'exact':
      return { yearFrom: first, yearTo: first };
    case 'before':
      return isYear(first - 1) ? { yearTo: first - 1 } : {};
    case 'through':
      return { yearTo: first };
    case 'after':
      return isYear(first + 1) ? { yearFrom: first + 1 } : {};
    case 'since':
      return { yearFrom: first };
    default:
      return {};
  }
}
