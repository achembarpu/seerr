import logger from '@server/logger';
import { proxyRequestInterceptor } from '@server/utils/customProxyAgent';
import { userAgentRequestInterceptor } from '@server/utils/userAgent';
import axios, { type AxiosInstance } from 'axios';
import rateLimit, { type rateLimitOptions } from 'axios-rate-limit';
import { createHash } from 'crypto';
import { promises, type Dirent } from 'fs';
import mime from 'mime';
import path, { join } from 'path';

type ImageResponse = {
  meta: {
    revalidateAfter: number;
    curRevalidate: number;
    isStale: boolean;
    etag: string;
    extension: string | null;
    cacheKey: string;
    cacheMiss: boolean;
  };
  imageBuffer: Buffer;
};

const baseCacheDirectory = process.env.CONFIG_DIRECTORY
  ? `${process.env.CONFIG_DIRECTORY}/cache/images`
  : path.join(__dirname, '../../config/cache/images');

// Every entry also costs a directory block and up to a block of file slack
const ENTRY_OVERHEAD = 8192;

class CacheIndex {
  public totalSize = 0;
  private sizesInWriteOrder = new Map<string, { size: number }>();
  private reservations = new Map<string, number>();
  private pendingEvictions = new Map<string, Promise<void>>();

  public async reserve(cacheKey: string) {
    let eviction: Promise<void> | undefined;
    while ((eviction = this.pendingEvictions.get(cacheKey))) {
      await eviction;
    }
    this.reservations.set(cacheKey, (this.reservations.get(cacheKey) ?? 0) + 1);
  }

  public release(cacheKey: string) {
    const count = this.reservations.get(cacheKey) ?? 0;
    if (count <= 1) this.reservations.delete(cacheKey);
    else this.reservations.set(cacheKey, count - 1);
  }

  public isBusy(cacheKey: string) {
    return (
      this.reservations.has(cacheKey) || this.pendingEvictions.has(cacheKey)
    );
  }

  public entry(cacheKey: string) {
    return this.sizesInWriteOrder.get(cacheKey);
  }

  public trackEviction(cacheKey: string, work: Promise<void>) {
    const tracked = work.finally(() => {
      if (this.pendingEvictions.get(cacheKey) === tracked) {
        this.pendingEvictions.delete(cacheKey);
      }
    });
    this.pendingEvictions.set(cacheKey, tracked);
    return tracked;
  }

  public set(cacheKey: string, size: number) {
    this.delete(cacheKey);
    this.sizesInWriteOrder.set(cacheKey, { size });
    this.totalSize += size;
  }

  public delete(cacheKey: string) {
    this.totalSize -= this.sizesInWriteOrder.get(cacheKey)?.size ?? 0;
    this.sizesInWriteOrder.delete(cacheKey);
  }

  public evictOldest(maxSize: number): string[] {
    const evicted: string[] = [];

    for (const [cacheKey, entry] of this.sizesInWriteOrder) {
      if (this.totalSize <= maxSize) {
        break;
      }

      if (this.reservations.has(cacheKey)) continue;

      this.sizesInWriteOrder.delete(cacheKey);
      this.totalSize -= entry.size;
      evicted.push(cacheKey);
    }

    return evicted;
  }
}

class ImageProxy {
  private static cacheIndexes = new Map<string, Promise<CacheIndex>>();
  private static pendingStats = new Map<
    string,
    Promise<{ size: number; imageCount: number }>
  >();

