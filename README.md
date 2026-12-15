<!--
SPDX-FileCopyrightText: 2026 Thomas Steiner
SPDX-License-Identifier: Apache-2.0
-->

# Unity Spark games with Cross-Origin Storage

Two small [Unity Spark](https://unity.com/) web games, Pac-Maze 3D and
Site-scroller, that load their engine and assets through the
[Cross-Origin Storage (COS) API](https://github.com/WICG/cross-origin-storage).

- Play: https://tomayac.github.io/unity-spark-cos/
- Mirror: https://web-ai-community.github.io/unity-spark-cos/

## Shared player

Spark games run on a generic "Unity Studio" player (Unity 6000.7.0b8 for
these builds). Each game brings its own `game.json`, asset manifest, and
assets, so the engine files are byte-identical across every Spark game on the
same player version:

| Resource                    | Wire (Brotli) | Decoded |
| --------------------------- | ------------: | ------: |
| `unity-studio.wasm`         |        8.9 MB | 33.5 MB |
| `unity-studio.data`         |        7.0 MB | 16.7 MB |
| `unity-studio.framework.js` |         82 KB |  414 KB |
| `unity-studio.loader.js`    |         28 KB |   28 KB |
| `gpu-monitor.js`            |         26 KB |   26 KB |

That's about 16 MB on the wire for every Spark game. Even `index.html` is the
same file for both games. The two games also share seven assets from Spark's
asset library. On one origin, the player's own IndexedDB asset store already
dedupes those by hash. Across origins, COS can share them.

## COS integration

[`src/cos-spark.js`](src/cos-spark.js) resolves each player file and asset to
a `blob:` URL of its content, looked up in COS by its SHA-256 hash. On a miss,
it downloads the file with an integrity check and stores it with
`origins: '*'`. The player's `index.html` gets a few small patches so it asks
`cosSpark.url()` for the loader, the framework, the WebAssembly module, the
data file, and `gpu-monitor.js`. The game assets go through `fetch()`, which
`cos-spark.js` wraps.

The runtime follows the privacy mitigations of the
[COS extension](https://goo.gle/cos-extension), which match the ones Chrome
plans to ship. A top-level site gets 16 lookups a week that could reveal what
another site stored, so the runtime looks up only the player files, the files
its origin stored before, and the first eight assets the player asks for.
Every other file comes from the network and goes into COS.

Files stored with `origins: '*'` are only visible to other sites once their
hashes are on the
[Public Hash List](https://github.com/WICG/cross-origin-storage/tree/main/public-hash-list).
The Unity Studio player isn't listed yet, so sharing between
`tomayac.github.io` and `web-ai-community.github.io` needs the "Public Hash
List" setting switched off in the extension's options. Sharing between the two
games on the same origin works with the default settings.

## Repository layout

- `original/`: the files as Unity Spark serves them. `player/` holds the
  shared Unity Studio player, and each game's folder holds its `game.json.br`,
  `manifest.json`, and `assets/`.
- `src/`: the COS runtime and the landing page.
- `scripts/build.mjs`: writes the COS builds to `docs/`.
- `docs/`: the built site, served by GitHub Pages and mirrored to
  `web-ai-community/unity-spark-cos` by
  [`.github/workflows/mirror-docs.yml`](.github/workflows/mirror-docs.yml).

## Build

```sh
node scripts/build.mjs
```

The build needs only Node.js. Unity Spark serves its files Brotli-compressed
with `Content-Encoding: br`, and the Unity loader refuses compressed files
that arrive without that header. GitHub Pages can't send it, so the build
stores every file decoded. Asset files keep their names, `.br` included,
because the player builds those names itself. The SHA-256 name of each base
asset is the hash of its decoded content, which the build checks.

## License

The COS runtime, build script, and landing page are licensed under the
Apache License 2.0. The Unity Studio player and the game content in
`original/` and `docs/` belong to their respective owners.
