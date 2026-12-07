import { appDataPath } from '@server/utils/appDataVolume';
import axios from 'axios';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { release } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import {
  hostInferenceConfigured,
  hostInferenceUrl,
  inferenceKey,
} from './hostInference';
import { modelVerification } from './modelVerification';

export type DecisionState =
  | string
  | number
  | boolean
  | null
  | readonly DecisionState[]
  | { readonly [key: string]: DecisionState };

export interface DecisionQuestion {
  type: 'choice';
  instructions: string;
  criteria: Readonly<Record<string, string>>;
}

export interface DecisionAnswer {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface DecisionTextQuestion {
  type: 'text';
  instructions: string;
}

export interface DecisionTextAnswer {
  text: string | null;
  found: number;
  /** Half-open Unicode code point offsets in the text as rendered by MLX. */
  span: readonly [number, number] | null;
}

export type WorkerQuestion = DecisionQuestion | DecisionTextQuestion;
type WorkerAnswer<Q extends WorkerQuestion> = Q extends DecisionTextQuestion
  ? DecisionTextAnswer
  : DecisionAnswer;
type WorkerAnswers<Questions extends Readonly<Record<string, WorkerQuestion>>> =
  {
    [Name in keyof Questions]: WorkerAnswer<Questions[Name]>;
  };

export interface DecisionRuntime {
  python: string;
  worker: string;
  modelDirectory?: string;
}

const modelRevision = 'afeb4a3141bf4040cbc312d0ccc14eac719024c5';
export const decisionModelAlias = `seerr-d1-2b-mlx-${modelRevision.slice(0, 12)}`;
const modelUrl = `https://huggingface.co/LiquidAI/d1-2B-MLX-4bit/resolve/${modelRevision}/`;
const checkpointName = 'model.safetensors';
const modelFiles: readonly [name: string, bytes: number, sha256: string][] = [
  [
    'LICENSE',
    10574,
    '4d28ca14dedc0b3d0fcc2b3339f0e79931faa33874f3d24f522183a8fc70068c',
  ],
  [
    'calibration.json',
    4924,
    'e534464458f485d800fe6cc896ac241590bbc8cd54f5af08f7b3064b0d884d69',
  ],
  [
    'chat_template.jinja',
    12762,
    '17f33d44f7bd01aa94623dd8bf8e4e0ef80580a725ef8b71dc6b78f6bcc11700',
  ],
  [
    'config.json',
    3651,
    '43539f950179c6b6fd40e3c06c44772073b80dca0a36e49645c7151442211774',
  ],
  [
    'model.safetensors.index.json',
    61255,
    '0e3b025269674d88b6fb1400c95ff25ef2b30d558b59c00199fa51fad0d190c5',
  ],
  [
    'processor_config.json',
    1254,
    '37396ef3370083a04381ef25f9e1b50dec184b8cdcf08cf718feb8944ad8f3bc',
  ],
  [
    'tokenizer.json',
    17908258,
    'a39eed58008cbcbc09e5b629b81338a654269c64cd13348aaa6090f4db75c7e7',
  ],
  [
    'tokenizer_config.json',
    623,
    '594a96e4caedd07536a595b48f5dc84655bd672b715b6ac891ca3d503d439f76',
  ],
  [
    checkpointName,
    1351860276,
    '0b638f4d347f14411e4b2e66b10d0c8ec952156840844d0260bbd2f33bcc2a26',
  ],
];
export const maxDecisionFrame = 128 * 1024;

function bundledRuntime(): DecisionRuntime {
  const directory = path.join(path.dirname(process.execPath), 'decision');
  return {
    python: path.join(directory, 'python', 'bin', 'python3.12'),
    worker: path.join(directory, 'worker.py'),
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function readTextDecision(
  answer: unknown,
  state: DecisionState | undefined
): DecisionTextAnswer {
  if (!object(answer) || answer.type !== 'text' || !probability(answer.found))
    throw new Error('Invalid MLX text decision');
  const { text, found, span } = answer;
  if (text === null && span === null) return { text, found, span };
  if (
    typeof text !== 'string' ||
    !text ||
    found < 0.5 ||
    !Array.isArray(span) ||
    span.length !== 2
  )
    throw new Error('Invalid MLX text span');
  const [start, end]: readonly unknown[] = span;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end
  )
    throw new Error('Invalid MLX text span');
  if (typeof state === 'string') {
    const points = Array.from(state);
    if (end > points.length || points.slice(start, end).join('') !== text)
      throw new Error('MLX text span does not match the request');
  }
  return { text, found, span: [start, end] };
}

function readChoiceDecision(
  answer: unknown,
  criteria: DecisionQuestion['criteria']
): DecisionAnswer {
  if (
    !object(answer) ||
    typeof answer.choice !== 'string' ||
    !Object.hasOwn(criteria, answer.choice) ||
    !probability(answer.confidence) ||
    !object(answer.probabilities)
  )
    throw new Error('Invalid MLX decision');
  const values = answer.probabilities;
  const probabilities = Object.fromEntries(
    Object.keys(criteria).map((option) => {
      const value = values[option];
      if (!probability(value)) throw new Error('Invalid MLX probability');
      return [option, value];
    })
  );
  return {
    choice: answer.choice,
    confidence: answer.confidence,
    probabilities,
  };
}

export function readDecisionAnswers<
  Questions extends Readonly<Record<string, WorkerQuestion>>,
>(
  result: unknown,
  questions: Questions,
  state?: DecisionState
): WorkerAnswers<Questions> {
  if (!object(result) || !object(result.answers))
    throw new Error(
      object(result) && typeof result.error === 'string'
        ? result.error
        : 'Invalid MLX response'
    );
  const answers = result.answers;
  // Each response is validated against the question under the same key.
  return Object.fromEntries(
    Object.entries(questions).map(([name, question]) => [
      name,
      question.type === 'text'
        ? readTextDecision(answers[name], state)
        : readChoiceDecision(answers[name], question.criteria),
    ])
  ) as WorkerAnswers<Questions>;
}

function interruptible<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export class DecisionWorker {
  private settle?: (error?: Error, answer?: unknown) => void;
  private decision?: { message: string; result: Promise<unknown> };
  private waiting = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onExit: () => void
  ) {
    const release = () => child.kill();
    process.once('exit', release);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try {
        this.settle?.(undefined, JSON.parse(line) as unknown);
      } catch {
        this.settle?.(new Error('Invalid response from the MLX worker'));
      }
    });
    const close = (error: Error) => {
      lines.close();
      process.removeListener('exit', release);
      this.settle?.(error);
      this.onExit();
    };
    child.stderr.resume();
    child.stdin.on('error', (error) => {
      this.settle?.(error);
      child.kill();
    });
    child.once('error', close);
    child.once('exit', (code) =>
      close(new Error(`The MLX worker exited (${code})`))
    );
  }

  exchange(timeout: number, message?: string): Promise<unknown> {
    if (this.settle) return Promise.reject(new Error('The MLX worker is busy'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle?.(new Error('The MLX worker timed out'));
        this.stop();
      }, timeout);
      this.settle = (error, answer) => {
        this.settle = undefined;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(answer);
      };
      if (message) this.child.stdin.write(message);
    });
  }

  async decide(message: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const previous = this.decision;
    if (previous?.message === message)
      return interruptible(previous.result, signal);
    if (this.waiting) throw new Error('The MLX worker is busy');
    if (previous) {
      // An abandoned caller cannot interrupt Metal's current pass. Let one
      // live request wait within its own deadline instead of dropping it.
      this.waiting = true;
      try {
        await interruptible(previous.result, signal);
      } finally {
        this.waiting = false;
      }
    }
    signal?.throwIfAborted();
    const current = { message, result: this.exchange(8000, message) };
    this.decision = current;
    const finish = () => {
      if (this.decision === current) this.decision = undefined;
    };
    void current.result.then(finish, finish);
    return interruptible(current.result, signal);
  }

  stop(): void {
    this.settle?.(new Error('The MLX worker stopped'));
    this.child.kill();
  }
}

