import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs, type Dirent, type Stats } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import type ImageProxyClass from '@server/lib/imageproxy';

const IMAGE_SIZE = 1000;
// Each image is charged 8 KiB on top of its size, so two fit
const MAX_CACHE_SIZE = 5 * 4096;

let ImageProxy: typeof ImageProxyClass;
let configDirectory: string;
let server: http.Server;
let baseUrl: string;
const upstreamRequests: (string | undefined)[] = [];
const failingPaths = new Set<string | undefined>();

before(async () => {
  configDirectory = await mkdtemp(join(tmpdir(), 'seerr-imageproxy-'));
  // The cache directory is resolved when the module loads
  process.env.CONFIG_DIRECTORY = configDirectory;
  ImageProxy = (await import('@server/lib/imageproxy')).default;

  server = http.createServer((req, res) => {
    upstreamRequests.push(req.url);

    if (failingPaths.has(req.url)) {
      res.writeHead(500);
      res.end();
      return;
    }

    const cacheControl =
      req.url === '/stale.jpg'
        ? 'public, max-age=0, must-revalidate'
        : 'public, max-age=120, immutable';
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Cache-Control': cacheControl,
    });
    res.end(Buffer.alloc(IMAGE_SIZE));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(configDirectory, { recursive: true, force: true });
});

