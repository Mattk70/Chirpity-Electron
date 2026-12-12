const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");

const DEFAULT_LOCK_TIMEOUT = 2 * 60 * 1000;
const CACHE_MAINTENANCE_LOCK_TIMEOUT = 10 * 60 * 1000;
const REQUIRED_DOWNLOAD_SPACE_MULTIPLIER = 2.5;
const DISK_SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason?.name === "AbortError") throw signal.reason;
  const error = new Error("Model download cancelled", { cause: signal.reason });
  error.name = "AbortError";
  throw error;
}

function waitForRetry(signal) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, 500);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function validateCacheName(cacheName) {
  if (typeof cacheName !== "string" || !TAG_PATTERN.test(cacheName)) {
    throw new Error(`Invalid model cache name: ${cacheName}`);
  }
}

function validateRelease(release) {
  if (
    !release ||
    typeof release.tag !== "string" ||
    !TAG_PATTERN.test(release.tag) ||
    typeof release.assetName !== "string" ||
    !release.assetName ||
    path.basename(release.assetName) !== release.assetName ||
    path.posix.basename(release.assetName) !== release.assetName ||
    path.win32.basename(release.assetName) !== release.assetName ||
    !Number.isSafeInteger(release.assetSize) ||
    release.assetSize <= 0 ||
    typeof release.assetUrl !== "string" ||
    (release.assetDigest !== undefined && !/^sha256:[a-f\d]{64}$/i.test(release.assetDigest))
  ) {
    throw new Error("Model release metadata is invalid");
  }
}

function saveLatestTag(modelRoot, tag) {
  const manifestPath = path.join(modelRoot, "latest.json");
  const temporaryPath = `${manifestPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify({ tag }), { flag: "wx" });
    fs.renameSync(temporaryPath, manifestPath);
    return true;
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        console.warn("Could not remove temporary model cache metadata:", cleanupError.message);
      }
    }
    console.warn("Could not save latest model cache metadata:", error.message);
    return false;
  }
}

async function withCacheMaintenanceLock(modelRoot, signal, operation) {
  const lockPath = path.join(modelRoot, ".maintenance.lock");
  const lockToken = `${process.pid}:${Date.now()}:${Math.random()}`;
  while (true) {
    throwIfAborted(signal);
    try {
      const lock = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(lock, lockToken);
      } catch (error) {
        fs.closeSync(lock);
        fs.unlinkSync(lockPath);
        throw error;
      }
      fs.closeSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > CACHE_MAINTENANCE_LOCK_TIMEOUT) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      await waitForRetry(signal);
    }
  }

  try {
    return operation();
  } finally {
    try {
      if (fs.readFileSync(lockPath, "utf8") === lockToken) fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function pinModelCacheForProcess(cacheDirectory) {
  const readersDirectory = path.join(cacheDirectory, ".readers");
  fs.mkdirSync(readersDirectory, { recursive: true });
  const readerPath = path.join(readersDirectory, String(process.pid));
  try {
    fs.writeFileSync(readerPath, "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function hasActiveModelCacheReaders(cacheDirectory) {
  const readersDirectory = path.join(cacheDirectory, ".readers");
  let entries;
  try {
    entries = fs.readdirSync(readersDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    console.warn(`Could not inspect model cache readers for ${path.basename(cacheDirectory)}:`, error.message);
    return true;
  }

  let hasActiveReaders = false;
  for (const entry of entries) {
    const pid = Number(entry.name);
    if (!entry.isFile() || !Number.isSafeInteger(pid) || pid <= 0) {
      hasActiveReaders = true;
      continue;
    }
    if (isProcessAlive(pid)) {
      hasActiveReaders = true;
      continue;
    }
    try {
      fs.unlinkSync(path.join(readersDirectory, entry.name));
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Could not remove stale model cache reader ${entry.name}:`, error.message);
        hasActiveReaders = true;
      }
    }
  }
  return hasActiveReaders;
}

async function retainReadyModelCache(modelRoot, cacheDirectory, isCacheReady, signal, releaseTag) {
  return withCacheMaintenanceLock(modelRoot, signal, () => {
    if (!isCacheReady(cacheDirectory)) return false;
    pinModelCacheForProcess(cacheDirectory);
    if (releaseTag && saveLatestTag(modelRoot, releaseTag)) {
      removeOldModelCaches(modelRoot, releaseTag);
    }
    return true;
  });
}

