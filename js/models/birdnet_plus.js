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
const https = require("node:https");
const { pipeline } = require("node:stream/promises");
const tar = require("tar");
const { downloadReleaseAsset, ensureModelCache } = require("./model_cache");

const MODEL_REPOSITORY = "Mattk70/Chirpity-models";
const MODEL_RELEASES_URL = `https://api.github.com/repos/${MODEL_REPOSITORY}/releases/latest`;
const ONNX_FILENAME = "model_fp16_gpu.onnx";
const ONNX_ARCHIVE_FILENAME = "birdnet-plus-onnx.tar.gz";
const COREML_ARCHIVE_FILENAME = "birdnet-plus-coreml-macos-arm64.tar.gz";
const LABELS_FILENAME = "BirdNET+_V3.0_Global_12K_Labels.csv";
const IS_APPLE_SILICON = process.platform === "darwin" && process.arch === "arm64";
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
let modelLoadAbortController;

/**
 * Request a GitHub resource, following only HTTPS redirects to trusted GitHub hosts.
 *
 * @param {string|URL} url - Initial request URL.
 * @param {number} [redirects=0] - Number of redirects already followed.
 * @param {Object<string, string>} [headers={}] - Request headers, preserved only across same-host redirects.
 * @returns {Promise<import("node:http").IncomingMessage>} Successful HTTP response stream.
 * @throws {Error} If the request fails, returns a non-200 status, times out, or redirects to an untrusted host.
 */
function getReleaseResponse(url, redirects = 0, headers = {}, signal) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers, signal }, response => {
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
        const redirectedHeaders = { ...headers };
        if (redirectedUrl.hostname !== new URL(url).hostname) {
          for (const header of Object.keys(redirectedHeaders)) {
            if (header.toLowerCase() === "authorization") delete redirectedHeaders[header];
          }
        }
        getReleaseResponse(redirectedUrl, redirects + 1, redirectedHeaders, signal).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        const host = new URL(url).hostname;
        const rateLimitMessage =
          host === "api.github.com" && response.headers["x-ratelimit-remaining"] === "0"
            ? "; GitHub API rate limit exceeded"
            : "";
        const error = new Error(`BirdNET+ download failed (HTTP ${status} from ${host}${rateLimitMessage})`);
        error.statusCode = status;
        error.host = host;
        reject(error);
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

function getReleaseApiHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Chirpity-Electron",
  };
  const token = process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Fetch the latest stable BirdNET+ release and select this platform's archive.
 *
 * Validates the release tag, asset name, download URL, size, and optional SHA-256 digest.
 *
 * @returns {Promise<{tag: string, assetName: string, assetUrl: string, assetSize: number, assetDigest?: string}>} Validated release metadata.
 * @throws {Error} If GitHub cannot be reached or the latest release lacks a valid platform archive.
 */
