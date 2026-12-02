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

Administrators can enable local smart search in Search Settings. Seerr downloads a pinned 119 MB multilingual embedding model, verifies its SHA-256 hash, then builds a local index of TMDB movie and series descriptions. It prioritizes popular titles across years and resumes the existing chronological scan from its saved checkpoint. The initial scan can take a long time and require substantial CPU, network traffic and disk space; search is available as titles are indexed. Titles without a release/first-air date or usable description are not included. English descriptions are preferred, with original-language descriptions used when English is unavailable.

Smart search combines local keyword and description matches with eligible TMDB candidates. An optional reranker downloads a separate pinned and verified 396 MB multilingual model to improve the order. Its candidate budget balances relevance with latency. If inference or a source is unavailable, search falls back to the results it can obtain. The local keyword index is built incrementally from existing documents without regenerating their embeddings. **Matches** shows ordinary TMDB and local typo results. Turn on **Smart search** to add description matches to the same grid. Strong title matches stay at the top, and rank fusion combines the remaining results into a single list of up to 25 titles. With Smart search off, Matches shows up to 20 results initially and can be expanded. Search filters cover type, genre, original language, year, TMDB rating and vote count. The Apple Silicon app uses a bundled SQLite extension for exact vector ranking over the existing index. Other builds use the portable implementation.

For recognized descriptive queries, Smart search can infer movie or series type, Animation, or Documentary. These inferred filters apply to title and description results, appear as removable chips, and give way to filters selected by the user. The built-in patterns cover common English forms and some Japanese animation queries.

