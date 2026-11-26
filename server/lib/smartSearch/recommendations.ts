import type { CatalogRecommendation } from './catalogRecommendations';
import type { SmartMatch } from './store';
import type { SmartDocument, SmartMediaType } from './types';
import { prepareCosine } from './vectors';

export const recommendationSeedLookback = 24;
export const recommendationPageSize = 30;
export const recommendationPreviewLimit = 12;
export const recommendationLimit = recommendationPageSize * 3;
export const standardRecommendationNeighbors = 72;
export const extendedRecommendationNeighbors = 120;

export interface RecommendationSeed {
  type: SmartMediaType;
  id: string;
  basis?: SmartMatch['seedBasis'];
  viewedAt?: number;
}

export const recommendationKey = (type: SmartMediaType, id: string) =>
  `${type}:${id}`;

const documentKey = (doc: SmartDocument) =>
  recommendationKey(doc.mediaType, doc.sourceId);

const normalizeTitle = (title: string) => title.normalize('NFKC').toLowerCase();
const titleKey = (title: string) => title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const titleFamily = (title: string) => titleKey(title.split(':', 1)[0]);
const titleWords = (title: string) =>
  ` ${title.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;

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
  const latestWatch = Math.max(
    0,
    ...recent.map(({ viewedAt }) => viewedAt ?? 0)
  );
  const remaining = recent.map((entry, index) => ({
    ...entry,
    recency: entry.viewedAt
      ? 0.65 + 0.35 * Math.exp(-(latestWatch - entry.viewedAt) / (28 * 86400))
      : 1 / (1 + 0.035 * index),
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
  catalog?: CatalogRecommendation[];
  keywords?: SmartMatch[];
  lexical?: SmartMatch[];
  discoveryOnly?: boolean;
  wider?: SmartMatch[];
}

const formatGenres = new Map([
  [10759, [28, 12]], // Action & Adventure
  [10765, [878, 14]], // Sci-Fi & Fantasy
  [10768, [10752]], // War & Politics
]);

const genreProfile = (doc: SmartDocument) =>
  new Set(doc.genreIds.flatMap((id) => formatGenres.get(id) ?? id));

function storyPrior(seed: SmartDocument, doc: SmartDocument): number {
  const genres = genreProfile(seed);
  const other = genreProfile(doc);
  const distinctive = [...genres].filter((id) => id !== 18 && id !== 36);
  const shared = distinctive.filter((id) => other.has(id)).length;
  const genreFit = shared ? (2 * shared) / (genres.size + other.size) : 0;
  const mismatched = (genre: number) =>
    genres.size && other.size && genres.has(genre) !== other.has(genre);
  const genreMismatch =
    distinctive.length &&
    [...other].some((id) => id !== 18 && id !== 36) &&
    !shared;
  return (
    0.07 * genreFit +
    (seed.originalLanguage === doc.originalLanguage ? 0.014 : 0) -
    (seed.mediaType === doc.mediaType ? 0 : 0.009) -
    (mismatched(99) ? 0.15 : 0) -
    (mismatched(16) ? 0.055 : 0) -
    (mismatched(10764) || mismatched(10767) ? 0.1 : 0) -
    (genreMismatch ? 0.038 : 0)
  );
}

function qualityPrior(
  doc: SmartDocument,
  similar: boolean,
  calibrated: boolean
): number {
  const audience = Math.min(
    1,
    Math.log1p(Math.max(0, doc.voteCount)) / Math.log(2001)
  );
  return (
    (calibrated ? 0.075 : similar ? 0.024 : 0.055) * ratingEvidence(doc) +
    (calibrated ? 0.13 : similar ? 0.036 : 0.09) * audience -
    (doc.card.posterPath ? 0 : 0.04) -
    (doc.overview ? 0 : 0.055)
  );
}

function interestGroups(pools: RecommendationPool[]): number[] {
  const leaders: number[] = [];
  return pools.map(({ seed, basis }, index) => {
    const group =
      seed &&
      leaders.find((other) => {
        const leader = pools[other];
        return (
          leader.seed &&
          leader.basis === basis &&
          prepareCosine(seed.vector)(leader.seed.vector) >= 0.69
        );
      });
    if (group !== undefined) return group;
    leaders.push(index);
    return index;
  });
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
export function createRecommendationRanker(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  dismissed: readonly Buffer[] = [],
  mode: 'discover' | 'similar' = 'discover'
) {
  const similar = mode === 'similar';
  type Evidence = {
    match: SmartMatch;
    pool: number;
    score: number;
    supplemental: boolean;
    affinity: number;
    discoveryOnly: boolean;
  };
  const candidates = new Map<
    string,
    {
      evidence: Evidence[];
      family: string;
      vector?: Buffer;
      redundancy: number;
      compared: number;
      feedbackPenalty: number;
      corroboration: number;
    }
  >();
  const dissimilarity = dismissed.map(prepareCosine);
  const groups = interestGroups(pools);
  pools.forEach(
    (
      {
        seed,
        basis,
        recency,
        local,
        remote,
        catalog = [],
        lexical = [],
        keywords = [],
        discoveryOnly = false,
        wider = [],
      },
      pool
    ) => {
      const nearest = new Map(
        local.map((match) => [documentKey(match.document), match])
      );
      const related = new Map(
        remote.map((doc, rank) => [documentKey(doc), { doc, rank }])
      );
      const links = new Map(
        catalog.map((entry) => [documentKey(entry.document), entry])
      );
      const topics = new Map(
        lexical.map((match) => [documentKey(match.document), match])
      );
      const themes = new Map(
        keywords.map((match) => [documentKey(match.document), match])
      );
      const extended = new Map(
        wider.map((match) => [documentKey(match.document), match])
      );
      const similarity = seed && prepareCosine(seed.vector);
      const seedTitle = titleWords(normalizeTitle(seed?.document.title ?? ''));
      const seedTitleLength = seedTitle.trim().length;
      const exactSeedTitle = titleKey(seedTitle);
      const calibrated = similar && local.length >= 12;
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
        ...themes.keys(),
        ...extended.keys(),
      ])) {
        const match = nearest.get(id);
        const upstream = related.get(id);
        const link = links.get(id);
        const topic = topics.get(id);
        const theme = themes.get(id);
        const wide =
          !match && !upstream && !link && !topic && !theme
            ? extended.get(id)
            : undefined;
        const document =
          match?.document ??
          link?.document ??
          upstream?.doc ??
          topic?.document ??
          theme?.document ??
          wide!.document;
        const title = normalizeTitle(document.title);
        const vector = vectors.get(id);
        // Votes and provider rank are bounded priors. Indexed provider results
        // are checked against the same plot vectors as local retrieval.
        const semantic =
          match?.score ??
          wide?.score ??
          (similarity && vector ? similarity(vector) : undefined);
        const plot =
          seed &&
          topic &&
          semantic !== undefined &&
          semantic >= Math.max(0.25, (neighborhood ?? 0.45) - 0.2)
            ? topic.score * plotSupport(seed.document, document, topic.score)
            : 0;
        const fit = seed ? storyPrior(seed.document, document) : 0;
        const threshold = Math.max(0.24, (neighborhood ?? 0.45) - 0.21);
        const tagSupport =
          theme && semantic !== undefined && semantic >= threshold
            ? theme.score * (fit < -0.045 ? 0.4 : 1)
            : 0;
        // Indirect links need content verification. A direct public link is
        // useful for sparse metadata, but has less influence when plots clash.
        const agrees =
          semantic !== undefined &&
          semantic >= Math.max(0.35, (neighborhood ?? 0.45) - 0.14) &&
          fit >= -0.045;
        const trustedLink = link && (link.direct || agrees) ? link : undefined;
        if (
          !match &&
          !trustedLink &&
          !upstream &&
          !plot &&
          !tagSupport &&
          !wide
        )
          continue;
        const corroborated = !!match || plot >= 0.33 || tagSupport >= 0.4;
        const graphBonus =
          (trustedLink?.strength ?? 0) *
          (agrees
            ? calibrated
              ? 0.21
              : corroborated || similar
                ? 0.135
                : 0.08
            : semantic === undefined
              ? 0.12
              : 0.035);
        const plotBonus = (plot >= 0.8 ? 0.3 : 0.15) * plot;
        const topicBonus = (tagSupport >= 0.63 ? 0.23 : 0.17) * tagSupport;
        // Plot terms and tagged themes partly overlap. Give the stronger
        // signal full weight and the other credit only for corroborating it.
        const detail =
          Math.max(plotBonus, topicBonus) +
          0.35 * Math.min(plotBonus, topicBonus);
        const affinity =
          (semantic === undefined ? 0.42 : semantic - offset) +
          fit +
          detail +
          graphBonus +
          (upstream ? (agrees ? 0.072 : 0.036) / (1 + upstream.rank / 6) : 0);
        const titleOverlap =
          seedTitleLength >= 9 &&
          (semantic ?? 0) >= 0.6 &&
          titleWords(title).includes(seedTitle);
        const derivative =
          similar &&
          (titleOverlap ||
            (exactSeedTitle.length >= 4 && titleKey(title) === exactSeedTitle));
        const corroboration =
          Number(plot >= 0.38) +
          Number(tagSupport >= 0.36) +
          Number(!!trustedLink && agrees);
        // When the local catalog has enough alternatives, use audience
        // confidence to separate established close matches from thin entries.
        const score =
          affinity +
          qualityPrior(document, similar, calibrated) +
          (similar
            ? 0.018 * Math.min(2, Math.max(0, corroboration - 1)) -
              (derivative ? 0.19 : 0)
            : 0.035 * recency - (titleOverlap ? 0.13 : 0));
        const methods: SmartMatch['methods'] = [];
        if (match || wide) methods.push('semantic');
        if (plot) methods.push('lexical');
        if (tagSupport) methods.push('tmdb-keyword');
        if (upstream || trustedLink) methods.push('tmdb-recommendation');
        const evidence: Evidence = {
          pool,
          score,
          affinity,
          discoveryOnly: discoveryOnly || !!wide,
          supplemental: !wide && !match && !upstream && !trustedLink?.direct,
          match: {
            document,
            methods,
            score,
            seedTitle: seed?.document.title,
            seedBasis: basis,
            topics: tagSupport && fit >= -0.045 ? theme?.topics : undefined,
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
            compared: 0,
            corroboration: 0,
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

  // A title can fit multiple distinct interests. Near-duplicate seeds
  // count once, and weak matches cannot collect a bonus by sheer frequency.
  for (const candidate of candidates.values()) {
    const independent = new Map<number, number>();
    for (const { pool, affinity, discoveryOnly } of candidate.evidence) {
      if (discoveryOnly) continue;
      const group = groups[pool];
      independent.set(group, Math.max(affinity, independent.get(group) ?? 0));
    }
    const [, second = 0] = [...independent.values()].sort((a, b) => b - a);
    candidate.corroboration = Math.min(
      0.045,
      0.35 * Math.max(0, second - 0.58)
    );
  }
  const selected: SmartMatch[] = [];
  const coverage = pools.map(() => 0);
  const supplementalPicks = pools.map(() => 0);
  // Use explicit requests to discover different interests further down the
  // list. Watching a title is stronger evidence than requesting one.
  let personalRemaining = [...candidates.values()].filter(({ evidence }) =>
    evidence.some(({ discoveryOnly }) => !discoveryOnly)
  ).length;
  const selectedFamilies = new Set<string>();
  const selectedVectors: ReturnType<typeof prepareCosine>[] = [];
  const coveredTopics = new Set<string>();
  const diversityWeight = similar ? 0.25 : 0.4;
  return (limit: number): SmartMatch[] => {
    while (selected.length < limit && candidates.size) {
      const pastPreview = selected.length >= recommendationPreviewLimit;
      const allowDiscovery = pastPreview || !personalRemaining;
      let bestId = '';
      let bestScore = -Infinity;
      let bestEvidence: Evidence | undefined;
      for (const [id, candidate] of candidates) {
        let strongest: Evidence | undefined;
        let upper = -Infinity;
        for (const evidence of candidate.evidence) {
          if (!allowDiscovery && evidence.discoveryOnly) continue;
          const uncovered =
            pastPreview &&
            evidence.match.topics?.some((topic) => !coveredTopics.has(topic));
          const score =
            evidence.score +
            (0.105 * pools[evidence.pool].recency +
              (evidence.match.seedBasis === 'feedback' ? 0.08 : 0)) /
              (1 + coverage[groups[evidence.pool]]) +
            candidate.corroboration +
            (uncovered ? 0.013 : 0) -
            (evidence.discoveryOnly ? 0.025 : 0) -
            (similar
              ? 0
              : 0.023 * Math.min(4, coverage[groups[evidence.pool]])) -
            (evidence.supplemental
              ? 0.035 * supplementalPicks[evidence.pool]
              : 0) -
            candidate.feedbackPenalty;
          if (score > upper) {
            upper = score;
            strongest = evidence;
          }
        }
        if (!strongest) continue;
        // Redundancy only grows as the list is built. An old penalty bounds
        // this candidate's score from above and often rules it out without
        // comparing it to any of the newly selected vectors.
        if (
          upper - diversityWeight * Math.max(0, candidate.redundancy - 0.7) <=
          bestScore
        )
          continue;
        if (candidate.family && selectedFamilies.has(candidate.family))
          candidate.redundancy = 1;
        else if (candidate.vector) {
          for (let i = candidate.compared; i < selectedVectors.length; i++)
            candidate.redundancy = Math.max(
              candidate.redundancy,
              selectedVectors[i](candidate.vector)
            );
          candidate.compared = selectedVectors.length;
        }
        const score =
          upper - diversityWeight * Math.max(0, candidate.redundancy - 0.7);
        if (score <= bestScore) continue;
        bestId = id;
        bestScore = score;
        bestEvidence = strongest;
      }
      if (!bestEvidence) break;
      const best = candidates.get(bestId)!;
      candidates.delete(bestId);
      if (best.evidence.some(({ discoveryOnly }) => !discoveryOnly))
        personalRemaining--;
      selected.push(
        similar
          ? { ...bestEvidence.match, score: bestScore }
          : bestEvidence.match
      );
      for (const topic of bestEvidence.match.topics ?? [])
        coveredTopics.add(topic);
      if (bestEvidence.supplemental) supplementalPicks[bestEvidence.pool]++;
      const covered = new Set([groups[bestEvidence.pool]]);
      for (const evidence of best.evidence)
        if (
          (allowDiscovery || !evidence.discoveryOnly) &&
          evidence.score >= bestEvidence.score - 0.07
        )
          covered.add(groups[evidence.pool]);
      for (const group of covered) coverage[group]++;
      if (best.family) selectedFamilies.add(best.family);
      if (best.vector) selectedVectors.push(prepareCosine(best.vector));
    }
    return selected.slice(0, limit);
  };
}

export function rankRecommendationPools(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  limit = 30,
  dismissed: readonly Buffer[] = [],
  mode: 'discover' | 'similar' = 'discover'
): SmartMatch[] {
  return createRecommendationRanker(pools, vectors, dismissed, mode)(limit);
}
