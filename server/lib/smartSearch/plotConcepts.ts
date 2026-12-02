import { normalizeTitle } from '@server/lib/searchIndex/ranking';

export const timeLoopTag = 'time loop';

export function asksForTimeLoop(query: string): boolean {
  const text = normalizeTitle(query);
  if (
    /\b(?:without|no|sans|pas de) (?:a |de )?(?:time loops?|boucles? temporelles?)\b/u.test(
      text
    )
  ) {
    return false;
  }
  return (
    /\b(?:time loops?|boucles? temporelles?)\b/u.test(text) ||
    (/\b(?:same day|m[êe]me (?:jour|journ[ée]e))\b/u.test(text) &&
      /\b(?:repeat\w*|reliv\w*|starts? over|over and over|recommenc\w*|revit|revivent|reviv\w*|r[ée]p[ée]t\p{L}*)\b/u.test(
        text
      ))
  );
}
