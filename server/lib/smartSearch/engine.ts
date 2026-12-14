import { appDataPath } from '@server/utils/appDataVolume';
import axios from 'axios';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { createWriteStream } from 'fs';
import { mkdir, rename, unlink } from 'fs/promises';
import net from 'net';
import path from 'path';
import { pipeline } from 'stream/promises';
import { setTimeout as delay } from 'timers/promises';
import { promisify } from 'util';
import { embeddingModel, queryEmbeddingText } from './embeddingModel';
import {
  hostInferenceConfigured,
  hostInferenceUrl,
  inferenceKey,
} from './hostInference';
import type { AudioEmbeddingInput } from './inferenceProtocol';
import { modelSha256, modelVerification } from './modelVerification';

const execFileAsync = promisify(execFile);

export type InferenceDevice = { name: string; description: string };

/** Parse only actual GPU backends, excluding CPU accelerators and software Vulkan. */
export function parseDevices(output: string): InferenceDevice[] {
  return output.split('\n').flatMap((line) => {
    const match = line.match(
      /^\s*((?:Metal|MTL|Vulkan|CUDA|ROCm|HIP|SYCL|OpenCL|CANN|MUSA|VirtGPU)\w*):\s*(.+?)\s*\(\d+ MiB, \d+ MiB free\)\s*$/i
    );
    if (
      !match ||
      /llvmpipe|lavapipe|swiftshader|software rasterizer/i.test(match[2])
    )
      return [];
    return [{ name: match[1], description: match[2] }];
  });
}

export const externalModelAlias = 'seerr-embeddinggemma-2-q8-2188ac1d';
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string')
        return reject(new Error('Unable to allocate inference port'));
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

/** Manages the bundled inference process; model weights are downloaded on opt-in. */
export class EmbeddingEngine {
  private process?: ChildProcess;
  private starting?: Promise<void>;
  private baseUrl = '';
  private externalKey?: string;
  private externalModel?: string;
  get externalAvailable(): boolean {
    return hostInferenceConfigured();
  }
  // Do not pass local inference traffic through the configured outbound proxy.
  private readonly local = axios.create({ proxy: false, maxRedirects: 0 });
  private readonly key = randomBytes(24).toString('hex');
  devices: InferenceDevice[] = [];
  activeDevice?: string;
  deviceWarning?: string;
  constructor(
    private readonly configuredDevice: () => string = () => 'auto',
    private readonly listenPort?: number,
    private readonly projector?: string
  ) {}
  downloadBytes = 0;
  get downloadTotal(): number {
    return embeddingModel.bytes;
  }
  phase: 'idle' | 'downloading' | 'starting' | 'ready' = 'idle';

