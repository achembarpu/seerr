import { LRUCache } from 'lru-cache';
import type { DecisionEngine, DecisionQuestion } from './decisionEngine';
import type { SearchQuery } from './queryIntent';
import { documentText, type SmartMatch } from './store';
import type { QueryFormat, SmartDocument } from './types';

export interface CatalogQueryPlan {
  format: QueryFormat;
  tags: string[];
}

const formatQuestion: DecisionQuestion = {
  type: 'choice',
  instructions:
    'Which type is explicitly required? A story about producing a format is not a request for that format. Choose any for ambiguous or mixed alternatives.',
  criteria: {
    any: 'Unspecified or mixed formats',
    movie: 'Feature film or movie',
    tv: 'TV show or episodic series',
    short: 'Short film or animated short',
  },
};

const tagQuestion =
  'Choose a catalog tag that conveys the requested atmosphere, tone, theme or premise. Ignore a tag that only repeats the requested format or medium. A tag must help find good matches for this request. Choose none if no listed tag helps.';

function formatFor(choice?: string, confidence = 0): QueryFormat {
  if (
    confidence >= 0.8 &&
    (choice === 'tv' || choice === 'movie' || choice === 'short')
  )
    return choice;
  return 'any';
}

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
  private readonly interpretations = new LRUCache<string, CatalogQueryPlan>({
    max: 128,
    ttl: 30 * 60 * 1000,
  });

  constructor(
    private readonly engine: Pick<
      DecisionEngine,
      'available' | 'decide' | 'stop'
    >
  ) {}

  get available(): boolean {
    return this.engine.available;
  }

  async interpret(
    query: SearchQuery,
    labels: readonly string[],
    signal?: AbortSignal
  ): Promise<CatalogQueryPlan | undefined> {
    if (!this.available || signal?.aborted) return undefined;
    const request = query.topic;
    const offered = labels.slice(0, 160);
    if (query.format && !offered.length) return undefined;
    const key = JSON.stringify([request, !query.format, offered]);
    const cached = this.interpretations.get(key);
    if (cached) return cached;
    const criteria = Object.fromEntries(
      offered.map((label, index) => [`t${index}`, label])
    );
    try {
      const { format, tags } = await this.engine.decide(
        { request },
        {
          ...(query.format ? {} : { format: formatQuestion }),
          ...(offered.length
            ? {
                tags: {
                  type: 'choice',
                  instructions: tagQuestion,
                  criteria: { none: 'No label helps', ...criteria },
                } as const,
              }
            : {}),
        },
        signal
      );
      signal?.throwIfAborted();
      const probabilities = tags?.probabilities ?? {};
      const cutoff = Math.max(0.004, (probabilities.none ?? 0) * 0.25);
      const verified = Object.entries(probabilities)
        .filter(([id, score]) => Object.hasOwn(criteria, id) && score >= cutoff)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id]) => criteria[id]);
      const plan = {
        format: formatFor(format?.choice, format?.confidence),
        tags: verified,
      };
      this.interpretations.set(key, plan);
      return plan;
    } catch {
      return undefined;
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
      const scores = shortlist.map(
        (_, index) => fit?.probabilities[`r${index}`]
      );
      if (
        scores.some(
          (score) => !Number.isFinite(score) || score < 0 || score > 1
        )
      )
        return matches;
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
    this.interpretations.clear();
    this.engine.stop();
  }
}
