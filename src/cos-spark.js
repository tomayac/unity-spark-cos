// SPDX-FileCopyrightText: 2026 Thomas Steiner
// SPDX-License-Identifier: Apache-2.0

// Routes the Unity Studio player files and the game assets of a Unity Spark
// game through the Cross-Origin Storage (COS) API. Every Spark game on the
// same player version ships byte-identical player files, so once one game has
// stored them, any other game on any origin gets them from COS without a
// network request.
//
// `scripts/build.mjs` inlines this file into the game's `index.html` and
// replaces `__COS_SPARK_FILES__` with a map from each file's path (relative
// to the game's folder) to the SHA-256 hash of its content and its MIME type.
//
// The player calls `cosSpark.url()` for the files it loads through `<script>`,
// `import()`, and `createUnityInstance()`. The game assets go through
// `fetch()`, which this file wraps.

(() => {
  const FILES = __COS_SPARK_FILES__;

  // Same as the player's `bundleBase`: the folder that holds `index.html`.
  const base = new URL('.', location.href);
  const nativeFetch = window.fetch.bind(window);

  let cos =
    typeof navigator.crossOriginStorage?.getFileHandle === 'function'
      ? navigator.crossOriginStorage
      : undefined;
  let canStore = true;

  const stats = { hits: [], misses: [], stored: [] };

  // The COS extension, like the API Chrome plans to ship, allows each
  // top-level site 16 lookups a week that could reveal what another site
  // stored, and answers lookups over that budget as misses. Lookups of files
  // the site stored itself are free. So, like
  // `vite-plugin-cross-origin-storage`, this only looks up the player files,
  // the files this origin already stored (remembered in `localStorage`), and
  // the first few assets the player asks for, which it needs before the game
  // can start. Every other file comes from the network and goes into COS.
  const STORED_KEY = 'cos-spark:stored';
  const MAX_SPECULATIVE_LOOKUPS = 8;

  const readStored = () => {
    try {
      const stored = JSON.parse(localStorage.getItem(STORED_KEY) ?? '[]');
      return new Set(Array.isArray(stored) ? stored : []);
    } catch {
      return new Set();
    }
  };

  const rememberStored = (hash) => {
    try {
      const stored = readStored();
      stored.delete(hash);
      stored.add(hash);
      localStorage.setItem(
        STORED_KEY,
        JSON.stringify([...stored].slice(-2048)),
      );
    } catch {}
  };
  const knownHashes = readStored();
  let speculativeLookups = 0;

  // Texture variants the GPU doesn't use are never requested, so the budget
  // goes to assets in the order the player asks for them.
  const shouldLookUp = (path) => {
    if (!path.startsWith('assets/') || knownHashes.has(FILES[path].hash)) {
      return true;
    }
    if (speculativeLookups >= MAX_SPECULATIVE_LOOKUPS) return false;
    speculativeLookups++;
    return true;
  };

  // COS calls run one at a time, like in `vite-plugin-cross-origin-storage`.
  let queue = Promise.resolve();
  const serial = (task) => {
    const run = () => (cos ? task(cos) : Promise.resolve(undefined));
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  };

  // A denied permission turns COS off for the rest of the page's life.
  const isDenied = (error) => {
    if (error?.name !== 'NotAllowedError') return false;
    cos = undefined;
    return true;
  };

  const sri = (hex) =>
    'sha256-' +
    btoa(
      String.fromCharCode(
        ...hex.match(/../g).map((byte) => Number.parseInt(byte, 16)),
      ),
    );

  const lookup = async (hash) => {
    try {
      const handle = await serial((storage) =>
        storage.getFileHandle({ algorithm: 'SHA-256', value: hash }),
      );
      return await handle?.getFile();
    } catch (error) {
      if (error?.name !== 'NotFoundError' && !isDenied(error)) {
        console.error('[cos-spark] lookup failed', error);
      }
    }
  };

  const store = async (path, hash, blob) => {
    try {
      const stored = await serial(async (storage) => {
        if (!canStore) return false;
        const handle = await storage.getFileHandle(
          { algorithm: 'SHA-256', value: hash },
          { create: true, origins: '*' },
        );
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return true;
      });
      if (stored) {
        stats.stored.push(path);
        rememberStored(hash);
      }
    } catch (error) {
      if (error?.name === 'QuotaExceededError') canStore = false;
      else if (!isDenied(error))
        console.error('[cos-spark] store failed', error);
    }
  };

  // One load per file, however often the player asks for it.
  const loads = new Map();

  const load = (path) => {
    if (!loads.has(path)) {
      loads.set(
        path,
        (async () => {
          const { hash, type } = FILES[path];
          const file =
            cos && shouldLookUp(path) ? await lookup(hash) : undefined;
          if (file) {
            stats.hits.push(path);
            const blob = new Blob([file], { type });
            // Storing a file found under another origin makes later lookups
            // from this origin free.
            if (!knownHashes.has(hash)) store(path, hash, blob);
            return blob;
          }
          stats.misses.push(path);
          // The integrity check guarantees that what lands in COS matches
          // its hash.
          const response = await nativeFetch(new URL(path, base), {
            integrity: sri(hash),
          });
          if (!response.ok) {
            throw new Error(
              `[cos-spark] ${path}: ${response.status} ${response.statusText}`,
            );
          }
          const blob = new Blob([await response.blob()], { type });
          if (cos) store(path, hash, blob);
          return blob;
        })(),
      );
    }
    return loads.get(path);
  };

  const pathOf = (url) => {
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
      return null;
    }
    const path = decodeURIComponent(url.pathname.slice(base.pathname.length));
    return Object.hasOwn(FILES, path) ? path : null;
  };

  // Resolves `path` to a `blob:` URL of its content, or to its network URL
  // when COS and the integrity-checked fetch both fail.
  const url = async (path) => {
    const fallback = new URL(path, base).href;
    if (!Object.hasOwn(FILES, path)) return fallback;
    try {
      return URL.createObjectURL(await load(path));
    } catch (error) {
      console.error('[cos-spark]', error);
      return fallback;
    }
  };

  window.fetch = function (input, init) {
    let path = null;
    try {
      path = pathOf(
        new URL(input instanceof Request ? input.url : String(input), base),
      );
    } catch {}
    if (!path) return nativeFetch(input, init);
    return load(path).then(
      (blob) =>
        new Response(blob, {
          status: 200,
          headers: {
            'content-type': blob.type,
            'content-length': String(blob.size),
          },
        }),
      // Let the player's own fetch, retries, and error handling take over.
      () => nativeFetch(input, init),
    );
  };

  const megabytes = (paths) =>
    (
      paths.reduce((sum, path) => sum + (FILES[path].size || 0), 0) / 1e6
    ).toFixed(1);

  const report = () => {
    if (!cos) {
      console.info('[cos-spark] Cross-Origin Storage is not available.');
      return;
    }
    console.info(
      `[cos-spark] ${stats.hits.length} files (${megabytes(stats.hits)} MB) from COS, ` +
        `${stats.misses.length} files (${megabytes(stats.misses)} MB) from the network, ` +
        `${stats.stored.length} stored in COS.`,
    );
  };

  window.cosSpark = { url, stats, report, available: () => Boolean(cos) };
})();