  public static async clearCache(key: string) {
    let deletedImages = 0;
    const cacheDirectory = path.join(baseCacheDirectory, key);
    const cacheIndex = await ImageProxy.cacheIndexes.get(key);

    try {
      const files = await promises.readdir(cacheDirectory, {
        withFileTypes: true,
      });
      const directories = files.filter((file) => file.isDirectory());
      let next = 0;
      let firstError: unknown;
      const cleanEntries = async () => {
        while (next < directories.length) {
          const file = directories[next++];
          const filePath = path.join(cacheDirectory, file.name);
          try {
            // A completed refresh replaces the index entry while readdir runs.
            const indexedEntry = cacheIndex?.entry(file.name);
            const imageFiles = await promises.readdir(filePath);
            for (const imageFile of imageFiles) {
              const [, expireAtSt] = imageFile.split('.');
              const expireAt = Number(expireAtSt);

              if (Date.now() > expireAt) {
                if (
                  cacheIndex &&
                  (cacheIndex.isBusy(file.name) ||
                    cacheIndex.entry(file.name) !== indexedEntry)
                )
                  break;
                const removal = promises
                  .rm(filePath, { recursive: true })
                  .then(() => {
                    cacheIndex?.delete(file.name);
                    deletedImages += 1;
                  });
                await (cacheIndex
                  ? cacheIndex.trackEviction(file.name, removal)
                  : removal);
                break;
              }
            }
          } catch (e) {
            // Eviction or another cleanup can remove an entry mid-scan.
            if (e.code !== 'ENOENT') firstError ??= e;
          }
        }
      };
      // Bound cleanup's filesystem work so it can share the thread pool.
      await Promise.all(
        Array.from({ length: Math.min(2, directories.length) }, cleanEntries)
      );
      if (firstError) throw firstError;
    } catch (e) {
      if (e.code === 'ENOENT') {
        return;
      }
      logger.error('Failed to read directory', {
        label: 'Image Cache',
        message: e.message,
      });
    }

    logger.info(`Cleared ${deletedImages} stale image(s) from cache '${key}'`, {
      label: 'Image Cache',
    });
  }

  public static async getImageStats(
    key: string
  ): Promise<{ size: number; imageCount: number }> {
    let pending = ImageProxy.pendingStats.get(key);
    if (!pending) {
      pending = ImageProxy.scanImageStats(key);
      ImageProxy.pendingStats.set(key, pending);
    }
    try {
      return { ...(await pending) };
    } finally {
      if (ImageProxy.pendingStats.get(key) === pending) {
        ImageProxy.pendingStats.delete(key);
      }
    }
  }

  private static async scanImageStats(
    key: string
  ): Promise<{ size: number; imageCount: number }> {
    const directory = path.join(baseCacheDirectory, key);
    let entries: Dirent[];
    try {
      entries = await promises.readdir(directory, {
        withFileTypes: true,
      });
    } catch {
      return { size: 0, imageCount: 0 };
    }

    const pending = entries.map((entry) => ({
      entry,
      filePath: join(directory, entry.name),
    }));
    let size = 0;
    const walk = async () => {
      let item: (typeof pending)[number] | undefined;
      while ((item = pending.pop())) {
        try {
          if (item.entry.isDirectory()) {
            const children = await promises.readdir(item.filePath, {
              withFileTypes: true,
            });
            for (const entry of children) {
              pending.push({
                entry,
                filePath: join(item.filePath, entry.name),
              });
            }
          } else if (item.entry.isFile()) {
            const stat = await promises.stat(item.filePath);
            size += stat.size;
          }
        } catch {
          // Ignore individual files or directories removed during the scan.
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(2, pending.length) }, walk)
    );
    return { size, imageCount: entries.length };
  }

  private axios: AxiosInstance;
  private cacheVersion;
  private key;
  private maxCacheSize;
  private pendingWrites = new Map<string, Promise<ImageResponse | null>>();

  constructor(
    key: string,
    baseUrl: string,
    options: {
      cacheVersion?: number;
      rateLimitOptions?: rateLimitOptions;
      headers?: Record<string, string>;
      maxCacheSize?: number;
    } = {}
  ) {
    this.cacheVersion = options.cacheVersion ?? 1;
    this.key = key;
    this.maxCacheSize = options.maxCacheSize;
    this.axios = axios.create({
      baseURL: baseUrl,
      headers: options.headers,
    });
    this.axios.interceptors.request.use(proxyRequestInterceptor);
    this.axios.interceptors.request.use(userAgentRequestInterceptor);

    if (options.rateLimitOptions) {
      this.axios = rateLimit(this.axios, options.rateLimitOptions);
    }
  }

