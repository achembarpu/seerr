<p align="center">
<img src="./public/logo_full.svg" alt="Seerr" style="margin: 20px 0;">
</p>
<p align="center">
<img src="https://github.com/seerr-team/seerr/actions/workflows/release.yml/badge.svg" alt="Seerr Release" />
<img src="https://github.com/seerr-team/seerr/actions/workflows/ci.yml/badge.svg" alt="Seerr CI">
<a href="https://scorecard.dev/viewer/?uri=github.com/seerr-team/seerr"><img src="https://img.shields.io/ossf-scorecard/github.com/seerr-team/seerr?label=openssf" alt="OpenSSF Scorecard"></a>
</p>
<p align="center">
<a href="https://discord.gg/seerr"><img src="https://img.shields.io/discord/783137440809746482" alt="Discord"></a>
<a href="https://hub.docker.com/r/seerr/seerr"><img src="https://img.shields.io/docker/pulls/seerr/seerr" alt="Docker pulls"></a>
<a href="https://translate.seerr.dev/engage/seerr/"><img src="https://translate.seerr.dev/widget/seerr/svg-badge.svg" alt="Translation status" /></a>
<a href="https://github.com/seerr-team/seerr/blob/develop/LICENSE"><img src="https://img.shields.io/github/license/seerr-team/seerr" alt="GitHub"></a>

