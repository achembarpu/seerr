import { appDataPath } from '@server/utils/appDataVolume';
import axios from 'axios';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { mkdir, rename, stat, unlink } from 'fs/promises';
import net from 'net';
import path from 'path';
import { pipeline } from 'stream/promises';
import { setTimeout as delay } from 'timers/promises';
import { promisify } from 'util';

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

const externalModelAlias = 'seerr-bekko-q8-0b021421';
const embeddingModel = {
  name: 'bekko-embedding-v1-a8m-Q8_0.gguf',
  hash: '0b0214214287e90ffb98ffb47e1071e5b193fb420d1d99b2ec8aab0ebb507fc0',
  bytes: 118639520,
  repository: 'hotchpotch/bekko-embedding-v1-a8m-GGUF',
  revision: '4acacdea60b9393ae247a6ebf5b5707938c9755b',
};
const queryModel = {
  name: 'Qwen3.5-4B-Q3_K_M.gguf',
  hash: 'd6981ab4d77ba712b48ef69d69042d75b5e39b9dce5fb5a5b054fd08e06afb95',
  bytes: 2293388448,
  repository: 'unsloth/Qwen3.5-4B-GGUF',
  revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
};
const lowMemoryQueryModel = {
  ...queryModel,
  name: 'Qwen3.5-4B-UD-IQ3_XXS.gguf',
  hash: '00aab66a2359a9afc52f0ab757e61f9be1656e6fcaba8468bd95579a8b2cbc40',
  bytes: 1949047968,
};
async function checksum(
  filename: string,
  signal: AbortSignal
): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename, {
    highWaterMark: 1024 * 1024,
    signal,
  }))
    hash.update(chunk);
  return hash.digest('hex');
}