function removeOldModelCaches(modelRoot, currentTag) {
  let entries;
  try {
    entries = fs.readdirSync(modelRoot, { withFileTypes: true });
  } catch (error) {
    console.warn("Could not list old model caches:", error.message);
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentTag || !TAG_PATTERN.test(entry.name)) {
      continue;
    }

    const oldCacheDirectory = path.join(modelRoot, entry.name);
    try {
      fs.lstatSync(`${oldCacheDirectory}.lock`);
      continue;
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`Could not check model cache lock for ${entry.name}:`, error.message);
        continue;
      }
    }
    if (hasActiveModelCacheReaders(oldCacheDirectory)) continue;

    try {
      fs.rmSync(oldCacheDirectory, { recursive: true, force: true });
    } catch (error) {
      console.warn(`Could not remove old model cache ${entry.name}:`, error.message);
    }
  }
}

function assertSufficientDiskSpace(modelRoot, cacheName, release) {
  let stats;
  try {
    stats = fs.statfsSync(modelRoot);
  } catch (error) {
    throw new Error(`Could not check free disk space for ${cacheName}: ${error.message}`, {
      cause: error,
    });
  }

  const availableBytes = stats.bavail * stats.bsize;
  const requiredBytes = Math.ceil(
    release.assetSize * REQUIRED_DOWNLOAD_SPACE_MULTIPLIER + DISK_SPACE_RESERVE_BYTES
  );
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    throw new Error(`Could not determine free disk space for ${cacheName}`);
  }
  if (availableBytes < requiredBytes) {
    const formatMegabytes = bytes => `${Math.ceil(bytes / (1024 * 1024))} MB`;
    const error = new Error(
      `Not enough free disk space for ${cacheName}: ${formatMegabytes(availableBytes)} available, ` +
      `approximately ${formatMegabytes(requiredBytes)} required`
    );
    error.code = "INSUFFICIENT_MODEL_DISK_SPACE";
    throw error;
  }
}

async function downloadReleaseAsset({
  release,
  destinationPath,
  getResponse,
  onProgress = () => {},
  signal,
}) {
  validateRelease(release);
  if (typeof getResponse !== "function") {
    throw new Error("A model release response function is required");
  }
  throwIfAborted(signal);
  if (new URL(release.assetUrl).protocol !== "https:") {
    throw new Error("Model release assets must use HTTPS");
  }

  let downloadedBytes = 0;
  let lastProgress = -1;
  const hash = createHash("sha256");
  const reportProgress = percent => {
    if (percent === lastProgress) return;
    lastProgress = percent;
    onProgress(percent);
  };
  reportProgress(0);

  let response;
  try {
    response = await getResponse(release.assetUrl, signal);
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
  throwIfAborted(signal);
  const contentLength = Number(response.headers["content-length"]);
  if (contentLength > 0 && contentLength !== release.assetSize) {
    response.resume();
    throw new Error(
      `Model release archive size did not match release metadata (${contentLength} vs ${release.assetSize} bytes)`
    );
  }

  const countBytes = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      hash.update(chunk);
      reportProgress(Math.min(99, Math.floor(downloadedBytes / release.assetSize * 100)));
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      response,
      countBytes,
      fs.createWriteStream(destinationPath, { flags: "wx" }),
      ...(signal ? [{ signal }] : [])
    );
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }

  if (downloadedBytes !== release.assetSize) {
    throw new Error(
      `Model release archive was incomplete (${downloadedBytes} of ${release.assetSize} bytes)`
    );
  }
  if (
    release.assetDigest &&
    `sha256:${hash.digest("hex")}`.toLowerCase() !== release.assetDigest.toLowerCase()
  ) {
    throw new Error(`Model release archive failed its SHA-256 check (${release.tag})`);
  }
  reportProgress(100);
}

/**
 * Resolve and install a versioned model cache, removing obsolete versions after an update commits.
 *
 * @param {object} options - Cache configuration and model-specific callbacks.
 * @param {string} options.modelCachePath - Parent directory for model caches.
 * @param {string} options.cacheName - Safe directory name for this model.
 * @param {Function} options.getLatestRelease - Resolves validated release metadata.
 * @param {Function} options.isCacheReady - Checks that the required runtime files are present.
 * @param {Function} options.downloadAsset - Downloads and verifies the release archive.
 * @param {Function} options.installAsset - Safely extracts the archive into the given directory.
 * @param {(percent: number) => void} [options.onProgress] - Download progress callback.
 * @param {number} [options.lockTimeout] - Time after which a stale download lock may be removed.
 * @param {AbortSignal} [options.signal] - Cancels lookup, lock waiting, download, and installation.
 * @returns {Promise<string>} Path to the ready, versioned model directory, retained for this process lifetime.
 * @throws {Error} If free disk space cannot be checked or is insufficient for the download and installation.
 */
