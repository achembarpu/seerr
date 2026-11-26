import type { SmartMatch } from './store';
import type { SmartDocument, SmartMediaType } from './types';
import { prepareCosine } from './vectors';

export const recommendationSeedLookback = 24;

export interface RecommendationSeed {
  type: SmartMediaType;
  id: string;
  basis?: SmartMatch['seedBasis'];
}

export const recommendationKey = (type: SmartMediaType, id: string) =>
  `${type}:${id}`;

const documentKey = (doc: SmartDocument) =>
  recommendationKey(doc.mediaType, doc.sourceId);

const normalizeTitle = (title: string) => title.normalize('NFKC').toLowerCase();
const titleKey = (title: string) => title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const titleFamily = (title: string) => titleKey(title.split(':', 1)[0]);

/** Shrink noisy ratings toward the catalog average. */
export function ratingEvidence(doc: SmartDocument): number {
  const { voteAverage, voteCount } = doc;
  if (
    !Number.isFinite(voteAverage) ||
    !Number.isFinite(voteCount) ||
    voteAverage <= 0 ||
    voteCount <= 0
  )
    return 0;
  const confidence = voteCount / (voteCount + 250);
  return Math.max(-1, Math.min(1, (voteAverage - 6.7) / 3.3)) * confidence;
}

type Seed = { document: SmartDocument; vector: Buffer };

/** Cover distinct interests when several titles entered the library together. */
export function selectRecommendationSeeds(
  recent: (RecommendationSeed & { indexed?: Seed })[],
  limit: number
) {
  const remaining = recent.map((entry, index) => ({
    ...entry,
    recency: 1 / (1 + 0.035 * index),
    family: titleFamily(normalizeTitle(entry.indexed?.document.title ?? '')),
    similarity: 0,
  }));
  const selected: typeof remaining = [];
  const families = new Set<string>();
  const formats = { movie: 0, tv: 0 };
  const priority = (entry: (typeof remaining)[number]) =>
    entry.recency +
    (entry.indexed ? 0.12 : 0) -
    (families.has(entry.family) ? 0.18 : 0) -
    0.05 * formats[entry.type] -
    0.6 * Math.max(0, entry.similarity - 0.65) +
    (entry.basis === 'feedback' && entry.indexed ? 0.25 : 0);

  while (remaining.length && selected.length < limit) {
    let best = 0;
    for (let i = 1; i < remaining.length; i++)
      if (priority(remaining[i]) > priority(remaining[best])) best = i;
    const [entry] = remaining.splice(best, 1);
    selected.push(entry);
    formats[entry.type]++;
    if (entry.family) families.add(entry.family);
    if (!entry.indexed) continue;
    const similarity = prepareCosine(entry.indexed.vector);
    for (const other of remaining) {
      if (other.indexed)
        other.similarity = Math.max(
          other.similarity,
          similarity(other.indexed.vector)
        );
    }
  }
  return selected;
}

export interface RecommendationPool {
  seed?: Seed;
  basis?: SmartMatch['seedBasis'];
  recency: number;
  local: SmartMatch[];
  remote: SmartDocument[];
  catalog?: SmartDocument[];
  lexical?: SmartMatch[];
}

const formatGenres = new Map([
  [10759, [28, 12]], // Action & Adventure
  [10765, [878, 14]], // Sci-Fi & Fantasy
  [10768, [10752]], // War & Politics
]);

function storyPrior(seed: SmartDocument, doc: SmartDocument): number {
  const genres = seed.genreIds.flatMap((id) => formatGenres.get(id) ?? id);
  const other = doc.genreIds.flatMap((id) => formatGenres.get(id) ?? id);
  const shared = genres.filter((id) => other.includes(id) && id !== 18).length;
  const genreFit = shared ? (2 * shared) / (genres.length + other.length) : 0;
  const mismatched = (genre: number) =>
    genres.length &&
    other.length &&
    genres.includes(genre) !== other.includes(genre);
  return (
    0.05 * genreFit +
    (seed.originalLanguage === doc.originalLanguage ? 0.014 : 0) -
    (seed.mediaType === doc.mediaType ? 0 : 0.012) -
    (mismatched(99) ? 0.12 : 0) -
    (mismatched(16) ? 0.045 : 0)
  );
}

function qualityPrior(doc: SmartDocument): number {
  return (
    0.045 * ratingEvidence(doc) +
    0.065 *
      Math.min(1, Math.log1p(Math.max(0, doc.voteCount)) / Math.log(101)) -
    (doc.card.posterPath ? 0 : 0.035) -
    (doc.overview ? 0 : 0.035)
  );
}

function plotSupport(
  seed: SmartDocument,
  candidate: SmartDocument,
  termEvidence: number
): number {
  const source = seed.genreIds.flatMap((id) => formatGenres.get(id) ?? id);
  const genres = candidate.genreIds.flatMap((id) => formatGenres.get(id) ?? id);
  if (!source.length || !genres.length) return 0.6;
  const changeInTone = [16, 27, 99].some(
    (id) => source.includes(id) !== genres.includes(id)
  );
  if (changeInTone) return 0.35;
  const distinctive = source.filter((id) => id !== 18);
  if (!distinctive.length || distinctive.some((id) => genres.includes(id)))
    return 1;
  // Several distinctive details can bridge related genres, such as a satire
  // and a drama about the same kind of power struggle.
  return termEvidence >= 0.85 && source.some((id) => genres.includes(id))
    ? 0.9
    : 0.4;
}