describe('ImageProxy cache size limit', () => {
  it('evicts the oldest images once the cache is over the limit', async () => {
    const proxy = new ImageProxy('eviction', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });

    for (const name of ['a', 'b', 'c', 'd']) {
      await proxy.getImage(`/${name}.jpg`);
    }

    const { imageCount } = await ImageProxy.getImageStats('eviction');
    assert.strictEqual(imageCount, 2);
    assert.strictEqual((await proxy.getImage('/d.jpg')).meta.cacheMiss, false);
    assert.strictEqual((await proxy.getImage('/a.jpg')).meta.cacheMiss, true);
  });

  it('counts images cached before the limit applied', async () => {
    const uncapped = new ImageProxy('existing', baseUrl);

    for (const name of ['a', 'b', 'c']) {
      await uncapped.getImage(`/${name}.jpg`);
    }

    const capped = new ImageProxy('existing', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });
    await capped.getImage('/d.jpg');

    const { imageCount } = await ImageProxy.getImageStats('existing');
    assert.strictEqual(imageCount, 2);
  });

  it('fetches an image once for concurrent misses', async () => {
    const proxy = new ImageProxy('concurrent', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });

    await Promise.all(
      Array.from({ length: 10 }, () => proxy.getImage('/same.jpg'))
    );

    assert.strictEqual(
      upstreamRequests.filter((url) => url === '/same.jpg').length,
      1
    );
  });

  it('keeps concurrent cold writes consistent while the cache index loads', async () => {
    const proxy = new ImageProxy('cold-index-race', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });
    const loadIndex = proxy['loadCacheIndex'].bind(proxy);
    let releaseIndex!: () => void;
    const indexReady = new Promise<void>((resolve) => {
      releaseIndex = resolve;
    });
    proxy['loadCacheIndex'] = async () => {
      await indexReady;
      return loadIndex();
    };
    const paths = ['a', 'b', 'c', 'd'].map((name) => `/cold-index-${name}.jpg`);
    const requests = Promise.all(paths.map((path) => proxy.getImage(path)));
    try {
      for (let attempts = 0; attempts < 100; attempts++) {
        if (paths.every((path) => upstreamRequests.includes(path))) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(paths.every((path) => upstreamRequests.includes(path)));
      // Give concurrent writes a chance to reach the gated index on old code.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      releaseIndex();
      await requests;
    }

    const { imageCount, size } =
      await ImageProxy.getImageStats('cold-index-race');
    const index = await ImageProxy['cacheIndexes'].get('cold-index-race');
    assert.equal(imageCount, 2);
    assert.equal(size, 2 * IMAGE_SIZE);
    assert.equal(index?.totalSize, 2 * (IMAGE_SIZE + 8192));
  });

  it('bounds filesystem operations while rebuilding an existing cache index', async () => {
    const root = join(configDirectory, 'cache/images/cold-index-bounded');
    for (let index = 0; index < 8; index++) {
      const directory = join(root, String(index));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'first'), 'a');
      await writeFile(join(directory, 'second'), 'bc');
    }
    const filesystem = fs as unknown as {
      readdir: (
        directory: string,
        options?: { withFileTypes: boolean }
      ) => Promise<(string | Dirent)[]>;
      stat: (path: string) => Promise<Stats>;
    };
    const realReaddir = filesystem.readdir.bind(filesystem);
    const realStat = filesystem.stat.bind(filesystem);
    let active = 0;
    let maximum = 0;
    const track = async <T>(work: () => Promise<T>) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await work();
      } finally {
        active--;
      }
    };
    const readdirMock = mock.method(
      filesystem,
      'readdir',
      async (directory: string, options?: { withFileTypes: boolean }) =>
        track(() => realReaddir(directory, options))
    );
    const statMock = mock.method(filesystem, 'stat', async (filePath: string) =>
      track(() => realStat(filePath))
    );
    try {
      const proxy = new ImageProxy('cold-index-bounded', baseUrl, {
        maxCacheSize: MAX_CACHE_SIZE,
      });
      const index = await proxy['getCacheIndex']();
      assert.equal(index.totalSize, 8 * (8192 + 3));
      assert.equal(maximum, 4);
    } finally {
      readdirMock.mock.restore();
      statMock.mock.restore();
    }
  });

  it('does not evict an image while its cached file is being refreshed', async () => {
    const uncapped = new ImageProxy('refresh-eviction', baseUrl);
    await uncapped.getImage('/stale.jpg');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await uncapped.getImage('/refresh-existing.jpg');

    const proxy = new ImageProxy('refresh-eviction', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });
    const index = await proxy['getCacheIndex']();
    const staleDirectory = join(
      configDirectory,
      'cache/images/refresh-eviction',
      proxy['getCacheKey']('/stale.jpg')
    );
    const originalWrite = proxy['writeToCacheDir'].bind(proxy);
    let notifyWritten!: () => void;
    let releaseWrite!: () => void;
    const written = new Promise<void>((resolve) => {
      notifyWritten = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    proxy['writeToCacheDir'] = async (...args) => {
      await originalWrite(...args);
      if (args[0] === staleDirectory) {
        notifyWritten();
        await released;
      }
    };

    await proxy.getImage('/stale.jpg');
    try {
      await Promise.race([
        written,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error('refresh did not start')),
            2000
          );
          timer.unref();
        }),
      ]);
      await proxy.getImage('/refresh-new.jpg');
    } finally {
      releaseWrite();
      await Promise.all(proxy['pendingWrites'].values());
    }

    const { imageCount, size } =
      await ImageProxy.getImageStats('refresh-eviction');
    assert.equal(imageCount, 2);
    assert.equal(size, 2 * IMAGE_SIZE);
    assert.equal(index.totalSize, 2 * (IMAGE_SIZE + 8192));
  });

  it(
    'waits for an ongoing eviction before rewriting that image',
    { timeout: 5000 },
    async () => {
      const uncapped = new ImageProxy('eviction-before-refresh', baseUrl);
      await uncapped.getImage('/stale.jpg');
      await new Promise((resolve) => setTimeout(resolve, 10));
      await uncapped.getImage('/eviction-existing.jpg');
      const proxy = new ImageProxy('eviction-before-refresh', baseUrl, {
        maxCacheSize: MAX_CACHE_SIZE,
      });
      const index = await proxy['getCacheIndex']();
      const staleKey = proxy['getCacheKey']('/stale.jpg');
      const staleDirectory = join(
        configDirectory,
        'cache/images/eviction-before-refresh',
        staleKey
      );
      let evictionStarted!: () => void;
      let releaseEviction!: () => void;
      let reserveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        evictionStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseEviction = resolve;
      });
      const reserving = new Promise<void>((resolve) => {
        reserveStarted = resolve;
      });
      const originalReserve = index.reserve.bind(index);
      index.reserve = async (key) => {
        if (key === staleKey) reserveStarted();
        await originalReserve(key);
      };
      const originalWrite = proxy['writeToCacheDir'].bind(proxy);
      let rewriteStarted = false;
      proxy['writeToCacheDir'] = async (...args) => {
        if (args[0] === staleDirectory) rewriteStarted = true;
        await originalWrite(...args);
      };
      const originalRm = fs.rm.bind(fs);
      let blocked = false;
      const rmMock = mock.method(
        fs,
        'rm',
        async (...args: Parameters<typeof fs.rm>) => {
          const [path, options] = args;
          if (path === staleDirectory && !blocked) {
            blocked = true;
            evictionStarted();
            await released;
          }
          return originalRm(path, options);
        }
      );
      const newImage = proxy.getImage('/eviction-new.jpg');
      try {
        await started;
        await proxy.getImage('/stale.jpg');
        await reserving;
        assert.equal(rewriteStarted, false);
      } finally {
        releaseEviction();
        await newImage;
        await Promise.all(proxy['pendingWrites'].values());
        rmMock.mock.restore();
      }
      assert.equal(rewriteStarted, true);
      const { imageCount, size } = await ImageProxy.getImageStats(
        'eviction-before-refresh'
      );
      assert.equal(imageCount, 2);
      assert.equal(size, 2 * IMAGE_SIZE);
      assert.equal(index.totalSize, 2 * (IMAGE_SIZE + 8192));
    }
  );

  it('retries an image after a failed fetch', async () => {
    const proxy = new ImageProxy('retry', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });

    failingPaths.add('/flaky.jpg');
    await assert.rejects(proxy.getImage('/flaky.jpg'));

    failingPaths.delete('/flaky.jpg');
    const image = await proxy.getImage('/flaky.jpg');
    assert.strictEqual(image.meta.cacheMiss, true);
  });
});

