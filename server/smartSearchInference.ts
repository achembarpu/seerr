import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import path from 'node:path';
import {
  DecisionEngine,
  decisionModelAlias,
  maxDecisionFrame,
  type DecisionAnswer,
  type DecisionState,
  type DecisionTextAnswer,
  type WorkerQuestion,
} from './lib/smartSearch/decisionEngine';
import { EmbeddingEngine, externalModelAlias } from './lib/smartSearch/engine';
import { startGemmaServer } from './lib/smartSearch/gemmaServer';
import {
  checkedInferenceKey,
  inferenceKey,
} from './lib/smartSearch/hostInference';
import {
  audioEmbeddingBodyLimit,
  chatBodyLimit,
  chatModelAlias,
  readAudioEmbeddingInput,
  readChatRequest,
  readPromptPrefixes,
  type ChatRequest,
  type InferenceClient,
} from './lib/smartSearch/inferenceProtocol';
import { appDataPath } from './utils/appDataVolume';

const embeddingBodyLimit = 1024 * 1024;

class InvalidBody extends Error {}

async function readJson(
  request: IncomingMessage,
  limit: number
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new InvalidBody('Body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InvalidBody('Expected JSON');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isQuestion(value: unknown): value is WorkerQuestion {
  if (!isRecord(value) || typeof value.instructions !== 'string') return false;
  if (value.type === 'text') return true;
  return (
    value.type === 'choice' &&
    isRecord(value.criteria) &&
    Object.keys(value.criteria).length > 0 &&
    Object.values(value.criteria).every((option) => typeof option === 'string')
  );
}

const matchesBearer = (provided: Buffer, expected: Buffer) =>
  provided.length === expected.length && timingSafeEqual(provided, expected);

export function inferenceServer(
  secret: string,
  embedding: Pick<
    EmbeddingEngine,
    'start' | 'embedFull' | 'stop' | 'activeDevice'
  > &
    Partial<Pick<EmbeddingEngine, 'embedAudio'>>,
  decisions: Pick<DecisionEngine, 'warmUp' | 'stop' | 'activeDevice'> & {
    decideWithText(
      state: DecisionState,
      questions: Record<string, WorkerQuestion>,
      signal?: AbortSignal
    ): Promise<Record<string, DecisionAnswer | DecisionTextAnswer>>;
  },
  gemma?: {
    complete(request: ChatRequest, signal?: AbortSignal): Promise<unknown>;
    registerPrefixes(client: InferenceClient, prefixes: string[]): void;
    stop(): void;
  },
  aurralSecret?: string
) {
  const expected = Buffer.from(`Bearer ${secret}`);
  if (aurralSecret === secret)
    throw new Error('Inference client keys must be distinct');
  const aurralKey = aurralSecret && Buffer.from(`Bearer ${aurralSecret}`);
  let encoderIdle: NodeJS.Timeout | undefined;
  const server = createServer(
    { headersTimeout: 5000, requestTimeout: 125_000 },
    async (request, response) => {
      const send = (status: number, body: unknown) => {
        if (response.destroyed) return;
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const provided = Buffer.from(request.headers.authorization ?? '');
      const aurral = Boolean(aurralKey && matchesBearer(provided, aurralKey));
      if (!aurral && !matchesBearer(provided, expected)) {
        send(401, { error: 'Authorization required' });
        return;
      }
      const listsModels =
        request.method === 'GET' && request.url === '/v1/models';
      if (listsModels) {
        send(200, {
          data: [
            {
              id: externalModelAlias,
              modalities: embedding.embedAudio ? ['text', 'audio'] : ['text'],
            },
            { id: decisionModelAlias },
            ...(gemma ? [{ id: chatModelAlias }] : []),
          ],
        });
        return;
      }
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      const signal = controller.signal;
      try {
        if (request.method === 'POST' && request.url === '/v1/embeddings') {
          const body = await readJson(
            request,
            embedding.embedAudio ? audioEmbeddingBodyLimit : embeddingBodyLimit
          );
          if (
            !isRecord(body) ||
            !Array.isArray(body.input) ||
            !body.input.length ||
            (body.model !== undefined && body.model !== externalModelAlias)
          )
            throw new InvalidBody(
              'Expected inputs for the advertised embedding model'
            );
          const input: unknown[] = body.input;
          const texts = input.every(
            (item): item is string => typeof item === 'string'
          )
            ? input
            : null;
          const audio =
            !texts && input.length === 1
              ? readAudioEmbeddingInput(input[0])
              : null;
          const embedAudio = embedding.embedAudio;
          const embed =
            audio && embedAudio
              ? () => embedAudio(audio, signal)
              : texts
                ? () => embedding.embedFull(texts, signal)
                : null;
          if (!embed)
            throw new InvalidBody(
              'Expected text inputs or one enabled inline WAV input'
            );
          if (encoderIdle) clearTimeout(encoderIdle);
          // A cancelled caller should not tear down the shared model startup.
          try {
            await embedding.start(AbortSignal.timeout(30_000));
            if (!embedding.activeDevice?.startsWith('MTL'))
              throw new Error('Metal embedding inference is unavailable');
            signal.throwIfAborted();
            const vectors = await embed();
            send(200, {
              device: embedding.activeDevice,
              data: vectors.map((vector, index) => ({
                index,
                embedding: vector,
              })),
            });
          } finally {
            if (encoderIdle) clearTimeout(encoderIdle);
            encoderIdle = setTimeout(() => embedding.stop(), 15 * 60 * 1000);
            encoderIdle.unref();
          }
        } else if (
          request.method === 'POST' &&
          request.url === '/v1/chat/completions' &&
          gemma
        ) {
          const body = readChatRequest(await readJson(request, chatBodyLimit));
          if (!body) throw new InvalidBody('Invalid chat completion request');
          send(200, await gemma.complete(body, signal));
        } else if (
          request.method === 'PUT' &&
          request.url === '/v1/chat/prefixes' &&
          gemma
        ) {
          const prefixes = readPromptPrefixes(
            await readJson(request, chatBodyLimit)
          );
          if (!prefixes)
            throw new InvalidBody('Expected reusable chat prefixes');
          gemma.registerPrefixes(aurral ? 'aurral' : 'seerr', prefixes);
          send(202, { registered: prefixes.length });
        } else if (request.method === 'GET' && request.url === '/v1/decision') {
          await decisions.warmUp(signal);
          send(200, { id: decisionModelAlias, device: decisions.activeDevice });
        } else if (
          request.method === 'POST' &&
          request.url === '/v1/decision'
        ) {
          const body = await readJson(request, maxDecisionFrame);
          if (
            !isRecord(body) ||
            !Object.hasOwn(body, 'state') ||
            !isRecord(body.questions) ||
            !Object.values(body.questions).every(isQuestion)
          )
            throw new InvalidBody('Expected decision state and questions');
          const questions = body.questions as Record<string, WorkerQuestion>;
          const values = await decisions.decideWithText(
            body.state as DecisionState,
            questions,
            signal
          );
          const answers = Object.fromEntries(
            Object.entries(values).map(([name, value]) => [
              name,
              { ...value, type: questions[name].type },
            ])
          );
          send(200, { model: decisionModelAlias, answers });
        } else {
          send(404, { error: 'Unknown inference route' });
        }
      } catch (error) {
        if (error instanceof InvalidBody) send(400, { error: error.message });
        else if (!response.destroyed)
          send(503, { error: 'Inference unavailable' });
      }
    }
  );
  server.once('close', () => {
    if (encoderIdle) clearTimeout(encoderIdle);
    embedding.stop();
    decisions.stop();
    gemma?.stop();
  });
  return server;
}

if (require.main === module) {
  const decisions = new DecisionEngine();
  if (!decisions.available)
    throw new Error('The bundled macOS MLX runtime is unavailable');
  const readPort = (value: string) => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
      throw new Error('Invalid inference port');
    return port;
  };
  const port = readPort(process.env.SEERR_INFERENCE_PORT ?? '46029');
  const embeddingPort = process.env.SEERR_INFERENCE_EMBEDDING_PORT
    ? readPort(process.env.SEERR_INFERENCE_EMBEDDING_PORT)
    : undefined;
  if (embeddingPort === port)
    throw new Error('Inference ports must be different');
  const projector = process.env.MEDIA_INFERENCE_EMBEDDING_PROJECTOR;
  const embedding = new EmbeddingEngine(undefined, embeddingPort, projector);
  const aurralKeyFile = process.env.MEDIA_INFERENCE_AURRAL_API_KEY_FILE;
  const aurralKey = aurralKeyFile
    ? checkedInferenceKey(readFileSync(aurralKeyFile, 'utf8').trim())
    : undefined;
  const key = inferenceKey();
  const gemmaBinary = process.env.SEERR_GEMMA_SERVER;
  const gemmaModel = process.env.SEERR_GEMMA_MODEL;
  const keyFile = process.env.SEERR_EMBEDDING_API_KEY_FILE;
  const socketPath = process.env.SEERR_GEMMA_SOCKET;
  if (
    gemmaBinary &&
    (!gemmaModel ||
      !keyFile ||
      !socketPath?.startsWith('/') ||
      !socketPath.endsWith('.sock'))
  )
    throw new Error('Invalid Gemma inference configuration');
  const gemma =
    gemmaBinary && gemmaModel && keyFile && socketPath
      ? startGemmaServer({
          binary: gemmaBinary,
          model: gemmaModel,
          keyFile,
          key,
          socketPath,
          prefixFile: path.join(appDataPath(), 'gemma-prefixes.json'),
          clients: aurralKey ? ['seerr', 'aurral'] : ['seerr'],
        })
      : undefined;
  const server = inferenceServer(
    key,
    {
      get activeDevice() {
        return embedding.activeDevice;
      },
      start: embedding.start.bind(embedding),
      stop: embedding.stop.bind(embedding),
      embedFull: embedding.embedFull.bind(embedding),
      ...(projector
        ? { embedAudio: embedding.embedAudio.bind(embedding) }
        : {}),
    },
    decisions,
    gemma,
    aurralKey
  );
  server.listen(port, '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  }
}
