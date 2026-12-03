import type { SmartDocument } from './types';

export const embeddingModel = {
  name: 'embeddinggemma-2-Q8_0.gguf',
  hash: '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
  bytes: 309855456,
  repository: 'ggml-org/embeddinggemma-2-GGUF',
  revision: '6ea3e3a309d12a4779cfda98b8c19800d2d5da71',
  dimensions: 768,
  retained: 256,
};

export const embeddingCatalog = 'smart-search-embeddinggemma-2-q8-256.sqlite3';

export const queryEmbeddingText = (query: string): string =>
  `task: search result | query: ${query}`;

export const documentEmbeddingText = ({
  title,
  overview,
}: Pick<SmartDocument, 'title' | 'overview'>): string =>
  `title: ${title} | text: ${Array.from(overview).slice(0, 450).join('')}`;

export const tagEmbeddingText = (label: string): string =>
  `title: none | text: ${label}`;