  private async model(signal: AbortSignal): Promise<string> {
    const directory = path.join(appDataPath(), 'models');
    await mkdir(directory, { recursive: true });
    const { name, hash, repository, revision } = embeddingModel;
    const filename = path.join(directory, name);
    const verified = await modelVerification.verify(
      filename,
      this.downloadTotal,
      hash,
      signal
    );
    if (verified) {
      this.downloadBytes = this.downloadTotal;
      return filename;
    }
    if (verified === false) await unlink(filename);
    this.phase = 'downloading';
    this.downloadBytes = 0;
    const temporary = `${filename}.partial`;
    try {
      const response = await axios.get<NodeJS.ReadableStream>(
        `https://huggingface.co/${repository}/resolve/${revision}/${name}`,
        {
          responseType: 'stream',
          signal,
          timeout: 60000,
          maxRedirects: 5,
        }
      );
      response.data.on('data', (chunk: Buffer) => {
        this.downloadBytes += chunk.length;
      });
      await pipeline(response.data, createWriteStream(temporary), { signal });
      if ((await modelSha256(temporary, signal)) !== hash)
        throw new Error('Downloaded model failed SHA-256 verification');
      await rename(temporary, filename);
      return filename;
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async start(signal: AbortSignal): Promise<void> {
    if (this.phase === 'ready' && (this.process || this.externalKey)) return;
    if (this.starting) return this.starting;
    this.starting = this.launch(signal)
      .catch((error) => {
        this.phase = 'idle';
        throw error;
      })
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  private async launch(signal: AbortSignal): Promise<void> {
    const selection = this.configuredDevice() || 'auto';
    if (
      selection === 'external' ||
      (selection === 'auto' && this.externalAvailable)
    ) {
      this.phase = 'starting';
      await this.connectExternal(signal);
      return;
    }
    const binary = process.env.SEERR_LLAMA_SERVER || 'llama-server';
    const deviceProbe = execFileAsync(binary, ['--list-devices'], {
      timeout: 15000,
      signal,
      maxBuffer: 1024 * 1024,
    }).then(
      ({ stdout }) => ({ devices: parseDevices(stdout) }),
      (error: unknown) => ({ error })
    );
    const [modelPath, probe] = await Promise.all([
      this.model(signal),
      deviceProbe,
    ]);
    signal.throwIfAborted();
    this.phase = 'starting';
    this.deviceWarning = undefined;
    if ('devices' in probe) {
      this.devices = probe.devices;
    } else {
      if (selection !== 'auto' && selection !== 'cpu') throw probe.error;
      this.devices = [];
      this.deviceWarning = 'Could not detect GPU devices; trying CPU inference';
    }
    const device =
      selection === 'cpu'
        ? undefined
        : selection === 'auto'
          ? this.devices[0]
          : this.devices.find((item) => item.name === selection);
    if (selection !== 'auto' && selection !== 'cpu' && !device)
      throw new Error(`Inference device ${selection} is unavailable`);
    try {
      await this.launchProcess(binary, modelPath, device?.name, signal);
    } catch (error) {
      if (selection !== 'auto' || !device || signal.aborted) throw error;
      this.deviceWarning = `GPU ${device.name} failed to start; using CPU: ${error instanceof Error ? error.message : String(error)}`;
      await this.launchProcess(binary, modelPath, undefined, signal);
    }
  }

  private async connectExternal(signal: AbortSignal): Promise<void> {
    const key = inferenceKey();
    const baseUrl = hostInferenceUrl();
    const modelId = process.env.SEERR_EMBEDDING_MODEL || externalModelAlias;
    const deadline = performance.now() + 30_000;
    const models = (timeout: number) =>
      this.local.get<{ data: { id: string; device?: string }[] }>(
        `${baseUrl}/v1/models`,
        {
          headers: { Authorization: `Bearer ${key}` },
          timeout,
          signal,
        }
      );
    let response: Awaited<ReturnType<typeof models>>;
    let backoff = 250;
    for (;;) {
      signal.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0)
        throw new Error('Host inference did not become reachable');
      try {
        response = await models(Math.min(10_000, remaining));
        break;
      } catch (error) {
        if (
          !axios.isAxiosError(error) ||
          (error.code !== 'ECONNREFUSED' &&
            ![502, 503].includes(error.response?.status ?? 0))
        )
          throw error;
        await delay(
          Math.min(backoff, Math.max(0, deadline - performance.now())),
          undefined,
          {
            signal,
          }
        );
        backoff = Math.min(backoff * 2, 1_000);
      }
    }
    const model = response.data.data?.find(({ id }) => id === modelId);
    if (!model)
      throw new Error(
        'Host inference does not advertise the expected Seerr embedding model'
      );
    signal.throwIfAborted();
    this.baseUrl = baseUrl;
    this.externalKey = key;
    this.externalModel = model.id;
    this.activeDevice = model.device || 'external';
    this.phase = 'ready';
  }

  private async launchProcess(
    binary: string,
    modelPath: string,
    device: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const port = this.listenPort ?? (await freePort());
    this.baseUrl = `http://127.0.0.1:${port}`;
    const metal = device?.startsWith('MTL');
    const child = spawn(
      binary,
      [
        '--model',
        modelPath,
        '--embedding',
        ...(this.projector ? ['--mmproj', this.projector] : []),
        '--pooling',
        'mean',
        '--ctx-size',
        '2048',
        '--threads',
        '2',
        '--parallel',
        '1',
        ...(metal ? ['--batch-size', '1024', '--ubatch-size', '1024'] : []),
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--api-key',
        this.key,
        '--n-gpu-layers',
        device ? 'all' : '0',
        '--device',
        device ?? 'none',
        '--no-warmup',
      ],
      { stdio: 'ignore' }
    );
    this.process = child;
    const stopChild = () => child.kill();
    process.once('exit', stopChild);
    let failure: Error | undefined;
    child.once('error', (error) => {
      process.removeListener('exit', stopChild);
      failure = error;
    });
    child.once('exit', (code) => {
      process.removeListener('exit', stopChild);
      if (this.process === child) {
        this.process = undefined;
        this.activeDevice = undefined;
        this.phase = 'idle';
      }
      failure = new Error(`Embedding process exited (${code})`);
    });
    try {
      const started = performance.now();
      while (performance.now() - started < 30_000) {
        signal.throwIfAborted();
        if (failure) throw failure;
        try {
          await this.local.get(`${this.baseUrl}/health`, {
            timeout: 1000,
            signal,
            headers: { Authorization: `Bearer ${this.key}` },
            proxy: false,
          });
        } catch {
          await delay(
            performance.now() - started < 1000 ? 50 : 250,
            undefined,
            {
              signal,
            }
          );
          continue;
        }
        await this.requestEmbeddings(
          [queryEmbeddingText('test')],
          signal,
          5000
        );
        signal.throwIfAborted();
        this.activeDevice = device ?? 'cpu';
        this.phase = 'ready';
        return;
      }
      throw new Error('Embedding process did not start');
    } catch (error) {
      child.kill();
      this.process = undefined;
      this.phase = 'idle';
      throw error;
    }
  }

  stop(): void {
    this.process?.kill();
    this.process = undefined;
    this.externalKey = undefined;
    this.externalModel = undefined;
    this.activeDevice = undefined;
    this.phase = 'idle';
  }
  async embed(
    texts: string[],
    signal?: AbortSignal,
    timeout = 120000
  ): Promise<number[][]> {
    const data = await this.embedFull(texts, signal, timeout);
    return data.map((vector) => vector.slice(0, embeddingModel.retained));
  }

  async embedFull(
    texts: string[],
    signal?: AbortSignal,
    timeout = 120000
  ): Promise<number[][]> {
    if (this.phase !== 'ready') throw new Error('Embedding model is not ready');
    return this.requestEmbeddings(texts, signal, timeout);
  }

  async embedAudio(
    input: AudioEmbeddingInput,
    signal?: AbortSignal
  ): Promise<number[][]> {
    if (!this.projector || this.externalKey || this.phase !== 'ready')
      throw new Error('Audio embeddings are unavailable');
    return this.requestEmbeddings([input], signal, 30_000);
  }

  private async requestEmbeddings(
    texts: (string | AudioEmbeddingInput)[],
    signal: AbortSignal | undefined,
    timeout: number
  ): Promise<number[][]> {
    const options = {
      timeout,
      signal,
      headers: { Authorization: `Bearer ${this.externalKey ?? this.key}` },
      proxy: false as const,
    };
    const request = (input: (string | number[] | AudioEmbeddingInput)[]) =>
      this.local.post<{
        data: { embedding: number[]; index: number }[];
        device?: string;
      }>(
        `${this.baseUrl}/v1/embeddings`,
        {
          input,
          ...(this.externalKey && { model: this.externalModel }),
        },
        options
      );
    let response;
    try {
      response = await request(texts);
    } catch (error) {
      // A host service may have restarted with another model. Force its model
      // identity to be checked again before accepting another embedding.
      if (this.externalKey) {
        if (!signal?.aborted) {
          this.externalKey = undefined;
          this.externalModel = undefined;
          this.activeDevice = undefined;
          this.phase = 'idle';
        }
        throw error;
      }
      if (signal?.aborted) throw error;
      const message =
        axios.isAxiosError<{ error?: { message?: unknown } }>(error) &&
        error.response?.status === 400
          ? error.response.data?.error?.message
          : undefined;
      const context =
        typeof message === 'string'
          ? /^input \(\d+ tokens\) is larger than the max context size \((\d+) tokens\)\. skipping$/.exec(
              message
            )
          : null;
      if (!context) throw error;
      const limit = Number(context[1]);
      if (!Number.isSafeInteger(limit) || limit <= 0) throw error;
      // Use the model's tokenizer so multilingual text fits the actual slot.
      // Keep the normal string path for the other inputs in this batch.
      const input = await Promise.all(
        texts.map(async (text) => {
          if (typeof text !== 'string') throw error;
          const { data } = await this.local.post<{ tokens: number[] }>(
            `${this.baseUrl}/tokenize`,
            { content: text, add_special: true },
            options
          );
          return data.tokens.length > limit
            ? data.tokens.slice(0, limit)
            : text;
        })
      );
      if (!input.some(Array.isArray)) throw error;
      response = await request(input);
    }
    const data = response.data.data
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
    if (
      data.length !== texts.length ||
      data.some(
        (vector) =>
          vector.length !== embeddingModel.dimensions ||
          vector.some((value) => !Number.isFinite(value))
      )
    )
      throw new Error('Invalid embedding response');
    if (this.externalKey && response.data.device?.startsWith('MTL'))
      this.activeDevice = response.data.device;
    return data;
  }
}