async function getLatestModelRelease(signal) {
  const headers = getReleaseApiHeaders();
  let response;
  try {
    response = await getReleaseResponse(MODEL_RELEASES_URL, 0, headers, signal);
  } catch (error) {
    if (error.statusCode !== 401 || !headers.Authorization) throw error;
    const anonymousHeaders = { ...headers };
    delete anonymousHeaders.Authorization;
    response = await getReleaseResponse(MODEL_RELEASES_URL, 0, anonymousHeaders, signal);
  }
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
  const coreMLModelPath = path.join(cacheDirectory, "model_fp16.mlmodelc");
  try {
    if (!fs.statSync(labelsFile).isFile() || fs.statSync(labelsFile).size === 0) {
      return false;
    }
    if (IS_APPLE_SILICON) {
      if (!fs.statSync(coreMLModelPath).isDirectory()) {
        return false;
      }
      return fs.readdirSync(coreMLModelPath).length > 0;
    }
    return fs.statSync(modelFile).isFile() && fs.statSync(modelFile).size > 0;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

function getBundledCoreMLRunnerPath() {
  const modelDirectory = __dirname.replace(/app\.asar(?=\/)/, "app.asar.unpacked");
  return path.join(modelDirectory, "coreml-runner");
}

function assertBundledCoreMLRunner() {
  const helperPath = getBundledCoreMLRunnerPath();
  let helper;
  try {
    helper = fs.statSync(helperPath);
    fs.accessSync(helperPath, fs.constants.X_OK);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES") {
      throw new Error(`The bundled Core ML runner is missing or not executable: ${helperPath}`, {
        cause: error,
      });
    }
    throw error;
  }
  if (!helper.isFile() || helper.size === 0) {
    throw new Error(`The bundled Core ML runner is invalid: ${helperPath}`);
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
    inputData = new Float32Array(batchSize * chunkLength);
    inputTensor = inputData;
  }
}

async function installModelArchive(_release, archivePath, extractedDirectory, signal) {
  const entries = new Set();
  let hasUnexpectedEntries = false;
  const regularFileTypes = new Set(["File", "OldFile", "ContiguousFile", "SparseFile"]);
  const extractor = tar.extract({
    cwd: extractedDirectory,
    gzip: true,
    strict: true,
    filter: (entryPath, entry) => {
      const normalizedPath = path.posix.normalize(entryPath.replace(/\/$/, ""));
      const safeType =
        regularFileTypes.has(entry.type) ||
        (IS_APPLE_SILICON && entry.type === "Directory");
      if (entries.has(normalizedPath)) {
        hasUnexpectedEntries = true;
        return false;
      }
      if (isAppleDoubleMetadataEntry(entryPath)) {
        if (!regularFileTypes.has(entry.type)) {
          hasUnexpectedEntries = true;
          return false;
        }
        entries.add(normalizedPath);
        return false;
      }
      if (
        !isAllowedModelArchiveEntry(entryPath) ||
        !safeType
      ) {
        hasUnexpectedEntries = true;
        return false;
      }
      entries.add(normalizedPath);
      return true;
    },
  });
  await pipeline(fs.createReadStream(archivePath), extractor, { signal });

  const requiredEntries = IS_APPLE_SILICON
    ? ["model_fp16.mlmodelc", LABELS_FILENAME]
    : [ONNX_FILENAME, LABELS_FILENAME];
  if (
    hasUnexpectedEntries ||
    entries.size === 0 ||
    !requiredEntries.every(entry => entries.has(entry))
  ) {
    throw new Error("The BirdNET+ release archive contains unexpected files");
  }

  const extractedLabels = path.join(extractedDirectory, LABELS_FILENAME);
  if (
    !fs.statSync(extractedLabels).isFile() ||
    fs.statSync(extractedLabels).size === 0
  ) {
    throw new Error("The BirdNET+ release archive contains missing or empty labels");
  }
  if (IS_APPLE_SILICON) {
    const extractedModel = path.join(extractedDirectory, "model_fp16.mlmodelc");
    if (!fs.statSync(extractedModel).isDirectory()) {
      throw new Error("The BirdNET+ Core ML release archive has an invalid layout");
    }
    if (fs.readdirSync(extractedModel).length === 0) {
      throw new Error("The BirdNET+ Core ML release archive contains an empty model");
    }
  } else {
    const extractedModel = path.join(extractedDirectory, ONNX_FILENAME);
    if (!fs.statSync(extractedModel).isFile() || fs.statSync(extractedModel).size === 0) {
      throw new Error("The BirdNET+ ONNX release archive contains a missing or empty model");
    }
  }
}

function isAllowedModelArchiveEntry(entry, isAppleSilicon = IS_APPLE_SILICON) {
  const relativeEntry = entry.replace(/\/$/, "");
  const segments = relativeEntry.split("/");
  const normalized = path.posix.normalize(relativeEntry);
  if (
    !relativeEntry ||
    path.posix.isAbsolute(entry) ||
    entry.includes("\\") ||
    segments.some(segment => segment === "..")
  ) {
    return false;
  }
  if (normalized === LABELS_FILENAME) return true;
  if (
    !entry.endsWith("/") &&
    path.posix.dirname(normalized) === "." &&
    path.posix.extname(normalized).toLowerCase() === ".txt"
  ) {
    return true;
  }
  if (isAppleSilicon) {
    return normalized === "model_fp16.mlmodelc" ||
      normalized.startsWith("model_fp16.mlmodelc/");
  }
  return normalized === ONNX_FILENAME;
}

function isAppleDoubleMetadataEntry(entry) {
  const normalized = path.posix.normalize(entry.replace(/\/$/, ""));
  const basename = path.posix.basename(normalized);
  if (!basename.startsWith("._")) return false;
  const pairedPath = path.posix.join(path.posix.dirname(normalized), basename.slice(2));
  return isAllowedModelArchiveEntry(pairedPath);
}

/**
 * Get the verified BirdNET+ model directory, downloading the current release if needed.
 *
 * @param {string} modelCachePath - App model-cache directory under the user's data directory.
 * @param {(percent: number) => void} [onDownloadProgress] - Callback for download progress from 0 to 100.
 * @returns {Promise<string>} Path to the cached model directory.
 */
function ensureModelFiles(modelCachePath, onDownloadProgress = () => {}, signal) {
  if (IS_APPLE_SILICON) assertBundledCoreMLRunner();
  return ensureModelCache({
    modelCachePath,
    cacheName: "birdnet-plus",
    getLatestRelease: () => getLatestModelRelease(signal),
    isCacheReady: isModelCacheReady,
    downloadAsset: (release, destinationPath, onProgress) =>
      downloadReleaseAsset({
        release,
        destinationPath,
        getResponse: (url, downloadSignal) => getReleaseResponse(url, 0, {}, downloadSignal),
        onProgress,
        signal,
      }),
    installAsset: installModelArchive,
    onProgress: onDownloadProgress,
    signal,
  });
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
  onModelAssetsReady,
  signal
) {
  const modelDirectory = await ensureModelFiles(
    modelCachePath,
    onDownloadProgress,
    signal
  );
  if (modelLoadAbortController?.signal === signal) modelLoadAbortController = null;
  onModelAssetsReady(modelDirectory);
  if (IS_APPLE_SILICON) {
    const coreMLModelDirectory = path.join(modelDirectory, "model_fp16.mlmodelc");
    runner = new CoreMLRunner(getBundledCoreMLRunnerPath(), coreMLModelDirectory);
    try {
      await runner.predict(inputData, batchSize, chunkLength);
    } catch (error) {
      runner.close();
      runner = null;
      throw error;
    }
    cancelled = false;
    return;
  }
  modelPath = path.join(modelDirectory, ONNX_FILENAME);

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
      case "cancel-model-download": {
        modelLoadAbortController?.abort();
        break;
      }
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
        const nextChunkLength = (runner ? 3 : data.windowSize) * sampleRate;
        if (nextChunkLength !== chunkLength) {
          chunkLength = nextChunkLength;
          ensureBuffers(true);
        }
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
          const abortController = new AbortController();
          modelLoadAbortController = abortController;
          try {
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
              }),
              abortController.signal
            );
          } finally {
            if (modelLoadAbortController === abortController) modelLoadAbortController = null;
          }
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
      if (error.name === "AbortError") {
        postMessage({ message: "model-download-cancelled", worker });
        return;
      }
      console.error("BirdNET model failed to load:", error);
      postMessage({
        message: "model-error",
        error: { message: error.message, code: error.code },
        worker,
      });
    } else if (modelRequest === "predict") {
      console.error(error);
      postMessage({
        message: "prediction",
        id: data.id,
        error: error?.message || String(error),
        worker,
      });
    } else {
      console.error(error);
    }
  }
};