/** Pick by story affinity with diminishing returns for repeated interests and plots. */
export function rankRecommendationPools(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  limit = 30,
  dismissed: readonly Buffer[] = []
): SmartMatch[] {
  type Evidence = {
    match: SmartMatch;
    pool: number;
    score: number;
    supplemental: boolean;
  };
  const candidates = new Map<
    string,
    {
      evidence: Evidence[];
      family: string;
      vector?: Buffer;
      redundancy: number;
      feedbackPenalty: number;
    }
  >();
  const dissimilarity = dismissed.map(prepareCosine);
  pools.forEach(
    (
      { seed, basis, recency, local, remote, catalog = [], lexical = [] },
      pool
    ) => {
      const nearest = new Map(
        local.map((match) => [documentKey(match.document), match])
      );
      const related = new Map(
        remote.map((doc, rank) => [documentKey(doc), { doc, rank }])
      );
      const links = new Map(
        catalog.map((doc, rank) => [documentKey(doc), { doc, rank }])
      );
      const topics = new Map(
        lexical.map((match) => [documentKey(match.document), match])
      );
      const similarity = seed && prepareCosine(seed.vector);
      const seedTitle = titleKey(normalizeTitle(seed?.document.title ?? ''));
      // Cosines from different seeds have different baselines. Keep some of
      // the absolute confidence while comparing each match to its neighborhood.
      const neighborhood = local[19]?.score;
      const offset =
        neighborhood === undefined
          ? 0
          : 0.85 * Math.max(-0.1, Math.min(0.14, neighborhood - 0.52));
      for (const id of new Set([
        ...nearest.keys(),
        ...related.keys(),
        ...links.keys(),
        ...topics.keys(),
      ])) {
        const match = nearest.get(id);
        const upstream = related.get(id);
        const link = links.get(id);
        const topic = topics.get(id);
        const document =
          match?.document ?? link?.doc ?? upstream?.doc ?? topic!.document;
        const title = normalizeTitle(document.title);
        const vector = vectors.get(id);
        // Votes and provider rank are bounded priors. Indexed provider results
        // are checked against the same plot vectors as local retrieval.
        const semantic =
          match?.score ??
          (similarity && vector ? similarity(vector) : undefined);
        const plot =
          seed &&
          topic &&
          semantic !== undefined &&
          semantic >= Math.max(0.25, (neighborhood ?? 0.45) - 0.2)
            ? topic.score * plotSupport(seed.document, document, topic.score)
            : 0;
        if (!match && !link && !upstream && !plot) continue;
        // One provider list is a useful retrieval path. Keep its influence
        // below independently corroborated, specific plot evidence.
        const catalogBonus = link ? 0.12 / Math.sqrt(1 + link.rank / 4) : 0;
        const plotBonus = (plot >= 0.8 ? 0.26 : 0.14) * plot;
        const score =
          (semantic === undefined ? 0.44 : semantic - offset) +
          (seed ? storyPrior(seed.document, document) : 0) +
          qualityPrior(document) +
          (upstream ? 0.09 / (1 + upstream.rank / 6) : 0) +
          catalogBonus +
          plotBonus +
          (seedTitle && titleKey(title) === seedTitle ? -0.07 : 0) +
          0.04 * recency;
        const methods: SmartMatch['methods'] = [];
        if (match) methods.push('semantic');
        if (plot) methods.push('lexical');
        if (upstream || link) methods.push('tmdb-recommendation');
        const evidence: Evidence = {
          pool,
          score,
          supplemental: !match && !upstream,
          match: {
            document,
            methods,
            score,
            seedTitle: seed?.document.title,
            seedBasis: basis,
            sharedGenreIds: seed
              ? document.genreIds.filter((id) =>
                  seed.document.genreIds.includes(id)
                )
              : undefined,
          },
        };
        const candidate = candidates.get(id);
        if (candidate) candidate.evidence.push(evidence);
        else
          candidates.set(id, {
            evidence: [evidence],
            family: titleFamily(title),
            vector,
            redundancy: 0,
            // A negative vote hides the title itself before retrieval is ranked.
            // Only close neighbors should get a penalty for the same vote.
            feedbackPenalty: vector
              ? 0.25 *
                Math.max(
                  0,
                  ...dissimilarity.map((compare) => compare(vector) - 0.7)
                )
              : 0,
          });
      }
    }
  );

  const selected: SmartMatch[] = [];
  const coverage = pools.map(() => 0);
  const supplementalPicks = pools.map(() => 0);
  while (selected.length < limit && candidates.size) {
    let bestId = '';
    let bestScore = -Infinity;
    let bestEvidence: Evidence | undefined;
    for (const [id, candidate] of candidates) {
      for (const evidence of candidate.evidence) {
        const score =
          evidence.score +
          (0.105 * pools[evidence.pool].recency +
            (evidence.match.seedBasis === 'feedback' ? 0.08 : 0)) /
            (1 + coverage[evidence.pool]) -
          (evidence.supplemental
            ? 0.035 * supplementalPicks[evidence.pool]
            : 0) -
          candidate.feedbackPenalty -
          0.4 * Math.max(0, candidate.redundancy - 0.7);
        if (score <= bestScore) continue;
        bestId = id;
        bestScore = score;
        bestEvidence = evidence;
      }
    }
    if (!bestEvidence) break;
    const best = candidates.get(bestId)!;
    candidates.delete(bestId);
    selected.push(bestEvidence.match);
    if (bestEvidence.supplemental) supplementalPicks[bestEvidence.pool]++;
    for (const evidence of best.evidence)
      if (evidence.score >= bestEvidence.score - 0.07)
        coverage[evidence.pool]++;
    const similarity = best.vector && prepareCosine(best.vector);
    for (const candidate of candidates.values()) {
      if (best.family && best.family === candidate.family)
        candidate.redundancy = 1;
      else if (similarity && candidate.vector)
        candidate.redundancy = Math.max(
          candidate.redundancy,
          similarity(candidate.vector)
        );
    }
  }
  return selected;
}
