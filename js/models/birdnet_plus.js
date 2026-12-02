/**
 * @file BirdNET+ inference worker, including model-release retrieval and audio batching.
 */

let ort;

try {
  ort = require("onnxruntime-node");
} catch (e) {
  console.error("Failed to load onnxruntime-node:", e);
  postMessage({
    message: "onnxruntime-load-failure",
    cause: e.message,
    model: 'BirdNET+'
  });
  // Rethrow
  throw(e)
}

const { CoreMLRunner } = require("./coreml-runner.cjs");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const https = require("node:https");
const { promisify } = require("node:util");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
const { createHash } = require("node:crypto");
const execFileAsync = promisify(execFile);

const MODEL_REPOSITORY = "Mattk70/Chirpity-models";
const MODEL_RELEASES_URL = `https://api.github.com/repos/${MODEL_REPOSITORY}/releases/latest`;
const ONNX_FILENAME = "model_fp16_gpu.onnx";
const ONNX_ARCHIVE_FILENAME = "birdnet-plus-onnx.tar.gz";
const COREML_ARCHIVE_FILENAME = "birdnet-plus-coreml-macos-arm64.tar.gz";
const LABELS_FILENAME = "BirdNET+_V3.0_Global_12K_Labels.csv";
const IS_APPLE_SILICON = process.platform === "darwin" && process.arch === "arm64";
const CACHE_LOCK_TIMEOUT = 2 * 60 * 1000;
const MODEL_SAMPLE_COUNT = 96000;
let inputTensor = null;
let inputData = null;   // persistent Float32Array backing the tensor
let predictionQueue = Promise.resolve();

let session = null;
let runner = null;
let currentGeneration = 0;
let cancelled = false;
let backend;
let chunkLength = 96000; // 3 seconds at 32kHz
let batchSize = 8;
const sampleRate = 32000;
let numClasses;
const DEBUG = false;
let modelPath;

/**
 * Request a GitHub resource, following only HTTPS redirects to trusted GitHub hosts.
 *
 * @param {string|URL} url - Initial request URL.
 * @param {number} [redirects=0] - Number of redirects already followed.
 * @param {Object<string, string>} [headers={}] - Request headers, preserved across redirects.
 * @returns {Promise<import("node:http").IncomingMessage>} Successful HTTP response stream.
 * @throws {Error} If the request fails, returns a non-200 status, times out, or redirects to an untrusted host.
 */
function getReleaseResponse(url, redirects = 0, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers }, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.resume();
        if (redirects >= 10 || !response.headers.location) {
          reject(new Error("BirdNET+ download exceeded the redirect limit"));
          return;
        }
        const redirectedUrl = new URL(response.headers.location, url);
        const trustedHost = redirectedUrl.hostname === "github.com" ||
          redirectedUrl.hostname.endsWith(".github.com") ||
          redirectedUrl.hostname.endsWith(".githubusercontent.com");
        if (redirectedUrl.protocol !== "https:" || !trustedHost) {
          reject(new Error("BirdNET+ download redirected to an untrusted URL"));
          return;
        }
        getReleaseResponse(redirectedUrl, redirects + 1, headers).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`BirdNET+ download failed (HTTP ${status})`));
        return;
      }
      resolve(response);
    });
    request.on("error", reject);
    request.setTimeout(120_000, () => {
      request.destroy(new Error("BirdNET+ download timed out"));
    });
  });
}

/**
 * Fetch the latest stable BirdNET+ release and select this platform's archive.
 *
 * Validates the release tag, asset name, download URL, size, and optional SHA-256 digest.
 *
 * @returns {Promise<{tag: string, assetName: string, assetUrl: string, assetSize: number, assetDigest?: string}>} Validated release metadata.
 * @throws {Error} If GitHub cannot be reached or the latest release lacks a valid platform archive.
 */
