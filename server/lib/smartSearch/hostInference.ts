import { readFileSync } from 'node:fs';

export function hostInferenceConfigured(): boolean {
  return Boolean(
    process.env.SEERR_EMBEDDING_URL &&
    (process.env.SEERR_EMBEDDING_API_KEY_FILE ||
      process.env.SEERR_EMBEDDING_API_KEY)
  );
}

export function inferenceKey(): string {
  const file = process.env.SEERR_EMBEDDING_API_KEY_FILE;
  const key = file
    ? readFileSync(file, 'utf8').trim()
    : process.env.SEERR_EMBEDDING_API_KEY;
  return checkedInferenceKey(key);
}

export function checkedInferenceKey(key: string | undefined): string {
  if (!key || key.length < 32 || /\s/u.test(key))
    throw new Error(
      'Host inference requires a private key of at least 32 characters'
    );
  return key;
}

export function hostInferenceUrl(): string {
  const url = new URL(process.env.SEERR_EMBEDDING_URL ?? '');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', 'host.docker.internal'].includes(
      url.hostname
    ) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(
      'Host inference URL must point to localhost or host.docker.internal'
    );
  return url.origin;
}
