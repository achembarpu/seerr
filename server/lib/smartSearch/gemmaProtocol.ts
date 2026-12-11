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
  'Rank the best ' +
  number +
  ' films by specific plot and tone evidence. Prioritize the rarest requested relationship, event, or combination of details. Enforce explicit filters and exclusions. Return ' +
  number +
  ' different candidate letters in order.';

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
          ...cards.map((card, index) => ids[index] + ': ' + card),
          'Request: ' + query,
          'Filters: ' + filters,
          'Return ' + number + ' unique IDs as a JSON list.',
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
