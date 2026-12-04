import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ModelVerification } from './modelVerification';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const signal = new AbortController().signal;

it(
  'reuses a private verification record across starts and rehashes changed files',
  { skip: !process.getuid },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'seerr-model-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'model');
    const ledger = path.join(directory, 'verified');
    const contents = 'good weights';
    const expected = hash(contents);
    const bytes = Buffer.byteLength(contents);
    const running = new ModelVerification(ledger);
    const verify = (digest = expected) =>
      new ModelVerification(ledger).verify(file, bytes, digest, signal);

    assert.equal(await verify(), undefined);
    await writeFile(file, contents);
    assert.equal(await running.verify(file, bytes, expected, signal), true);
    assert.equal(await running.verify(file, bytes, expected, signal), true);
    const [stampName] = await readdir(ledger);
    const stamp = path.join(ledger, stampName);
    const first = await stat(stamp, { bigint: true });
    assert.equal(first.mode & 0o777n, 0o600n);
    assert.equal(await verify(), true);
    assert.equal((await stat(stamp, { bigint: true })).ino, first.ino);
    assert.equal(await verify(hash('a different release')), false);

    const previous = await stat(file);
    await writeFile(file, 'bad weights!');
    await utimes(file, previous.atime, previous.mtime);
    assert.equal(await running.verify(file, bytes, expected, signal), false);
    assert.equal(await verify(), false);
    const replacement = path.join(directory, 'replacement');
    await writeFile(replacement, contents);
    await rename(replacement, file);
    assert.equal(await verify(), true);
    assert.notEqual((await stat(stamp, { bigint: true })).ino, first.ino);

    await writeFile(stamp, 'interrupted verification record');
    const stale = await stat(stamp, { bigint: true });
    assert.equal(await verify(), true);
    assert.notEqual((await stat(stamp, { bigint: true })).ino, stale.ino);
  }
);

it(
  'verifies normally when its cache directory is shared',
  { skip: !process.getuid },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'seerr-model-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'model');
    const ledger = path.join(directory, 'verified');
    await mkdir(ledger);
    await chmod(ledger, 0o755);
    await writeFile(file, 'weights');
    const verifier = new ModelVerification(ledger);
    assert.equal(await verifier.verify(file, 7, hash('weights'), signal), true);
    assert.deepEqual(await readdir(ledger), []);
  }
);
