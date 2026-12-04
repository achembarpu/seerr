import { appDataPath } from '@server/utils/appDataVolume';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

export async function modelSha256(filename: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename, {
    highWaterMark: 1024 * 1024,
    signal,
  }))
    hash.update(chunk);
  return hash.digest('hex');
}

async function identity(filename: string, bytes: number) {
  const file = await stat(filename, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }
  );
  if (!file) return undefined;
  if (!file.isFile()) throw new Error('Model weights must be a regular file');
  if (file.size !== BigInt(bytes)) return false;
  return [
    file.dev,
    file.ino,
    file.size,
    file.birthtimeNs,
    file.mtimeNs,
    file.ctimeNs,
  ].join(':');
}

/** Reuse SHA-256 verification for unchanged files in the local app account. */
export class ModelVerification {
  private readonly previous = new Map<string, string>();

  constructor(private readonly directory: string) {}

  private async privateDirectory(): Promise<boolean> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.directory);
    return (
      directory.isDirectory() &&
      directory.uid === process.getuid?.() &&
      (directory.mode & 0o077) === 0
    );
  }

  private async read(filename: string) {
    const handle = await open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const file = await handle.stat();
      if (
        file.isFile() &&
        file.uid === process.getuid?.() &&
        (file.mode & 0o077) === 0 &&
        file.size <= 256
      )
        return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }

  private async write(filename: string, record: string) {
    const temporary = `${filename}.${randomUUID()}.partial`;
    try {
      await writeFile(temporary, record, { flag: 'wx', mode: 0o600 });
      await rename(temporary, filename);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async verify(
    filename: string,
    bytes: number,
    expected: string,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const before = await identity(filename, bytes);
    if (!before) return before;
    const record = `sha256:${expected}:${before}`;
    const memoryHit = this.previous.get(filename) === record;
    const persist =
      !memoryHit && (await this.privateDirectory().catch(() => false));
    const stamp = path.join(
      this.directory,
      createHash('sha256')
        .update(filename)
        .update('\0')
        .update(expected)
        .digest('hex')
    );
    const diskHit =
      persist && (await this.read(stamp).catch(() => undefined)) === record;
    const verified =
      memoryHit ||
      diskHit ||
      (await modelSha256(filename, signal)) === expected;
    signal.throwIfAborted();
    if ((await identity(filename, bytes)) !== before)
      throw new Error('Model weights changed during SHA-256 verification');
    if (!verified) return false;
    this.previous.set(filename, record);
    if (persist && !diskHit)
      await this.write(stamp, record).catch(() => undefined);
    return true;
  }
}

export const modelVerification = new ModelVerification(
  path.join(appDataPath(), 'verified-models')
);