**Seerr** is a free and open source software application for managing requests for your media library. It integrates with the media server of your choice: [Jellyfin](https://jellyfin.org), [Plex](https://plex.tv), and [Emby](https://emby.media/). In addition, it integrates with your existing services, such as **[Sonarr](https://sonarr.tv/)**, **[Radarr](https://radarr.video/)**.

## Current Features

- Full Jellyfin/Emby/Plex integration including authentication with user import & management.
- Support for **PostgreSQL** and **SQLite** databases.
- Supports Movies, Shows and Mixed Libraries.
- Ability to change email addresses for SMTP purposes.
- Easy integration with your existing services. Currently, Seerr supports Sonarr and Radarr. More to come!
- Jellyfin/Emby/Plex library scan, to keep track of the titles which are already available.
- Customizable request system, which allows users to request individual seasons or movies in a friendly, easy-to-use interface.
- Incredibly simple request management UI. Don't dig through the app to simply approve recent requests!
- Granular permission system.
- Support for various notification agents.
- Mobile-friendly design, for when you need to approve requests on the go!
- Support for watchlisting & blocklisting media.

With more features on the way! Check out our [issue tracker](/../../issues) to see the features which have already been requested.

## Getting Started

Check out our documentation for instructions on how to install and run Seerr:

https://docs.seerr.dev/getting-started/

## Local title search

Administrators can enable local typo-tolerant title search in Search Settings. Seerr downloads IMDb title and vote datasets and TMDB title exports, builds a local index in the configuration directory, and refreshes it on the selected schedule. Allow hundreds of megabytes for the index plus temporary space during imports. Search Settings shows each source’s status, lets you select daily, weekly or manual refresh, and schedules a retry after one hour if an automatic update fails. Normal TMDB search remains available while the index builds or if a refresh fails. Once an index has been built, its previous contents remain searchable while an update is published. Two-character searches are supported for short titles in non-Latin scripts; most other local title searches need at least three characters. The index uses IMDb primary and original titles and TMDB original titles, so an alternative title that occurs only in another alias or translation may still be missed. Each refresh checks IMDb using its ETag, but a changed daily dataset must be downloaded again; TMDB publishes a new ID export each day. Matching titles appear in the same results grid as regular search results, including people.

IMDb permits a personal movie database for individual personal, non-commercial use, subject to [IMDb's terms](https://help.imdb.com/article/imdb/general-information/can-i-use-imdb-data-in-my-software/G5JTRESSHJBBHTGX). Enable this feature only if your use complies. Information courtesy of IMDb (https://www.imdb.com). Used with permission. Disabling it cancels active downloads and hides suggestions but retains the rebuildable index on disk. A database publication already in progress may finish.

Short non-Latin queries use a small SQLite index of adjacent character pairs. Seerr builds it from existing titles in the background and continues serving searches during the build.

## Preview

<img src="./public/preview.jpg" alt="Seerr application preview" />

## Migrating from Overseerr/Jellyseerr to Seerr

Read our [release announcement](https://docs.seerr.dev/blog/seerr-release) to learn what Seerr means for Jellyseerr and Overseerr users.

Please follow our [migration guide](https://docs.seerr.dev/migration-guide) for detailed instructions on migrating from Overseerr or Jellyseerr.

## Support

- Check out the [Seerr Documentation](https://docs.seerr.dev) before asking for help. Your question might already be in the docs!
- You can get support on [Discord](https://discord.gg/seerr).
- You can ask questions in the Help category of our [GitHub Discussions](/../../discussions).
- Bug reports and feature requests can be submitted via [GitHub Issues](/../../issues).

## API Documentation

You can access the API documentation from your local Seerr install at http://localhost:5055/api-docs

## Community

You can ask questions, share ideas, and more in [GitHub Discussions](/../../discussions).

If you would like to chat with other members of our growing community, [join the Seerr Discord server](https://discord.gg/seerr)!

Our [Code of Conduct](./CODE_OF_CONDUCT.md) applies to all Seerr community channels.

## Contributing

You can help improve Seerr too! Check out our [Contribution Guide](./CONTRIBUTING.md) to get started.

## Contributors ✨

[![Contributors](https://opencollective.com/seerr/contributors.svg?width=890)](https://opencollective.com/seerr/#backers)

[![Become a Backer](https://opencollective.com/seerr/backers.svg)](https://opencollective.com/seerr/#backers)
[![Become a Sponsor](https://opencollective.com/seerr/sponsors.svg)](https://opencollective.com/seerr/#sponsors)

## Local smart search

Administrators can enable local smart search in Search Settings. Seerr downloads the pinned 310 MB text-only EmbeddingGemma 2 model, verifies its SHA-256 hash, and stores 256-dimensional vectors for TMDB titles and descriptions. The model uses a versioned description index. Upgrades from Bekko build the new index alongside the previous file. Use **Refresh now** to start indexing when scheduled refreshes are disabled. The initial scan can take substantial CPU, network traffic, and disk space. Search becomes available as titles are indexed. Titles need a release or first-air date and a usable description. English descriptions are preferred when available. [EmbeddingGemma 2 and its Apache 2.0 license](https://huggingface.co/google/embeddinggemma-2)

Smart Search, More Like This, and Recommended share the same encoder and catalog tag index. Synopsis vectors, text matches, and actual title tags supply independent evidence. Each distinct tag has a reusable vector. Scoring considers the strongest individual tag on a candidate, so a good mood or plot match can count alongside unrelated tags on the same title. When search identifies a requested genre, tags that mostly repeat that genre receive less weight. Strong independent tags can contribute more to the ranking. Title and profile recommendations also compare the source title's tags, genre, and synopsis. The tag index reuses recent similarity calculations across searches and related lists until a new snapshot replaces them. SQLite stores the processed tag index with the search catalog and keeps the title count in the same transaction as inserts and deletes. Seerr loads the last complete tag snapshot when it opens the catalog and replaces it atomically after a background refresh. A catalog change during the build leaves the previous snapshot available until a replacement is ready. Seerr builds a title’s tag average when that title is used as a recommendation seed.

On the Apple Silicon app with macOS 14 or later, d1-2B uses MLX to read viewing format, genre, original language and release years in one pass over the query. A strongly supported short-film format can apply even when the duration appears elsewhere in the request. When the leading results are close, the same model can reorder up to 18 catalog candidates using one compact line per title with a short synopsis excerpt, genres, format, and actual tags. It gives interpretation time to confirm filters, places the strongest query-matched tags first, then shortens the reranking evidence and, if needed, compares fewer titles as the deadline approaches. Smart Search retrieves up to 1,024 synopsis candidates and 96 additional tag neighbors before scoring them together. Smart Search uses catalog text, tags and synopsis vectors even when a query matches a title. A whole-title match gets a stronger ranking boost when few full-text results compete for the same query. Seerr applies inferred filters, including genre, before scanning synopsis vectors when the decision and the wording support them. Explicit filters take precedence. When a verified genre phrase already filters the catalog, the keyword lookup can leave that phrase out if the query still has topical words. The full topic still guides synopsis, tag-vector and title matching. Seerr skips original-language questions when the request contains no language name the filter can resolve. It asks about release dates only when the query contains a possible year or decade. When every reranking candidate has the same format, the prompt states it once. The text-only worker releases the unused vision modules, caps the MLX cache at 64 MiB, and sizes inference to each request, with a limit of 8,192 packed tokens. The macOS bundle precomputes the Transformers import maps and loads the pinned tokenizer directly from its verified files. Identical in-flight decisions share the same work. One other request can wait for the worker within its own deadline. When MLX is unavailable or reranking takes too long, search uses the catalog ranking. Seerr downloads the pinned d1 weights on first use and verifies the files. Both engines reuse a successful SHA-256 check across restarts when the file identity and pinned digest still match a record in Seerr’s private data directory. Changed files and unavailable or invalid records trigger a fresh SHA-256 check. [d1-2B model and LFM Open License v1.0](https://huggingface.co/LiquidAI/d1-2B-MLX-4bit/tree/afeb4a3141bf4040cbc312d0ccc14eac719024c5)

The catalog score combines similarity, text and tag evidence with eligibility filters and bounded audience and rating signals. For related and personalized lists it also uses genre and format compatibility, verified story details, catalog links and provider ranks when available, and confidence in source titles. Recommended balances related interests, reduces near-duplicates and applies the viewer's feedback. Both lists use these scores directly. They calibrate vector similarities against catalog samples so the encoder’s score scale does not overwhelm other evidence. Recommended gives the existing, vote-weighted ratings a stronger contribution among compatible titles.

The header search shows ordinary TMDB and local typo results. Open **Discover → Smart Search** to search the local catalog in natural language. Both fields run after a 300 ms typing pause, and Enter runs the search immediately. Opening the page loads the models in the background when indexed titles are available. When a search arrives during warmup, the page shows that it is warming up. Seerr starts the submitted query as the models become ready and reuses that work when the page retries the same search and filters. The first search gives the tag shortlist a head start and runs the full synopsis scan when there is time before reranking. It keeps evidence from retrieval sources that finish within the budget. With little time left, d1 shortens each title’s evidence to keep more candidates in the comparison. Large catalogs also read ahead their vector pages, and foreground discovery can interrupt that read. The decision worker and encoder unload after five and fifteen minutes of inactivity, respectively. Smart Search filters cover type, genre, original language, year, TMDB rating and vote count. Inferred values appear in the existing editable filters. Changing a value overrides it, and clearing a value turns off inference for that field for the current search.

Explicit short-film requests use runtime, actual short-film tags, or clear format evidence in the synopsis. A known runtime of over 40 minutes excludes a film from the short-film results. When the description index is ready, the grid combines these results with strong title matches. Films without enough format evidence can be missed. Catalog metadata can also be incomplete for mood and plot, so search results cannot confirm that a film omits a specific subject or scene.

The Apple Silicon app batches indexing on Metal and uses a bundled SQLite extension for exact vector search over the existing index. Other builds use the portable implementation. A short-lived, bounded cache reuses exact vector results and invalidates them when the index changes. Title matches and suggestions start after the same typing pause. Editing the query cancels superseded typo lookups, while viewers searching for the same title can share an active lookup.

Smart Search indexes catalog tags separately and fills them for popular titles during background refresh. Keyword-only updates reuse the existing embeddings. Recent TMDB changes are processed alongside the historical scan. Incremental catch-up combines up to three settled days so TMDB can return each changed title once per window. Seerr checkpoints those ranges, splits them when they exceed TMDB’s page limit, and restarts an interrupted current day from its first page. When local evidence is weak, the optional TMDB keyword fallback can supplement the shortlist. A recent TMDB keyword export helps it skip terms that the fallback cannot match. Turn off **Allow TMDB keyword fallback** in Search Settings to keep semantic search queries local.

The SQLite full-text index reads titles and synopses from the catalog document and stores only the text postings and ranking metadata. Document inserts, edits, and deletes update the postings in the same transaction. Synopsis and keyword lookups use a covering metadata index to apply filters before loading title records. Keyword search loads the full records only for the candidates that survive keyword scoring. Seerr builds the metadata index in the background on upgrade, using the existing catalog without recalculating embeddings. When a search specifies an original language and a narrow release window, SQLite checks which titles pass the filters before ranking full-text matches. On upgrade, searches can use the existing full-text index until SQLite commits the replacement. On builds with the native SQLite extension, dense searches use a covering index over the existing vectors and filter fields. It keeps one stored synopsis vector per title. Large native macOS catalogs are compacted once so SQLite can read nearby pages during a cold scan. Seerr records completed compaction in the catalog and reuses the saved embeddings. The SQLite scan reuses each partition’s vote-adjusted rank when merging results. Recommended and **More like this** can start looking up seeds and vectors while the saved tags load, then use those tags in the ranking. Both features cache exact neighbors per seed and update them from a bounded journal of changed titles. A new seed starts with a full lookup. Existing seeds reuse their neighbors, and fall back to a full lookup if the journal or retained candidates are too short to recover the exact order. Request, watchlist and availability status are loaded for the current user when results are served.

Movie and series pages show one **More like this** row using local and TMDB candidates, with a link to the full set. Discover includes a movable **Recommended** row after Trending by default. It uses recent requests or the shared available library. Both rows show placeholders while loading. The info icon on a poster shows the supporting evidence available for that result, such as a source title, shared genres, or words in the overview. Smart Search, Recommended and More Like This adjust ranking using audience ratings and their vote counts. Reliable low ratings can move a discovery result down, with a smaller effect in Smart Search. Exact title evidence keeps its weight. More Like This favors a matching viewing format. A shelf may be shorter when there are few convincing matches. Lesser-known titles can still appear when the fit is strong. IMDb and Rotten Tomatoes scores are available on title pages where supported. Recommendations and **More like this** compare catalog titles directly using the shared synopsis and tag vectors, textual evidence, and metadata. Their ranking gives more weight to genres a candidate shares with the seed and reduces the extra weight from a tag-vector match without direct tag evidence. More Like This also uses vote-weighted TMDB ratings to help select closely related candidates in the same vector scan.

The three smart discovery endpoints reserve part of a two-second server response budget for preparing cards. Search can use local text matches while its models warm and can return the catalog ranking if a model takes too long. Recommended can rank the evidence already collected when an optional retrieval source runs past its deadline. Late reads can still fill their per-title caches for the next request. If a request cannot finish within the budget, the endpoint responds with a retryable error.

Search Settings shows source status, downloads, model/device state and index checkpoints. Each index has independent daily, weekly or manual refresh. **Refresh now** checks for changes or resumes an interrupted scan. **Rescan catalog** walks the description catalog again and reuses embeddings when their input text matches. The current index remains searchable during the scan. Automatic failures retry after one hour. Rating and artwork updates reuse the existing vectors and text postings, and no-op refreshes retain cached matches. Disabling a feature stops its background work while retaining downloaded models and indexes. The inference processes unload after inactivity.

The device selector in Search Settings chooses automatic, CPU, or a detected GPU. Automatic tries the first detected GPU and falls back to CPU if startup or a test embedding fails. A specifically selected device reports an error if unavailable. The status shows the active device and any fallback. Changing the selection restarts indexing from its checkpoint. The Docker runtime includes Vulkan support for GPUs accessible to the Linux container. On Linux, expose a compatible render device (for example `--device /dev/dri`) and grant the `node` user access to its render group. NVIDIA also requires its container toolkit, Vulkan driver and graphics capability. GPU models, drivers, container permissions and host VM support vary; CPU fallback remains available. The Vulkan container has not been validated on every GPU or driver.

### Local IMDb and Rotten Tomatoes ratings

On a personal, non-commercial Seerr instance, you can import an optional local ratings snapshot. Run the command from a built checkout, using the same configuration directory as the Seerr instance. The command can be run again to refresh the snapshot.

```sh
CONFIG_DIRECTORY=/path/to/seerr/config node dist/scripts/refreshSmartRatings.js
```

The import downloads IMDb audience ratings, exact IMDb and TMDB ID links from Wikidata, and dated Tomatometer statements from Wikidata. It matches movie and series IDs separately and rejects ambiguous links. Tomatometer coverage is much broader for movies than for series, and some snapshots are historical. The command atomically replaces `smart-ratings.sqlite3`. Search, Recommended and More Like This read that file in local batches and treat absent ratings as neutral. IMDb and TMDB supply audience evidence. Tomatometer adds a smaller critic signal. [IMDb dataset and terms](https://developer.imdb.com/non-commercial-datasets/) [Wikidata data access and license](https://www.wikidata.org/wiki/Wikidata:Data_access)

For an offline import, pass `--from-directory path` with `title.ratings.tsv.gz`, `wd-movie-ids.tsv`, `wd-tv-ids.tsv` and `wd-rt-scores.tsv` exported with the queries in the importer.

### macOS app

The private Apple Silicon build is a self-contained macOS app for macOS 13.5 or later. Unzip `Seerr-macOS-arm64.zip` and run **Install Seerr.command** to verify and install the app in `~/Applications` (or replace the existing private Seerr app there). Quit Seerr before replacing an existing copy. If macOS blocks the installer itself, open Terminal, type `bash `, drag the installer into the window and press Return. The installer verifies the bundle's signature and clears quarantine only on the installed Seerr app. Ad-hoc signing detects corruption but does not establish the publisher, so only install a build you trust.

The Seerr menu-bar item shows whether the server is running and provides **Open Seerr**, **Show Data Folder**, and **Quit Seerr**. The app opens Seerr in your browser; it is a local server rather than a separate browser shell. It includes Node, the Metal embedding runtime, and the MLX decision runtime. Model weights download on demand after Smart Search is enabled. Metal is selected automatically when available. Replacing the app preserves the configuration, indexes, and downloaded models in `~/Library/Application Support/Seerr`; background refreshes can continue after an upgrade.

The app listens on `127.0.0.1:5055` by default. To allow access from other devices, choose **Allow Network Access** in its menu and then quit and reopen it; Seerr will listen on all interfaces and clients must sign in. Configuration, the database, cache and models are kept in `~/Library/Application Support/Seerr`, separate from the app, so replacing the app preserves your data. Quit the app before replacing it. If port 5055 is occupied, stop the other service first.

For a headless Mac mini, use the installed bundle's `Contents/MacOS/SeerrServer` executable as the launchd program. Keep the service account and set `CONFIG_DIRECTORY` to its existing writable Seerr data directory. The executable uses the packaged Node, Metal and SQLite runtimes and defaults to `127.0.0.1:5055`. The service can override `HOST` and `PORT` through its environment.

The fork's **Smart Search macOS build** workflow builds pushes to `nas-custom` and can also be run manually from that branch. Select a successful run by its commit SHA and download the `seerr-macos-arm64` artifact. Verify `Seerr-macOS-arm64.zip.sha256` before extracting it, and check that `BUILD_COMMIT` matches the reviewed commit and the copy inside the signed app at `Contents/Resources/BUILD_COMMIT`.

The private archive is ad-hoc signed, not Developer ID signed or notarized. The included local installer clears quarantine on this app rather than disabling Gatekeeper. This build does not install a login item or start automatically after a reboot. To build it from this checkout on an Apple Silicon Mac with Node, pnpm, Git, CMake and Xcode command-line tools, run `scripts/build-macos-app.sh`; the app and ZIP are placed in `build/macos`. Run `scripts/build-macos-app.sh --install` to build and install it locally in one step; pass an absolute `.app` path after `--install` to select a different destination. Model weights and TMDB/IMDb data are never embedded in the app.

### macOS from source or Docker Desktop with Metal

Seerr can run directly as a macOS Node application; it is still accessed in a browser. To compile the pinned Metal runtime, install Git, CMake and Xcode command-line tools, then run:

```sh
./scripts/smart-search-metal.sh --install
pnpm install
pnpm build
SEERR_LLAMA_SERVER="$HOME/Library/Caches/Seerr/smart-search/llama-32bdc3a89e6528d3e419024c833c5dabf32c7541/bin/llama-server" pnpm start
```

Enable smart search and leave the device on Automatic or select the detected Metal GPU. The runtime is built for the host; the model is downloaded separately when the feature is enabled. See [development setup](CONTRIBUTING.md#development) for Node and pnpm requirements. This runs the native server directly from the source checkout. It uses Metal GPU inference.

Linux containers use the host inference service to run the same Metal embedding and MLX decision models as the macOS app. Build the private helper with `bash scripts/package-macos-inference.sh /path/to/Seerr.app /absolute/path/to/inference.tar.gz`. It packages the native runtimes and model server from the reviewed checkout. Set `CONFIG_DIRECTORY` to the helper's private model directory, `SEERR_LLAMA_SERVER` to the packaged `runtime/llama-server`, and `SEERR_EMBEDDING_API_KEY_FILE` to a private file containing a random key of at least 32 characters. Start `runtime/node app/dist/smartSearchInference.js`. The helper binds Mac loopback on port 46029 by default. Keep access limited to the Seerr container and pass it the same key as a file, with `SEERR_EMBEDDING_URL` pointing to the private host connection. Automatic device selection uses the configured host helper. Seerr verifies the expected models and reports the active inference devices.

For a compatible OpenAI-style host, set `SEERR_EMBEDDING_MODEL` to the alias it advertises for the EmbeddingGemma 2 checkpoint. Validate retrieval against the existing index before using a different conversion or quantization.

For embedding-only use with Docker Desktop, build the runtime and run the smaller helper in a terminal:

```sh
export SEERR_EMBEDDING_API_KEY="$(openssl rand -hex 32)"
./scripts/smart-search-metal.sh
```

The helper downloads and verifies the same pinned model and listens on host loopback at port 38767; keep it running. Pass `SEERR_EMBEDDING_URL=http://host.docker.internal:38767` and the **same** `SEERR_EMBEDDING_API_KEY` into the Seerr container, restart the container, then select **Host inference service** in General Settings. Keep the generated key private and persist it securely if the services restart separately. Seerr verifies the expected model alias and performs a test embedding before use. The helper and container have separate process lifecycles. The helper uses HTTP over Docker Desktop's local host connection; do not expose the port or key to untrusted networks. `SEERR_METAL_RUNTIME_DIR`, `SEERR_METAL_PORT`, and `SEERR_METAL_BIND` override the helper's defaults if needed.

Model weights and movie metadata are downloaded only after the feature or host helper is enabled. TMDB's applicable terms and access permissions remain the user's responsibility.
