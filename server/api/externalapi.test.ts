import type { CacheStats, CacheStore } from '@server/lib/cache';
import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ExternalAPI from './externalapi';

class TestCache implements CacheStore {
  private values = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    const value = this.values.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  set<T>(key: string, value: T): boolean {
    this.values.set(key, structuredClone(value));
    return true;
  }

  del(key: string): number {
    return Number(this.values.delete(key));
  }

  getTtl(): number | undefined {
    return undefined;
  }

  getStats(): CacheStats {
    return { hits: 0, misses: 0, keys: this.values.size, ksize: 0, vsize: 0 };
  }

  flushAll(): void {
    this.values.clear();
  }

  keys(): string[] {
    return [...this.values.keys()];
  }
}

type Result = { nested: { value: string } };
type Loader = (config: AxiosRequestConfig) => Promise<Result>;

class TestExternalAPI extends ExternalAPI {
  constructor(
    cache: CacheStore,
    loader: Loader,
    token = 'same-token',
    timeout?: number
  ) {
    super(
      'https://example.test',
      { apikey: token },
      { nodeCache: cache, timeout }
    );
    this.axios.defaults.adapter = async (config) =>
      ({
        data: await loader(config),
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }) as AxiosResponse;
  }

  public load(
    config?: AxiosRequestConfig,
    ttl?: number,
    transform?: (data: Result) => Result
  ): Promise<Result> {
    return this.get('/item', config, ttl, { transform });
  }

  public invalidate(options?: Record<string, unknown>): void {
    this.removeCache('/item', options);
  }

  public loadRolling(config?: AxiosRequestConfig, ttl = 300): Promise<Result> {
    return this.getRolling('/item', config, ttl);
  }

  public send(config?: AxiosRequestConfig): Promise<Result> {
    return this.post('/item', { value: 'same' }, config);
  }
}