/** One optional, private text-only MLX decision process. */
export class DecisionEngine {
  private worker?: DecisionWorker;
  private running?: { signal: AbortController; ready: Promise<void> };
  private idleTimer?: NodeJS.Timeout;
  private retryAfter = 0;
  private readonly host = axios.create({
    proxy: false,
    maxRedirects: 0,
    maxContentLength: 1024 * 1024,
  });
  readonly downloadTotal = modelFiles.reduce(
    (sum, [, bytes]) => sum + bytes,
    0
  );
  downloadBytes = 0;
  phase: 'idle' | 'downloading' | 'starting' | 'ready' = 'idle';

  constructor(
    private readonly configuredDevice: () => string = () => 'auto',
    private readonly runtime = bundledRuntime()
  ) {}

  private get usesHost(): boolean {
    const device = this.configuredDevice();
    return (
      (device === 'auto' || device === 'external') && hostInferenceConfigured()
    );
  }

  get available(): boolean {
    if (this.usesHost) return true;
    const device = this.configuredDevice();
    return (
      process.platform === 'darwin' &&
      process.arch === 'arm64' &&
      Number(release().split('.')[0]) >= 23 &&
      (device === 'auto' ||
        device === 'external' ||
        /^(MTL|Metal)/i.test(device)) &&
      existsSync(this.runtime.python) &&
      existsSync(this.runtime.worker)
    );
  }