describe('ImageProxy freshness', () => {
  it('reads max-age among other directives and retains the original expiry', async () => {
    const proxy = new ImageProxy('freshness', baseUrl);
    const first = await proxy.getImage('/fresh.jpg');
    const cached = await proxy.getImage('/fresh.jpg');

    assert.strictEqual(first.meta.curRevalidate, 120);
    assert.strictEqual(cached.meta.revalidateAfter, first.meta.revalidateAfter);
    assert.ok(cached.meta.curRevalidate <= 120);
    assert.ok(cached.meta.curRevalidate > 0);
  });

  it('does not give stale images a new browser cache lifetime', async () => {
    const proxy = new ImageProxy('stale', baseUrl);
    const first = await proxy.getImage('/stale.jpg');
    assert.strictEqual(first.meta.curRevalidate, 0);

    const cached = await proxy.getImage('/stale.jpg');
    assert.strictEqual(cached.meta.curRevalidate, 0);
    // Let the background refresh finish before the test server is closed.
    await Promise.all(proxy['pendingWrites'].values());
  });
});

describe('ImageProxy cleanup', () => {
  it(
    'keeps an image refreshed after cleanup read its old expiry',
    { timeout: 5000 },
    async () => {
      const proxy = new ImageProxy('cleanup-finished-refresh', baseUrl, {
        maxCacheSize: MAX_CACHE_SIZE,
      });
      await proxy.getImage('/stale.jpg');
      await new Promise((resolve) => setTimeout(resolve, 10));
      const index = await proxy['getCacheIndex']();
      const staleDirectory = join(
        configDirectory,
        'cache/images/cleanup-finished-refresh',
        proxy['getCacheKey']('/stale.jpg')
      );
      let notifyRead!: () => void;
      let releaseRead!: () => void;
      const read = new Promise<void>((resolve) => {
        notifyRead = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const filesystem = fs as unknown as {
        readdir: (
          directory: string,
          options?: { withFileTypes: boolean }
        ) => Promise<(string | Dirent)[]>;
      };
      const originalReaddir = filesystem.readdir.bind(filesystem);
      let blocked = false;
      const readdirMock = mock.method(
        filesystem,
        'readdir',
        async (directory: string, options?: { withFileTypes: boolean }) => {
          const entries = await originalReaddir(directory, options);
          if (directory === staleDirectory && !blocked) {
            blocked = true;
            notifyRead();
            await released;
          }
          return entries;
        }
      );
      const cleanup = ImageProxy.clearCache('cleanup-finished-refresh');
      try {
        await read;
        await proxy.getImage('/stale.jpg');
        await Promise.all(proxy['pendingWrites'].values());
      } finally {
        releaseRead();
        await cleanup;
        readdirMock.mock.restore();
      }
      assert.equal(
        (await ImageProxy.getImageStats('cleanup-finished-refresh')).imageCount,
        1
      );
      assert.equal(index.totalSize, IMAGE_SIZE + 8192);
    }
  );

  it(
    'leaves a stale image alone while its refresh is writing',
    { timeout: 5000 },
    async () => {
      const proxy = new ImageProxy('cleanup-refresh', baseUrl, {
        maxCacheSize: MAX_CACHE_SIZE,
      });
      await proxy.getImage('/stale.jpg');
      await new Promise((resolve) => setTimeout(resolve, 10));
      const index = await proxy['getCacheIndex']();
      const originalWrite = proxy['writeToCacheDir'].bind(proxy);
      let notifyWritten!: () => void;
      let releaseWrite!: () => void;
      const written = new Promise<void>((resolve) => {
        notifyWritten = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      proxy['writeToCacheDir'] = async (...args) => {
        await originalWrite(...args);
        notifyWritten();
        await released;
      };
      await proxy.getImage('/stale.jpg');
      try {
        await written;
        await ImageProxy.clearCache('cleanup-refresh');
        assert.equal(
          (await ImageProxy.getImageStats('cleanup-refresh')).imageCount,
          1
        );
        assert.equal(index.totalSize, IMAGE_SIZE + 8192);
      } finally {
        releaseWrite();
        await Promise.all(proxy['pendingWrites'].values());
      }
    }
  );

  it('removes stale entries without evicting fresh images from the size index', async () => {
    const proxy = new ImageProxy('cleanup-index', baseUrl, {
      maxCacheSize: MAX_CACHE_SIZE,
    });
    await proxy.getImage('/stale.jpg');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await proxy.getImage('/cleanup-fresh.jpg');
    await ImageProxy.clearCache('cleanup-index');
    await proxy.getImage('/cleanup-new.jpg');

    assert.equal(
      (await ImageProxy.getImageStats('cleanup-index')).imageCount,
      2
    );
    assert.equal(
      (await proxy.getImage('/cleanup-fresh.jpg')).meta.cacheMiss,
      false
    );
  });

  it('continues after removing directories with multiple stale files and ignores symlinks', async () => {
    const root = join(configDirectory, 'cache/images/cleanup-multiple');
    const outside = join(configDirectory, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, '1.1..jpeg'), 'outside');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'plain-file'), 'keep');
    await symlink(outside, join(root, 'link'), 'junction');
    for (const name of ['first', 'second']) {
      const directory = join(root, name);
      await mkdir(directory);
      await writeFile(join(directory, '1.1.a.jpeg'), 'old');
      await writeFile(join(directory, '1.1.b.jpeg'), 'old');
    }

    await ImageProxy.clearCache('cleanup-multiple');
    assert.deepEqual((await readdir(root)).sort(), ['link', 'plain-file']);
    assert.deepEqual(await readdir(outside), ['1.1..jpeg']);
  });

  it('continues cleaning when another task removes an entry during the scan', async () => {
    const root = join(configDirectory, 'cache/images/cleanup-race');
    const missing = join(root, 'missing');
    for (const name of ['missing', 'stale']) {
      const directory = join(root, name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, '1.1..jpeg'), 'old');
    }
    const filesystem = fs as unknown as {
      readdir: (
        directory: string,
        options?: { withFileTypes: boolean }
      ) => Promise<(string | Dirent)[]>;
    };
    const realReaddir = filesystem.readdir.bind(filesystem);
    const readdirMock = mock.method(
      filesystem,
      'readdir',
      async (directory: string, options?: { withFileTypes: boolean }) => {
        if (directory === missing) {
          await rm(missing, { recursive: true });
          throw Object.assign(new Error('entry disappeared'), {
            code: 'ENOENT',
          });
        }
        const entries = await realReaddir(directory, options);
        return directory === root
          ? entries.sort((a, b) =>
              (typeof a === 'string' ? a : a.name).localeCompare(
                typeof b === 'string' ? b : b.name
              )
            )
          : entries;
      }
    );
    try {
      await ImageProxy.clearCache('cleanup-race');
    } finally {
      readdirMock.mock.restore();
    }
    assert.deepEqual(await readdir(root), []);
  });

  it('bounds concurrent directory reads while cleaning a large cache', async () => {
    const root = join(configDirectory, 'cache/images/cleanup-concurrency');
    for (let index = 0; index < 8; index++) {
      const directory = join(root, String(index));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, '1.9999999999999..jpeg'), 'fresh');
    }
    const filesystem = fs as unknown as {
      readdir: (
        directory: string,
        options?: { withFileTypes: boolean }
      ) => Promise<(string | Dirent)[]>;
    };
    const realReaddir = filesystem.readdir.bind(filesystem);
    let active = 0;
    let maximum = 0;
    const readdirMock = mock.method(
      filesystem,
      'readdir',
      async (directory: string, options?: { withFileTypes: boolean }) => {
        if (!directory.startsWith(`${root}${sep}`))
          return realReaddir(directory, options);
        active++;
        maximum = Math.max(maximum, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return await realReaddir(directory, options);
        } finally {
          active--;
        }
      }
    );
    try {
      await ImageProxy.clearCache('cleanup-concurrency');
    } finally {
      readdirMock.mock.restore();
    }
    assert.equal(maximum, 2);
    assert.equal((await readdir(root)).length, 8);
  });
});

