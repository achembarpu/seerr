import { chatModelAlias, type ChatRequest } from './inferenceProtocol';

const ids = 'ABCDEFGHIJKLMNOPQR';
export const gemmaSlateSize = ids.length;
interface GemmaRankRequest {
  query: string;
  filters: string;
  cards: string[];
}

export function gemmaRankingOrder(value: unknown, size: number): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== Math.min(size, 5) ||
    new Set(value).size !== value.length ||
    !value.every(
      (id) =>
        typeof id === 'string' &&
        id.length === 1 &&
        ids.slice(0, size).includes(id)
    )
  )
    throw new Error('Invalid Gemma ranking');
  return value.map((id) => ids.indexOf(id));
}

const counts = ['zero', 'one', 'two', 'three', 'four', 'five'];

const rankingPrefix = (number: string) =>
  'Select the best ' +
  number +
  ' titles for the request. An exact match on its rarest plot element or combination of requirements beats a broad genre match. Prefer concrete evidence in the synopsis over generic tags. Respect explicit exclusions and requested tone. Ignore subtitle availability. Return ' +
  number +
  ' different letters, best fit first.';

export const gemmaRankingPrefixes = counts.slice(2).map(rankingPrefix);

export function gemmaChat({
  query,
  filters,
  cards,
}: GemmaRankRequest): ChatRequest {
  const count = Math.min(5, cards.length);
  const number = counts[count];
  const order = Array<string>(count).fill('id').join(' "," ');
  return {
    model: chatModelAlias,
    messages: [
      {
        role: 'system',
        content: rankingPrefix(number),
      },
      {
        role: 'user',
        content: [
          'Request: ' + query,
          'Filters: ' + filters,
          ...cards.map((card, index) => ids[index] + ': ' + card),
          'Rank for this request: ' + query,
          'Return ' + number + ' unique letters in a JSON list.',
        ].join('\n'),
      },
    ],
    grammar:
      'root ::= "[" ' +
      order +
      ' "]"\nid ::= "\\"" [A-' +
      ids[cards.length - 1] +
      '] "\\""',
    temperature: 0,
    top_k: 1,
    max_tokens: 28,
  };
}
