import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { DecisionEngine } from './lib/smartSearch/decisionEngine';
import { embeddingModel } from './lib/smartSearch/embeddingModel';
import { EmbeddingEngine } from './lib/smartSearch/engine';
import { inferenceServer } from './smartSearchInference';

it('keeps both host models authenticated and works from automatic device selection', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'seerr-host-inference-'));
  const key = 'private-test-token-with-at-least-32-characters';
  const keyFile = path.join(directory, 'key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o400 });
  const vector = Array.from(
    { length: embeddingModel.dimensions },
    (_, index) => index / embeddingModel.dimensions
  );
  const server = inferenceServer(
    key,
    {
      activeDevice: 'MTL0',
      async start() {},
      async embedFull(texts) {
        return texts.map(() => vector);
      },
      stop() {},
    },
    {
      activeDevice: 'MLX',
      async warmUp() {},
      async decideWithText(state, questions) {
        assert.equal(state, 'cozy movie');
        assert.equal(questions.format.type, 'text');
        return {
          format: { text: 'movie', found: 0.99, span: [5, 10] },
        };
      },
      stop() {},
    },
    {
      async rank(request) {
        assert.deepEqual(request.cards, ['A mystery', 'A comedy']);
        return ['A', 'B'];
      },
      stop() {},
    }
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const previousUrl = process.env.SEERR_EMBEDDING_URL;
  const previousKeyFile = process.env.SEERR_EMBEDDING_API_KEY_FILE;
  process.env.SEERR_EMBEDDING_URL = base;
  process.env.SEERR_EMBEDDING_API_KEY_FILE = keyFile;
  const embedding = new EmbeddingEngine();
  const decisions = new DecisionEngine();
  try {
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    const rank = (body: object, secret?: string) =>
      fetch(base + '/v1/smart-rank', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(secret ? { Authorization: 'Bearer ' + secret } : {}),
        },
        body: JSON.stringify(body),
      });
    const rankRequest = {
      query: 'mystery',
      filters: '{}',
      cards: ['A mystery', 'A comedy'],
    };
    assert.equal((await rank(rankRequest)).status, 401);
    assert.equal((await rank({ ...rankRequest, cards: [] }, key)).status, 400);
    const order = await rank(rankRequest, key);
    assert.equal(order.status, 200);
    assert.deepEqual(await order.json(), ['A', 'B']);
    await embedding.start(AbortSignal.timeout(2000));
    assert.equal(embedding.activeDevice, 'MTL0');
    assert.deepEqual(await embedding.embed(['query']), [
      vector.slice(0, embeddingModel.retained),
    ]);
    const result = await decisions.decideWithText('cozy movie', {
      format: { type: 'text', instructions: 'Select the format phrase.' },
    });
    assert.equal(decisions.activeDevice, 'MLX');
    assert.deepEqual(result.format, {
      text: 'movie',
      found: 0.99,
      span: [5, 10],
    });
  } finally {
    if (previousUrl === undefined) delete process.env.SEERR_EMBEDDING_URL;
    else process.env.SEERR_EMBEDDING_URL = previousUrl;
    if (previousKeyFile === undefined)
      delete process.env.SEERR_EMBEDDING_API_KEY_FILE;
    else process.env.SEERR_EMBEDDING_API_KEY_FILE = previousKeyFile;
    decisions.stop();
    embedding.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