  public async getImage(
    path: string,
    fallbackPath?: string
  ): Promise<ImageResponse> {
    const cacheKey = this.getCacheKey(path);

    const imageResponse = await this.get(cacheKey);

    if (!imageResponse) {
      const newImage = await this.set(path, cacheKey);

      if (!newImage) {
        if (fallbackPath) {
          return await this.getImage(fallbackPath);
        } else {
          throw new Error('Failed to load image');
        }
      }

      return newImage;
    }

    // If the image is stale, we will revalidate it in the background.
    if (imageResponse.meta.isStale) {
      this.set(path, cacheKey);
    }

    return imageResponse;
  }

  public async clearCachedImage(path: string) {
    // find cacheKey
    const cacheKey = this.getCacheKey(path);
    const directory = join(this.getCacheDirectory(), cacheKey);

    try {
      await promises.access(directory);
    } catch (e) {
      if (e.code === 'ENOENT') {
        logger.debug(
          `Cache directory '${cacheKey}' does not exist; nothing to clear.`,
          {
            label: 'Image Cache',
          }
        );
        return;
      } else {
        logger.error('Error checking cache directory existence', {
          label: 'Image Cache',
          message: e.message,
        });
        return;
      }
    }

    try {
      const files = await promises.readdir(directory);

      await promises.rm(directory, { recursive: true });
      (await ImageProxy.cacheIndexes.get(this.key))?.delete(cacheKey);

      logger.debug(`Cleared ${files[0]} from cache 'avatar'`, {
        label: 'Image Cache',
      });
    } catch (e) {
      logger.error('Failed to clear cached image', {
        label: 'Image Cache',
        message: e.message,
      });
    }
  }

  private async get(cacheKey: string): Promise<ImageResponse | null> {
    try {
      const directory = join(this.getCacheDirectory(), cacheKey);
      const files = await promises.readdir(directory);
      const now = Date.now();

      for (const file of files) {
        const [, expireAtSt, etag, extension] = file.split('.');
        const buffer = await promises.readFile(join(directory, file));
        const expireAt = Number(expireAtSt);

        return {
          meta: {
            curRevalidate: Math.max(0, Math.floor((expireAt - now) / 1000)),
            revalidateAfter: expireAt,
            isStale: now > expireAt,
            etag,
            extension,
            cacheKey,
            cacheMiss: false,
          },
          imageBuffer: buffer,
        };
      }
    } catch {
      // No files. Treat as empty cache.
    }

    return null;
  }

  // Parallel writes to one entry would leave files the size limit never counts
  private set(path: string, cacheKey: string): Promise<ImageResponse | null> {
    let pendingWrite = this.pendingWrites.get(cacheKey);

    if (!pendingWrite) {
      pendingWrite = this.fetchAndCache(path, cacheKey).finally(() =>
        this.pendingWrites.delete(cacheKey)
      );
      this.pendingWrites.set(cacheKey, pendingWrite);
    }

    return pendingWrite;
  }

  private async fetchAndCache(
    path: string,
    cacheKey: string
  ): Promise<ImageResponse | null> {
    try {
      const directory = join(this.getCacheDirectory(), cacheKey);
      // Build the existing index before writing any new entries, but overlap
      // the scan with the upstream download. Otherwise the scan can include
      // concurrent writes that are then counted a second time during eviction.
      const [response, cacheIndex] = await Promise.all([
        this.axios.get(path, { responseType: 'arraybuffer' }),
        this.maxCacheSize ? this.getCacheIndex() : undefined,
      ]);

      const buffer = Buffer.from(response.data, 'binary');

      const contentType = String(response.headers['content-type'] || '');
      const extension = (mime.getExtension(contentType) || '').replace(
        /[^\w-]/g,
        ''
      );

      const cacheControl = String(response.headers['cache-control'] ?? '');
      const maxAgeDirective =
        /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i.exec(cacheControl);
      const maxAge = maxAgeDirective ? Number(maxAgeDirective[1]) : 86400;
      const expireAt = Date.now() + maxAge * 1000;
      const etag = (response.headers.etag ?? '').replace(/[^\w-]/g, '');

      if (cacheIndex) await cacheIndex.reserve(cacheKey);
      try {
        await this.writeToCacheDir(
          directory,
          extension,
          maxAge,
          expireAt,
          buffer,
          etag
        );
        cacheIndex?.set(cacheKey, buffer.length + ENTRY_OVERHEAD);
      } finally {
        if (cacheIndex) {
          cacheIndex.release(cacheKey);
          await this.evictCache(cacheIndex);
        }
      }

      return {
        meta: {
          curRevalidate: maxAge,
          revalidateAfter: expireAt,
          isStale: false,
          etag,
          extension,
          cacheKey,
          cacheMiss: true,
        },
        imageBuffer: buffer,
      };
    } catch (e) {
      logger.debug('Something went wrong caching image.', {
        label: 'Image Cache',
        errorMessage: e.message,
      });
      return null;
    }
  }

