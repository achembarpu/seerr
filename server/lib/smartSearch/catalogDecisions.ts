import { LRUCache } from 'lru-cache';
import type { DecisionEngine } from './decisionEngine';
import {
  searchTopic,
  understandSearchQuery,
  type SearchQuery,
} from './queryIntent';
import { documentText, type SmartMatch } from './store';
import type { SmartDocument } from './types';

const tagQuestion =
  'Choose a catalog tag that conveys the requested atmosphere, tone, theme or premise. Ignore a tag that only repeats the requested format or medium. A tag must help find good matches for this request. Choose none if no listed tag helps.';

function titleEvidence(
  document: SmartDocument,
  topics: readonly string[] = []
) {
  const tags = new Set(document.keywords);
  const matching = topics.filter((topic) => tags.has(topic));
  return {
    title: document.title,
    format:
      document.mediaType === 'movie' &&
      document.runtime &&
      document.runtime <= 40
        ? 'short film'
        : document.mediaType,
    summary: Array.from(documentText(document)).slice(0, 250).join(''),
    tags: [...new Set([...matching, ...tags])].slice(0, 10),
  };
}

/** Both decisions use one local worker and title evidence already in the catalog. */
export class CatalogDecisions {
  private readonly requests = new LRUCache<string, SearchQuery>({
    max: 128,
    ttl: 30 * 60 * 1000,
  });

  private readonly tags = new LRUCache<string, string[]>({
    max: 128,
    ttl: 30 * 60 * 1000,
  });

  private readonly fits = new LRUCache<string, number[]>({
    max: 64,
    ttl: 30 * 60 * 1000,
  });

  constructor(
    private readonly engine: Pick<
      DecisionEngine,
      'available' | 'decide' | 'decideWithText' | 'stop'
    >
  ) {}

  get available(): boolean {
    return this.engine.available;
  }

  async describe(
    query: string,
    signal?: AbortSignal
  ): Promise<SearchQuery | undefined> {
    if (!this.available || signal?.aborted) return undefined;
    const topic = searchTopic(query);
    const cached = this.requests.get(topic);
    if (cached) return cached;
    try {
      const result = await understandSearchQuery(topic, this.engine, signal);
      signal?.throwIfAborted();
      this.requests.set(topic, result);
      return result;
    } catch {
      return undefined;
    }
  }

  async selectTags(
    request: string,
    labels: readonly string[],
    signal?: AbortSignal
  ): Promise<string[]> {
    if (!this.available || signal?.aborted || !labels.length) return [];
    const key = JSON.stringify([request, labels]);
    const cached = this.tags.get(key);
    if (cached) return cached;
    const criteria = Object.fromEntries(
      labels.slice(0, 160).map((label, index) => [`t${index}`, label])
    );
    try {
      const { tags } = await this.engine.decide(
        { request },
        {
          tags: {
            type: 'choice',
            instructions: tagQuestion,
            criteria: { none: 'No label helps', ...criteria },
          },
        },
        signal
      );
      signal?.throwIfAborted();
      const cutoff = Math.max(0.004, tags.probabilities.none * 0.25);
      const verified = Object.entries(tags.probabilities)
        .filter(([id, score]) => Object.hasOwn(criteria, id) && score >= cutoff)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id]) => criteria[id]);
      this.tags.set(key, verified);
      return verified;
    } catch {
      return [];
    }
  }

  async rerank(
    query: string,
    matches: SmartMatch[],
    signal?: AbortSignal
  ): Promise<SmartMatch[]> {
    // When the leading match already has a clear catalog advantage, the
    // extra decision tends to add latency without changing useful results.
    if (
      !this.available ||
      matches.length < 2 ||
      matches[0].score - matches[1].score >= 0.03
    )
      return matches;
    const shortlist = matches.slice(0, 12);
    const criteria = Object.fromEntries(
      shortlist.map(({ document, topics }, index) => [
        `r${index}`,
        JSON.stringify(titleEvidence(document, topics)),
      ])
    );
    try {
      signal?.throwIfAborted();
      const key = JSON.stringify([query, Object.values(criteria)]);
      let scores = this.fits.get(key);
      if (!scores) {
        const { fit } = await this.engine.decide(
          { request: query },
          {
            fit: {
              type: 'choice',
              instructions:
                "Which catalog title best fits the viewer's whole request? Use the recorded synopsis and actual tags. Consider tone, plot, genre and format. A single shared word is weak evidence.",
              criteria,
            },
          },
          signal
        );
        signal?.throwIfAborted();
        scores = shortlist.map((_, index) => fit?.probabilities[`r${index}`]);
        if (
          scores.some(
            (score) => !Number.isFinite(score) || score < 0 || score > 1
          )
        )
          return matches;
        this.fits.set(key, scores);
      }
      const best = Math.max(...scores);
      if (!best) return matches;

      const head = shortlist.map((match, index) => ({
        match,
        score: match.score + 0.12 * Math.sqrt(scores[index] / best),
      }));
      head.sort((a, b) => b.score - a.score);
      return [
        ...head.map(({ match }) => match),
        ...matches.slice(shortlist.length),
      ];
    } catch {
      return matches;
    }
  }

  stop(): void {
    this.requests.clear();
    this.tags.clear();
    this.fits.clear();
    this.engine.stop();
  }
}
