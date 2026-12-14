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
import { gemmaChat } from './lib/smartSearch/gemmaProtocol';
import { rankWithGemma } from './lib/smartSearch/gemmaSearch';
import { chatModelAlias } from './lib/smartSearch/inferenceProtocol';
import { inferenceServer } from './smartSearchInference';

it('keeps both host models authenticated and works from automatic device selection', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'seerr-host-inference-'));
  const key = 'private-test-token-with-at-least-32-characters';
  const keyFile = path.join(directory, 'key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o400 });
  const aurralKey = 'another-private-test-token-for-aurral';
  const chatCalls: string[] = [];
  let lastPrompt = '';
  const registrations: [string, string[]][] = [];
  let releaseMusic: () => void = () => {};
  let enteredMusic: () => void = () => {};
  const musicHeld = new Promise<void>((resolve) => {
    releaseMusic = resolve;
  });
  const musicStarted = new Promise<void>((resolve) => {
    enteredMusic = resolve;
  });
  const wav = Buffer.from('RIFF0000WAVE', 'ascii').toString('base64');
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
      async embedAudio(input) {
        assert.deepEqual(input.content, [
          { type: 'input_audio', input_audio: { format: 'wav', data: wav } },
        ]);
        return [vector];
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
      async complete(request) {
        const system = request.messages[0]?.content ?? '';
        lastPrompt = request.messages[1]?.content ?? '';
        chatCalls.push(system);
        if (
          system === 'Choose a compatible follow-up song' &&
          chatCalls.length === 1
        ) {
          enteredMusic();
          await musicHeld;
        }
        return { choices: [{ message: { content: '["A","B"]' } }] };
      },
      registerPrefixes(client, prefixes) {
        registrations.push([client, prefixes]);
      },
      stop() {},
    },
    aurralKey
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
    const post = (
      route: string,
      body: object,
      secret?: string,
      method = 'POST'
    ) =>
      fetch(base + route, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(secret ? { Authorization: 'Bearer ' + secret } : {}),
        },
        body: JSON.stringify(body),
      });
    const chat = '/v1/chat/completions';
    const movie = gemmaChat({
      query: 'mystery',
      filters: '{}',
      cards: ['A mystery', 'A comedy'],
    });
    const music = {
      model: chatModelAlias,
      messages: [
        { role: 'system', content: 'Choose a compatible follow-up song' },
        { role: 'user', content: 'A slow jazz ballad' },
      ],
    };
    assert.equal((await post(chat, music)).status, 401);
    assert.equal(
      (await post(chat, { ...music, stream: true }, aurralKey)).status,
      400
    );
    const audio = {
      input: [
        {
          content: [
            { type: 'input_audio', input_audio: { format: 'wav', data: wav } },
          ],
        },
      ],
    };
    assert.equal((await post('/v1/embeddings', audio, aurralKey)).status, 200);
    const remoteAudio = {
      input: [
        {
          content: [
            {
              type: 'input_audio',
              input_audio: { url: 'http://example.test/clip.wav' },
            },
          ],
        },
      ],
    };
    assert.equal(
      (await post('/v1/embeddings', remoteAudio, aurralKey)).status,
      400
    );
    const prefixRoute = '/v1/chat/prefixes';
    const appPrefix = { prefixes: [music.messages[0].content] };
    assert.equal(
      (await post(prefixRoute, appPrefix, undefined, 'PUT')).status,
      401
    );
    assert.equal(
      (await post(prefixRoute, { prefixes: [40] }, aurralKey, 'PUT')).status,
      400
    );
    assert.equal(
      (await post(prefixRoute, appPrefix, aurralKey, 'PUT')).status,
      202
    );
    assert.equal(
      (
        await post(
          prefixRoute,
          { prefixes: [movie.messages[0].content] },
          key,
          'PUT'
        )
      ).status,
      202
    );
    assert.deepEqual(registrations, [
      ['aurral', appPrefix.prefixes],
      ['seerr', [movie.messages[0].content]],
    ]);
    const batch = await post(
      '/v1/embeddings',
      { input: Array(40).fill('jazz') },
      aurralKey
    );
    assert.equal(batch.status, 200);
    const held = post(chat, music, aurralKey);
    await musicStarted;
    try {
      assert.equal((await post(chat, music, aurralKey)).status, 200);
      const movieResponse = await post(chat, movie, key);
      assert.equal(movieResponse.status, 200);
      assert.deepEqual(await movieResponse.json(), {
        choices: [{ message: { content: '["A","B"]' } }],
      });
    } finally {
      releaseMusic();
      assert.equal((await held).status, 200);
    }
    assert.deepEqual(chatCalls, [
      music.messages[0].content,
      music.messages[0].content,
      movie.messages[0].content,
    ]);
    const documentary = {
      source: 'tmdb',
      sourceId: '1',
      title: 'The Ship',
      mediaType: 'movie' as const,
      overview: 'Beautiful scenery. '.repeat(6) + 'Her ship discovers a comet.',
      originalLanguage: 'en',
      year: 2001,
      runtime: 24,
      genreIds: [99],
      voteAverage: 7,
      voteCount: 30,
      popularity: 2,
      card: {},
    };
    const cometMatches = [
      { document: documentary, score: 1 },
      { document: { ...documentary, sourceId: '2', overview: '' }, score: 0.9 },
    ];
    await rankWithGemma('movies about a comet', {}, cometMatches);
    assert.match(lastPrompt, /Her ship discovers a comet\./);
    const [firstCard] = lastPrompt.split('\n');
    const [, metadata, plot] = firstCard.split(' | ');
    assert.ok(plot.split(' ').length <= 9);
    assert.doesNotMatch(metadata, /\b(?:2001|24m)\b/);
    await rankWithGemma(
      'short films about a comet',
      { yearFrom: 2001 },
      cometMatches
    );
    assert.match(lastPrompt.split('\n')[0], /\b2001\b.*\b24m\b/);
    await embedding.start(AbortSignal.timeout(2000));
    assert.equal(embedding.activeDevice, 'external');
    assert.deepEqual(await embedding.embed(['query']), [
      vector.slice(0, embeddingModel.retained),
    ]);
    assert.equal(embedding.activeDevice, 'MTL0');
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
