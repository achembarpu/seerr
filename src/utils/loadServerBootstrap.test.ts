import axios, { type AxiosResponse } from 'axios';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadServerBootstrap } from './loadServerBootstrap';

const response = (data: unknown) => ({ data }) as AxiosResponse;

test('starts the session and settings requests together', async (t) => {
  const calls: string[] = [];
  let resolveSettings!: (value: AxiosResponse) => void;
  const settings = new Promise<AxiosResponse>(
    (resolve) => (resolveSettings = resolve)
  );
  const get = t.mock.method(axios, 'get', ((url: string) => {
    calls.push(url);
    return url.endsWith('/auth/me')
      ? Promise.resolve(response({ id: 1 }))
      : settings;
  }) as typeof axios.get);
  const pending = loadServerBootstrap('http://localhost', 'session=example');
  assert.deepEqual(calls, [
    'http://localhost/api/v1/auth/me',
    'http://localhost/api/v1/settings/public',
  ]);
  assert.deepEqual(get.mock.calls[0].arguments[1], {
    headers: { cookie: 'session=example' },
  });
  resolveSettings(response({ initialized: true }));
  assert.deepEqual(await pending, {
    settings: { initialized: true },
    user: { id: 1 },
  });
});

test('treats a failed session as signed out', async (t) => {
  t.mock.method(axios, 'get', ((url: string) =>
    url.endsWith('/auth/me')
      ? Promise.reject(new Error('unauthorized'))
      : Promise.resolve(response({ initialized: true }))) as typeof axios.get);
  assert.deepEqual(
    await loadServerBootstrap('http://localhost', 'session=bad'),
    {
      settings: { initialized: true },
      user: undefined,
    }
  );
});

test('skips session lookup without a cookie and propagates settings failures', async (t) => {
  const get = t.mock.method(axios, 'get', (() =>
    Promise.reject(new Error('settings unavailable'))) as typeof axios.get);
  await assert.rejects(
    loadServerBootstrap('http://localhost'),
    /settings unavailable/
  );
  assert.equal(get.mock.callCount(), 1);
});

test('does not wait for a session during initial setup', async (t) => {
  t.mock.method(axios, 'get', ((url: string) =>
    url.endsWith('/auth/me')
      ? new Promise<AxiosResponse>(() => undefined)
      : Promise.resolve(response({ initialized: false }))) as typeof axios.get);
  assert.deepEqual(
    await loadServerBootstrap('http://localhost', 'session=old'),
    {
      settings: { initialized: false },
      user: undefined,
    }
  );
});
