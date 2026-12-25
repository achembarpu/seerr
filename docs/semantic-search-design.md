# Local smart discovery

Status: the private fork implements an opt-in first version of local smart search, TMDB ingestion, similarity, structured filters and personalized recommendations. Chat and other metadata sources remain future work. The packaged Linux runtime supports Vulkan; native macOS Metal and an optional Docker Desktop host helper are also available. The title and description indexes remain separate on disk, while their matches and ordinary TMDB results appear in one search grid. Both title search and discovery are intended for a broad range of languages, scripts, regions and catalogs. Earlier Tamil and Malayalam examples triggered the typo-search investigation; they are not a special scope or representative semantic-search benchmark.

## The data-rights decision

Generating embeddings is inference: the embedding model's weights do not change. It is not model training. However, [TMDB's API terms](https://www.themoviedb.org/documentation/api/terms-of-use) prohibit use of TMDB APIs or content **in connection with** an AI- or ML-based application, including training. That wording is broader than training and appears relevant even when the model and index run locally. Obtain written permission or a suitable license covering Seerr, embedding, retrieval, recommendations and any chat integration. It is also unclear whether an AI feature using only another source is permitted in the same TMDB-powered application. Local downloading is not a confirmed exemption. The owner has accepted this uncertainty for the private fork while seeking clarification from TMDB.

**Wikipedia text joined with Wikidata facts** is a candidate open synopsis source, not a proven best source for Seerr. The previous recommendation was premature: we verified a page and identifier, not representative synopsis coverage or recommendation quality. Wikipedia text is generally CC BY-SA, subject to page-specific exceptions; preserve page/revision URLs, attribution, license notices and modification information, and meet applicable share-alike obligations. Wikidata structured statements are generally CC0. Check the actual content and provider [reuse requirements](https://foundation.wikimedia.org/wiki/Legal:Wikimedia_Developer_App_Guidelines/en). Public availability and download-on-enable do not remove either source's license conditions or TMDB's separate API terms.

This is a workable data source, not a proven complete catalog. We verified that [Maaveeran (2023)](https://www.wikidata.org/wiki/Q118465261) links to English, Tamil and Malayalam Wikipedia pages and carries an IMDb and TMDB identifier. The English article contains a detailed plot, but one article does not establish coverage for lesser-known titles or TV, and many articles may offer only a short lead or no usable plot. Wikipedia plot sections may be absent, very long, contain spoilers, or vary by language. Never expose the full plot through explanations or chat without a spoiler opt-in.

[TVmaze](https://www.tvmaze.com/api) is another candidate for TV series: its public API includes descriptions under CC BY-SA with attribution and share-alike requirements. It is not a movie catalog, and its actual coverage needs measurement. Provider-specific rights still need checking in the context of a TMDB-powered application.

[IMDb's non-commercial datasets](https://data.imdb.com/non-commercial-datasets/) provide titles, genres and ratings, not synopses, and are limited to personal, non-commercial use. The existing IMDb title index is therefore not a substitute for licensed descriptive text. Consider ratings only within their provider's permitted terms. Third-party datasets that mix TMDB data with Wikipedia, such as [this research dataset](https://huggingface.co/datasets/NiklasAbraham/MoviePlotEmbeddingsDataset), do not eliminate the TMDB restriction merely because they are downloaded elsewhere.

## Alternative data sources and bootstrap research

The implementation currently scans TMDB Discover, with change-list refreshes. It also checks the shared available library against the synopsis index and fetches missing titles by TMDB ID in bounded, resumable batches. This sends those library title IDs to TMDB. Explicitly viewed titles fetched for smart similarity are stored in the same index for later use. A missing English and original-language synopsis can fall back to another available translation. Neither discovery nor this reconciliation can index a synopsis TMDB does not provide.

Each user may separately opt in to looking up missing titles from their retained Plex watch history. That option sends missing watched-title IDs to TMDB; it does not send account identifiers or viewing times. Existing history settings do not enable it automatically. Revocation cancels outstanding work and clears its in-memory retries. The index stores public title metadata, not the user or viewing activity that selected it. The history import retains the most recent 90 days. Automatic reconciliation follows the smart-search refresh setting; manual mode requires a manual refresh.

The following describes a possible Wikimedia-based alternative, not current behavior.

1. When an administrator enables smart discovery, start with the user's existing library, requests and watchlist. Resolve IMDb or TMDB identifiers to Wikidata items using exact Wikidata external-ID statements, then obtain Wikipedia sitelinks and extract the lead and plot/premise sections. Wikimedia's [statement search](https://www.mediawiki.org/wiki/Help:Extension:WikibaseCirrusSearch) supports exact external-ID lookup. Do not fuzzy-join an uncertain title to a different film; record ambiguous and missing matches.
2. Batch entity and article reads where supported; identify the client, cache misses and revisions, limit concurrency, honor rate limits and `Retry-After`, and add jitter. Download only allowed source assets. Do not send the user's search queries to Wikimedia. Index requested and local titles first, then backfill catalog candidates in the background.
3. A broad ready-to-download film/TV corpus remains a release dependency for catalog-wide discovery. [WikiPlots_EN](https://github.com/piperandrew/Wikiplots_EN) reports 116,419 visual-media plots from its July 2026 run, including films, TV, animation and games; it is an extraction pipeline, not a verified current downloadable film-only feed. Its full rebuild requires an approximately 26.5 GB English Wikipedia dump and substantial processing. Do not impose that download on every homelab or claim global coverage from a library-first bootstrap. A practical broad release needs a maintained, compressed, versioned and attributable Wikipedia/Wikidata-derived snapshot published separately from the binary, or a genuinely suitable existing feed. Selecting and hosting such a snapshot remains open work; do not silently create a centrally managed production service.
4. Refresh resolved entities and linked pages incrementally, use revision IDs/content hashes to avoid unchanged work, and re-embed only changed documents. Poll bounded batches with backoff; revalidate old misses and removed pages periodically. Resume checkpoints after interruption and retain the last usable index. Coverage, stale sources, progress, disk use and failures must be visible.

All extraction, normalization and vector generation run on the user's instance. If a project-published snapshot is used, its distribution and CC BY-SA obligations must be explicitly handled; “not bundled in the binary” does not mean “not distributed.”

## Embedding model and inference engines

The first implementation uses **[Bekko embedding v1 a8m](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m)**. It is MIT-licensed, multilingual, has 106M total parameters but only 7.7M active transformer parameters, and outputs 384-dimensional vectors. Its author's MMTEB multilingual retrieval results and benchmarks are promising, but its model card says submission through the official [MTEB leaderboard](https://huggingface.co/spaces/mteb/leaderboard) pipeline is pending; treat those scores as author-reported. Language-specific quality still needs testing. In the same 1,000 synthetic descriptions and eight discovery queries used previously, Bekko matched the automatically assigned genre and tone in 15 of 40 top-five positions, versus 22 for Gemma 4-bit and 10 for E5 small; these few synthetic labels do not predict production relevance. E5 small is faster than EmbeddingGemma but scored lower on our discovery smoke test; [EmbeddingGemma](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX) remains a useful higher-cost quality comparison, not the default based on the current evidence.

For native CPU inference, test the 118,639,520-byte [Q8 GGUF model](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m-GGUF) at revision `4acacdea60b9393ae247a6ebf5b5707938c9755b` (SHA-256 `0b0214214287e90ffb98ffb47e1071e5b193fb420d1d99b2ec8aab0ebb507fc0`) with a bundled [llama.cpp](https://github.com/ggml-org/llama.cpp) runtime. The runtime discovers available Metal or Vulkan devices, tries a test embedding, and falls back to CPU in automatic mode when GPU startup or inference fails. The Linux image includes Vulkan; native macOS builds support Metal. Docker Desktop on macOS can optionally use the separately started loopback Metal helper. The selected model is downloaded after opt-in. Hardware and driver combinations beyond the tested MacBook still need validation. The GGUF conversion metadata identifies a compatible tokenizer from the Gemma 2 repository and documents leading/repeated whitespace limitations. Verify that tokenizer's provenance and applicable terms for this conversion, and test tokenization across the supported languages before shipping; the model card's MIT label alone does not settle every bundled component.

WASM was investigated as a portability prototype, not selected for performance. Native CPU plus GPU backends is a better starting point. The model author reports [OpenVINO](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m) faster than ONNX on their CPUs; consider it as an optional backend after testing its packaging and output equivalence. Our OpenVINO Node prototype aborted with `Xbyak::Error` in this environment, so it is not validated. Neither OpenVINO nor a native binding should be assumed to work on the project's Alpine/musl image without an actual build and test. The current release pipeline targets Linux amd64 and arm64; define support for any other architecture only after testing it.

On this development Mac, the CPU-only `llama-embedding` executable processed 1,008 short synthetic descriptions and queries in 2.53 seconds including process startup, with 429 MiB maximum process RSS and two threads. Its English, Tamil and Malayalam vectors had cosine similarity 0.9996–0.9998 to the native ONNX export; top-ten neighbors were identical for seven of eight sample queries and differed by one result for the eighth. This is process memory, not total Seerr container memory; it includes model loading but excludes Seerr's Node process and existing index. The equivalent prototype using native ONNX and either JavaScript or Rust tokenizer reached roughly 770–840 MiB; using a native tokenizer alone did not solve the large vocabulary's memory cost. All these numbers are a single Mac experiment, not NAS guarantees.

Use bounded batches and context, memory-mapped model weights where supported, a long-lived inference worker, two CPU threads as an initial configurable budget, and query priority over indexing. Test lower memory limits, idle unloading, concurrent requests and input-length limits. Measure the packaged container's full resident and cgroup memory, not just model-file size. Verify backend changes against a canonical vector set; never mix incompatible model versions or vector spaces in one index.

## Quantization and ranking

Weight quantization and stored-vector quantization are independent. The Bekko GGUF author's [comparison](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m-GGUF) found Q4 only 1.9% smaller than Q8 and slower on a Pi 5 because of tensor fallbacks; avoid assuming that a lower bit count means lower memory or better speed. Q8 is the initial CPU candidate; compare accuracy and throughput on target machines.

Store normalized 384-dimensional vectors as signed int8 initially: 384 raw bytes per title, roughly 38.4 MB for 100,000 or 384 MB for one million, excluding SQLite, text, metadata and index overhead. Evaluate [sqlite-vec](https://alexgarcia.xyz/sqlite-vec/) with filtered exact vector search; add a separate approximate index only if target-size measurements justify it. Record scales/normalization consistently and validate quantized ranking against the full-float baseline.

Bekko supports 256, 128 and 64-dimensional Matryoshka truncation. In a tiny synthetic test of eight queries over 1,000 descriptions, 256-dimensional int8 vectors retained 6–10 of the full 384-dimensional top ten per query; 128-dimensional int8 retained 4–8, and 64-dimensional floats retained zero of ten for one Tamil query. Binary vectors alone performed worse. These are overlap measurements, not human relevance judgments; they make 64/128/binary unsuitable as an untested default. A binary shortlist followed by int8 reranking may be useful, but the sample is too small to justify shipping it. Pick the smallest representation that meets measured multilingual relevance and latency targets rather than maximally compressing by default.

## One discovery service, multiple experiences

Each record combines a licensed description, genre and subject tags, original language, country, year, runtime, cast/director where sourced, media type, availability and provenance. Omit unknown fields instead of inventing them. Keep external ratings and vote counts separately by source; use confidence-aware ranking and explicit minimum-rating/minimum-vote filters, never pretend scores from different providers are interchangeable. Apply library availability, watched/unwatched, year, language and other hard constraints before ranking, with per-user permission checks.

Discover uses explicit feedback, recent opted-in Plex playback, requests and library activity. It retrieves candidates from multilingual plot vectors, distinctive synopsis terms, whole metadata tags and a local graph of public catalog links. The graph checks reciprocal links and multiple independent paths. The public graph refresh covers popular titles overall and a wider range of original languages. Private watch history and feedback never select titles for that graph refresh; the separate synopsis reconciliation uses watch history only with the owner's additional opt-in.

The ranker balances confidence in a story match, audience consensus and coverage of distinct interests. More Like This uses the same candidate evidence and can refine the top candidates with the local reranker. Match descriptions show the relevant seed title and, when available, a specific shared theme or genre. This uses the existing vectors and keyword postings.

Conversational discovery is an optional second model and download, not a capability of embeddings. Use the same local inference engine where supported, with a small instruction model as a candidate; its CPU memory and quality are a separate budget. The model translates a request to a constrained search/filter operation, asks clarifying questions when needed, and explains only retrieved, permission-checked records. The application validates filters and title IDs; the model never writes SQL, invents titles, makes requests, changes settings or performs actions on its own. Treat descriptions as untrusted data, not instructions. Default to local processing, keep chat history user-controlled, and never send it to a remote provider without explicit opt-in. A small chat model's multilingual and tool-use quality must be tested rather than assumed.

## Release gates

- Resolve TMDB's terms for the whole feature and any blended feeds; document Wikipedia attribution, source licenses and actual coverage.
- Provide a usable snapshot/bootstrap strategy and test restart, deletion, refresh, failures, quotas and model upgrades. Measure coverage over a representative mix of languages, scripts, countries, recent and older releases, popular and obscure titles, movies and TV.
- Evaluate ordinary human-judged requests, negative filters, similarities, rating thresholds, queries across diverse languages and scripts, and short descriptions. Evaluate title typos separately across those languages and scripts. Compare keyword-only, Bekko, E5 and EmbeddingGemma; measure relevance and wrong-constraint rates, not just model leaderboard averages or quantized-vector overlap.
- Test real Docker builds and inference on Alpine amd64 and arm64, CPU budgets and accelerators where supported, including full-container peak memory and query latency while indexing. Docker was unavailable in this research environment; no container or NAS benchmark has been performed.
- Test conversation separately for unsupported claims, spoiler leakage, user isolation, prompt injection through descriptions, permission checks and safe handling of unknown metadata. Chat must remain optional.

## Recommendation ranking

Discover uses your feedback and opted-in Plex playback first. Recent Seerr requests and saved watchlist titles supply additional interests and can seed the whole list when there is no stronger activity. The fallback uses recent shared library titles, then the local catalog. The catalog samples movies and TV separately and includes candidates in the interface language. Dismissed titles and known seeds are skipped, and very close neighbors of recent dismissals are demoted. Private feedback, Plex playback and watchlist seeds are resolved locally.

The ranker treats relevance to a title and diversity across a list as separate decisions.

- Candidate retrieval combines synopsis embeddings, lexical plot matches, exact TMDB keywords, cached public recommendation links and, for eligible lookups, both TMDB related-title lists. Keyword rarity uses the same stemming tokenizer as the index, so a distinctive theme does not lose weight because its words were stored in a different form. The public graph discounts popular intermediate titles and reserves additional links to account for titles missing from the local index. When a seed itself is missing, direct reverse links can supply lower-confidence candidates locally, with weak links placed deeper in the list. Plot and keyword evidence can retrieve across movies and TV when the view allows it. Plot retrieval applies explicit language, format, date, genre and rating filters before its shortlist, so those filters can surface relevant titles from smaller catalog segments.
- Relevance compares each candidate with its seed and with the seed's neighborhood. It combines synopsis affinity, shared themes, genre and format fit, and bounded language and era preferences. TMDB list agreement contributes through weighted reciprocal ranks. Correlated evidence receives diminishing credit, including overlap between live and cached public recommendations. Ratings shrink toward the catalog prior when vote counts are low. Ratings and popularity carry limited weight, especially in More Like This. Exact compound tags can elevate a distinctive premise above a few shared synopsis words. Tags repeated across the candidate pool carry less weight, and adaptation labels contribute only weak context. Retrieval checks a wider set of keyword candidates and verifies complete themes. Background-enriched tags are included when scoring seed titles, and newly enriched tags refresh cached content matches. Strong synopsis overlap can corroborate a specific seed topic when the candidate has sparse metadata. More Like This discounts overlap between weak synopsis evidence and public links. Comedy-to-drama matches receive a small tone penalty when their semantic score is below the seed neighborhood and no specific theme supports the match.
- Personal ranking weights seeds by confidence and recency. Explicit feedback carries more weight than playback, requests, watchlist entries or shared library titles. When a title has both feedback and playback, the most recent activity sets its recency while the explicit feedback sets its confidence. Multiple independent strong matches can boost a title. Similar seeds share an interest group.
- Reranking penalizes the nearest already-chosen plot or alternate title family and gives diminishing credit to covered interests, genres, languages and formats. A shared prefix before a colon alone does not establish that two titles are the same family. Companion features such as specials and reunions can appear deeper in Discover. There are no quotas. Recommendations for a particular title give more weight to public co-interest signals. More Like This puts greater weight on story resemblance. An optional local GPU reranker can refine a close group after the first twelve title matches.

The staging follows the candidate-generation and ranking split from YouTube. Confidence weighting adapts the idea that implicit signals carry varying confidence. Provider fusion adapts reciprocal rank fusion for short, correlated lists. [Covington et al.](https://research.google/pubs/deep-neural-networks-for-youtube-recommendations/), [Hu et al.](https://yifanhu.net/PUB/cf.pdf), [Cormack et al.](https://cormack.uwaterloo.ca/cormack/cormacksigir09-rrf.pdf)

The diversity pass applies maximal marginal relevance and uses a soft preference-coverage reward inspired by calibrated recommendations. The specific weights are local heuristics. Tests check ranking behavior on controlled fixtures. Measuring relevance gains requires human judgments or a representative chronological holdout, alongside coverage, repetition and latency. [Carbonell and Goldstein](https://www.cs.cmu.edu/afs/cs/Web/People/jgc/publication/MMR_DiversityBased_Reranking_SIGIR_1998.pdf), [Steck](https://doi.org/10.1145/3240323.3240372)

## Browsing recommendations

Recommended and More Like This carousels share the first twelve results with their browse grids. The grids ask for one page at a time with a one-result lookahead, up to 90 results. Short-lived ranking plans continue each list in order. The movie and TV title APIs use the local hybrid ranking when an indexed seed produces a ranked list, with provider pagination as a fallback.

Movie More Like This reads a wider set of semantic tag matches and gives more credit to ratings when the candidate also has thematic evidence. It can run a second, bounded synopsis scan restricted to films with substantial audience evidence. The main scan still admits lesser-known films. Candidates from the second scan need a compatible story, and their rank bonus is smaller when they already appeared in the main shortlist or lack corroborating story evidence.

### More Like This benchmark

Set `SEERR_URL` and `SEERR_API_KEY` for the instance under test and run `node scripts/benchmark-more-like-this.mjs`. It checks the carousel against up to three browse pages and counts hits by exact TMDB identity. Her uses its 2013 release year and Solaris uses the 1972 film. [Source pairs](https://x.com/bubebarrywhyte3/status/2131836199346078013)

The December 25, 2026 comparison replayed both versions of the similarity service against the same candidate data from a read-only 1,281,463-title catalog. The baseline, `08de4aa9`, reproduced the live ranks for all ten pairs. A dash means the pick was absent from the returned list.

| Seed | Expected film | Baseline | Updated |
| --- | --- | ---: | ---: |
| Parasite | Shoplifters | — | — |
| Fight Club | La Haine | — | — |
| Lost in Translation | In the Mood for Love | — | 9 |
| Whiplash | The Novice | — | — |
| The Talented Mr. Ripley | Purple Noon | 7 | 2 |
| Her | Eternal Sunshine of the Spotless Mind | 14 | 6 |
| The Favourite | Barry Lyndon | 9 | 4 |
| The Banshees of Inisherin | A Serious Man | — | — |
| Uncut Gems | Good Time | 6 | 4 |
| Blade Runner 2049 | Solaris (1972) | — | — |

Carousel hits rose from 3 to 5, top-five hits rose from 0 to 3, and mean reciprocal rank rose from 0.049 to 0.128, with absent picks scoring zero. Ten additional films served as checks on familiar matches. The Pianist stayed first for Schindler's List, the two immediate sequels still led The Fellowship of the Ring, and My Neighbor Totoro moved from second to first for Spirited Away. These are spot checks. The ten exact pairs were used during tuning, so their metrics measure progress on this benchmark.

### Public audience affinity for films

Movie More Like This can read `smart-film-affinity.sqlite3` from the configuration directory. The offline builder uses movie pairs rated by the same people and compares that overlap against people who used MovieLens during the same periods. It uses higher-than-usual ratings as additional evidence, discounts unusually prolific raters, and shrinks pairs with few shared viewers toward zero. It writes up to 220 film neighbors per source title with aggregate scores. The sidecar contains film IDs and titles. Requests send no viewing history to MovieLens.

Seerr checks the movie's title and release year against the catalog and requires a compatible synopsis and viewing format before using the pair score. Audience affinity can bring a different kind of film into the candidate pool while the existing story and tag matches continue to compete. When a film has no entry in the sidecar, Seerr uses the existing catalog ranking. The MovieLens 32M snapshot contains ratings through October 2023, so newer films use that catalog ranking until there is newer pair data. [MovieLens 32M data and usage terms](https://grouplens.org/datasets/movielens/32m/) · [Harper and Konstan, 2015](https://doi.org/10.1145/2827872)

For permitted research use, download the official MovieLens 32M ZIP and run the builder below. It publishes the completed file with an atomic rename. Use the same configuration directory as the Smart Search index. Cached lists pick up the file when they expire.

```sh
OPENBLAS_NUM_THREADS=3 uv run --python 3.14 --with 'numpy==2.5.5' --with 'scipy==1.18.1' \
  scripts/build-movie-affinity.py /path/to/ml-32m.zip config/smart-film-affinity.sqlite3
```

The December 25 full sidecar contains 23,316 source films and 5,129,520 scored pairs. The file passed SQLite's integrity check. Both versions ran against the same captured catalog data. Add `--extended` and `--validation` to the benchmark command to reproduce the additional pair sets on an instance under test.

| Benchmark | Carousel before | Carousel with affinity | Full list before | Full list with affinity |
| --- | ---: | ---: | ---: | ---: |
| Original post, 10 picks | 5 | 6 | 5 | 9 |
| Comparison set, 32 picks | 6 | 16 | 15 | 25 |
| Final validation, 16 picks | 4 | 4 | 6 | 9 |

Shoplifters entered the carousel at #4. La Haine, Solaris and A Serious Man became discoverable in the full list at #16, #61 and #72. Good Time moved from #4 to #1 and Purple Noon moved from #2 to #4. The Novice was absent. The final validation pairs were selected after fixing the ranking parameters and were held out of tuning.

### TV More Like This and personalized Discover benchmark

The December 25, 2026 replay compared the normal recommendation service at `204c0e16` with the updated implementation. Both versions used the same public candidate data captured read-only from the 1,281,463-title catalog. TV used 22 seed series with two manually labelled matches each. Discover used ten synthetic profiles with two or three interests and two seeds per interest. The profiles mixed viewing and explicit positive feedback, with overlapping recency across interests. [Exact fixtures and ranks](benchmarks/tv-discover-2026-12-25.json)

| Benchmark | Picks | Top 5 before → after | Carousel before → after | Full list before → after |
| --- | ---: | ---: | ---: | ---: |
| TV development | 28 | 3 → 6 | 7 → 7 | 15 → 16 |
| TV validation | 16 | 2 → 3 | 3 → 3 | 6 → 7 |
| Discover development | 39 | 4 → 5 | 6 → 10 | 11 → 18 |
| Discover validation | 24 | 3 → 4 | 4 → 5 | 11 → 10 |

TV now uses overlap between public recommendation lists already in Seerr's cache. At least two shared recommendations or shared source lists corroborate an indirect link, with less credit for highly connected series. Seerr checks synopsis and format fit and gives this evidence a smaller weight than movie audience affinity. Cyberpunk: Edgerunners moved from #19 to #3 for Arcane. The Bureau moved from #9 to #4 for Slow Horses. Feel Good fell from #11 to #17 for Fleabag.

Personalized Discover now gives the first pick from an uncovered interest more weight and reduces the weight of repeatedly serving the same interest. It uses local audience affinity for at most five of the strongest personal seeds, whether the seed came from viewing or explicit positive feedback. Across the ten profiles, the largest interest in each shelf occupied an average of 7.7 of 12 slots before and 7.0 after. An interest had at least one labelled carousel match in 8 of 21 instances before and 10 after. Both versions excluded profile seeds and kept the carousel as the prefix of the paginated list.

The local store keeps a bounded set of exact title neighborhoods across restarts. It stores catalog result IDs and scores without user IDs. Each read checks the catalog revision and re-scores changed rows before returning a result. When the change history cannot prove the saved list remains correct, the store runs a full exact scan. Cached and incremental neighbor reads can run alongside an unrelated full scan.

Recommendation retrieval reuses a small pool of SQLite readers. Discover looks up its seeds in one query, and the keyword shortlist reads full cards only after verifying exact topics. Plot retrieval reads the existing ranked shortlist before looking up documents by row ID. When a per-title Related request needs the provider, it fetches the provider and local matches at the same time. Browse requests rank the current page plus one result to check whether another page exists.