async function getLatestModelRelease() {
  const response = await getReleaseResponse(MODEL_RELEASES_URL, 0, {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Chirpity-Electron",
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);

  let release;
  try {
    release = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new Error(`BirdNET+ model release metadata was invalid: ${error.message}`);
  }

  const releaseTag = release?.tag_name;
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(releaseTag || "")) {
    throw new Error(`Invalid BirdNET+ model release tag: ${releaseTag}`);
  }

  const assetName = IS_APPLE_SILICON ? COREML_ARCHIVE_FILENAME : ONNX_ARCHIVE_FILENAME;
  const asset = release.assets?.find(candidate => candidate.name === assetName);
  if (
    !asset ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    typeof asset.browser_download_url !== "string"
  ) {
    throw new Error(`BirdNET+ model release ${releaseTag} is missing ${assetName}`);
  }

  const assetUrl = new URL(asset.browser_download_url);
  const expectedPath = `/${MODEL_REPOSITORY}/releases/download/${encodeURIComponent(releaseTag)}/${assetName}`;
  if (
    assetUrl.protocol !== "https:" ||
    assetUrl.hostname !== "github.com" ||
    assetUrl.pathname !== expectedPath
  ) {
    throw new Error(`BirdNET+ model release ${releaseTag} has an unexpected asset URL`);
  }
  if (asset.digest && !/^sha256:[a-f\d]{64}$/i.test(asset.digest)) {
    throw new Error(`BirdNET+ model release ${releaseTag} has an invalid asset digest`);
  }

  return {
    tag: releaseTag,
    assetName,
    assetUrl: assetUrl.href,
    assetSize: asset.size,
    assetDigest: asset.digest,
  };
}

/**
 * Check whether a model cache contains all required, non-empty runtime files.
 *
 * @param {string} cacheDirectory - Version-specific model cache directory.
 * @returns {boolean} Whether the current platform's runtime and labels are ready.
 * @throws {Error} If checking the cache fails for a reason other than a missing path.
 */
