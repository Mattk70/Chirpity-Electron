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
const execFileAsync = promisify(execFile);

const ONNX_FILENAME = "BirdNET+_V3.0_Global_12K_FP16_conv1d_powfix.onnx";
const COREML_ARCHIVE_FILENAME = "birdnet-plus-coreml-macos-arm64.tar.gz";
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

function getReleaseResponse(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.resume();
        if (redirects >= 10 || !response.headers.location) {
          reject(new Error("BirdNET+ download exceeded the redirect limit"));
          return;
        }
        const redirectedUrl = new URL(response.headers.location, url);
        const trustedHost = redirectedUrl.hostname === "github.com" ||
          redirectedUrl.hostname.endsWith(".githubusercontent.com");
        if (redirectedUrl.protocol !== "https:" || !trustedHost) {
          reject(new Error("BirdNET+ download redirected to an untrusted URL"));
          return;
        }
        getReleaseResponse(redirectedUrl, redirects + 1).then(resolve, reject);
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

// Create input tensor only once
function ensureBuffers(force) {
  if (!inputTensor || force) {
    inputData = new Float32Array(batchSize * MODEL_SAMPLE_COUNT);
    inputTensor = inputData;
  }
}


/**
 * Download and cache the platform-specific BirdNET+ runtime files from this app's GitHub release.
 *
 * @param {string} modelCachePath - App model-cache directory under the user's data directory.
 * @param {string} appVersion - Version of the app, used to pin the release asset.
 * @returns {Promise<string>} Path to the cached model directory.
 */
async function ensureModelFiles(modelCachePath, appVersion, onDownloadProgress = () => {}) {
  if (!modelCachePath) {
    throw new Error("BirdNET+ model cache path was not provided");
  }
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(appVersion || "")) {
    throw new Error(`Invalid app version for BirdNET+ model download: ${appVersion}`);
  }

  const releaseTag = `v${appVersion}`;
  const cacheDirectory = path.join(modelCachePath, "birdnet-plus", releaseTag);
  const modelFile = path.join(cacheDirectory, ONNX_FILENAME);
  const helperFile = path.join(cacheDirectory, "coreml-runner");
  const coreMLModelPath = path.join(cacheDirectory, "model_fp16.mlmodelc");
  const isReady = () => {
    try {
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
  };
 
  fs.mkdirSync(path.dirname(cacheDirectory), { recursive: true });
  if (isReady()) return cacheDirectory;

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
      if (isReady()) return cacheDirectory;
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
    if (isReady()) return cacheDirectory;
    const assetName = IS_APPLE_SILICON ? COREML_ARCHIVE_FILENAME : ONNX_FILENAME;
    const assetUrl = `https://github.com/Mattk70/Chirpity-Electron/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(assetName)}`;
    const downloadPath = path.join(stagingDirectory, assetName);
    let downloadedBytes = 0;
    let lastProgress = -1;
    const reportProgress = percent => {
      if (percent === lastProgress) return;
      lastProgress = percent;
      onDownloadProgress(percent);
    };
    reportProgress(0);
    const response = await getReleaseResponse(assetUrl);
    const expectedBytes = Number(response.headers["content-length"]);
    const countBytes = new Transform({
      transform(chunk, _encoding, callback) {
        downloadedBytes += chunk.length;
        const percent = expectedBytes > 0
          ? Math.min(99, Math.floor(downloadedBytes / expectedBytes * 100))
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
    if (expectedBytes > 0 && downloadedBytes !== expectedBytes) {
      throw new Error(`BirdNET+ download was incomplete (${downloadedBytes} of ${expectedBytes} bytes)`);
    }
    reportProgress(100);

    if (IS_APPLE_SILICON) {
      const extractedDirectory = path.join(stagingDirectory, "extracted");
      fs.mkdirSync(extractedDirectory);
      const { stdout: archiveEntries } = await execFileAsync(
        "tar",
        ["-tzf", downloadPath],
        { maxBuffer: 10 * 1024 * 1024 }
      );
      const entries = archiveEntries.split(/\r?\n/).filter(Boolean);
      const safeEntries = entries.every(entry => {
        const normalized = path.posix.normalize(entry.replace(/\/$/, ""));
        return !path.posix.isAbsolute(entry) &&
          (normalized === "coreml-runner" ||
            normalized === "model_fp16.mlmodelc" ||
            normalized.startsWith("model_fp16.mlmodelc/"));
      });
      const { stdout: archiveDetails } = await execFileAsync(
        "tar",
        ["-tvzf", downloadPath],
        { maxBuffer: 10 * 1024 * 1024 }
      );
      const safeEntryTypes = archiveDetails.split(/\r?\n/).filter(Boolean)
        .every(entry => entry[0] === "-" || entry[0] === "d");
      if (!entries.length || !safeEntries || !safeEntryTypes) {
        throw new Error("The BirdNET+ Core ML release archive contains unexpected files");
      }
      await execFileAsync("tar", ["-xzf", downloadPath, "-C", extractedDirectory]);
      const extractedHelper = path.join(extractedDirectory, "coreml-runner");
      const extractedModel = path.join(extractedDirectory, "model_fp16.mlmodelc");
      if (!fs.statSync(extractedHelper).isFile() || !fs.statSync(extractedModel).isDirectory()) {
        throw new Error("The BirdNET+ Core ML release archive has an invalid layout");
      }
      fs.accessSync(extractedHelper, fs.constants.X_OK);
      if (fs.readdirSync(extractedModel).length === 0) {
        throw new Error("The BirdNET+ Core ML release archive contains an empty model");
      }
    } else if (fs.statSync(downloadPath).size === 0) {
      throw new Error("The BirdNET+ ONNX release asset is empty");
    }

    fs.rmSync(cacheDirectory, { recursive: true, force: true });
    if (IS_APPLE_SILICON) {
      fs.renameSync(path.join(stagingDirectory, "extracted"), cacheDirectory);
    } else {
      fs.mkdirSync(cacheDirectory, { recursive: true });
      fs.renameSync(downloadPath, modelFile);
    }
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
 * @param {string} appVersion - Version of the app, used to pin the release asset.
 * @returns {Promise<void>} Resolves when the session is ready.
 */
async function loadModel(model, backend, batchSize, modelCachePath, appVersion, onDownloadProgress) {
  if (model === "birdnet+") {
    const modelDirectory = await ensureModelFiles(
      modelCachePath,
      appVersion,
      onDownloadProgress
    );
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
    'embeddings_out': 'cpu',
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
        chunkLength = data.windowSize * sampleRate;
        break;
      }
      case "load": {
        if (!session && !runner) {
          backend = data.backend;
          const model = data.model;
          batchSize = IS_APPLE_SILICON && model === "birdnet+"
            ? 16
            : data.batchSize;
          chunkLength = data.windowSize * sampleRate;
          ensureBuffers(true);
          numClasses = model === 'birdnet+' ? 11725 : 11560;
          await loadModel(
            model,
            backend,
            batchSize,
            data.modelCachePath,
            data.version,
            percent => postMessage({
              message: "model-download-progress",
              percent,
              model: model === "birdnet+" ? "BirdNET+" : model,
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
 * @returns {Promise<Array>} Processed timestamps, top class indices and probabilities, and embeddings.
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
 * Run BirdNET3 inference and extract the five highest-scoring classes and a normalized embedding for each input.
 *
 * The `keys` array is converted in place from sample offsets to seconds.
 *
 * @param {Float32Array} audio - Batched audio samples.
 * @param {number[]} keys - Sample offsets corresponding to the batch rows.
 * @returns {Promise<Array>} A tuple of timestamps, class-index arrays, probability arrays, and float16 embeddings.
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
        embeddings: outputs.embeddings_out.data,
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