const barrier = () => {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release: () => release() };
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('External API request caching', () => {
  it('shares rolling-cache misses with the same overridden base URL', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    };
    const clients = Array.from(
      { length: 10 },
      () => new TestExternalAPI(cache, loader)
    );
    const requests = clients.map((client) =>
      client.loadRolling({ baseURL: 'https://discover.example.test' })
    );
    await nextTurn();
    try {
      assert.equal(calls, 1);
    } finally {
      gate.release();
    }
    await Promise.all(requests);
  });

  it('separates cached responses for different overridden base URLs', async () => {
    const cache = new TestCache();
    let calls = 0;
    const client = new TestExternalAPI(cache, async (config) => ({
      nested: { value: `${++calls}:${config.baseURL}` },
    }));
    const first = await client.load({ baseURL: 'https://first.example.test' });
    const second = await client.load({
      baseURL: 'https://second.example.test',
    });
    assert.equal(first.nested.value, '1:https://first.example.test');
    assert.equal(second.nested.value, '2:https://second.example.test');
    assert.equal(
      (await client.load({ baseURL: 'https://first.example.test' })).nested
        .value,
      first.nested.value
    );
    assert.equal(calls, 2);
  });

  it('separates cached POST responses for different overridden base URLs', async () => {
    const cache = new TestCache();
    let calls = 0;
    const client = new TestExternalAPI(cache, async (config) => ({
      nested: { value: `${++calls}:${config.baseURL}` },
    }));
    const first = await client.send({ baseURL: 'https://first.example.test' });
    const second = await client.send({
      baseURL: 'https://second.example.test',
    });
    assert.equal(first.nested.value, '1:https://first.example.test');
    assert.equal(second.nested.value, '2:https://second.example.test');
    assert.equal(
      (await client.send({ baseURL: 'https://first.example.test' })).nested
        .value,
      first.nested.value
    );
    assert.equal(calls, 2);
  });

  it('shares rolling refreshes for the same overridden base URL', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      if (calls > 1) await gate.wait;
      return { nested: { value: calls === 1 ? 'cached' : 'fresh' } };
    });
    const config = { baseURL: 'https://discover.example.test' };
    await client.load(config);
    const results = await Promise.all([
      client.loadRolling(config),
      client.loadRolling(config),
    ]);
    assert.deepEqual(
      results.map((result) => result.nested.value),
      ['cached', 'cached']
    );
    await nextTurn();
    try {
      assert.equal(calls, 2);
    } finally {
      gate.release();
    }
    await nextTurn();
    assert.equal((await client.load(config)).nested.value, 'fresh');
  });

  it('shares concurrent cold rolling-cache requests across clients', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'original' } };
    };
    const clients = Array.from(
      { length: 10 },
      () => new TestExternalAPI(cache, loader)
    );
    const requests = clients.map((client) => client.loadRolling());
    await nextTurn();
    try {
      assert.equal(calls, 1);
    } finally {
      gate.release();
    }
    const results = await Promise.all(requests);
    results[0].nested.value = 'changed';
    assert.equal(results[1].nested.value, 'original');
    assert.equal((await clients[0].load()).nested.value, 'original');
  });

  it('keeps rolling-cache requests with cancellation signals independent', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    });
    const controller = new AbortController();
    const cancelled = client.loadRolling({
      baseURL: 'https://discover.example.test',
      signal: controller.signal,
    });
    const other = client.loadRolling({
      baseURL: 'https://discover.example.test',
      signal: new AbortController().signal,
    });
    await nextTurn();
    assert.equal(calls, 2);
    controller.abort();
    gate.release();
    await assert.rejects(cancelled, axios.isCancel);
    assert.equal((await other).nested.value, 'ok');
  });

  it('does not share or cache rolling requests when caching is disabled', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    });
    const requests = [
      client.loadRolling(undefined, 0),
      client.loadRolling(undefined, 0),
    ];
    await nextTurn();
    try {
      assert.equal(calls, 2);
    } finally {
      gate.release();
    }
    await Promise.all(requests);
    assert.equal(cache.keys().length, 0);
  });

  it('shares concurrent discovery-style requests with an absent signal', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    });
    const requests = Array.from({ length: 10 }, (_, index) =>
      client.load({
        params: { language: 'en' },
        ...(index % 2 ? {} : { signal: undefined }),
      })
    );
    await nextTurn();
    assert.equal(calls, 1);
    gate.release();
    const results = await Promise.all(requests);
    assert.equal(results.length, 10);
    results[0].nested.value = 'changed';
    assert.equal(results[1].nested.value, 'ok');
  });

  it('shares concurrent misses across clients and keeps their results independent', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'original' } };
    };
    const firstClient = new TestExternalAPI(cache, loader);
    const secondClient = new TestExternalAPI(cache, loader);
    const first = firstClient.load({ params: { language: 'en' } });
    const second = secondClient.load({ params: { language: 'en' } });
    await nextTurn();
    assert.equal(calls, 1);
    gate.release();

    const [a, b] = await Promise.all([first, second]);
    a.nested.value = 'changed';
    assert.equal(b.nested.value, 'original');
    assert.equal(
      (await firstClient.load({ params: { language: 'en' } })).nested.value,
      'original'
    );
    assert.equal(calls, 1);
  });

  it('invalidates an entry using the same scoped key as a cached read', async () => {
    const cache = new TestCache();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => ({
      nested: { value: String(++calls) },
    }));
    assert.equal(
      (await client.load({ params: { language: 'en' } })).nested.value,
      '1'
    );
    client.invalidate({ language: 'en' });
    assert.equal(
      (await client.load({ params: { language: 'en' } })).nested.value,
      '2'
    );
  });

  it('shares calls using the same response transform', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'raw' } };
    });
    const transform = () => ({ nested: { value: 'transformed' } });
    const first = client.load(undefined, 300, transform);
    const second = client.load(undefined, 300, transform);
    await nextTurn();
    assert.equal(calls, 1);
    gate.release();
    assert.deepEqual(
      (await Promise.all([first, second])).map((result) => result.nested.value),
      ['transformed', 'transformed']
    );
  });

  it('starts only one background refresh for concurrent stale reads', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async () => {
      calls++;
      if (calls > 1) await gate.wait;
      return { nested: { value: calls === 1 ? 'cached' : 'fresh' } };
    };
    const first = new TestExternalAPI(cache, loader);
    const second = new TestExternalAPI(cache, loader);
    await first.load();

    assert.deepEqual(
      (await Promise.all([first.loadRolling(), second.loadRolling()])).map(
        (result) => result.nested.value
      ),
      ['cached', 'cached']
    );
    await nextTurn();
    assert.equal(calls, 2);
    gate.release();
    await nextTurn();
    assert.equal((await first.load()).nested.value, 'fresh');
  });

  it('can retry a failed background refresh', async () => {
    const cache = new TestCache();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      if (calls === 2) throw new Error('temporary failure');
      return { nested: { value: calls === 1 ? 'cached' : 'fresh' } };
    });
    await client.load();
    assert.equal((await client.loadRolling()).nested.value, 'cached');
    await nextTurn();
    assert.equal(calls, 2);
    assert.equal((await client.loadRolling()).nested.value, 'cached');
    await nextTurn();
    assert.equal((await client.load()).nested.value, 'fresh');
    assert.equal(calls, 3);
  });

  it('does not share requests with different parameters or credentials', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async (config) => {
      calls++;
      await gate.wait;
      return {
        nested: {
          value: `${config.params?.apikey}:${config.params?.language}`,
        },
      };
    };
    const a = new TestExternalAPI(cache, loader, 'secret-one');
    const b = new TestExternalAPI(cache, loader, 'secret-two');
    const requests = [
      a.load({ params: { language: 'en' } }),
      a.load({ params: { language: 'fr' } }),
      b.load({ params: { language: 'en' } }),
    ];
    await nextTurn();
    assert.equal(calls, 3);
    gate.release();
    assert.deepEqual(
      (await Promise.all(requests)).map((result) => result.nested.value),
      ['secret-one:en', 'secret-one:fr', 'secret-two:en']
    );
    assert.equal(
      (await a.load({ params: { language: 'en' } })).nested.value,
      'secret-one:en'
    );
    assert.equal(
      (await b.load({ params: { language: 'en' } })).nested.value,
      'secret-two:en'
    );
    assert.equal(calls, 3);
    assert.ok(cache.keys().every((key) => !key.includes('secret-')));
  });

  it('keeps cancellation independent for individual callers', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    });
    const controller = new AbortController();
    const cancelled = client.load({ signal: controller.signal });
    const other = client.load({ signal: new AbortController().signal });
    await nextTurn();
    assert.equal(calls, 2);
    controller.abort();
    gate.release();
    await assert.rejects(cancelled, axios.isCancel);
    assert.equal((await other).nested.value, 'ok');
  });

  it('does not share requests with different default timeouts', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const loader: Loader = async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'ok' } };
    };
    const first = new TestExternalAPI(cache, loader, 'same-token', 1000).load();
    const second = new TestExternalAPI(
      cache,
      loader,
      'same-token',
      2000
    ).load();
    await nextTurn();
    assert.equal(calls, 2);
    gate.release();
    await Promise.all([first, second]);
  });

  it('clears failed pending requests so a later call can retry', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      if (calls === 1) {
        await gate.wait;
        throw new Error('temporary failure');
      }
      return { nested: { value: 'recovered' } };
    });
    const first = client.load();
    const second = client.load();
    await nextTurn();
    assert.equal(calls, 1);
    gate.release();
    const results = await Promise.allSettled([first, second]);
    assert.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'rejected']
    );
    assert.equal((await client.load()).nested.value, 'recovered');
    assert.equal(calls, 2);
  });

  it('does not share uncached calls or calls with different transforms', async () => {
    const cache = new TestCache();
    const gate = barrier();
    let calls = 0;
    const client = new TestExternalAPI(cache, async () => {
      calls++;
      await gate.wait;
      return { nested: { value: 'raw' } };
    });
    const a = client.load(undefined, 0);
    const b = client.load(undefined, 0);
    const c = client.load(undefined, 300, () => ({ nested: { value: 'a' } }));
    const d = client.load(undefined, 300, () => ({ nested: { value: 'b' } }));
    await nextTurn();
    assert.equal(calls, 4);
    gate.release();
    assert.deepEqual(
      (await Promise.all([a, b, c, d])).map((result) => result.nested.value),
      ['raw', 'raw', 'a', 'b']
    );
  });
});
