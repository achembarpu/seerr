/* eslint-disable no-console -- This command prints a benchmark report. */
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

const comparison = [
  [275, 'Fargo', 10223, 'A Simple Plan', 11368, 'Blood Simple'],
  [264660, 'Ex Machina', 97370, 'Under the Skin', 63311, 'The Skin I Live In'],
  [
    37165,
    'The Truman Show',
    2657,
    'Pleasantville',
    1262,
    'Stranger Than Fiction',
  ],
  [1949, 'Zodiac', 11423, 'Memories of Murder', 314365, 'Spotlight'],
  [146233, 'Prisoners', 4771, 'Gone Baby Gone', 322, 'Mystic River'],
  [
    419430,
    'Get Out',
    12223,
    'The Stepford Wives',
    424781,
    'Sorry to Bother You',
  ],
  [9693, 'Children of Men', 20766, 'The Road', 170, '28 Days Later'],
  [37799, 'The Social Network', 321697, 'Steve Jobs', 1016084, 'BlackBerry'],
  [389, '12 Angry Men', 980, 'The Ox-Bow Incident', 24226, 'The Verdict'],
  [
    531428,
    'Portrait of a Lady on Fire',
    258480,
    'Carol',
    290098,
    'The Handmaiden',
  ],
  [949, 'Heat', 11524, 'Thief', 23168, 'The Town'],
  [18203, 'Big Night', 11830, 'Tampopo', 11832, "Babette's Feast"],
  [
    394117,
    'The Florida Project',
    340485,
    'American Honey',
    2517,
    'Nobody Knows',
  ],
  [254320, 'The Lobster', 38810, 'Dogtooth', 480001, 'The Art of Self-Defense'],
  [
    329865,
    'Arrival',
    686,
    'Contact',
    840,
    'Close Encounters of the Third Kind',
  ],
  [8321, 'In Bruges', 86838, 'Seven Psychopaths', 67913, 'The Guard'],
];

const validation = [
  [491584, 'Burning', 445, 'Caché', 8740, 'The Vanishing'],
  [290098, 'The Handmaiden', 9303, 'Bound', 827, 'Diabolique'],
  [391713, 'Lady Bird', 489925, 'Eighth Grade', 1548, 'Ghost World'],
  [293670, 'The Wailing', 36095, 'Cure', 745881, 'The Medium'],
  [411088, 'The Invisible Guest', 6145, 'Fracture', 529216, 'Mirage'],
  [
    458737,
    'First Reformed',
    29455,
    'Winter Light',
    43376,
    'Diary of a Country Priest',
  ],
  [965150, 'Aftersun', 749004, 'Petite Maman', 916405, 'The Quiet Girl'],
  [
    582,
    'The Lives of Others',
    592,
    'The Conversation',
    49517,
    'Tinker Tailor Soldier Spy',
  ],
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
async function inspect(seedId, seed, targets) {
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

  const records = [];
  for (let index = 0; index < targets.length; index += 2) {
    const [targetId, pick] = targets.slice(index, index + 2);
    const rank = browse.findIndex(({ id }) => id === targetId) + 1;
    records.push({
      seed,
      pick,
      rank,
      inCarousel: rank > 0 && rank <= preview.length,
      carouselMs,
    });
  }
  return records;
}

async function report(title, films) {
  console.log(title);
  const records = [];
  for (const [id, seed, ...targets] of films)
    records.push(...(await inspect(id, seed, targets)));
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
  const total = records.length;
  console.log(
    `Top five ${topFive}/${total}, carousel ${carousel}/${total}, browse ${found}/${total}`
  );
  console.log(`Mean reciprocal rank ${(reciprocalRank / total).toFixed(3)}`);
}

await report('Ten film pairs from the post', pairs);
if (process.argv.includes('--extended'))
  await report('Additional film pairs', comparison);
if (process.argv.includes('--validation'))
  await report('Validation pairs', validation);