async function weightIdentity(filename: string): Promise<string | undefined> {
  try {
    const file = await stat(filename, { bigint: true });
    if (!file.isFile()) throw new Error('Model weights must be a regular file');
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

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
abstract class InferenceRuntime {
  private process?: ChildProcess;
  private starting?: Promise<void>;
  protected baseUrl = '';
  protected externalKey?: string;
  private verifiedWeights?: string;
  get externalAvailable(): boolean {
    return (
      !!process.env.SEERR_EMBEDDING_URL && !!process.env.SEERR_EMBEDDING_API_KEY
    );
  }
  // Do not pass local inference traffic through the configured outbound proxy.
  protected readonly local = axios.create({ proxy: false });
  protected readonly key = randomBytes(24).toString('hex');
  devices: InferenceDevice[] = [];
  activeDevice?: string;
  deviceWarning?: string;
  constructor(
    private readonly configuredDevice: () => string,
    private readonly embedding: boolean
  ) {}
  private readonly queryWeights =
    process.env.SEERR_QUERY_MODEL === 'low-memory'
      ? lowMemoryQueryModel
      : queryModel;

  private get weights() {
    return this.embedding ? embeddingModel : this.queryWeights;
  }
  downloadBytes = 0;
  get downloadTotal(): number {
    return this.weights.bytes;
  }
  phase: 'idle' | 'downloading' | 'starting' | 'ready' = 'idle';

  private async verifyWeights(
    filename: string,
    expected: string,
    signal: AbortSignal
  ): Promise<boolean | undefined> {
    signal.throwIfAborted();
    const identity = await weightIdentity(filename);
    if (!identity) return undefined;
    const verifiedIdentity = `${expected}:${identity}`;
    if (this.verifiedWeights === verifiedIdentity) return true;
    const verified = (await checksum(filename, signal)) === expected;
    if ((await weightIdentity(filename)) !== identity)
      throw new Error('Model weights changed during SHA-256 verification');
    if (verified) this.verifiedWeights = verifiedIdentity;
    return verified;
  }

  private async model(signal: AbortSignal): Promise<string> {
    const directory = path.join(appDataPath(), 'models');
    await mkdir(directory, { recursive: true });
    const { name, hash, repository, revision } = this.weights;
    const filename = path.join(directory, name);
    const verified = await this.verifyWeights(filename, hash, signal);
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
      if ((await checksum(temporary, signal)) !== hash)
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
    const configured = this.configuredDevice();
    const selection =
      (!this.embedding && configured === 'external' ? 'auto' : configured) ||
      'auto';
    if (selection === 'external') {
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
    const endpoint = process.env.SEERR_EMBEDDING_URL;
    const key = process.env.SEERR_EMBEDDING_API_KEY;
    if (!endpoint || !key || key.length < 32)
      throw new Error(
        'Host inference requires SEERR_EMBEDDING_URL and a key of at least 32 characters'
      );
    const url = new URL(endpoint);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', 'host.docker.internal'].includes(
        url.hostname
      ) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw new Error(
        'Host inference URL must point to localhost or host.docker.internal'
      );
    const baseUrl = url.origin;
    const response = await this.local.get<{ data: { id: string }[] }>(
      `${baseUrl}/v1/models`,
      {
        headers: { Authorization: `Bearer ${key}` },
        timeout: 10000,
        signal,
      }
    );
    if (!response.data.data?.some((model) => model.id === externalModelAlias))
      throw new Error(
        'Host inference does not advertise the expected Seerr embedding model'
      );
    this.baseUrl = baseUrl;
    this.externalKey = key;
    this.phase = 'ready';
    try {
      await this.verifyRuntime?.();
      signal.throwIfAborted();
      this.activeDevice = 'external';
    } catch (error) {
      this.externalKey = undefined;
      throw error;
    }
  }

  private async launchProcess(
    binary: string,
    modelPath: string,
    device: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const port = await freePort();
    this.baseUrl = `http://127.0.0.1:${port}`;
    const metal = device?.startsWith('MTL');
    const child = spawn(
      binary,
      [
        '--model',
        modelPath,
        ...(this.embedding
          ? [
              '--embedding',
              '--pooling',
              'mean',
              '--ctx-size',
              metal ? '2048' : '512',
              '--threads',
              '2',
              '--parallel',
              metal ? '4' : '1',
              ...(metal
                ? ['--batch-size', '1024', '--ubatch-size', '1024']
                : []),
            ]
          : ['--ctx-size', '2048', '--threads', '4', '--parallel', '1']),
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
        this.phase = 'ready';
        await this.verifyRuntime?.();
        signal.throwIfAborted();
        this.activeDevice = device ?? 'cpu';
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

  protected verifyRuntime?(): Promise<void>;

  stop(): void {
    this.process?.kill();
    this.process = undefined;
    this.externalKey = undefined;
    this.activeDevice = undefined;
    this.phase = 'idle';
  }
}

export class EmbeddingEngine extends InferenceRuntime {
  constructor(configuredDevice: () => string = () => 'auto') {
    super(configuredDevice, true);
  }

  protected async verifyRuntime(): Promise<void> {
    await this.embed(['test']);
  }

  async embed(
    texts: string[],
    signal?: AbortSignal,
    timeout = 120000
  ): Promise<number[][]> {
    if (this.phase !== 'ready') throw new Error('Embedding model is not ready');
    const options = {
      timeout,
      signal,
      headers: { Authorization: `Bearer ${this.externalKey ?? this.key}` },
      proxy: false as const,
    };
    const request = (input: (string | number[])[]) =>
      this.local.post<{ data: { embedding: number[]; index: number }[] }>(
        `${this.baseUrl}/v1/embeddings`,
        { input },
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
          vector.length !== 384 ||
          vector.some((value) => !Number.isFinite(value))
      )
    )
      throw new Error('Invalid embedding response');
    return data;
  }
}

export class QueryEngine extends InferenceRuntime {
  constructor(configuredDevice: () => string) {
    super(configuredDevice, false);
  }

  async complete(
    body: object,
    signal: AbortSignal
  ): Promise<string | undefined> {
    if (this.phase !== 'ready') return undefined;
    const { data } = await this.local.post<{
      choices?: { finish_reason?: string; message?: { content?: string } }[];
    }>(`${this.baseUrl}/v1/chat/completions`, body, {
      signal,
      timeout: 2000,
      headers: { Authorization: `Bearer ${this.key}` },
    });
    const output = data.choices?.[0];
    return output?.finish_reason === 'stop'
      ? output.message?.content
      : undefined;
  }
}
