import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, unlinkSync } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { chatModelAlias, type ChatRequest } from './inferenceProtocol';

export function startGemmaServer({
  binary,
  model,
  keyFile,
  key,
  socketPath,
}: {
  binary: string;
  model: string;
  keyFile: string;
  key: string;
  socketPath: string;
}) {
  let stopping = false;
  let worker: ChildProcess;
  let restart: NodeJS.Timeout | undefined;
  function start() {
    const previous = lstatSync(socketPath, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isSocket())
        throw new Error('Gemma socket path is occupied');
      unlinkSync(socketPath);
    }
    worker = spawn(
      binary,
      [
        '--model',
        model,
        '--alias',
        chatModelAlias,
        '--host',
        socketPath,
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
    async complete(
      request: ChatRequest,
      signal?: AbortSignal
    ): Promise<unknown> {
      const body = JSON.stringify({
        max_tokens: 128,
        ...request,
        chat_template_kwargs: { enable_thinking: false },
        cache_prompt: true,
      });
      return new Promise<unknown>((resolve, reject) => {
        const call = requestHttp(
          {
            socketPath,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + key,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
            signal,
          },
          async (response) => {
            try {
              if (response.statusCode !== 200) {
                response.resume();
                throw new Error(
                  'Gemma server returned HTTP ' + response.statusCode
                );
              }
              response.setEncoding('utf8');
              let content = '';
              for await (const chunk of response) {
                content += String(chunk);
                if (content.length > 65_536)
                  throw new Error('Oversized Gemma response');
              }
              resolve(JSON.parse(content));
            } catch (error) {
              reject(error);
            }
          }
        );
        call.once('error', reject);
        call.end(body);
      });
    },
  };
}