  private async writeToCacheDir(
    dir: string,
    extension: string | null,
    maxAge: number,
    expireAt: number,
    buffer: Buffer,
    etag: string
  ) {
    const filename = join(dir, `${maxAge}.${expireAt}.${etag}.${extension}`);

    await promises.rm(dir, { force: true, recursive: true }).catch(() => {
      // do nothing
    });

    await promises.mkdir(dir, { recursive: true });
    await promises.writeFile(filename, buffer);
  }

  private async evictCache(cacheIndex: CacheIndex) {
    if (!this.maxCacheSize) {
      return;
    }

    await Promise.all(
      cacheIndex.evictOldest(this.maxCacheSize).map((evictedKey) =>
        cacheIndex.trackEviction(
          evictedKey,
          promises
            .rm(join(this.getCacheDirectory(), evictedKey), {
              force: true,
              recursive: true,
            })
            .catch((e) => {
              logger.error('Failed to evict cached image', {
                label: 'Image Cache',
                message: e.message,
              });
            })
        )
      )
    );
  }

  private getCacheIndex() {
    let cacheIndex = ImageProxy.cacheIndexes.get(this.key);

    if (!cacheIndex) {
      cacheIndex = this.loadCacheIndex();
      ImageProxy.cacheIndexes.set(this.key, cacheIndex);
    }

    return cacheIndex;
  }

  private async loadCacheIndex() {
    const cacheDirectory = this.getCacheDirectory();
    const cacheKeys = await promises
      .readdir(cacheDirectory)
      .catch((): string[] => []);
    const entries: { cacheKey: string; size: number; writtenAt: number }[] = [];

    let next = 0;
    const scanEntries = async () => {
      while (next < cacheKeys.length) {
        const cacheKey = cacheKeys[next++];
        const directory = join(cacheDirectory, cacheKey);

        try {
          const files = await promises.readdir(directory);
          let size = ENTRY_OVERHEAD;
          let writtenAt = 0;
          for (const file of files) {
            const stat = await promises.stat(join(directory, file));
            size += stat.size;
            writtenAt = Math.max(writtenAt, stat.mtimeMs);
          }

          entries.push({ cacheKey, size, writtenAt });
        } catch {
          // Removed mid-scan, so there is nothing to count
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, cacheKeys.length) }, scanEntries)
    );

    const cacheIndex = new CacheIndex();

    entries
      .sort((a, b) => a.writtenAt - b.writtenAt)
      .forEach((entry) => cacheIndex.set(entry.cacheKey, entry.size));

    return cacheIndex;
  }

  private getCacheKey(path: string) {
    return this.getHash([this.key, this.cacheVersion, path]);
  }

  private getHash(items: (string | number | Buffer)[]) {
    const hash = createHash('sha256');
    for (const item of items) {
      if (typeof item === 'number') hash.update(String(item));
      else {
        hash.update(item);
      }
    }
    // See https://en.wikipedia.org/wiki/Base64#Filenames
    return hash.digest('base64').replace(/\//g, '-');
  }

  private getCacheDirectory() {
    return path.join(baseCacheDirectory, this.key);
  }
}

export default ImageProxy;
