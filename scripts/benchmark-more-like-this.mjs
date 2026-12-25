// Source: https://x.com/bubebarrywhyte3/status/2131836199346078013
const pairs = [
  [496243, 'Parasite', 505192, 'Shoplifters'],
  [550, 'Fight Club', 406, 'La Haine'],
  [153, 'Lost in Translation', 843, 'In the Mood for Love'],
  [244786, 'Whiplash', 821427, 'The Novice'],
  [1213, 'The Talented Mr. Ripley', 10363, 'Purple Noon'],
  [152601, 'Her', 38, 'Eternal Sunshine of the Spotless Mind'],
  [375262, 'The Favourite', 3175, 'Barry Lyndon'],
  [674324, 'The Banshees of Inisherin', 12573, 'A Serious Man'],
  [473033, 'Uncut Gems', 429200, 'Good Time'],
  [335984, 'Blade Runner 2049', 593, 'Solaris (1972)'],
];

const { SEERR_URL, SEERR_API_KEY } = process.env;
if (!SEERR_URL || !SEERR_API_KEY) {
  console.error('Set SEERR_URL and SEERR_API_KEY for the test instance.');
  process.exit(1);
}

const base = new URL(SEERR_URL.endsWith('/') ? SEERR_URL : SEERR_URL + '/');
async function get(path) {
  const response = await fetch(new URL(`api/v1/${path}`, base), {
    headers: { 'X-API-Key': SEERR_API_KEY },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}

const { commitTag, version } = await get('status?checkUpdateAvailable=false');
console.log(`Seerr ${commitTag ?? version}`);
const records = [];
for (const [seedId, seed, targetId, pick] of pairs) {
  const path = `search/smart/similar?mediaType=movie&id=${seedId}`;
  const start = performance.now();
  const { results: preview } = await get(`${path}&preview=true`);
  const carouselMs = Math.round(performance.now() - start);
  const browse = [];
  for (let page = 1; page <= 3; page++) {
    const { results, totalPages } = await get(`${path}&page=${page}`);
    browse.push(...results);
    if (page >= totalPages) break;
  }
  if (preview.some(({ id }, index) => browse[index]?.id !== id))
    throw new Error(`Carousel and browse ranks differ for ${seed}`);
  if (new Set(browse.map(({ id }) => id)).size !== browse.length)
    throw new Error(`Browse returned duplicate movies for ${seed}`);

  const rank = browse.findIndex(({ id }) => id === targetId) + 1;
  records.push({
    seed,
    pick,
    rank,
    inCarousel: rank > 0 && rank <= preview.length,
    carouselMs,
  });
}

console.table(
  records.map((record) => ({ ...record, rank: record.rank || 'absent' }))
);
const topFive = records.filter(({ rank }) => rank > 0 && rank <= 5).length;
const carousel = records.filter(({ inCarousel }) => inCarousel).length;
const found = records.filter(({ rank }) => rank > 0).length;
const reciprocalRank = records.reduce(
  (sum, { rank }) => sum + (rank ? 1 / rank : 0),
  0
);
console.log(
  `Top five ${topFive}/${pairs.length}, carousel ${carousel}/${pairs.length}, browse ${found}/${pairs.length}`
);
console.log(
  `Mean reciprocal rank ${(reciprocalRank / pairs.length).toFixed(3)}`
);
