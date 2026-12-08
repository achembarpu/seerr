const ids = 'ABCDEFGHIJKLMNOPQR';
export const gemmaSlateSize = ids.length;
export const gemmaRankBodyLimit = 64 * 1024;

export interface GemmaRankRequest {
  query: string;
  filters: string;
  cards: string[];
}

export function isGemmaRankRequest(value: unknown): value is GemmaRankRequest {
  if (!value || typeof value !== 'object') return false;
  const { query, filters, cards } = value as Partial<GemmaRankRequest>;
  return (
    typeof query === 'string' &&
    query.length <= 500 &&
    typeof filters === 'string' &&
    filters.length <= 512 &&
    Array.isArray(cards) &&
    cards.length >= 2 &&
    cards.length <= gemmaSlateSize &&
    cards.every((card) => typeof card === 'string' && card.length <= 700)
  );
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

export function gemmaChat({ query, filters, cards }: GemmaRankRequest) {
  const count = Math.min(5, cards.length);
  const number = ['zero', 'one', 'two', 'three', 'four', 'five'][count];
  const order = Array<string>(count).fill('id').join(' "," ');
  return {
    messages: [
      {
        role: 'system',
        content:
          'You rank known films and shows by their full fit to a viewer request. Read the actual synopsis and tags. Prioritize a specific story event, relationship, or combination of details from the request. A title matching the broad subject or genre can score poorly if it lacks the distinctive part of the request. Respect tone and exclusions. Ignore subtitle availability. Output exactly ' +
          number +
          ' different letters, best first.',
      },
      {
        role: 'user',
        content: [
          'Original request: ' + query,
          'Applied filters: ' + filters,
          ...cards.map((card, index) => ids[index] + ': ' + card),
          'Return exactly ' +
            number +
            ' distinct candidate IDs as a JSON list, best fit first.',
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
    chat_template_kwargs: { enable_thinking: false },
    cache_prompt: true,
  };
}