/**
 * Pack model-sized audio chunks into a fixed-width tensor, zero-padding shorter chunks.
 *
 * @param {Float32Array[]} audioArray - Audio chunks to place in the batch.
 * @returns {Float32Array} Audio data shaped as batch size by the model's sample count.
 */
const createAudioTensorBatch = (audioArray) => {
  ensureBuffers();
  inputData.fill(0); // clear stale samples/padding from previous batch
  for (let i = 0; i < audioArray.length; i++) {
    const audio = audioArray[i];
    if (audio.length > chunkLength) {
      throw new RangeError(`Audio input exceeds the ${chunkLength}-sample model window`);
    }
    inputData.set(audio, i * chunkLength);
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
      prediction = await runner.predict(audio, batchSize, chunkLength);
    } else {
      const outputs = await session.run({
        input: new ort.Tensor("float32", audio, [batchSize, chunkLength]),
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

    // Merge sort descending (only five values)
  

  const sorted = mergeSort(
    [p0, p1, p2, p3, p4],
    [i0, i1, i2, i3, i4]
  );
  return sorted;
}

function mergeSort(probs, idx) {
    if (probs.length <= 1)
      return { probs, idx };

    const mid = Math.floor(probs.length / 2);

    const left = mergeSort(probs.slice(0, mid), idx.slice(0, mid));
    const right = mergeSort(probs.slice(mid), idx.slice(mid));

    const sortedProbs = [];
    const sortedIdx = [];

    let i = 0, j = 0;

    while (i < left.probs.length && j < right.probs.length) {
      if (left.probs[i] >= right.probs[j]) {
        sortedProbs.push(left.probs[i]);
        sortedIdx.push(left.idx[i++]);
      } else {
        sortedProbs.push(right.probs[j]);
        sortedIdx.push(right.idx[j++]);
      }
    }

    while (i < left.probs.length) {
      sortedProbs.push(left.probs[i]);
      sortedIdx.push(left.idx[i++]);
    }

    while (j < right.probs.length) {
      sortedProbs.push(right.probs[j]);
      sortedIdx.push(right.idx[j++]);
    }

    return { probs: sortedProbs, idx: sortedIdx };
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