async function ensureModelCache({
  modelCachePath,
  cacheName,
  getLatestRelease,
  isCacheReady,
  downloadAsset,
  installAsset,
  onProgress = () => {},
  lockTimeout = DEFAULT_LOCK_TIMEOUT,
  signal,
}) {
  if (!modelCachePath) throw new Error("Model cache path was not provided");
  throwIfAborted(signal);
  validateCacheName(cacheName);
  for (const [name, callback] of Object.entries({
    getLatestRelease,
    isCacheReady,
    downloadAsset,
    installAsset,
  })) {
    if (typeof callback !== "function") {
      throw new Error(`Model cache requires a ${name} function`);
    }
  }

  const modelRoot = path.join(modelCachePath, cacheName);
  fs.mkdirSync(modelRoot, { recursive: true });

  let release;
  let cacheDirectory;
  try {
    release = await getLatestRelease();
    throwIfAborted(signal);
    validateRelease(release);
    cacheDirectory = path.join(modelRoot, release.tag);
  } catch (error) {
    throwIfAborted(signal);
    const manifestPath = path.join(modelRoot, "latest.json");
    let cachedTag;
    try {
      cachedTag = JSON.parse(fs.readFileSync(manifestPath, "utf8")).tag;
    } catch (manifestError) {
      if (manifestError.code === "ENOENT") throw error;
      throw new Error(`Could not read cached model release metadata: ${manifestError.message}`);
    }
    if (typeof cachedTag !== "string" || !TAG_PATTERN.test(cachedTag)) {
      throw new Error(`Invalid cached model release tag: ${cachedTag}`);
    }
    cacheDirectory = path.join(modelRoot, cachedTag);
    if (!await retainReadyModelCache(modelRoot, cacheDirectory, isCacheReady, signal)) {
      throw new Error(
        `Could not check for model updates and cached release ${cachedTag} is incomplete: ${error.message}`
      );
    }
    console.warn(`Could not check for model updates; using cached release ${cachedTag}:`, error.message);
    return cacheDirectory;
  }

  if (
    isCacheReady(cacheDirectory) &&
    await retainReadyModelCache(modelRoot, cacheDirectory, isCacheReady, signal, release.tag)
  ) {
    return cacheDirectory;
  }

  const lockPath = `${cacheDirectory}.lock`;
  const lockToken = `${process.pid}:${Date.now()}:${Math.random()}`;
  while (true) {
    throwIfAborted(signal);
    try {
      const lock = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(lock, lockToken);
      } catch (error) {
        fs.closeSync(lock);
        fs.unlinkSync(lockPath);
        throw error;
      }
      fs.closeSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (
        isCacheReady(cacheDirectory) &&
        await retainReadyModelCache(modelRoot, cacheDirectory, isCacheReady, signal, release.tag)
      ) {
        return cacheDirectory;
      }
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > lockTimeout) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      await waitForRetry(signal);
    }
  }

  const lockHeartbeat = setInterval(() => {
    const now = new Date();
    try {
      if (fs.readFileSync(lockPath, "utf8") !== lockToken) return;
      fs.utimesSync(lockPath, now, now);
    } catch (error) {
      console.warn("Could not refresh model download lock:", error.message);
    }
  }, 30_000);
  let stagingDirectory;
  try {
    throwIfAborted(signal);
    if (
      isCacheReady(cacheDirectory) &&
      await retainReadyModelCache(modelRoot, cacheDirectory, isCacheReady, signal, release.tag)
    ) {
      return cacheDirectory;
    }
    assertSufficientDiskSpace(modelRoot, cacheName, release);
    stagingDirectory = fs.mkdtempSync(path.join(path.dirname(cacheDirectory), ".model-cache-"));
    const archivePath = path.join(stagingDirectory, release.assetName);
    await downloadAsset(release, archivePath, onProgress, signal);
    throwIfAborted(signal);
    const extractedDirectory = path.join(stagingDirectory, "extracted");
    fs.mkdirSync(extractedDirectory);
    await installAsset(release, archivePath, extractedDirectory, signal);
    throwIfAborted(signal);
    if (!isCacheReady(extractedDirectory)) {
      throw new Error(`Installed model release ${release.tag} is incomplete`);
    }

    await withCacheMaintenanceLock(modelRoot, signal, () => {
      if (hasActiveModelCacheReaders(cacheDirectory)) {
        throw new Error(`Model release ${release.tag} is in use but its cache is incomplete`);
      }
      fs.rmSync(cacheDirectory, { recursive: true, force: true });
      fs.renameSync(extractedDirectory, cacheDirectory);
      pinModelCacheForProcess(cacheDirectory);
      if (saveLatestTag(modelRoot, release.tag)) {
        removeOldModelCaches(modelRoot, release.tag);
      }
    });
    return cacheDirectory;
  } finally {
    clearInterval(lockHeartbeat);
    if (stagingDirectory) fs.rmSync(stagingDirectory, { recursive: true, force: true });
    try {
      if (fs.readFileSync(lockPath, "utf8") === lockToken) fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

module.exports = { downloadReleaseAsset, ensureModelCache };
