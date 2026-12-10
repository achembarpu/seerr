export const chatModelAlias = 'gemma-4-e2b-it';
export const chatBodyLimit = 64 * 1024;
export const audioEmbeddingBodyLimit = 2 * 1024 * 1024;

export type InferenceClient = 'seerr' | 'aurral';

export function readPromptPrefixes(value: unknown): string[] | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.prefixes) ||
    value.prefixes.length > 8 ||
    !value.prefixes.every(
      (prefix): prefix is string =>
        typeof prefix === 'string' &&
        prefix.trim().length > 0 &&
        prefix.length <= 4096
    )
  )
    return null;
  return [...new Set<string>(value.prefixes)];
}

export interface ChatRequest {
  model: typeof chatModelAlias;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  max_tokens?: number;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  grammar?: string;
}

export type AudioEmbeddingInput = {
  content: (
    | { type: 'text'; text: string }
    | { type: 'input_audio'; input_audio: { data: string; format: 'wav' } }
  )[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const boundedNumber = (value: unknown, min: number, max: number) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max;

function chatMessage(value: unknown): value is ChatRequest['messages'][number] {
  return (
    isRecord(value) &&
    typeof value.role === 'string' &&
    ['system', 'user', 'assistant'].includes(value.role) &&
    typeof value.content === 'string' &&
    value.content.length > 0
  );
}

export function readChatRequest(value: unknown): ChatRequest | null {
  if (!isRecord(value)) return null;
  const { model, messages, max_tokens, temperature, top_k, top_p, grammar } =
    value;
  const supported = new Set([
    'model',
    'messages',
    'max_tokens',
    'temperature',
    'top_k',
    'top_p',
    'grammar',
  ]);
  if (
    Object.keys(value).some((key) => !supported.has(key)) ||
    model !== chatModelAlias ||
    !Array.isArray(messages) ||
    !messages.length ||
    messages.length > 16 ||
    !messages.every(chatMessage)
  )
    return null;
  if (
    max_tokens !== undefined &&
    (!boundedNumber(max_tokens, 1, 512) || !Number.isInteger(max_tokens))
  )
    return null;
  if (temperature !== undefined && !boundedNumber(temperature, 0, 2))
    return null;
  if (
    top_k !== undefined &&
    (!boundedNumber(top_k, 1, 100) || !Number.isInteger(top_k))
  )
    return null;
  if (top_p !== undefined && !boundedNumber(top_p, 0, 1)) return null;
  if (
    grammar !== undefined &&
    (typeof grammar !== 'string' || grammar.length > 8192)
  )
    return null;
  return {
    ...value,
    model,
    messages: messages.map(({ role, content }) => ({ role, content })),
  };
}

export function readAudioEmbeddingInput(
  value: unknown
): AudioEmbeddingInput | null {
  if (!isRecord(value) || !Array.isArray(value.content)) return null;
  const audio = value.content.filter(
    (part) => isRecord(part) && part.type === 'input_audio'
  );
  if (audio.length !== 1 || value.content.length > 2) return null;
  const content: AudioEmbeddingInput['content'] = [];
  for (const part of value.content) {
    if (!isRecord(part)) return null;
    if (
      part.type === 'text' &&
      typeof part.text === 'string' &&
      part.text.length <= 2048
    ) {
      content.push({ type: 'text', text: part.text });
      continue;
    }
    const input = part.input_audio;
    if (
      part.type !== 'input_audio' ||
      !isRecord(input) ||
      input.format !== 'wav' ||
      typeof input.data !== 'string' ||
      input.data.length > 1536 * 1024 ||
      !/^UklGR[A-Za-z0-9+/]*={0,2}$/u.test(input.data)
    )
      return null;
    const wave = Buffer.from(input.data.slice(0, 16), 'base64');
    if (wave.toString('ascii', 8, 12) !== 'WAVE') return null;
    content.push({
      type: 'input_audio',
      input_audio: { data: input.data, format: 'wav' },
    });
  }
  return { content };
}
