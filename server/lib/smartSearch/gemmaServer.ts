import { spawn, type ChildProcess } from 'node:child_process';
import {
  gemmaChat,
  gemmaRankingOrder,
  type GemmaRankRequest,
} from './gemmaProtocol';

export function startGemmaServer({
  binary,
  model,
  keyFile,
  key,
  port,
}: {
  binary: string;
  model: string;
  keyFile: string;
  key: string;
  port: number;
}) {
  let stopping = false;
  let worker: ChildProcess;
  let restart: NodeJS.Timeout | undefined;
  function start() {
    worker = spawn(
      binary,
      [
        '--model',
        model,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--api-key-file',
        keyFile,
        '--ctx-size',
        '4096',
        '--parallel',
        '2',
        '--n-gpu-layers',
        '99',
        '--jinja',
        '--swa-full',
        '--cont-batching',
        '--no-webui',
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] }
    );
    worker.on('error', (error) =>
      console.error('Gemma worker failed:', error.message)
    );
    worker.once('close', (code) => {
      if (!stopping) {
        console.error('Gemma worker stopped with status', code);
        restart = setTimeout(start, 2000);
      }
    });
  }
  start();

  return {
    stop() {
      stopping = true;
      clearTimeout(restart);
      worker.kill();
    },
    async rank(
      request: GemmaRankRequest,
      signal?: AbortSignal
    ): Promise<string[]> {
      const response = await fetch(
        'http://127.0.0.1:' + port + '/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(gemmaChat(request)),
          signal,
        }
      );
      if (!response.ok)
        throw new Error('Gemma server returned HTTP ' + response.status);
      const completion = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const order: unknown = JSON.parse(
        completion.choices?.[0]?.message?.content ?? 'null'
      );
      gemmaRankingOrder(order, request.cards.length);
      return order as string[];
    },
  };
}
