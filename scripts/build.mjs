// SPDX-FileCopyrightText: 2026 Thomas Steiner
// SPDX-License-Identifier: Apache-2.0

// Builds the Cross-Origin Storage (COS) versions of the Unity Spark games in
// `original/` into `docs/`, which GitHub Pages serves.
//
// Unity Spark serves its files Brotli-compressed with `Content-Encoding: br`,
// and the Unity loader refuses compressed files that arrive without that
// header. GitHub Pages can't send it, so this script stores every file
// decoded. Asset files keep their names, `.br` included, because the player
// builds those names itself. Their SHA-256 names already are the hashes of
// the decoded content, which this script checks.
//
// Usage: node scripts/build.mjs

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

const root = new URL('../', import.meta.url);
const ORIGINAL = new URL('original/', root);
const PLAYER = new URL('player/', ORIGINAL);
const DOCS = new URL('docs/', root);

const GAMES = [
  { dir: 'pac-maze-3d', title: 'Pac-Maze 3D' },
  { dir: 'site-scroller', title: 'Site-scroller' },
];

// Player files, by their path in a game's folder: the original file name and
// the MIME type of the decoded content.
const PLAYER_FILES = {
  'Build/unity-studio.loader.js': {
    from: 'Build/unity-studio.loader.js',
    type: 'text/javascript',
  },
  'Build/unity-studio.framework.js': {
    from: 'Build/unity-studio.framework.js.br',
    type: 'text/javascript',
  },
  'Build/unity-studio.wasm': {
    from: 'Build/unity-studio.wasm.br',
    type: 'application/wasm',
  },
  'Build/unity-studio.data': {
    from: 'Build/unity-studio.data.br',
    type: 'application/octet-stream',
  },
  'gpu-monitor.js': { from: 'gpu-monitor.js', type: 'text/javascript' },
};

const COPIED_PLAYER_FILES = ['favicon.ico', 'apple-touch-icon.png'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const decode = (name, bytes) =>
  name.endsWith('.br') ? brotliDecompressSync(bytes) : bytes;

const sniffType = (bytes) => {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString() === 'glTF') return 'model/gltf-binary';
  return 'application/octet-stream';
};

// Applies each `[search, replacement]` pair, and fails unless `search`
// occurs exactly once, so a changed player version can't be patched wrongly.
const patch = (text, edits) => {
  for (const [search, replacement] of edits) {
    const count = text.split(search).length - 1;
    if (count !== 1) {
      throw new Error(
        `Expected one match of ${JSON.stringify(search)}, found ${count}.`,
      );
    }
    text = text.replace(search, () => replacement);
  }
  return text;
};

const runtime = readFileSync(new URL('src/cos-spark.js', root), 'utf8');

const patchIndex = (html, files) =>
  patch(html, [
    [
      '<head>',
      `<head>\n<script id="cos-spark">\n${patch(runtime, [
        [
          'const FILES = __COS_SPARK_FILES__;',
          `const FILES = ${JSON.stringify(files)};`,
        ],
      ])}</script>`,
    ],
    // The decoded `game.json` replaces `game.json.br`.
    [
      'readBundleFile("game.json", ["game.json.br", "game.json"])',
      'readBundleFile("game.json", ["game.json"])',
    ],
    [
      'import(new URL("gpu-monitor.js", bundleBase).href)',
      'window.cosSpark.url("gpu-monitor.js").then((src) => import(src))',
    ],
    // Starts all player files at once, from COS or from the network.
    [
      'const loaderReady = new Promise((resolve, reject) => {',
      `const cosEngineUrls = Promise.all([
            window.cosSpark.url("Build/unity-studio.data"),
            window.cosSpark.url("Build/unity-studio.framework.js"),
            window.cosSpark.url("Build/unity-studio.wasm"),
          ]);
          const loaderSrc = await window.cosSpark.url("Build/unity-studio.loader.js");
          const loaderReady = new Promise((resolve, reject) => {`,
    ],
    ['s.src = buildUrl("unity-studio.loader.js");', 's.src = loaderSrc;'],
    [
      'const unityInstance = await window.createUnityInstance(',
      `const [cosDataUrl, cosFrameworkUrl, cosCodeUrl] = await cosEngineUrls;
          const unityInstance = await window.createUnityInstance(`,
    ],
    // `blob:` URLs change on every load, so Unity's own IndexedDB cache
    // would only pile up copies of the data file.
    [
      'dataUrl: buildUrl("unity-studio.data.br"),',
      `dataUrl: cosDataUrl,
              cacheControl: (url) =>
                url === cosDataUrl && !url.startsWith("blob:") ? "must-revalidate" : "no-store",`,
    ],
    [
      'frameworkUrl: buildUrl("unity-studio.framework.js.br"),',
      'frameworkUrl: cosFrameworkUrl,',
    ],
    ['codeUrl: buildUrl("unity-studio.wasm.br"),', 'codeUrl: cosCodeUrl,'],
    [
      'const reveal = () => {',
      'const reveal = () => {\n            window.cosSpark.report();',
    ],
  ]);

const write = (url, bytes) => {
  mkdirSync(new URL('./', url), { recursive: true });
  writeFileSync(url, bytes);
};

rmSync(DOCS, { recursive: true, force: true });
mkdirSync(DOCS, { recursive: true });

const playerHtml = readFileSync(new URL('index.html', PLAYER), 'utf8');

for (const game of GAMES) {
  const source = new URL(`${game.dir}/`, ORIGINAL);
  const out = new URL(`${game.dir}/`, DOCS);
  const files = {};

  for (const [path, { from, type }] of Object.entries(PLAYER_FILES)) {
    const bytes = decode(from, readFileSync(new URL(from, PLAYER)));
    write(new URL(path, out), bytes);
    files[path] = { hash: sha256(bytes), type, size: bytes.length };
  }
  for (const name of COPIED_PLAYER_FILES) {
    copyFileSync(new URL(name, PLAYER), new URL(name, out));
  }

  write(
    new URL('game.json', out),
    decode('game.json.br', readFileSync(new URL('game.json.br', source))),
  );
  copyFileSync(new URL('manifest.json', source), new URL('manifest.json', out));

  for (const name of readdirSync(new URL('assets/', source)).sort()) {
    const bytes = decode(name, readFileSync(new URL(`assets/${name}`, source)));
    const hash = sha256(bytes);
    // Base assets are named after the hash of their decoded content. Texture
    // variants (`dxt512_<hash>.br`) and `glbmeta_<hash>` carry the hash of
    // the base asset.
    const named = /^([0-9a-f]{64})(\.br)?$/.exec(name);
    if (named && named[1] !== hash) {
      throw new Error(`${game.dir}/assets/${name} hashes to ${hash}.`);
    }
    write(new URL(`assets/${name}`, out), bytes);
    files[`assets/${name}`] = {
      hash,
      type: sniffType(bytes),
      size: bytes.length,
    };
  }

  write(new URL('index.html', out), patchIndex(playerHtml, files));

  const total = Object.values(files).reduce((sum, file) => sum + file.size, 0);
  console.log(
    `${game.title}: ${Object.keys(files).length} files through COS, ${(total / 1e6).toFixed(1)} MB`,
  );
}

copyFileSync(new URL('src/index.html', root), new URL('index.html', DOCS));
writeFileSync(new URL('.nojekyll', DOCS), '');