function isModelCacheReady(cacheDirectory) {
  const modelFile = path.join(cacheDirectory, ONNX_FILENAME);
  const labelsFile = path.join(cacheDirectory, LABELS_FILENAME);
  const helperFile = path.join(cacheDirectory, "coreml-runner");
  const coreMLModelPath = path.join(cacheDirectory, "model_fp16.mlmodelc");
  try {
    if (!fs.statSync(labelsFile).isFile() || fs.statSync(labelsFile).size === 0) {
      return false;
    }
    if (IS_APPLE_SILICON) {
      if (!fs.statSync(helperFile).isFile() || !fs.statSync(coreMLModelPath).isDirectory()) {
        return false;
      }
      fs.accessSync(helperFile, fs.constants.X_OK);
      return fs.readdirSync(coreMLModelPath).length > 0;
    }
    return fs.statSync(modelFile).isFile() && fs.statSync(modelFile).size > 0;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Record the most recently resolved model release for offline cache reuse.
 *
 * Metadata write failures are logged without preventing use of the verified model files.
 *
 * @param {string} modelRoot - Root directory containing BirdNET+ release caches.
 * @param {string} tag - Release tag to persist.
 * @returns {void}
 */
function saveLatestModelTag(modelRoot, tag) {
  const manifestPath = path.join(modelRoot, "latest.json");
  const temporaryPath = `${manifestPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify({ tag }), { flag: "wx" });
    fs.renameSync(temporaryPath, manifestPath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        console.warn("Could not remove temporary BirdNET+ release metadata:", cleanupError.message);
      }
    }
    console.warn("Could not save latest BirdNET+ release metadata:", error.message);
  }
}

/**
 * Allocate or reset the reusable audio batch buffer.
 *
 * @param {boolean} [force=false] - Recreate the buffer even if it already exists.
 * @returns {void}
 */
function ensureBuffers(force) {
  if (!inputTensor || force) {
    inputData = new Float32Array(batchSize * MODEL_SAMPLE_COUNT);
    inputTensor = inputData;
  }
}


/**
 * Download and cache the platform-specific BirdNET+ runtime files and labels from the latest model release.
 *
 * @param {string} modelCachePath - App model-cache directory under the user's data directory.
 * @param {(percent: number) => void} [onDownloadProgress] - Callback for download progress from 0 to 100.
 * @returns {Promise<string>} Path to the cached model directory.
 * @throws {Error} If no valid release or complete cached model can be obtained.
 */
async function ensureModelFiles(modelCachePath, onDownloadProgress = () => {}) {
  if (!modelCachePath) {
    throw new Error("BirdNET+ model cache path was not provided");
  }

  const modelRoot = path.join(modelCachePath, "birdnet-plus");
  fs.mkdirSync(modelRoot, { recursive: true });
  let release;
  let cacheDirectory;
  try {
    release = await getLatestModelRelease();
    cacheDirectory = path.join(modelRoot, release.tag);
  } catch (error) {
    const manifestPath = path.join(modelRoot, "latest.json");
    let cachedTag;
    try {
      cachedTag = JSON.parse(fs.readFileSync(manifestPath, "utf8")).tag;
    } catch (manifestError) {
      if (manifestError.code === "ENOENT") throw error;
      throw new Error(`Could not read cached BirdNET+ release metadata: ${manifestError.message}`);
    }
    if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(cachedTag || "")) {
      throw new Error(`Invalid cached BirdNET+ model release tag: ${cachedTag}`);
    }
    cacheDirectory = path.join(modelRoot, cachedTag);
    if (!isModelCacheReady(cacheDirectory)) {
      throw new Error(`Could not check for BirdNET+ model updates and cached release ${cachedTag} is incomplete: ${error.message}`);
    }
    console.warn(`Could not check for BirdNET+ model updates; using cached release ${cachedTag}:`, error.message);
    return cacheDirectory;
  }
  if (isModelCacheReady(cacheDirectory)) {
    saveLatestModelTag(modelRoot, release.tag);
    return cacheDirectory;
  }

  const lockPath = `${cacheDirectory}.lock`;
  const lockToken = `${process.pid}:${Date.now()}:${Math.random()}`;
  while (true) {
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
      if (isModelCacheReady(cacheDirectory)) return cacheDirectory;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > CACHE_LOCK_TIMEOUT) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  const lockHeartbeat = setInterval(() => {
    const now = new Date();
    try {
      if (fs.readFileSync(lockPath, "utf8") !== lockToken) return;
      fs.utimesSync(lockPath, now, now);
    } catch (error) {
      console.warn("Could not refresh BirdNET+ download lock:", error.message);
    }
  }, 30_000);
  let stagingDirectory;
  try {
    stagingDirectory = fs.mkdtempSync(path.join(path.dirname(cacheDirectory), ".birdnet-plus-"));
    if (isModelCacheReady(cacheDirectory)) return cacheDirectory;
    const downloadPath = path.join(stagingDirectory, release.assetName);
    let downloadedBytes = 0;
    let lastProgress = -1;
    const hash = createHash("sha256");
    const reportProgress = percent => {
      if (percent === lastProgress) return;
      lastProgress = percent;
      onDownloadProgress(percent);
    };
    reportProgress(0);
    const response = await getReleaseResponse(release.assetUrl);
    const contentLength = Number(response.headers["content-length"]);
    if (contentLength > 0 && contentLength !== release.assetSize) {
      throw new Error(`BirdNET+ release archive size did not match release metadata (${contentLength} vs ${release.assetSize} bytes)`);
    }
    const countBytes = new Transform({
      transform(chunk, _encoding, callback) {
        downloadedBytes += chunk.length;
        hash.update(chunk);
        const percent = release.assetSize > 0
          ? Math.min(99, Math.floor(downloadedBytes / release.assetSize * 100))
          : 0;
        reportProgress(percent);
        callback(null, chunk);
      },
    });
    await pipeline(
      response,
      countBytes,
      fs.createWriteStream(downloadPath, { flags: "wx" })
    );
    if (downloadedBytes !== release.assetSize) {
      throw new Error(`BirdNET+ download was incomplete (${downloadedBytes} of ${release.assetSize} bytes)`);
    }
    if (
      release.assetDigest &&
      `sha256:${hash.digest("hex")}`.toLowerCase() !== release.assetDigest.toLowerCase()
    ) {
      throw new Error(`BirdNET+ release archive failed its SHA-256 check (${release.tag})`);
    }
    reportProgress(100);

    const extractedDirectory = path.join(stagingDirectory, "extracted");
    fs.mkdirSync(extractedDirectory);
    const { stdout: archiveEntries } = await execFileAsync(
      "tar",
      ["-tzf", downloadPath],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const entries = archiveEntries.split(/\r?\n/).filter(Boolean);
    const normalizedEntries = entries.map(entry =>
      path.posix.normalize(entry.replace(/\/$/, ""))
    );
    const safeEntries = entries.every(entry => {
      const relativeEntry = entry.replace(/\/$/, "");
      const segments = relativeEntry.split("/");
      const normalized = path.posix.normalize(relativeEntry);
      if (
        !relativeEntry ||
        path.posix.isAbsolute(entry) ||
        segments.some(segment => segment === "..")
      ) {
        return false;
      }
      if (normalized === LABELS_FILENAME) return true;
      if (IS_APPLE_SILICON) {
        return normalized === "coreml-runner" ||
          normalized === "model_fp16.mlmodelc" ||
          normalized.startsWith("model_fp16.mlmodelc/");
      }
      return normalized === ONNX_FILENAME;
    });
    const requiredEntries = IS_APPLE_SILICON
      ? ["coreml-runner", LABELS_FILENAME]
      : [ONNX_FILENAME, LABELS_FILENAME];
    const hasRequiredEntries = requiredEntries.every(entry =>
      normalizedEntries.includes(entry)
    );
    const hasUniqueEntries = new Set(normalizedEntries).size === normalizedEntries.length;
    const { stdout: archiveDetails } = await execFileAsync(
      "tar",
      ["-tvzf", downloadPath],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const safeEntryTypes = archiveDetails.split(/\r?\n/).filter(Boolean)
      .every(entry => entry[0] === "-" || (IS_APPLE_SILICON && entry[0] === "d"));
    if (
      !entries.length ||
      !safeEntries ||
      !hasRequiredEntries ||
      !hasUniqueEntries ||
      !safeEntryTypes
    ) {
      throw new Error("The BirdNET+ release archive contains unexpected files");
    }
    await execFileAsync("tar", ["-xzf", downloadPath, "-C", extractedDirectory]);
    const extractedLabels = path.join(extractedDirectory, LABELS_FILENAME);
    if (
      !fs.statSync(extractedLabels).isFile() ||
      fs.statSync(extractedLabels).size === 0
    ) {
      throw new Error("The BirdNET+ release archive contains missing or empty labels");
    }
    if (IS_APPLE_SILICON) {
      const extractedHelper = path.join(extractedDirectory, "coreml-runner");
      const extractedModel = path.join(extractedDirectory, "model_fp16.mlmodelc");
      if (!fs.statSync(extractedHelper).isFile() || !fs.statSync(extractedModel).isDirectory()) {
        throw new Error("The BirdNET+ Core ML release archive has an invalid layout");
      }
      fs.accessSync(extractedHelper, fs.constants.X_OK);
      if (fs.readdirSync(extractedModel).length === 0) {
        throw new Error("The BirdNET+ Core ML release archive contains an empty model");
      }
    } else {
      const extractedModel = path.join(extractedDirectory, ONNX_FILENAME);
      if (!fs.statSync(extractedModel).isFile() || fs.statSync(extractedModel).size === 0) {
        throw new Error("The BirdNET+ ONNX release archive contains a missing or empty model");
      }
    }

    fs.rmSync(cacheDirectory, { recursive: true, force: true });
    fs.renameSync(extractedDirectory, cacheDirectory);
    saveLatestModelTag(modelRoot, release.tag);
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

/**
 * Create the BirdNET inference session for the selected runtime and batch size.
 *
 * @param {string} model - Model identifier.
 * @param {string} backend - `webgpu` to prefer WebGPU, or another value to use CPU only.
 * @param {number} batchSize - Fixed batch dimension supplied to ONNX Runtime.
 * @param {string} modelCachePath - App model-cache directory under the user's data directory.
 * @param {(percent: number) => void} onDownloadProgress - Receives download progress percentages.
 * @param {(modelDirectory: string) => void} onModelAssetsReady - Called once verified files are cached.
 * @returns {Promise<void>} Resolves when the session is ready.
 */
async function loadModel(
  model,
  backend,
  batchSize,
  modelCachePath,
  onDownloadProgress,
  onModelAssetsReady
) {
  if (model === "birdnet+") {
    const modelDirectory = await ensureModelFiles(
      modelCachePath,
      onDownloadProgress
    );
    onModelAssetsReady(modelDirectory);
    if (IS_APPLE_SILICON) {
      const coreMLModelDirectory = path.join(modelDirectory, "model_fp16.mlmodelc");
      const helperPath = path.join(modelDirectory, "coreml-runner");
      runner = new CoreMLRunner(helperPath, coreMLModelDirectory);
      cancelled = false;
      return;
    }
    modelPath = path.join(modelDirectory, ONNX_FILENAME);
  } else {
    modelPath = path.resolve(__dirname, "../../BirdNET3/birdnet_gem_webgpu_fast.onnx")
      .replace("app.asar", "app.asar.unpacked");
  }

  const gpu = backend === 'webgpu';
  const providers = gpu ? ['webgpu'] : ['cpu'];
  const freeDimensionOverrides = { 'batch': batchSize };
  const preferredOutputLocation = {
    'predictions': 'cpu',
    'embeddings': 'cpu',
  }
  const threadOptions = { intraOpNumThreads:2, interOpNumThreads: 1 };
  const sessionOptions = { 
    executionProviders: providers,
    logSeverityLevel: DEBUG ? 0 : 3,
    ...threadOptions,
    executionMode: 'sequential',
    enableCpuMemArena: true,
    enableGraphCapture: true,
    graphOptimizationLevel: 'all',
    freeDimensionOverrides,
    preferredOutputLocation,
  };
  session = await ort.InferenceSession.create(modelPath, sessionOptions);
  cancelled = false;
}

/**
 * Handle model lifecycle, window-size, and prediction messages from the parent worker.
 *
 * Load requests post model metadata; prediction requests post ranked
 * results unless cancellation made them stale.
 *
 * @param {MessageEvent} e - Worker message containing the requested operation and payload.
 * @returns {Promise<void>} Resolves after the request is handled or its error is logged.
 */
onmessage = async (e) => {
  const data = e.data;
  const modelRequest = data.message;
  const worker = data.worker;
  modelPath = data.modelPath ?? modelPath;
  let response;
  try {
    switch (modelRequest) {
      case 'terminate': {
        cancelled = true;
        currentGeneration++;
        batchSize = data.batchSize || batchSize;
        backend = data.backend || backend;
        if (session) {
          try { await session.release() } catch (e) { console.error(e) }
          session = null;
        }
        runner?.close();
        runner = null;
        postMessage({message: 'terminated'})
        self.close()
        break;
      }
      case "change-window-size": {
        chunkLength = (runner ? 3 : data.windowSize) * sampleRate;
        break;
      }
      case "load": {
        if (!session && !runner) {
          const model = data.model;
          const usesCoreML = IS_APPLE_SILICON && model === "birdnet+";
          backend = usesCoreML ? "webgpu" : data.backend;
          batchSize = usesCoreML ? 16 : data.batchSize;
          chunkLength = (usesCoreML ? 3 : data.windowSize) * sampleRate;
          ensureBuffers(true);
          numClasses = model === 'birdnet+' ? 11725 : 11560;
          await loadModel(
            model,
            backend,
            batchSize,
            data.modelCachePath,
            percent => postMessage({
              message: "model-download-progress",
              percent,
              model: model === "birdnet+" ? "BirdNET+" : model,
              worker,
            }),
            modelAssetsPath => postMessage({
              message: "model-assets-ready",
              modelAssetsPath,
              worker,
            })
          );
          DEBUG && console.log(
              `Using backend: ${backend}`,`Model received load instruction. Using batch size ${batchSize}`
            );
        }
        postMessage({
        message: "model-ready",
        sampleRate,
        chunkLength,
        backend,
        worker,
        });

        break;
      }
      case "predict": {
          const {
            chunks,
            start,
            fileStart,
            file,
            worker,
            resetResults,
            queryMode,
            id,
            batchIndex
          } = data;
          const selection = !resetResults;
          if (cancelled) return;
          const myGeneration = currentGeneration;
          const result = await predictChunk(
            chunks,
            start,
            selection,
            queryMode
          );
          if (cancelled || myGeneration !== currentGeneration) {
            return; // Ignore stale results
          }
          response = {
            message: "prediction",
            id,
            file,
            result,
            fileStart,
            worker,
            selection,
            batchIndex
          };
          postMessage(response);
        }
        break;
    }
  } catch (error) {
    if (modelRequest === "load") {
      console.error("BirdNET model failed to load:", error);
      postMessage({ message: "model-error", error: { message: error.message }, worker });
    } else {
      console.error(error);
    }
  }
};


/**
 * Pack audio chunks into a fixed-width ONNX tensor, truncating or zero-padding each chunk.
 *
 * @param {Float32Array[]} audioArray - Audio chunks to place in the batch.
 * @returns {Float32Array} Audio data shaped as batch size by the model's sample count.
 */
const createAudioTensorBatch = (audioArray) => {
  ensureBuffers();
  inputData.fill(0); // clear stale samples/padding from previous batch
  for (let i = 0; i < audioArray.length; i++) {
    const audio = audioArray[i];
    const len = Math.min(audio.length, MODEL_SAMPLE_COUNT);
    inputData.set(audio.subarray(0, len), i * MODEL_SAMPLE_COUNT);
  }
  // audioArray.length < batchSize just leaves trailing rows zeroed — fine,
  // shape stays [batchSize, chunkLength] every time.
  return inputData; // SAME tensor instance every call, contents mutated in place
};

/**
 * Run inference for a batch of audio chunks and their sample offsets.
 *
 * @param {Float32Array[]} audioBuffer - Audio chunks to analyze.
 * @param {number[]} startSamples - Start offsets, in samples, for the chunks.
 * @param {boolean} selection - Whether to combine class scores across the selected audio.
 * @param {boolean} queryMode - Whether to return embeddings for query searches.
 * @returns {Promise<[number[], number[][], number[][], Float16Array[]]>} Timestamps, ranked class indices, probabilities, and embeddings.
 */
function predictChunk(audioBuffer, startSamples, selection, queryMode) {
    const prediction = predictionQueue.then(() => {
      const audioBatch = createAudioTensorBatch(audioBuffer);
      return predictBatch(audioBatch, startSamples, selection, queryMode);
    });
    predictionQueue = prediction.catch(() => {});
    return prediction;
}

/**
 * Run BirdNET+ inference and extract the five highest-scoring classes and a normalized embedding for each input.
 *
 * The `keys` array is converted in place from sample offsets to seconds.
 *
 * @param {Float32Array} audio - Batched audio samples in row-major order.
 * @param {number[]} keys - Sample offsets corresponding to the batch rows; converted to seconds in place.
 * @param {boolean} selection - Whether to combine class scores across the selected audio.
 * @param {boolean} queryMode - Whether to return embeddings for query searches.
 * @returns {Promise<[number[], number[][], number[][], Float16Array[]]>} Timestamps, ranked class indices, probabilities, and embeddings.
 */
async function predictBatch(audio, keys, selection, queryMode) {
    const length = keys.length;
    const batchedEmbeds  = Array.from({ length });
    const batchedIndices  = Array.from({ length });
    const batchedProbs  = Array.from({ length });
    let prediction;
    if (runner) {
      prediction = await runner.predict(audio, batchSize, MODEL_SAMPLE_COUNT);
    } else {
      const outputs = await session.run({
        input: new ort.Tensor("float32", audio, [batchSize, MODEL_SAMPLE_COUNT]),
      });
      prediction = {
        batch: batchSize,
        embeddings: outputs.embeddings.data,
        predictions: outputs.predictions.data,
      };
    }
    const {batch, embeddings: flatEmbeds, predictions: flatID} = prediction;
    const dim = flatEmbeds.length / batch;

    if (selection) {
      // Track the highest score seen for each class across all batch items.
      const maxLogits = new Float32Array(numClasses).fill(-Infinity);

      for (let b = 0; b < length; b++) {
        const offset = b * numClasses;
        const logits = flatID.subarray(offset, offset + numClasses);
        for (let c = 0; c < numClasses; c++) {
          const logit = logits[c];
          if (logit > maxLogits[c]) maxLogits[c] = logit;
        }
      }
      const top = topKProbs(maxLogits);
      const keysOut = [((keys[0] / sampleRate) * 1000) / 1000];
      let embeddings = [];
      if (queryMode) {
        embeddings = Array.from({length}, (_, b) => {
          const bOffset = b * dim;
          const queryEmbedding = new Float32Array(
            flatEmbeds.subarray(bOffset, bOffset + dim)
          );
          l2Normalize(queryEmbedding);
          const f16 = new Float16Array(dim);
          f16.set(queryEmbedding);
          return f16;
        });
      }
      return [keysOut, [top.idx], [top.probs], embeddings];
    }

    for (let b = 0; b < length; b++) {
      const offset = b * numClasses;
      const bOffset = b * dim;
      const scores = flatID.subarray(offset, offset + numClasses);
      const embedding = flatEmbeds.subarray(bOffset, bOffset + dim);
      const {probs, idx} = topKProbs(scores);
      batchedIndices[b] = idx;
      batchedProbs[b] = probs;
      l2Normalize(embedding);
      const f16 = new Float16Array(embedding.length);
      f16.set(embedding);   // automatic float32 → float16 conversion
      batchedEmbeds[b] = f16;
    }
    // convert keys to time strings once (not in the inner loop)
    for (let i = 0; i < keys.length; i++) {
      keys[i] = Math.round((keys[i] / sampleRate) * 1000) / 1000;
    }
    return [keys, batchedIndices, batchedProbs, batchedEmbeds];
}
/**
 * Select the five highest values and their indices in descending order.
 *
 * @param {Float32Array} probs - Class scores to rank.
 * @returns {{probs: number[], idx: number[]}} Ranked scores and their original indices.
 */
function topKProbs(probs) {
  // Initialise with first five values
  let p0 = probs[0], i0 = 0;
  let p1 = probs[1], i1 = 1;
  let p2 = probs[2], i2 = 2;
  let p3 = probs[3], i3 = 3;
  let p4 = probs[4], i4 = 4;

  // Find current minimum
  let minPos = 0;
  let minVal = p0;

  if (p1 < minVal) { minVal = p1; minPos = 1; }
  if (p2 < minVal) { minVal = p2; minPos = 2; }
  if (p3 < minVal) { minVal = p3; minPos = 3; }
  if (p4 < minVal) { minVal = p4; minPos = 4; }

  for (let i = 5; i < probs.length; i++) {
    const p = probs[i];

    if (p <= minVal)
      continue;

    // Replace current minimum
    switch (minPos) {
      case 0: p0 = p; i0 = i; break;
      case 1: p1 = p; i1 = i; break;
      case 2: p2 = p; i2 = i; break;
      case 3: p3 = p; i3 = i; break;
      case 4: p4 = p; i4 = i; break;
    }

    // Recompute minimum
    minPos = 0;
    minVal = p0;

    if (p1 < minVal) { minVal = p1; minPos = 1; }
    if (p2 < minVal) { minVal = p2; minPos = 2; }
    if (p3 < minVal) { minVal = p3; minPos = 3; }
    if (p4 < minVal) { minVal = p4; minPos = 4; }
  }

  // Sort descending (only five values)
  function swap(a, b) {
    switch ((a << 3) | b) {
      case 0b000001: if (p0 < p1) { [p0,p1]=[p1,p0]; [i0,i1]=[i1,i0]; } break;
      case 0b000010: if (p0 < p2) { [p0,p2]=[p2,p0]; [i0,i2]=[i2,i0]; } break;
      case 0b000011: if (p0 < p3) { [p0,p3]=[p3,p0]; [i0,i3]=[i3,i0]; } break;
      case 0b000100: if (p0 < p4) { [p0,p4]=[p4,p0]; [i0,i4]=[i4,i0]; } break;
      case 0b001010: if (p1 < p2) { [p1,p2]=[p2,p1]; [i1,i2]=[i2,i1]; } break;
      case 0b001011: if (p1 < p3) { [p1,p3]=[p3,p1]; [i1,i3]=[i3,i1]; } break;
      case 0b001100: if (p1 < p4) { [p1,p4]=[p4,p1]; [i1,i4]=[i4,i1]; } break;
      case 0b010011: if (p2 < p3) { [p2,p3]=[p3,p2]; [i2,i3]=[i3,i2]; } break;
      case 0b010100: if (p2 < p4) { [p2,p4]=[p4,p2]; [i2,i4]=[i4,i2]; } break;
      case 0b011100: if (p3 < p4) { [p3,p4]=[p4,p3]; [i3,i4]=[i4,i3]; } break;
    }
  }

  // Bubble-sort network for 5 elements
  swap(0,1); swap(0,2); swap(0,3); swap(0,4);
  swap(1,2); swap(1,3); swap(1,4);
  swap(2,3); swap(2,4);
  swap(3,4);

  return {
    probs: [p0, p1, p2, p3, p4],
    idx:   [i0, i1, i2, i3, i4]
  };
}

/**
 * Normalize a numeric vector to unit L2 length in place.
 *
 * Zero vectors are left unchanged.
 *
 * @param {Float32Array} vec - Vector to normalize.
 * @returns {Float32Array} The same vector instance.
 */
function l2Normalize(vec) {
  let sum = 0.0;
  // Compute squared norm
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sum += v * v;
  }
  const norm = Math.sqrt(sum);
  if (norm > 0) {
    const inv = 1.0 / norm;
    for (let i = 0; i < vec.length; i++) {
      vec[i] *= inv;
    }
  }
  return vec;
}
