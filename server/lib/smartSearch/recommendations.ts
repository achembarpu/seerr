import type { CatalogRecommendation } from './catalogRecommendations';
import { embeddingModel } from './embeddingModel';
import { audienceDownside, externalRatingEvidence } from './ratingSnapshot';
import {
  catalogTagKey,
  isShortFilm,
  ratingEvidence,
  type SmartMatch,
} from './store';
import {
  formatGenres,
  type RelatedDocument,
  type SmartDocument,
  type SmartMediaType,
} from './types';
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
  recordedAt?: number;
}

export const isPersonalRecommendation = (basis: RecommendationSeed['basis']) =>
  basis === 'feedback' || basis === 'history';

export const recommendationKey = (type: SmartMediaType, id: string) =>
  `${type}:${id}`;

const documentKey = (doc: SmartDocument) =>
  recommendationKey(doc.mediaType, doc.sourceId);

const normalizeTitle = (title: string) => title.normalize('NFKC').toLowerCase();
const titleKey = (title: string) => title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const titleFamily = (title: string) => titleKey(title.split(':', 1)[0]);
const titleWords = (title: string) =>
  ` ${title.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;

type Seed = { document: SmartDocument; vector: Buffer };

// Confidence reflects how directly a signal expresses the user's intent.
const sourceConfidence = (basis: RecommendationSeed['basis']) => {
  switch (basis) {
    case 'feedback':
      return 1;
    case 'history':
      return 0.8;
    case 'requests':
      return 0.62;
    case 'watchlist':
      return 0.53;
    case 'library':
      return 0.32;
    default:
      return 0.7;
  }
};

/** Cover distinct interests when several titles entered the library together. */
export function selectRecommendationSeeds(
  recent: (RecommendationSeed & { indexed?: Seed })[],
  limit: number
) {
  const lastActivity = ({ viewedAt, recordedAt }: RecommendationSeed) =>
    Math.max(viewedAt ?? 0, recordedAt ?? 0);
  const ageFrom = Math.max(0, ...recent.map(lastActivity));
  const remaining = recent.map((entry, index) => {
    const time = lastActivity(entry);
    return {
      ...entry,
      recency: time
        ? 0.55 + 0.45 * Math.exp(-(ageFrom - time) / (35 * 86400))
        : 1 / (1 + 0.035 * index),
      family: titleFamily(normalizeTitle(entry.indexed?.document.title ?? '')),
      fullTitle: titleKey(normalizeTitle(entry.indexed?.document.title ?? '')),
      similarity: 0,
    };
  });
  const selected: typeof remaining = [];
  const families = new Set<string>();
  const titles = new Set<string>();
  const formats = { movie: 0, tv: 0 };
  const priority = (entry: (typeof remaining)[number]) =>
    entry.recency * 0.52 +
    sourceConfidence(entry.basis) * 0.48 +
    (entry.indexed ? 0.15 : 0) -
    (entry.fullTitle.length >= 4 &&
    (titles.has(entry.fullTitle) ||
      (families.has(entry.family) &&
        (titles.has(entry.family) || entry.fullTitle === entry.family)))
      ? 0.18
      : 0) -
    0.05 * formats[entry.type] -
    0.6 * Math.max(0, entry.similarity - 0.65);

  while (remaining.length && selected.length < limit) {
    let best = 0;
    for (let i = 1; i < remaining.length; i++)
      if (priority(remaining[i]) > priority(remaining[best])) best = i;
    const [entry] = remaining.splice(best, 1);
    selected.push(entry);
    formats[entry.type]++;
    if (entry.family) families.add(entry.family);
    if (entry.fullTitle) titles.add(entry.fullTitle);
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

export type RecommendationMode = 'discover' | 'similar' | 'related' | 'catalog';

export interface RecommendationPool {
  seed?: Seed;
  basis?: SmartMatch['seedBasis'];
  recency: number;
  local: SmartMatch[];
  remote: RelatedDocument[];
  catalog?: CatalogRecommendation[];
  keywords?: SmartMatch[];
  /** Neighbors retrieved by actual catalog tags with cosine in relevanceScore. */
  tagNeighbors?: SmartMatch[];
  audienceNeighbors?: SmartMatch[];
  /** Public audience affinity, normalized to [0, 1]. */
  audienceAffinity?: SmartMatch[];
  lexical?: SmartMatch[];
  discoveryOnly?: boolean;
  wider?: SmartMatch[];
}

const genreProfile = (doc: SmartDocument) =>
  new Set(doc.genreIds.flatMap((id) => formatGenres.get(id) ?? id));

function prepareStoryPrior(seed: SmartDocument) {
  const genres = genreProfile(seed);
  const distinctive = [...genres].filter((id) => id !== 18 && id !== 36);
  const seedTags = new Set(
    (seed.keywords ?? []).map(catalogTagKey).filter(Boolean)
  );
  return (doc: SmartDocument): number => {
    const other = genreProfile(doc);
    const shared = distinctive.filter((id) => other.has(id)).length;
    const genreFit = shared ? (2 * shared) / (genres.size + other.size) : 0;
    let tagFit = 0;
    if (seedTags.size && doc.keywords?.length) {
      const tags = new Set(doc.keywords.map(catalogTagKey).filter(Boolean));
      const shared = [...tags].filter((tag) => seedTags.has(tag)).length;
      if (shared) tagFit = (2 * shared) / (seedTags.size + tags.size);
    }
    const mismatched = (genre: number) =>
      genres.size && other.size && genres.has(genre) !== other.has(genre);
    const genreMismatch =
      distinctive.length &&
      [...other].some((id) => id !== 18 && id !== 36) &&
      !shared;
    return (
      0.065 * genreFit +
      0.045 * tagFit +
      (seed.originalLanguage && seed.originalLanguage === doc.originalLanguage
        ? 0.014
        : 0) +
      (seed.year && doc.year
        ? 0.014 * Math.exp(-Math.abs(seed.year - doc.year) / 18)
        : 0) -
      (seed.mediaType === doc.mediaType ? 0 : 0.009) -
      (mismatched(99) ? 0.15 : 0) -
      (mismatched(16) ? 0.055 : 0) -
      (mismatched(10764) || mismatched(10767) ? 0.1 : 0) -
      (genreMismatch ? 0.038 : 0)
    );
  };
}

const unit = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
const logStrength = (count: number, saturation: number) =>
  unit(Math.log1p(Math.max(0, count)) / Math.log1p(saturation));

function qualityPrior(
  doc: SmartDocument,
  mode: RecommendationMode,
  supportedTheme = false
): number {
  const ratings =
    ratingEvidence(doc) + externalRatingEvidence(doc.catalogRating);
  const editorial =
    0.085 * ratings +
    0.055 * logStrength(doc.voteCount, 2000) +
    0.015 * logStrength(doc.popularity, 80);
  return (
    (mode === 'similar' ? 0.45 * editorial : editorial) +
    (supportedTheme ? 0.065 * ratings : 0) -
    (doc.card.posterPath ? 0 : 0.028) -
    (doc.overview.trim() ? 0 : 0.04)
  );
}

function hasEnoughRecommendationFit(
  document: SmartDocument,
  affinity: number,
  downside: number,
  titleRelated: boolean
): boolean {
  const minimumFit = titleRelated ? 0.46 : 0.44;
  const hasAudienceEvidence =
    document.voteCount >= 10 ||
    (document.catalogRating?.imdbVotes ?? 0) >= 25 ||
    (document.catalogRating?.tomatoReviews ?? 0) >= 5;
  // A strong fit can still surface a lesser-known or divisive title.
  return (
    affinity >= minimumFit + (hasAudienceEvidence ? 0 : 0.17) &&
    (downside < 0.56 || affinity >= minimumFit + 0.15)
  );
}

export function catalogRelevance(
  document: SmartDocument,
  preferredLanguage?: string
): number {
  return (
    qualityPrior(document, 'catalog') -
    0.26 * audienceDownside(document) +
    (preferredLanguage && document.originalLanguage === preferredLanguage
      ? 0.032
      : 0)
  );
}

function interestGroups(
  pools: RecommendationPool[],
  normalize: (value: number) => number
): number[] {
  const leaders: number[] = [];
  return pools.map(({ seed }, index) => {
    const compare = seed && prepareCosine(seed.vector);
    const group =
      compare &&
      leaders.find((other) => {
        const leader = pools[other].seed;
        return leader && normalize(compare(leader.vector)) >= 0.74;
      });
    if (group !== undefined) return group;
    leaders.push(index);
    return index;
  });
}

function titleAliases(doc: SmartDocument): string[] {
  return [
    ...new Set(
      [doc.title, doc.card.originalTitle, doc.card.originalName]
        .filter((title): title is string => typeof title === 'string')
        .map(normalizeTitle)
        .filter(Boolean)
    ),
  ];
}

const companionTitle =
  /\b(?:reunion|anniversary special|making of|behind the scenes|stage show|featurette)\b|\bspecial$/u;

function isCompanionTitle(aliases: string[], seedTitles: string[]): boolean {
  // Look outside the seed title so that an ordinary name such as "Special
  // Ops" cannot make its sequels look like bonus features.
  return aliases.some((title) => {
    const words = titleWords(title);
    return seedTitles.some((seedTitle) => {
      const start = words.indexOf(seedTitle);
      if (start < 0) return false;
      const outside =
        words.slice(0, start) + ' ' + words.slice(start + seedTitle.length);
      return companionTitle.test(outside.trim());
    });
  });
}

/** Weighted reciprocal ranks preserve agreement between the two provider lists. */
function providerRankSignal(
  document: RelatedDocument,
  fallbackRank: number,
  mode: RecommendationMode
): number {
  const reciprocal = (rank: number | undefined) =>
    rank === undefined ? 0 : 8 / (8 + rank);
  const ranks = document.providerRanks;
  if (!ranks) return 0.75 * reciprocal(fallbackRank);
  const recommended = reciprocal(ranks.recommendation);
  const similar = reciprocal(ranks.similar);
  const [recommendationWeight, similarityWeight] =
    mode === 'similar' ? [0.75, 0.85] : [0.92, 0.52];
  const relevance = recommendationWeight * recommended;
  const resemblance = similarityWeight * similar;
  return unit(
    Math.max(relevance, resemblance) + 0.35 * Math.min(relevance, resemblance)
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
  const formatMismatch = [16, 99].some(
    (id) => source.includes(id) !== genres.includes(id)
  );
  if (formatMismatch) return 0.35;
  const distinctive = source.filter((id) => id !== 18);
  if (!distinctive.length || distinctive.some((id) => genres.includes(id)))
    return 1;
  // Several distinctive details can bridge related genres, such as a satire
  // and a drama about the same kind of power struggle.
  return termEvidence >= 0.85 && source.some((id) => genres.includes(id))
    ? 0.9
    : 0.4;
}

const adaptationTopic = (topic: string) => /^based on /iu.test(topic);

/** Require topic words to occur near one another, even if not as a phrase. */
function containsNearbyTopic(words: string[], terms: string[]): boolean {
  const wanted = new Set(terms);
  const counts = new Map<string, number>();
  let found = 0;
  for (let i = 0; i < words.length; i++) {
    const added = words[i];
    if (wanted.has(added)) {
      const count = counts.get(added) ?? 0;
      counts.set(added, count + 1);
      if (!count) found++;
    }
    if (i >= 20) {
      const removed = words[i - 20];
      const count = counts.get(removed);
      if (count !== undefined) {
        if (count === 1) {
          counts.delete(removed);
          found--;
        } else counts.set(removed, count - 1);
      }
    }
    if (found === wanted.size) return true;
  }
  return false;
}

function topicFrequency(matches: SmartMatch[]): Map<string, number> {
  const frequency = new Map<string, number>();
  for (const { topics } of matches)
    for (const topic of new Set(topics))
      frequency.set(topic, (frequency.get(topic) ?? 0) + 1);
  return frequency;
}

type Evidence = {
  match: SmartMatch;
  pool: number;
  affinity: number;
  discoveryOnly: boolean;
};

type Candidate = {
  evidence: Evidence[];
  families: string[];
  titles: string[];
  facets: string[];
  vector?: Buffer;
  redundancy: number;
  compared: number;
  feedbackPenalty: number;
  corroboration: number;
};

type CosineQuantiles = readonly [median: number, p90: number];

// 20,000 sampled pairs of catalog synopses and labels, matched across the
// two model spaces. Keep the existing ranking thresholds on their old scale.
const synopsisCosines = {
  observed: [0.599756, 0.666439],
  reference: [0.181009, 0.301534],
} satisfies { observed: CosineQuantiles; reference: CosineQuantiles };
const tagCosines = {
  observed: [0.706398, 0.75299],
  reference: [0.133345, 0.247169],
} satisfies { observed: CosineQuantiles; reference: CosineQuantiles };

function alignCosine(
  {
    observed,
    reference,
  }: {
    observed: CosineQuantiles;
    reference: CosineQuantiles;
  },
  useTail: boolean
) {
  if (!useTail)
    return (value: number) =>
      1 - ((1 - value) * (1 - reference[0])) / (1 - observed[0]);
  return (value: number) =>
    value <= observed[1]
      ? reference[0] +
        ((value - observed[0]) * (reference[1] - reference[0])) /
          (observed[1] - observed[0])
      : 1 - ((1 - value) * (1 - reference[1])) / (1 - observed[1]);
}

function recommendationCalibration(
  pools: RecommendationPool[],
  mode: RecommendationMode,
  personal: boolean
) {
  const modelVectors = pools.some(
    ({ seed }) => seed?.vector.length === embeddingModel.retained
  );
  const titleRelated = mode === 'similar' || mode === 'related';
  const identity = (value: number) => value;
  return {
    normalize: modelVectors
      ? alignCosine(synopsisCosines, titleRelated)
      : identity,
    tag:
      modelVectors && titleRelated ? alignCosine(tagCosines, true) : identity,
    qualityWeight:
      modelVectors && mode === 'discover' ? (personal ? 1.25 : 1.8) : 1,
  };
}

function facetsFor(document: SmartDocument): string[] {
  const { mediaType, originalLanguage } = document;
  return [
    mediaType,
    ...(originalLanguage ? [`language:${originalLanguage}`] : []),
    ...[...genreProfile(document)]
      .filter((id) => id !== 18)
      .map((id) => `genre:${id}`),
  ];
}

/** Score a candidate against each seed before considering the rest of the list. */
function scoreRecommendationPools(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  dismissed: readonly Buffer[],
  mode: RecommendationMode,
  calibration: ReturnType<typeof recommendationCalibration>
) {
  const titleRelated = mode === 'similar' || mode === 'related';
  const candidates = new Map<string, Candidate>();
  const dissimilarity = dismissed.map(prepareCosine);
  const { normalize } = calibration;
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
        tagNeighbors = [],
        audienceNeighbors = [],
        audienceAffinity = [],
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
      const tagField = new Map(
        tagNeighbors.map((match, rank) => [
          documentKey(match.document),
          { match, rank },
        ])
      );
      const audienceField = new Map(
        audienceNeighbors.map((match, rank) => [
          documentKey(match.document),
          { match, rank },
        ])
      );
      const affinityField = new Map(
        audienceAffinity.map((match) => [documentKey(match.document), match])
      );
      const tagRankConfidence = unit((tagNeighbors.length - 1) / 11);
      const extended = new Map(
        wider.map((match) => [documentKey(match.document), match])
      );
      const topicCounts = topicFrequency(keywords);
      const topicSpecificity = (label: string) => {
        const repeated = Math.max(0, (topicCounts.get(label) ?? 0) - 3);
        return 1 / (1 + repeated / 6);
      };
      const seedTopics = (seed?.document.keywords ?? []).flatMap((label) => {
        if (adaptationTopic(label) || label.includes(',')) return [];
        const terms = [
          ...new Set(titleWords(normalizeTitle(label)).trim().split(' ')),
        ];
        return terms.length >= 2
          ? [{ terms, specificity: topicSpecificity(label) }]
          : [];
      });
      const similarity = seed && prepareCosine(seed.vector);
      const storyPrior = seed && prepareStoryPrior(seed.document);
      const seedMovie =
        titleRelated && seed?.document.mediaType === 'movie'
          ? seed.document
          : undefined;
      const seedIsShort = seedMovie && isShortFilm(seedMovie);
      const personalAffinity =
        mode === 'discover' &&
        !discoveryOnly &&
        isPersonalRecommendation(basis);
      const affinitySeed =
        mode === 'similar' || personalAffinity ? seed?.document : undefined;
      const affinityIsSeries = affinitySeed?.mediaType === 'tv';
      const affinityIsShort =
        affinitySeed?.mediaType === 'movie' && isShortFilm(affinitySeed);
      const affinityWeight = affinityIsSeries
        ? personalAffinity
          ? 0.1
          : 0.13
        : personalAffinity
          ? 0.19
          : 0.28;
      const affinityFloorWeight = affinityIsSeries
        ? personalAffinity
          ? 0.14
          : 0.17
        : personalAffinity
          ? 0.21
          : 0.29;
      const seedTitle = titleWords(normalizeTitle(seed?.document.title ?? ''));
      const seedTitleLength = seedTitle.trim().length;
      const exactSeedTitle = titleKey(seedTitle);
      const seedAliases = seed ? titleAliases(seed.document) : [];
      const seedAliasKeys = seedAliases
        .map(titleKey)
        .filter((key) => key.length >= 4);
      const seedFamilies = seedAliases
        .map(titleFamily)
        .filter((title) => title.length >= 4);
      const seedTitleWords = seedAliases
        .map(titleWords)
        .filter((title) => title.trim().length >= 6);
      // Cosines from different seeds have different baselines. Keep some of
      // the absolute confidence while comparing each match to its neighborhood.
      const nearbyScores = local
        .slice(0, 24)
        .map(({ score }) => normalize(score))
        .sort((a, b) => b - a);
      // Estimate the same lower-neighborhood quantile with smaller samples.
      // Interpolation converges to the existing 20th of 24 neighbors, while
      // shrinking sparse samples avoids a large jump at exactly 20 matches.
      const confidence = Math.min(1, nearbyScores.length / 20);
      const position = ((nearbyScores.length - 1) * 19) / 23;
      const low = Math.floor(position);
      const fraction = position - low;
      const estimate = nearbyScores.length
        ? nearbyScores[low] * (1 - fraction) +
          nearbyScores[Math.ceil(position)] * fraction
        : undefined;
      const neighborhood =
        estimate === undefined
          ? undefined
          : 0.45 + confidence * (estimate - 0.45);
      const offset =
        estimate === undefined
          ? 0
          : 0.85 * confidence * Math.max(-0.1, Math.min(0.14, estimate - 0.52));
      for (const id of new Set([
        ...nearest.keys(),
        ...related.keys(),
        ...links.keys(),
        ...topics.keys(),
        ...themes.keys(),
        ...extended.keys(),
        ...tagField.keys(),
        ...audienceField.keys(),
        ...affinityField.keys(),
      ])) {
        const match = nearest.get(id);
        const extra = extended.get(id);
        const upstream = related.get(id);
        const link = links.get(id);
        const topic = topics.get(id);
        const theme = themes.get(id);
        const tagHit = tagField.get(id);
        const tagMatch = tagHit?.match;
        const audienceHit = audienceField.get(id);
        const affinityHit = affinityField.get(id);

        const document =
          match?.document ??
          link?.document ??
          upstream?.doc ??
          topic?.document ??
          theme?.document ??
          extra?.document ??
          audienceHit?.match.document ??
          affinityHit?.document ??
          tagMatch!.document;
        const title = normalizeTitle(document.title);
        const vector = vectors.get(id);
        // Votes and provider rank are bounded priors. Indexed provider results
        // are checked against the same plot vectors as local retrieval.
        const raw =
          match?.score ??
          extra?.score ??
          audienceHit?.match.score ??
          (similarity && vector ? similarity(vector) : undefined);
        const semantic = raw === undefined ? undefined : normalize(raw);
        const fit = storyPrior?.(document) ?? 0;
        const peerSupport =
          affinitySeed &&
          affinityHit &&
          document.mediaType === affinitySeed.mediaType &&
          (affinityIsSeries || isShortFilm(document) === affinityIsShort) &&
          fit >= -0.075 &&
          semantic !== undefined &&
          semantic >= 0.25
            ? unit(affinityHit.score)
            : 0;
        const plot =
          seed &&
          topic &&
          semantic !== undefined &&
          semantic >= Math.max(0.25, (neighborhood ?? 0.45) - 0.2)
            ? topic.score * plotSupport(seed.document, document, topic.score)
            : 0;
        const threshold = Math.max(0.24, (neighborhood ?? 0.45) - 0.21);
        const tagSupport =
          theme && semantic !== undefined && semantic >= threshold
            ? theme.score * (fit < -0.045 ? 0.4 : 1)
            : 0;
        const tagCosine = tagMatch?.relevanceScore ?? tagMatch?.score;
        const tagSimilarity =
          tagCosine === undefined ? 0 : calibration.tag(tagCosine);
        // The text of two tags can be related without an exact label match.
        // Let that help a compatible story, but discount weak tag cosines.
        const tagBonus =
          fit >= -0.045 &&
          (semantic === undefined
            ? tagSimilarity >= 0.72
            : semantic >= threshold)
            ? 0.25 * unit((tagSimilarity - 0.35) / 0.65)
            : 0;
        const audienceSupport =
          audienceHit &&
          seed &&
          semantic !== undefined &&
          semantic >= threshold &&
          fit >= -0.045
            ? ((0.26 * 12) / (12 + audienceHit.rank)) *
              (match ? 0.35 : 1) *
              (tagBonus || tagSupport || plot >= 0.33
                ? 1
                : plotSupport(seed.document, document, 0))
            : 0;
        // Indirect links need content verification. A direct public link is
        // useful for sparse metadata, but has less influence when plots clash.
        const agrees =
          semantic !== undefined &&
          semantic >= Math.max(0.35, (neighborhood ?? 0.45) - 0.14) &&
          fit >= -0.045;
        const trustedLink =
          link && (link.direct || agrees || (!seed && link.reverse))
            ? link
            : undefined;
        if (
          !match &&
          !trustedLink &&
          !upstream &&
          !plot &&
          !tagSupport &&
          !tagBonus &&
          !audienceSupport &&
          !peerSupport &&
          !extra
        )
          continue;
        const provider = upstream
          ? providerRankSignal(upstream.doc, upstream.rank, mode)
          : 0;
        const corroborated = !!match || plot >= 0.33 || tagSupport >= 0.4;
        const graphBonus =
          (trustedLink?.strength ?? 0) *
          (agrees
            ? mode === 'related'
              ? 0.22
              : corroborated || titleRelated
                ? 0.15
                : 0.085
            : semantic === undefined
              ? 0.085
              : 0.025);
        const providerBonus =
          provider * (semantic === undefined ? 0.15 : agrees ? 0.105 : 0.035);
        // The graph and the provider can report the same recommendation.
        const publicAffinity =
          Math.max(graphBonus, providerBonus) +
          0.25 * Math.min(graphBonus, providerBonus);
        // Shared synopsis words supply limited evidence. Give compound tags
        // more credit when they distinguish a candidate within this seed's
        // neighborhood. Adaptation metadata describes provenance.
        // A high lexical score requires at least three shared terms in the
        // local retrieval lane. Preserve those matches when tags are sparse.
        const strongPlot = unit((plot - 0.62) / 0.35);
        const labels = theme?.topics ?? [];
        // Sparse candidates can corroborate an annotated premise in their
        // synopsis. Require a strong lexical match and multiple distinct
        // topic terms, and give verified tags priority.
        let synopsisSupport = 0;
        if (
          strongPlot &&
          fit >= -0.045 &&
          !labels.length &&
          seedTopics.length
        ) {
          const synopsis = titleWords(normalizeTitle(document.overview))
            .trim()
            .split(' ');
          for (const { terms, specificity } of seedTopics)
            if (containsNearbyTopic(synopsis, terms))
              synopsisSupport = Math.max(synopsisSupport, specificity);
        }
        const plotBonus =
          0.105 * plot + strongPlot * (0.065 + 0.075 * synopsisSupport);
        const specificity =
          fit >= -0.045 && tagSupport > 0
            ? labels.reduce((best, label) => {
                if (adaptationTopic(label)) return best;
                return Math.max(best, topicSpecificity(label));
              }, 0)
            : 0;
        const adaptationOnly =
          labels.length > 0 && labels.every(adaptationTopic);
        // A lone shared tag can describe background rather than the central
        // story. Discount it gradually when neither plot nor public links
        // corroborate it and the synopsis is far outside the neighborhood.
        const weakSingleTopic =
          labels.length === 1 &&
          (theme?.sharedThemeCount ?? labels.length) === 1 &&
          !adaptationOnly &&
          semantic !== undefined &&
          neighborhood !== undefined &&
          plot < 0.3 &&
          publicAffinity < 0.05;
        const topicConfidence = weakSingleTopic
          ? 1 - 0.5 * unit((neighborhood - semantic - 0.1) / 0.15)
          : 1;
        const topicBonus =
          topicConfidence *
          Math.min(
            0.28,
            (adaptationOnly ? 0.06 : 0.18) * tagSupport +
              0.2 * Math.sqrt(tagSupport) * specificity
          );
        // Exact tags and tag-vector neighbors often encode the same evidence.
        const tagEvidence =
          mode === 'similar' && seedMovie && tagHit && tagBonus
            ? Math.min(
                0.28,
                tagBonus + (0.14 * tagRankConfidence * 8) / (8 + tagHit.rank)
              )
            : tagBonus;
        const detail =
          Math.max(plotBonus, topicBonus) +
          0.25 * Math.min(plotBonus, topicBonus) +
          Math.max(0, tagEvidence - topicBonus);
        const matchedTopics =
          tagSupport && theme?.topics?.length ? theme.topics : tagMatch?.topics;
        // In a story-similarity list, broad synopsis overlap and a public
        // recommendation should not add up to a verified premise by themselves.
        const contextualOverlap =
          mode === 'similar'
            ? 0.9 *
              Math.min(plotBonus, publicAffinity) *
              (1 - Math.max(specificity, strongPlot))
            : 0;
        // Genre mismatch is weak evidence on its own. Apply a modest tone
        // penalty only when the synopsis is also below this seed's usual
        // neighborhood and no specific theme corroborates the match.
        const comedyMismatch =
          seed &&
          seed.document.genreIds.includes(35) &&
          document.genreIds.length > 0 &&
          !document.genreIds.includes(35) &&
          semantic !== undefined &&
          neighborhood !== undefined &&
          semantic < neighborhood - 0.02 &&
          !synopsisSupport &&
          !specificity;
        const storyAffinity =
          (semantic === undefined ? 0.42 : semantic - offset) +
          fit +
          detail +
          Math.max(audienceSupport, affinityWeight * peerSupport) +
          publicAffinity -
          contextualOverlap -
          (comedyMismatch ? 0.04 * confidence : 0) -
          (seedMovie &&
          document.mediaType === 'movie' &&
          isShortFilm(document) !== seedIsShort
            ? 0.15
            : 0);
        // A corroborated audience link can surface a story that sat below
        // the text shortlist. Its evidence is bounded against strong plots.
        const affinity = Math.max(
          storyAffinity,
          peerSupport
            ? 0.43 + affinityFloorWeight * peerSupport + Math.min(0, fit)
            : 0
        );
        const downside = mode === 'catalog' ? 0 : audienceDownside(document);
        if (
          mode !== 'catalog' &&
          !hasEnoughRecommendationFit(
            document,
            affinity,
            downside,
            titleRelated
          )
        )
          continue;
        const titleOverlap =
          seedTitleLength >= 9 &&
          (semantic ?? 0) >= 0.6 &&
          titleWords(title).includes(seedTitle);
        const aliases = titleAliases(document);
        const families = aliases
          .map(titleFamily)
          .filter((family) => family.length >= 4);
        const aliasKeys = aliases
          .map(titleKey)
          .filter((key) => key.length >= 4);
        const companion =
          seedTitleWords.length > 0 &&
          isCompanionTitle(aliases, seedTitleWords);
        const derivative =
          titleOverlap ||
          (exactSeedTitle.length >= 4 && titleKey(title) === exactSeedTitle) ||
          aliasKeys.some((key) => seedAliasKeys.includes(key)) ||
          families.some(
            (family) =>
              seedFamilies.includes(family) &&
              (seedAliasKeys.includes(family) || aliasKeys.includes(family))
          );
        const derivativePenalty = titleRelated ? 0.19 : 0.13;
        const titlePenalty = companion
          ? 0.29
          : Number(derivative) * derivativePenalty;
        // A high rating is weak evidence when the story conflicts with the
        // seed. Missing vectors leave room for a strong provider consensus.
        const supportedMovie =
          mode === 'similar' &&
          seedMovie &&
          document.mediaType === 'movie' &&
          Math.max(tagEvidence, topicBonus) >= 0.15;
        const quality =
          qualityPrior(document, mode, supportedMovie) *
          calibration.qualityWeight;
        const sharedGenreIds = seed
          ? document.genreIds.filter((id) =>
              seed.document.genreIds.includes(id)
            )
          : undefined;
        const genreAgreement =
          seed && sharedGenreIds?.length
            ? sharedGenreIds.length /
              Math.sqrt(
                document.genreIds.length * seed.document.genreIds.length
              )
            : 0;
        // Rank qualified titles by evidence that can be compared across lanes.
        // A broad tag-vector hit should not outrank a compatible story just
        // because only one of the two also entered through tag retrieval.
        const seedFit =
          0.12 * Math.min(0.85, genreAgreement) -
          0.2 * Math.max(0, tagBonus - topicBonus);
        const score =
          mode === 'catalog'
            ? (match?.score ?? 0)
            : affinity +
              seedFit +
              (semantic !== undefined && semantic < threshold
                ? Math.min(0, quality)
                : quality) -
              titlePenalty -
              0.26 * downside +
              (mode === 'discover'
                ? 0.17 * sourceConfidence(basis) * (0.5 + 0.5 * recency)
                : 0);
        const methods: SmartMatch['methods'] = [];
        if (
          mode !== 'catalog' &&
          (match ||
            extra ||
            audienceSupport ||
            peerSupport ||
            (agrees && vector))
        )
          methods.push('semantic');
        if (plot) methods.push('lexical');
        if (tagSupport || tagBonus) methods.push('tmdb-keyword');
        if (
          trustedLink ||
          upstream?.doc.providerRanks?.recommendation !== undefined
        )
          methods.push('tmdb-recommendation');
        if (upstream?.doc.providerRanks?.similar !== undefined)
          methods.push('tmdb-similar');
        if (upstream && !upstream.doc.providerRanks && !trustedLink)
          methods.push(
            titleRelated && !seed ? 'tmdb-similar' : 'tmdb-recommendation'
          );
        const evidence: Evidence = {
          pool,
          affinity,
          discoveryOnly:
            discoveryOnly ||
            (mode === 'discover' && companion) ||
            (!seed && !!trustedLink?.reverse && trustedLink.strength < 0.3) ||
            (!!extra &&
              !match &&
              !trustedLink &&
              !upstream &&
              !plot &&
              !tagSupport &&
              !audienceSupport &&
              !peerSupport &&
              !tagBonus),
          match: {
            document:
              titleRelated && upstream
                ? { ...document, card: upstream.doc.card }
                : document,
            methods,
            score,
            seedTitle: seed?.document.title,
            seedBasis: basis,
            topics:
              (tagSupport || tagBonus) && fit >= -0.045
                ? matchedTopics
                : undefined,
            sharedGenreIds,
          },
        };
        const candidate = candidates.get(id);
        if (candidate) candidate.evidence.push(evidence);
        else
          candidates.set(id, {
            evidence: [evidence],
            families,
            titles: aliasKeys,
            facets: facetsFor(document),
            vector,
            redundancy: 0,
            compared: 0,
            corroboration: 0,
            // Only nearby plots inherit a dismissal. Repeated dismissals
            // of the same plot do not turn into an unbounded penalty.
            feedbackPenalty: vector
              ? 0.44 *
                Math.max(
                  0,
                  ...dissimilarity.map(
                    (compare) => normalize(compare(vector)) - 0.68
                  )
                )
              : 0,
          });
      }
    }
  );

  return candidates;
}

/** Incrementally rerank by relevance, maximum redundancy and taste coverage. */
export function createRecommendationRanker(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  dismissed: readonly Buffer[] = [],
  mode: RecommendationMode = 'discover'
) {
  const personal =
    mode === 'discover' &&
    pools.some(
      ({ basis, discoveryOnly }) =>
        !discoveryOnly && isPersonalRecommendation(basis)
    );
  const calibration = recommendationCalibration(pools, mode, personal);
  const candidates = scoreRecommendationPools(
    pools,
    vectors,
    dismissed,
    mode,
    calibration
  );
  const groups = interestGroups(pools, calibration.normalize);
  for (const candidate of candidates.values())
    candidate.corroboration = independentSupport(candidate.evidence, groups);
  const groupWeights = new Map<number, number>();
  const facetWeights = new Map<string, number>();
  for (const [i, { seed, basis, recency, discoveryOnly }] of pools.entries()) {
    if (discoveryOnly) continue;
    const weight = sourceConfidence(basis) * (0.5 + 0.5 * recency);
    const group = groups[i];
    groupWeights.set(group, Math.max(weight, groupWeights.get(group) ?? 0));
    if (seed && group === i)
      for (const facet of facetsFor(seed.document))
        facetWeights.set(facet, weight + (facetWeights.get(facet) ?? 0));
  }
  const groupCoverage = new Map<number, number>();
  const facetCoverage = new Map<string, number>();
  const maxFacetWeight = Math.max(1, ...facetWeights.values());
  const interestBonus = personal ? 0.14 : 0.092;
  const repeatedInterestPenalty = personal ? 0.032 : 0.018;
  const repeatedInterestLimit = personal ? 6 : 4;
  const selected: SmartMatch[] = [];
  const selectedFamilies = new Set<string>();
  const selectedTitles = new Set<string>();
  const selectedVectors: ReturnType<typeof prepareCosine>[] = [];
  const primary = ({ evidence }: Candidate) =>
    evidence.some(({ discoveryOnly }) => !discoveryOnly);
  let primaryRemaining = [...candidates.values()].filter(primary).length;
  const diversityWeight = mode === 'similar' ? 0.27 : 0.42;
  const redundancyPenalty = (similarity: number) =>
    diversityWeight * Math.max(0, similarity - 0.68);

  return (limit: number): SmartMatch[] => {
    while (selected.length < limit && candidates.size) {
      const allowDiscovery =
        selected.length >= recommendationPreviewLimit || !primaryRemaining;
      let best:
        | { id: string; candidate: Candidate; evidence: Evidence }
        | undefined;
      let bestScore = -Infinity;
      for (const [id, candidate] of candidates) {
        let strongest: Evidence | undefined;
        let upper = -Infinity;
        for (const evidence of candidate.evidence) {
          if (!allowDiscovery && evidence.discoveryOnly) continue;
          const group = groups[evidence.pool];
          const covered = groupCoverage.get(group) ?? 0;
          const coverageBonus =
            mode === 'discover'
              ? (interestBonus * (groupWeights.get(group) ?? 0.45)) /
                  (1 + covered) -
                repeatedInterestPenalty *
                  Math.min(repeatedInterestLimit, covered)
              : 0;
          const score =
            evidence.match.score +
            coverageBonus -
            (evidence.discoveryOnly ? 0.025 : 0);
          if (score > upper) {
            upper = score;
            strongest = evidence;
          }
        }
        if (!strongest) continue;
        // Reward genre, language and format proportionately to observed taste.
        // Unseen interests get no personalization bonus.
        const coverage =
          mode === 'discover' || mode === 'catalog'
            ? candidate.facets.reduce((sum, facet) => {
                const target =
                  mode === 'catalog'
                    ? 0.55
                    : (facetWeights.get(facet) ?? 0) / maxFacetWeight;
                return sum + target / (1 + (facetCoverage.get(facet) ?? 0));
              }, 0) / Math.max(3, candidate.facets.length)
            : 0;
        upper +=
          candidate.corroboration +
          0.085 * coverage -
          candidate.feedbackPenalty;
        const canBeatBest = (score: number) =>
          !best || score > bestScore || (score === bestScore && id < best.id);
        // The recorded maximum is a lower bound on redundancy. Reuse it
        // before doing comparisons with newly selected vectors.
        if (!canBeatBest(upper - redundancyPenalty(candidate.redundancy)))
          continue;
        const sameTitle = candidate.titles.some((title) =>
          selectedTitles.has(title)
        );
        const rootedFamily = candidate.families.some(
          (family) =>
            selectedFamilies.has(family) &&
            (selectedTitles.has(family) || candidate.titles.includes(family))
        );
        if (sameTitle || rootedFamily) candidate.redundancy = 1;
        else if (candidate.vector) {
          for (let i = candidate.compared; i < selectedVectors.length; i++)
            candidate.redundancy = Math.max(
              candidate.redundancy,
              selectedVectors[i](candidate.vector)
            );
          candidate.compared = selectedVectors.length;
        }
        const score = upper - redundancyPenalty(candidate.redundancy);
        if (!canBeatBest(score)) continue;
        best = { id, candidate, evidence: strongest };
        bestScore = score;
      }
      if (!best) break;
      const { id, candidate, evidence } = best;
      candidates.delete(id);
      if (primary(candidate)) primaryRemaining--;
      selected.push({
        ...evidence.match,
        relevanceScore: evidence.match.score,
        score: bestScore,
      });
      for (const family of candidate.families) selectedFamilies.add(family);
      for (const title of candidate.titles) selectedTitles.add(title);
      for (const facet of candidate.facets)
        facetCoverage.set(facet, (facetCoverage.get(facet) ?? 0) + 1);
      const covered = new Set([groups[evidence.pool]]);
      for (const other of candidate.evidence)
        if (
          !other.discoveryOnly &&
          other.affinity >= Math.max(0.6, evidence.affinity - 0.055)
        )
          covered.add(groups[other.pool]);
      for (const group of covered)
        groupCoverage.set(group, (groupCoverage.get(group) ?? 0) + 1);
      if (candidate.vector) {
        const compare = prepareCosine(candidate.vector);
        selectedVectors.push((vector) =>
          calibration.normalize(compare(vector))
        );
      }
    }
    return selected.slice(0, limit);
  };
}

function independentSupport(evidence: Evidence[], groups: number[]): number {
  const independent = new Map<number, number>();
  for (const entry of evidence) {
    if (entry.discoveryOnly) continue;
    const group = groups[entry.pool];
    independent.set(
      group,
      Math.max(entry.affinity, independent.get(group) ?? 0)
    );
  }
  const [, second = 0, third = 0] = [...independent.values()].sort(
    (a, b) => b - a
  );
  return Math.min(
    0.056,
    0.29 * Math.max(0, second - 0.56) + 0.12 * Math.max(0, third - 0.56)
  );
}

export function rankRecommendationPools(
  pools: RecommendationPool[],
  vectors: ReadonlyMap<string, Buffer>,
  limit = 30,
  dismissed: readonly Buffer[] = [],
  mode: RecommendationMode = 'discover'
): SmartMatch[] {
  return createRecommendationRanker(pools, vectors, dismissed, mode)(limit);
}