describe('ImageProxy statistics', () => {
  it('counts cache entries and sums nested files without following symlinks', async () => {
    const root = join(configDirectory, 'cache/images/statistics');
    const outside = join(configDirectory, 'stats-outside');
    await mkdir(join(root, 'entry', 'nested'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, 'root-file'), 'abcd');
    await writeFile(join(root, 'entry', 'image'), '123456');
    await writeFile(join(root, 'entry', 'nested', 'image'), '123456789');
    await writeFile(join(outside, 'ignored'), 'not counted');
    await symlink(outside, join(root, 'link'), 'junction');

    assert.deepEqual(await ImageProxy.getImageStats('statistics'), {
      size: 19,
      imageCount: 3,
    });
    assert.deepEqual(await ImageProxy.getImageStats('absent-statistics'), {
      size: 0,
      imageCount: 0,
    });
  });

  it('shares simultaneous scans and bounds filesystem operations', async () => {
    const root = join(configDirectory, 'cache/images/statistics-concurrency');
    for (let index = 0; index < 8; index++) {
      const directory = join(root, String(index));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'image'), Buffer.alloc(index + 1));
    }
    const filesystem = fs as unknown as {
      readdir: (
        directory: string,
        options?: { withFileTypes: boolean }
      ) => Promise<(string | Dirent)[]>;
      stat: (path: string) => Promise<Stats>;
    };
    const realReaddir = filesystem.readdir.bind(filesystem);
    const realStat = filesystem.stat.bind(filesystem);
    let rootReads = 0;
    let active = 0;
    let maximum = 0;
    const track = async <T>(work: () => Promise<T>) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await work();
      } finally {
        active--;
      }
    };
    const readdirMock = mock.method(
      filesystem,
      'readdir',
      async (directory: string, options?: { withFileTypes: boolean }) => {
        if (directory === root) rootReads++;
        return track(() => realReaddir(directory, options));
      }
    );
    const statMock = mock.method(filesystem, 'stat', async (path: string) =>
      track(() => realStat(path))
    );
    try {
      const [first, second] = await Promise.all([
        ImageProxy.getImageStats('statistics-concurrency'),
        ImageProxy.getImageStats('statistics-concurrency'),
      ]);
      assert.deepEqual(first, { size: 36, imageCount: 8 });
      assert.deepEqual(second, first);
      assert.notStrictEqual(first, second);
      assert.equal(rootReads, 1);
      assert.ok(
        maximum <= 2,
        `expected at most two active filesystem operations, saw ${maximum}`
      );
    } finally {
      readdirMock.mock.restore();
      statMock.mock.restore();
    }
  });

  it('continues counting other files when an entry disappears', async () => {
    const root = join(configDirectory, 'cache/images/statistics-race');
    await mkdir(root, { recursive: true });
    const missing = join(root, 'missing');
    await writeFile(missing, 'gone');
    await writeFile(join(root, 'present'), 'present');
    const filesystem = fs as unknown as {
      stat: (path: string) => Promise<Stats>;
    };
    const realStat = filesystem.stat.bind(filesystem);
    const statMock = mock.method(
      filesystem,
      'stat',
      async (filePath: string) => {
        if (filePath === missing) {
          await rm(missing);
          throw Object.assign(new Error('entry disappeared'), {
            code: 'ENOENT',
          });
        }
        return realStat(filePath);
      }
    );
    try {
      assert.deepEqual(await ImageProxy.getImageStats('statistics-race'), {
        size: 7,
        imageCount: 2,
      });
    } finally {
      statMock.mock.restore();
    }
  });
});