  get needsWarmup(): boolean {
    return (
      this.phase !== 'ready' &&
      performance.now() >= this.retryAfter &&
      this.available
    );
  }

  get activeDevice(): 'MLX' | undefined {
    return this.phase === 'ready' ? 'MLX' : undefined;
  }

  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.available || performance.now() < this.retryAfter)
      return Promise.reject(new Error('MLX is unavailable'));
    if (this.phase === 'ready') return Promise.resolve();
    if (!this.running) {
      const controller = new AbortController();
      this.phase = 'starting';
      const ready = this.launch(controller.signal)
        .catch((error: unknown) => {
          if (this.running?.signal === controller) {
            this.retryAfter = performance.now() + 30_000;
            this.stop();
          }
          throw error;
        })
        .finally(() => {
          if (this.running?.signal === controller) this.running = undefined;
        });
      this.running = { signal: controller, ready };
    }
    return interruptible(this.running.ready, signal);
  }

  async warmUp(signal?: AbortSignal): Promise<void> {
    await this.start(signal);
    signal?.throwIfAborted();
    if (this.phase === 'ready') this.unloadWhenIdle();
  }

  private async prepareModel(directory: string, signal: AbortSignal) {
    await mkdir(directory, { recursive: true });
    signal.throwIfAborted();
    this.downloadBytes = 0;
    for (const [name, bytes, expected] of modelFiles) {
      signal.throwIfAborted();
      const filename = path.join(directory, name);
      if (await modelVerification.verify(filename, bytes, expected, signal)) {
        signal.throwIfAborted();
        this.downloadBytes += bytes;
        continue;
      }

      signal.throwIfAborted();
      this.phase = 'downloading';
      const temporary = `${filename}.${randomUUID()}.partial`;
      try {
        const response = await axios.get<NodeJS.ReadableStream>(
          modelUrl + name,
          {
            responseType: 'stream',
            signal,
            timeout: 60_000,
            maxRedirects: 5,
          }
        );
        let received = 0;
        const hash = createHash('sha256');
        await pipeline(
          response.data,
          async function* (stream) {
            for await (const data of stream) {
              const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
              received += chunk.length;
              if (received > bytes)
                throw new Error('Unexpected MLX model file size');
              hash.update(chunk);
              yield chunk;
            }
          },
          createWriteStream(temporary, { flags: 'wx' }),
          { signal }
        );
        if (received !== bytes || hash.digest('hex') !== expected)
          throw new Error(`MLX model verification failed for ${name}`);
        signal.throwIfAborted();
        await rename(temporary, filename);
        signal.throwIfAborted();
        this.downloadBytes += bytes;
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    }
  }

  private async launch(signal: AbortSignal) {
    if (this.usesHost) {
      const { data } = await this.host.get<{ id: string; device: string }>(
        `${hostInferenceUrl()}/v1/decision`,
        {
          headers: { Authorization: `Bearer ${inferenceKey()}` },
          signal,
          timeout: 15_000,
        }
      );
      if (data.id !== decisionModelAlias || data.device !== 'MLX')
        throw new Error('Host inference did not load the expected MLX model');
      this.phase = 'ready';
      this.unloadWhenIdle();
      return;
    }
    const directory =
      this.runtime.modelDirectory ??
      path.join(
        appDataPath(),
        'models',
        `d1-2B-MLX-4bit-${modelRevision.slice(0, 12)}`
      );
    const localCheckpoint = existsSync(path.join(directory, checkpointName));
    if (!localCheckpoint) await this.prepareModel(directory, signal);
    signal.throwIfAborted();
    this.phase = 'starting';
    const child = spawn(this.runtime.python, ['-IB', this.runtime.worker]);
    const worker = new DecisionWorker(child, () => {
      if (this.worker !== worker) return;
      this.retryAfter = performance.now() + 30_000;
      this.stop();
    });
    this.worker = worker;
    // Python and MLX can import while we authenticate the local checkpoint.
    // The worker receives its path only after all pinned hashes pass.
    if (localCheckpoint) await this.prepareModel(directory, signal);
    signal.throwIfAborted();
    const message = await worker.exchange(
      30_000,
      JSON.stringify({ directory }) + '\n'
    );
    signal.throwIfAborted();
    if (!object(message) || message.ready !== true)
      throw new Error('The MLX worker did not load the model');
    this.phase = 'ready';
    this.unloadWhenIdle();
  }

  private unloadWhenIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), 5 * 60 * 1000);
    this.idleTimer.unref();
  }

  async decide(
    state: DecisionState,
    questions: Readonly<Record<string, DecisionQuestion>>,
    signal?: AbortSignal
  ): Promise<Record<string, DecisionAnswer>> {
    return this.decideWithText(state, questions, signal);
  }

  async decideWithText<
    Questions extends Readonly<Record<string, WorkerQuestion>>,
  >(
    state: DecisionState,
    questions: Questions,
    signal?: AbortSignal
  ): Promise<WorkerAnswers<Questions>> {
    signal?.throwIfAborted();
    const message = JSON.stringify({ state, questions }) + '\n';
    if (Buffer.byteLength(message) > maxDecisionFrame)
      throw new Error('Decision request is too large');
    const startup = this.start();
    if (this.phase === 'downloading') {
      void startup.catch(() => undefined);
      throw new Error('The MLX model is downloading');
    }
    // A cold load verifies the local weights before the worker can interpret the query.
    const deadline = AbortSignal.timeout(5000);
    await interruptible(interruptible(startup, deadline), signal);
    signal?.throwIfAborted();
    this.unloadWhenIdle();
    if (this.usesHost) {
      const { data } = await this.host.post<{ model: string }>(
        `${hostInferenceUrl()}/v1/decision`,
        message,
        {
          headers: {
            Authorization: `Bearer ${inferenceKey()}`,
            'Content-Type': 'application/json',
          },
          signal,
          timeout: 8000,
        }
      );
      if (data.model !== decisionModelAlias)
        throw new Error('Unexpected MLX model in host response');
      return readDecisionAnswers(data, questions, state);
    }
    if (!this.worker) throw new Error('The MLX worker is unavailable');
    const result = await this.worker.decide(message, signal);
    return readDecisionAnswers(result, questions, state);
  }

  stop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const worker = this.worker;
    this.worker = undefined;
    this.running?.signal.abort();
    this.running = undefined;
    this.phase = 'idle';
    worker?.stop();
  }
}
