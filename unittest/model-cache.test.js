const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { downloadReleaseAsset, ensureModelCache } = require('../js/models/model_cache');

const release = {
  tag: 'v1.2.3',
  assetName: 'model.tar.gz',
  assetUrl: 'https://models.example/model.tar.gz',
  assetSize: 8,
};

function createTempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'model-cache-test-'));
}

function writeReadyModel(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'model.bin'), 'model');
  fs.writeFileSync(path.join(directory, 'labels.txt'), 'labels');
}

function isReady(directory) {
  return fs.existsSync(path.join(directory, 'model.bin')) &&
    fs.existsSync(path.join(directory, 'labels.txt'));
}

async function testDownloadsAndInstallsVersionedRelease() {
  const root = createTempDirectory();
  const progress = [];
  let downloadCount = 0;
  try {
    const modelDirectory = await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => release,
      isCacheReady: isReady,
      downloadAsset: async (_release, archivePath, onProgress) => {
        downloadCount++;
        onProgress(0);
        fs.writeFileSync(archivePath, 'archive');
        onProgress(100);
      },
      installAsset: async (_release, _archivePath, extractedDirectory) => {
        writeReadyModel(extractedDirectory);
      },
      onProgress: percent => progress.push(percent),
    });

    assert.equal(modelDirectory, path.join(root, 'example-model', release.tag));
    assert.equal(isReady(modelDirectory), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'example-model', 'latest.json'))), {
      tag: release.tag,
    });
    assert.equal(downloadCount, 1);
    assert.deepEqual(progress, [0, 100]);
    assert.equal(fs.existsSync(`${modelDirectory}.lock`), false);
    assert.equal(
      fs.existsSync(path.join(modelDirectory, '.readers', String(process.pid))),
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testPreservesCachesUsedByCurrentProcess() {
  const root = createTempDirectory();
  const modelRoot = path.join(root, 'example-model');
  const oldCache = path.join(modelRoot, 'v1.2.2');
  fs.mkdirSync(modelRoot, { recursive: true });
  writeReadyModel(oldCache);
  try {
    await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => ({ ...release, tag: 'v1.2.2' }),
      isCacheReady: isReady,
      downloadAsset: async () => assert.fail('cached release should not be downloaded'),
      installAsset: async () => assert.fail('cached release should not be reinstalled'),
    });

    await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => release,
      isCacheReady: isReady,
      downloadAsset: async (_release, archivePath) => fs.writeFileSync(archivePath, 'archive'),
      installAsset: async (_release, _archivePath, extractedDirectory) => {
        writeReadyModel(extractedDirectory);
      },
    });

    assert.equal(isReady(oldCache), true);
    assert.equal(
      fs.existsSync(path.join(oldCache, '.readers', String(process.pid))),
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testRemovesOldCachesAfterSuccessfulUpdate() {
  const root = createTempDirectory();
  const modelRoot = path.join(root, 'example-model');
  const oldCache = path.join(modelRoot, 'v1.2.2');
  const lockedCache = path.join(modelRoot, 'v1.2.1');
  fs.mkdirSync(modelRoot, { recursive: true });
  writeReadyModel(oldCache);
  writeReadyModel(lockedCache);
  fs.writeFileSync(`${lockedCache}.lock`, 'active install');
  try {
    const updatedCache = await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => release,
      isCacheReady: isReady,
      downloadAsset: async (_release, archivePath) => fs.writeFileSync(archivePath, 'archive'),
      installAsset: async (_release, _archivePath, extractedDirectory) => {
        writeReadyModel(extractedDirectory);
      },
    });

    assert.equal(updatedCache, path.join(modelRoot, release.tag));
    assert.equal(fs.existsSync(oldCache), false);
    assert.equal(fs.existsSync(lockedCache), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(modelRoot, 'latest.json'), 'utf8')).tag, release.tag);

    fs.unlinkSync(`${lockedCache}.lock`);
    await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => release,
      isCacheReady: isReady,
      downloadAsset: async () => assert.fail('cached current release should not be downloaded'),
      installAsset: async () => assert.fail('cached current release should not be reinstalled'),
    });
    assert.equal(fs.existsSync(lockedCache), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testPreservesOldCacheWhenUpdateFails() {
  const root = createTempDirectory();
  const modelRoot = path.join(root, 'example-model');
  const oldCache = path.join(modelRoot, 'v1.2.2');
  fs.mkdirSync(modelRoot, { recursive: true });
  writeReadyModel(oldCache);
  fs.writeFileSync(path.join(modelRoot, 'latest.json'), JSON.stringify({ tag: 'v1.2.2' }));
  try {
    await assert.rejects(
      ensureModelCache({
        modelCachePath: root,
        cacheName: 'example-model',
        getLatestRelease: async () => release,
        isCacheReady: isReady,
        downloadAsset: async (_release, archivePath) => fs.writeFileSync(archivePath, 'archive'),
        installAsset: async () => {
          throw new Error('installation failed');
        },
      }),
      /installation failed/
    );
    assert.equal(isReady(oldCache), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(modelRoot, 'latest.json'), 'utf8')).tag, 'v1.2.2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testChecksDiskSpaceBeforeDownloading() {
  const root = createTempDirectory();
  const originalStatfsSync = fs.statfsSync;
  let downloaded = false;
  fs.statfsSync = () => ({ bavail: 1, bsize: 1 });
  try {
    await assert.rejects(
      ensureModelCache({
        modelCachePath: root,
        cacheName: 'example-model',
        getLatestRelease: async () => release,
        isCacheReady: isReady,
        downloadAsset: async () => {
          downloaded = true;
        },
        installAsset: async () => assert.fail('must not install without sufficient disk space'),
      }),
      { code: 'INSUFFICIENT_MODEL_DISK_SPACE' }
    );
    assert.equal(downloaded, false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'example-model')), []);
  } finally {
    fs.statfsSync = originalStatfsSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testUsesManifestCacheWhenReleaseLookupFails() {
  const root = createTempDirectory();
  const modelRoot = path.join(root, 'example-model');
  const cachedDirectory = path.join(modelRoot, release.tag);
  fs.mkdirSync(modelRoot, { recursive: true });
  writeReadyModel(cachedDirectory);
  fs.writeFileSync(path.join(modelRoot, 'latest.json'), JSON.stringify({ tag: release.tag }));
  let downloaded = false;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = await ensureModelCache({
      modelCachePath: root,
      cacheName: 'example-model',
      getLatestRelease: async () => {
        throw new Error('offline');
      },
      isCacheReady: isReady,
      downloadAsset: async () => {
        downloaded = true;
      },
      installAsset: async () => {},
    });
    assert.equal(result, cachedDirectory);
    assert.equal(downloaded, false);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testRejectsUnsafeReleaseTag() {
  const root = createTempDirectory();
  try {
    await assert.rejects(
      ensureModelCache({
        modelCachePath: root,
        cacheName: 'example-model',
        getLatestRelease: async () => ({ ...release, tag: '../escape' }),
        isCacheReady: isReady,
        downloadAsset: async () => assert.fail('must not download an unsafe release'),
        installAsset: async () => {},
      }),
      /Model release metadata is invalid/
    );
    assert.equal(fs.existsSync(path.join(root, 'escape')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testDoesNotCommitIncompleteInstall() {
  const root = createTempDirectory();
  try {
    await assert.rejects(
      ensureModelCache({
        modelCachePath: root,
        cacheName: 'example-model',
        getLatestRelease: async () => release,
        isCacheReady: isReady,
        downloadAsset: async (_release, archivePath) => fs.writeFileSync(archivePath, 'archive'),
        installAsset: async (_release, _archivePath, extractedDirectory) => {
          fs.writeFileSync(path.join(extractedDirectory, 'model.bin'), 'model');
        },
      }),
      /Installed model release v1\.2\.3 is incomplete/
    );
    assert.equal(fs.existsSync(path.join(root, 'example-model', release.tag)), false);
    assert.equal(fs.existsSync(`${path.join(root, 'example-model', release.tag)}.lock`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testDownloadVerifiesSizeDigestAndProgress() {
  const root = createTempDirectory();
  const content = Buffer.from('archive');
  const digest = `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
  const destinationPath = path.join(root, 'model.tar.gz');
  const progress = [];
  try {
    await downloadReleaseAsset({
      release: { ...release, assetSize: content.length, assetDigest: digest },
      destinationPath,
      getResponse: async () => {
        const response = Readable.from([content]);
        response.headers = { 'content-length': String(content.length) };
        return response;
      },
      onProgress: percent => progress.push(percent),
    });
    assert.deepEqual(fs.readFileSync(destinationPath), content);
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), 100);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testRejectsMismatchedDigest() {
  const root = createTempDirectory();
  const content = Buffer.from('archive');
  try {
    await assert.rejects(
      downloadReleaseAsset({
        release: {
          ...release,
          assetSize: content.length,
          assetDigest: `sha256:${'0'.repeat(64)}`,
        },
        destinationPath: path.join(root, 'model.tar.gz'),
        getResponse: async () => {
          const response = Readable.from([content]);
          response.headers = { 'content-length': String(content.length) };
          return response;
        },
      }),
      /failed its SHA-256 check/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testAbortsPartialDownloadAndCleansCacheState() {
  const root = createTempDirectory();
  const controller = new AbortController();
  let markStarted;
  const started = new Promise(resolve => {
    markStarted = resolve;
  });
  let response;
  const pending = ensureModelCache({
    modelCachePath: root,
    cacheName: 'example-model',
    getLatestRelease: async () => release,
    isCacheReady: isReady,
    downloadAsset: (modelRelease, destinationPath, onProgress, signal) =>
      downloadReleaseAsset({
        release: modelRelease,
        destinationPath,
        signal,
        getResponse: async () => {
          response = new PassThrough();
          response.headers = { 'content-length': String(release.assetSize) };
          const interval = setInterval(() => response.write('x'), 5);
          signal.addEventListener('abort', () => clearInterval(interval), { once: true });
          markStarted();
          return response;
        },
        onProgress,
      }),
    installAsset: async () => assert.fail('must not install an aborted download'),
    signal: controller.signal,
  });
  try {
    await started;
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(response.destroyed, true);
    const modelRoot = path.join(root, 'example-model');
    assert.deepEqual(fs.readdirSync(modelRoot), []);
  } finally {
    controller.abort();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testNormalizesAbortedRequestErrors() {
  const root = createTempDirectory();
  const controller = new AbortController();
  try {
    await assert.rejects(
      downloadReleaseAsset({
        release,
        destinationPath: path.join(root, 'model.tar.gz'),
        signal: controller.signal,
        getResponse: async () => {
          controller.abort();
          throw new Error('aborted');
        },
      }),
      { name: 'AbortError' }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function run() {
  const tests = [
    ['downloads and installs a versioned release', testDownloadsAndInstallsVersionedRelease],
    ['preserves caches used by the current process', testPreservesCachesUsedByCurrentProcess],
    ['removes old caches after a successful update', testRemovesOldCachesAfterSuccessfulUpdate],
    ['preserves old caches when an update fails', testPreservesOldCacheWhenUpdateFails],
    ['checks disk space before downloading', testChecksDiskSpaceBeforeDownloading],
    ['uses the manifest cache when release lookup fails', testUsesManifestCacheWhenReleaseLookupFails],
    ['rejects an unsafe release tag', testRejectsUnsafeReleaseTag],
    ['does not commit an incomplete install', testDoesNotCommitIncompleteInstall],
    ['verifies downloaded size, digest, and progress', testDownloadVerifiesSizeDigestAndProgress],
    ['rejects a mismatched download digest', testRejectsMismatchedDigest],
    ['aborts a partial download and cleans its cache state', testAbortsPartialDownloadAndCleansCacheState],
    ['normalizes low-level aborted request errors', testNormalizesAbortedRequestErrors],
  ];

  for (const [name, test] of tests) {
    await test();
    console.log(`✓ ${name}`);
  }
  console.log(`\n${tests.length} model cache tests passed.`);
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
