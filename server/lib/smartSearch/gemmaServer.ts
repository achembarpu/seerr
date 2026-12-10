import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as requestHttp } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chatModelAlias,
  readPromptPrefixes,
  type ChatRequest,
  type InferenceClient,
} from './inferenceProtocol';

const cacheMiB = 1024;

type PrefixRegistry = Partial<Record<InferenceClient, string[]>>;

function loadPrefixes(
  file: string,
  clients: InferenceClient[]
): PrefixRegistry {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as PrefixRegistry;
    return Object.fromEntries(
      clients.map((client) => [
        client,
        readPromptPrefixes({ prefixes: stored?.[client] }) ?? [],
      ])
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.error('Could not read the inference prefix registry');
    return {};
  }
}

function storePrefixes(file: string, prefixes: PrefixRegistry) {
  const temporary = `${file}.${randomBytes(8).toString('hex')}`;
  try {
    writeFileSync(temporary, JSON.stringify(prefixes), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function startGemmaServer({
  binary,
  model,
  keyFile,
  key,
  socketPath,
  prefixFile,
  clients,
}: {
  binary: string;
  model: string;
  keyFile: string;
  key: string;
  socketPath: string;
  prefixFile: string;
  clients: InferenceClient[];
}) {
  let stopping = false;
  let worker: ChildProcess;
  let restart: NodeJS.Timeout | undefined;
  let generation = new AbortController();
  let prefixes = loadPrefixes(prefixFile, clients);
  let attempted = new Set<string>();
  let warming = false;

  function request(
    route: string,
    payload: object | undefined,
    signal?: AbortSignal,
    timeout?: number
  ) {
    const body = payload && JSON.stringify(payload);
    return new Promise<unknown>((resolve, reject) => {
      const call = requestHttp(
        {
          socketPath,
          path: route,
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: 'Bearer ' + key,
            ...(body && {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            }),
          },
          signal,
          timeout,
        },
        async (response) => {
          try {
            if (response.statusCode !== 200) {
              response.resume();
              throw new Error(
                'Gemma server returned HTTP ' + response.statusCode
              );
            }
            response.setEncoding('utf8');
            let content = '';
            for await (const chunk of response) {
              content += String(chunk);
              if (content.length > 65_536)
                throw new Error('Oversized Gemma response');
            }
            resolve(JSON.parse(content));
          } catch (error) {
            reject(error);
          }
        }
      );
      call.once('error', reject);
      call.once('timeout', () =>
        call.destroy(new Error('Gemma request timed out'))
      );
      call.end(body);
    });
  }

  function complete(body: object, signal?: AbortSignal, timeout?: number) {
    return request(
      '/v1/chat/completions',
      {
        max_tokens: 128,
        ...body,
        chat_template_kwargs: { enable_thinking: false },
        cache_prompt: true,
      },
      signal,
      timeout
    );
  }

  async function waitForWorker(signal: AbortSignal) {
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        await request('/health', undefined, signal, 1_000);
        return;
      } catch (error) {
        if (signal.aborted || Date.now() >= deadline) throw error;
      }
      await delay(250, undefined, { signal });
    }
  }

  async function warmPrefixes() {
    if (warming || stopping || generation.signal.aborted) return;
    const pending = () =>
      Object.values(prefixes)
        .flat()
        .find((prefix) => !attempted.has(prefix));
    if (!pending()) return;
    const current = generation;
    warming = true;
    try {
      await waitForWorker(current.signal);
      let prefix: string | undefined;
      while (!current.signal.aborted && (prefix = pending()) !== undefined) {
        try {
          // Use the ordinary chat template so real requests reuse the same KV prefix.
          await complete(
            {
              model: chatModelAlias,
              messages: [
                { role: 'system', content: prefix },
                { role: 'user', content: '.' },
              ],
              n_predict: 0,
            },
            current.signal,
            30_000
          );
        } catch (error) {
          if (!current.signal.aborted)
            console.error(
              'Could not prefill a Gemma prompt prefix:',
              (error as Error).message
            );
        }
        if (
          !current.signal.aborted &&
          Object.values(prefixes).flat().includes(prefix)
        )
          attempted.add(prefix);
      }
    } catch (error) {
      if (!current.signal.aborted)
        console.error(
          'Gemma prefill could not reach the worker:',
          (error as Error).message
        );
    } finally {
      if (current === generation) warming = false;
    }
  }

  function start() {
    const previous = lstatSync(socketPath, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isSocket())
        throw new Error('Gemma socket path is occupied');
      unlinkSync(socketPath);
    }
    generation = new AbortController();
    attempted = new Set();
    warming = false;
    worker = spawn(
      binary,
      [
        '--model',
        model,
        '--alias',
        chatModelAlias,
        '--host',
        socketPath,
        '--api-key-file',
        keyFile,
        '--ctx-size',
        '4096',
        '--parallel',
        '2',
        '--n-gpu-layers',
        '99',
        '--jinja',
        '--swa-full',
        '--cont-batching',
        '--kv-unified',
        '--kv-unified-per-slot',
        '2048',
        '--cache-idle-slots',
        '--cache-ram',
        String(cacheMiB),
        '--no-webui',
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] }
    );
    worker.on('error', (error) =>
      console.error('Gemma worker failed:', error.message)
    );
    worker.once('close', (code) => {
      generation.abort();
      if (!stopping) {
        console.error('Gemma worker stopped with status', code);
        restart = setTimeout(start, 2000);
      }
    });
    void warmPrefixes();
  }
  start();

  return {
    stop() {
      stopping = true;
      clearTimeout(restart);
      generation.abort();
      worker.kill();
    },
    complete(input: ChatRequest, signal?: AbortSignal) {
      return complete(input, signal);
    },
    registerPrefixes(client: InferenceClient, next: string[]) {
      if (JSON.stringify(prefixes[client]) !== JSON.stringify(next)) {
        const updated = { ...prefixes, [client]: next };
        storePrefixes(prefixFile, updated);
        prefixes = updated;
        const registered = new Set(Object.values(prefixes).flat());
        attempted = new Set(
          [...attempted].filter((prefix) => registered.has(prefix))
        );
      }
      void warmPrefixes();
    },
  };
}