Administrators can enable **Expand descriptive searches with local models** in Search Settings. The first eligible search downloads about 2.85 GB of pinned weights for [Qwen3 4B Instruct](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507) and [Liquid D1 Omni 600M](https://huggingface.co/LiquidAI/d1-omni-600M-GGUF). Both run in Seerr's local inference runtime.

1. Seerr starts the original search using the query, current filters, and available text, description and keyword matches. Exact title lookups, recognized exclusions and searches with strong evidence for the original plot can skip expansion.
2. Qwen suggests up to three alternate ways to describe the premise or mood and up to six possible catalog tags. Seerr embeds the phrases and searches the existing synopsis vectors in one pass. It also checks the proposed tags against actual indexed keyword labels. Both searches apply the same filters as the original query.
3. Seerr reserves places for the original matches and each expansion, then deduplicates by catalog identity and keeps the retrieval evidence. D1 ranks the merged shortlist against the original query using each title's synopsis, genres and matching catalog tags. Related tags and vote counts give bounded ranking adjustments. Standard smart search provides a fallback while models load or if expansion times out.

Descriptive smart searches give known shorts a small ranking penalty. Seerr can identify a short from a runtime of up to 40 minutes, a catalog tag or an explicit mention in the synopsis. Smart searches that ask for shorts and ordinary title matches keep their usual ranking. The changes use the existing index. Catalog metadata can be incomplete, so search results cannot confirm that a film omits a specific subject or scene.

Before model inference, longer plot searches narrow the shortlist while reserving places for strong vector, text, keyword and audience-backed candidates. Brief queries use the full configured budget. The Apple Silicon app batches both indexing and reranking on Metal and reuses the reranker's shared prompt tokens. Title matches and suggestions start after the same typing pause. Editing the query cancels superseded typo lookups, while viewers searching for the same title can share an active lookup. Short-lived, bounded in-memory caches reuse exact vector-search results and reranker scores when possible. Vector-search entries are invalidated by index changes, and reranker scores are reused only for the same query and description.

Smart Search indexes plot keywords separately and starts filling them for popular titles during background refresh. Keyword-only updates reuse the existing embeddings. Recent TMDB changes are processed alongside the historical scan. Incremental catch-up combines up to three settled days so TMDB can return each changed title once per window. Seerr checkpoints those ranges, splits them when they exceed TMDB's page limit, and restarts an interrupted current day from its first page. Smart Search starts with the local indexes and uses TMDB as a fallback when they return weak evidence. A recent TMDB keyword export helps it skip terms that the fallback cannot match. Turn off **Allow TMDB keyword fallback** in Search Settings to keep semantic search queries local.

On builds with the native SQLite extension, dense searches use a covering index over the existing vectors and filter fields. This adds roughly 450 bytes per title. Discover and **More like this** cache exact neighbors per seed and update them from a bounded journal of changed titles. A new seed starts with a full lookup. Existing seeds reuse their neighbors, and fall back to a full lookup if the journal or retained candidates are too short to recover the exact order. Request, watchlist and availability status are loaded for the current user when results are served.

Movie and series pages show one **More like this** row using local and TMDB candidates, with a link to the full set. Discover includes a movable **Recommended** row after Trending by default. It uses recent requests or the shared available library. Both rows show placeholders while loading. The info icon on a poster shows the supporting evidence available for that result, such as a source title, shared genres, or words in the overview. Ratings provide a small relevance adjustment that accounts for vote count.

Search Settings shows source status, downloads, model/device state and index checkpoints. Each index has independent daily, weekly or manual refresh. **Refresh now** checks for changes or resumes an interrupted scan. **Rescan catalog** walks the description catalog again and reuses embeddings when their input text matches. The current index remains searchable during the scan. Automatic failures retry after one hour. Rating and artwork updates reuse the existing vectors and text postings, and no-op refreshes retain cached matches. Disabling a feature stops its background work while retaining downloaded models and indexes. The inference processes unload after inactivity.

The device selector in Search Settings chooses automatic, CPU, or a detected GPU. Automatic tries the first detected GPU and falls back to CPU if startup or a test embedding fails. A specifically selected device reports an error if unavailable. The status shows the active device and any fallback. Changing the selection restarts indexing from its checkpoint. The Docker runtime includes Vulkan support for GPUs accessible to the Linux container. On Linux, expose a compatible render device (for example `--device /dev/dri`) and grant the `node` user access to its render group. NVIDIA also requires its container toolkit, Vulkan driver and graphics capability. GPU models, drivers, container permissions and host VM support vary; CPU fallback remains available. The Vulkan container has not been validated on every GPU or driver.

### macOS app

The private Apple Silicon build is a self-contained macOS app for macOS 13.5 or later. Unzip `Seerr-macOS-arm64.zip` and run **Install Seerr.command** to verify and install the app in `~/Applications` (or replace the existing private Seerr app there). Quit Seerr before replacing an existing copy. If macOS blocks the installer itself, open Terminal, type `bash `, drag the installer into the window and press Return. The installer verifies the bundle's signature and clears quarantine only on the installed Seerr app. Ad-hoc signing detects corruption but does not establish the publisher, so only install a build you trust.

The Seerr menu-bar item shows whether the server is running and provides **Open Seerr**, **Show Data Folder**, and **Quit Seerr**. The app opens Seerr in your browser; it is a local server rather than a separate browser shell. It includes Node and the Metal inference runtime, but downloads the embedding model only after smart search is enabled. Metal is selected automatically when available. Replacing the app preserves the configuration, indexes, and downloaded model in `~/Library/Application Support/Seerr`; background refreshes can continue after an upgrade.

The app listens on `127.0.0.1:5055` by default. To allow access from other devices, choose **Allow Network Access** in its menu and then quit and reopen it; Seerr will listen on all interfaces and clients must sign in. Configuration, the database, cache and models are kept in `~/Library/Application Support/Seerr`, separate from the app, so replacing the app preserves your data. Quit the app before replacing it. If port 5055 is occupied, stop the other service first.

For a headless Mac mini, use the installed bundle's `Contents/MacOS/SeerrServer` executable as the launchd program. Keep the service account and set `CONFIG_DIRECTORY` to its existing writable Seerr data directory. The executable uses the packaged Node, Metal and SQLite runtimes and defaults to `127.0.0.1:5055`. The service can override `HOST` and `PORT` through its environment.

The fork's **Smart Search macOS build** workflow builds pushes to `nas-custom` and can also be run manually from that branch. Select a successful run by its commit SHA and download the `seerr-macos-arm64` artifact. Verify `Seerr-macOS-arm64.zip.sha256` before extracting it, and check that `BUILD_COMMIT` matches the reviewed commit and the copy inside the signed app at `Contents/Resources/BUILD_COMMIT`.

The private archive is ad-hoc signed, not Developer ID signed or notarized. The included local installer clears quarantine on this app rather than disabling Gatekeeper. This build does not install a login item or start automatically after a reboot. To build it from this checkout on an Apple Silicon Mac with Node, pnpm, Git, CMake and Xcode command-line tools, run `scripts/build-macos-app.sh`; the app and ZIP are placed in `build/macos`. Run `scripts/build-macos-app.sh --install` to build and install it locally in one step; pass an absolute `.app` path after `--install` to select a different destination. The model and TMDB/IMDb data are never embedded in the app.

### macOS from source or Docker Desktop with Metal

Seerr can run directly as a macOS Node application; it is still accessed in a browser. To compile the pinned Metal runtime, install Git, CMake and Xcode command-line tools, then run:

```sh
./scripts/smart-search-metal.sh --install
pnpm install
pnpm build
SEERR_LLAMA_SERVER="$HOME/Library/Caches/Seerr/smart-search/llama-32bdc3a89e6528d3e419024c833c5dabf32c7541/bin/llama-server" pnpm start
```

Enable smart search and leave the device on Automatic or select the detected Metal GPU. The runtime is built for the host; the model is downloaded separately when the feature is enabled. See [development setup](CONTRIBUTING.md#development) for Node and pnpm requirements. This runs the native server directly from the source checkout. It uses Metal GPU inference; Apple Neural Engine inference is not supported.

Docker Desktop runs Linux containers and does not provide the macOS Metal API to the packaged Linux runtime. To use the Mac GPU while keeping Seerr in Docker, first build the runtime and run the optional host helper in a terminal:

```sh
export SEERR_EMBEDDING_API_KEY="$(openssl rand -hex 32)"
./scripts/smart-search-metal.sh
```

The helper downloads and verifies the same pinned model and listens on host loopback at port 38767; keep it running. Pass `SEERR_EMBEDDING_URL=http://host.docker.internal:38767` and the **same** `SEERR_EMBEDDING_API_KEY` into the Seerr container, restart the container, then select **Host inference service** in General Settings. Keep the generated key private and persist it securely if the services restart separately. Seerr verifies the expected model alias and performs a test embedding before use. The helper and container have separate process lifecycles: stopping Seerr does not stop the host helper or unload its model. The helper uses HTTP over Docker Desktop's local host connection; do not expose the port or key to untrusted networks. `SEERR_METAL_RUNTIME_DIR`, `SEERR_METAL_PORT`, and `SEERR_METAL_BIND` override the helper's defaults if needed.

Model weights and movie metadata are downloaded only after the feature or host helper is enabled. TMDB's applicable terms and access permissions remain the user's responsibility.
