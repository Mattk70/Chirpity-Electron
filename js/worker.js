/**
* @file Backbone of the app. Functions to process audio, manage database interaction
 * and interact with the AI models
 */

const { ipcRenderer } = require("electron");
const fs = require("node:fs");
const p = require("node:path");
const SunCalc = require("suncalc");
const ffprobe = require('@ffprobe-installer/ffprobe');
const ffmpeg = require("fluent-ffmpeg");
const { extractWaveMetadata, getWaveDuration } = require("./js/utils/metadata.js");
const ffmpegPath = require("@ffmpeg-installer/ffmpeg").path.replace(
  "app.asar",
  "app.asar.unpacked"
);
const ffprobePath = require('@ffprobe-installer/ffprobe').path.replace(
	'app.asar',
	'app.asar.unpacked'
);
ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);
const merge = require("lodash.merge");
import { WorkerState as State } from "./utils/state.js";
import {
  sqlite3,
  createDB,
  checkpoint,
  closeDatabase,
  Mutex,
  mergeDbIfNeeded,
  addNewModel,
  upgrade_to_v4
} from "./database.js";
import {createEmbeddingTable, storeEmbeddings, queryEmbeddings} from './embeddings.js';
import { customURLEncode, installConsoleTracking, trackEvent as _trackEvent } from "./utils/tracking.js";
import { onChartRequest, getIncludedLocations }  from "./components/charts.js";
import {PCMChunker, PredictionWritable, createMultiWorkerQueue, FileQueueManager} from './utils/streams.js';
const { NEW_TO_OLD_TAXONOMY } = require("./js/utils/new_to_old_taxonomy.js");

const { pipeline } = require("stream/promises");

const dbMutex = new Mutex();
const DATASET = false;
let DEBUG;
const IS_APPLE_SILICON = process.platform === "darwin" && process.arch === "arm64";
let SEEN_MODEL_READY = false;
let READY_MODEL_WORKERS = new Set();
let modelAssetsResolve;
let modelAssetsReject;
let METADATA = {};
let index = 0, predictionStart;
let sampleRate; // Should really make this a property of the model
let predictWorkers = [];
let modelLoadGeneration = 0;
let modelDownloadWorker = null;
let UI;
let initialiseResolve;
let initialiseReject;
let modelRuntimeResolve;
let modelRuntimeReject;
const i18nFiles = {
  en: ["file", "files"],
  fr: ["fichier", "fichiers"],
  es: ["archivo", "archivos"],
  de: ["Datei", "Dateien"],
  pt: ["arquivo", "arquivos"],
  nl: ["bestand", "bestanden"],
  sv: ["fil", "filer"],
  da: ["fil", "filer"],
  ru: ["файл", "файлы"],
  ja: ["ファイル", "ファイル"],
  zh: ["文件", "文件"],
};
let INITIALISED = new Promise((resolve, reject) => {
  initialiseResolve = resolve;
  initialiseReject = reject;
});
const EPSILON = 1e-5;
const generateAlert = ({
  message,
  type,
  autohide,
  variables,
  file,
  updateFilenamePanel,
  complete,
  history,
  model
}) => {
  UI.postMessage({
    event: "generate-alert",
    type: type || "info",
    message,
    autohide,
    variables,
    file,
    updateFilenamePanel,
    complete,
    history,
    model
  });
};

// Is this CI / playwright? Disable tracking
const isTestEnv = process.env.TEST_ENV;
isTestEnv || installConsoleTracking(() => [STATE.UUID, STATE.VERSION], "Worker");
const trackEvent = isTestEnv ? () => {} : _trackEvent;
// Implement error handling in the worker
self.onerror = function (message, file, lineno, colno, error) {
  trackEvent(
    {uuid: STATE.UUID, event: "Unhandled Worker Error", action: message, name: customURLEncode(error?.stack), version: STATE.VERSION}
  );
  // Return false not to inhibit the default error handling
  return false;
};

self.addEventListener("unhandledrejection", function (event) {
  // Extract the error message and stack trace from the event
  const errorMessage = event.reason?.message;
  const stackTrace = event.reason?.stack;

  // Track the unhandled promise rejection
  trackEvent(
    {uuid: STATE.UUID, event: "Unhandled Worker PR", action: errorMessage, name: customURLEncode(stackTrace), version: STATE.VERSION}
  );
});

self.addEventListener("rejectionhandled", function (event) {
  // Extract the error message and stack trace from the event
  const errorMessage = event.reason?.message;
  const stackTrace = event.reason?.stack;

  // Track the unhandled promise rejection
  trackEvent(
    {uuid: STATE.UUID, event: "Handled Worker PR", action: errorMessage, name: customURLEncode(stackTrace), version: STATE.VERSION}
  );
});

//Object will hold files in the diskDB, and the active timestamp from the most recent selection analysis.
const STATE = new State();

let WINDOW_SIZE = 3;
const SUPPORTED_FILES = [".wav",".flac",".opus",".m4a",".mp3",".mpga",".ogg",".aac",".mpeg",".mp4",".mov",];

let NUM_WORKERS;
let appPath,
  tempPath,
  BATCH_SIZE,
  batchesToSend = {};
let LIST_WORKER, QUEUE  = new FileQueueManager();
let processFilesInBatchesRunID = 0;

// Adapted from https://stackoverflow.com/questions/6117814/get-week-of-year-in-javascript-like-in-php
Date.prototype.getWeekNumber = function () {
  var d = new Date(
    Date.UTC(this.getFullYear(), this.getMonth(), this.getDate())
  );
  var dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000 + 1) / 7) * (48 / 52));
};


let predictionsReceived = {};
let diskDB, memoryDB;

let t0; // Application profiler

const setupFfmpegCommand = async ({
  file,
  start = 0,
  end = undefined,
  sampleRate = undefined,
  channels = 1,
  format = "s16le", //<= outputs audio without header
  additionalFilters = [],
  metadata = {},
  audioCodec = null,
  audioBitrate = null,
  audioQuality = null,
  outputOptions = [],
}) => {

  const command = ffmpeg("file:" + file)
    .format(format)
    .audioChannels(channels);
  // todo: consider whether to expose bat model training
  const training = false;
  if (STATE.model.includes('batpack')) { 
    // No sample rate is supplied when exporting audio.
    // If the sampleRate is 256k, Wavesurfer will handle the tempo/pitch conversion
    if ((training || sampleRate) && sampleRate !== 240_000) {
      const { getAudioMetadata } = await import("./models/training.js");
      const {bitrate} = await getAudioMetadata(file);
      const rate = Math.floor(bitrate/10)
      command.audioFilters([`asetrate=${rate}`]);
    }
    // if (training && !sampleRate){
    //   // We'll export dilated so we need to reset the duration:needs testing
    //   end = (end - start) / 10 + start;
    // }
  } 
  let duration = end - start;

  if (training && sampleRate !== 240_000) duration *= 10 // Dilate 10x for bat training
  
  additionalFilters.forEach(filter => command.audioFilters(filter))
    
  if (Object.keys(metadata).length) {
    metadata = Object.entries(metadata).flatMap(([k, v]) => {
      if (typeof v === "string") {
        // Escape special characters, including quotes and apostrophes
        v = v.replaceAll(" ", "_");
      }
      return ["-metadata", `${k}=${v}`];
    });
    command.addOutputOptions(metadata);
  }

  sampleRate && command.audioFilters([`aresample=${sampleRate}`]);
  // Set codec if provided
  if (audioCodec) command.audioCodec(audioCodec);

  // Set bitRate if provided
  if (audioBitrate) command.audioBitrate(audioBitrate);

  // Set quality if provided (for codecs that support it, like flac)
  if (audioQuality) command.audioQuality(audioQuality);

  // Add any additional output options
  if (outputOptions.length) command.addOutputOptions(...outputOptions);

  command.seekInput(start).duration(duration);
  if (DEBUG) {
    command.on("start", function (commandLine) {
      console.log("FFmpeg command: " + commandLine);
    });
  }
  command.on("error", function (err) {
    if (err.outputStreamError?.name !== 'AbortError') {
      console.warn("An ffmpeg error occurred:",  err.message);
    }
  });
  return command;
};

const updateBatches = (file, actualDuration, start, end) => {
  const metaDuration = METADATA[file].duration;
  if (STATE.model.includes('batpack')) actualDuration /= 10;
  if (start === 0 && end >= metaDuration && isFinite(actualDuration) && actualDuration + EPSILON < metaDuration) {
    // If we have a short file (header duration > processed duration)
    // *and* were looking for the whole file, we'll fix # of expected chunks here
    const before = batchesToSend[file]
    const after = getBatchesToSend(actualDuration);
    batchesToSend[file] = after;
    const diff = before - after;
    STATE.totalBatches -= diff;
    if (DEBUG && before > after) {
      if (fs.existsSync(file)) {
        console.warn(`File duration mismatch`, `File: ${file} ${diff}`)
        try {
          const meta = JSON.parse(METADATA[file].metadata);
          const firmware = meta?.guano?.['Firmware Version'];
          const model = meta?.guano?.Model;
          console.warn(`Firmware version: ${firmware}`, `Model: ${model}`);
        } catch {
          console.warn('Could not parse file metadata');
        }
      }
      else console.warn("File duration mismatch", "File missing");
    }
    METADATA[file].duration = actualDuration;
  }
};

const getSelectionRange = (file, start, end) => {
  const fileStart = METADATA[file]?.fileStart || 0;
  return {
    start: start * 1000 + fileStart,
    end: end * 1000 + fileStart,
  };
};

function resolveDatabaseFile(path) {
  const batDB = STATE.model.includes('batpack') ? 'bat_' : '';
  const newFile = p.join(path, `${batDB}archive_v2.sqlite`);
  if (fs.existsSync(newFile)) return newFile;
  const oldFile = p.join(path, 'archive.sqlite');
  if (!batDB && fs.existsSync(oldFile)) {
    try {
      fs.renameSync(oldFile, newFile);
      return newFile;
    } catch (error) {
      console.error("Failed to move  database file:", error);
      generateAlert({
        type: "error",
        message: `Failed to move database file: ${error.message}`
      });
      throw error // rethrow to prevent continuing with an old file
    }
  }
  return newFile; // does not exist yet
}

/**
 * Initialize or create the archive SQLite database, ensure schema and indices are current, and populate model-to-species ID mappings.
 *
 * Performs schema migrations and maintenance, aligns labels using modelPath, and notifies the UI about translation needs or existing records.
 *
 * @param {string} [modelPath] - Active model folder; BirdNET+ uses its downloaded labels CSV, while custom models use `labels.txt`.
 * @returns {sqlite3.Database} The opened or newly created archive database instance.
 */
async function loadDB(modelPath) {
  let pathExists;
  if (STATE.database.location) {
    pathExists = fs.existsSync(STATE.database.location);
    if (!pathExists) {
      generateAlert({ type: "error", message: 'noDBPath' });
    }
  }
  const path = pathExists ? STATE.database.location : appPath;
  DEBUG && console.log("Loading db " + path);
  const model = STATE.model;
  let modelID, needsTranslation;
  // Prevent downgrade corruption
  const file = resolveDatabaseFile(path);
  const dbExists = fs.existsSync(file);

  if (!dbExists) {
      DEBUG && console.log("No db file: ", file);
      try {
          diskDB = await createDB({file, dbMutex});
      } catch (error) {
        console.error("Error creating database:", error);
        generateAlert({
          type: "error",
          message: `Database creation failed: ${error.message}`
        });
        throw error;
      }
      DEBUG && console.log("DB created at : ", file);
  } else {
    diskDB = new sqlite3.Database(file);
    await diskDB.runAsync(`CREATE TABLE IF NOT EXISTS 
      confidence_overrides (speciesID INTEGER PRIMARY KEY, minConfidence INTEGER)`);
    
    const cols = await diskDB.allAsync(`PRAGMA table_info(locations)`);
    const hasRadius = cols.some(col => col.name === 'radius');
    if (!hasRadius) {
      await diskDB.runAsync(`ALTER TABLE locations ADD COLUMN radius INTEGER`);
    }
    DEBUG && console.log("Opened and cleaned disk db " + file);
  }
  const labelsFile = 'labels.txt';
  const labelsLocation = model === "birdnet+"
    ? p.join(modelPath, "BirdNET+_V3.0_Global_12K_Labels.csv")
    : modelPath ? p.join(modelPath, labelsFile) : null;
  [modelID, needsTranslation] = await mergeDbIfNeeded({diskDB, model, appPath, dbMutex, labelsLocation });
  try {
    const user_version_row = await diskDB.getAsync(`SELECT version FROM schema_version`);
    const user_version = user_version_row?.version ?? 0;
    if (user_version === 3) {
      await upgrade_to_v4(diskDB, dbMutex);
    }
  } catch (error) {
    // no schema_version table, catch it next time
    console.info("No schema_version table found in database.", error);
  }

  checkNewModel(modelID) && (STATE.modelID = modelID);

  diskDB.locale = STATE.locale;
  await diskDB.runAsync("VACUUM");
  await diskDB.runAsync("CREATE INDEX IF NOT EXISTS idx_records_modelID ON records(modelID)");
  await diskDB.runAsync("CREATE INDEX IF NOT EXISTS idx_species_modelID ON species(modelID)");
  await diskDB.runAsync("PRAGMA foreign_keys = ON");
  await diskDB.runAsync("PRAGMA journal_mode = WAL");
  await diskDB.runAsync("PRAGMA busy_timeout = 5000");
  if (needsTranslation){
    UI.postMessage({ event: "label-translation-needed", locale: STATE.locale });
  } else {
    await setLabelState({regenerate:true})
  }

  // Set mapping from model IDs to db species ids
  const speciesResults = await diskDB.allAsync(
    "SELECT id, classIndex, modelID FROM species ORDER BY id"
  );
  // Populate speciesMap for each model
  speciesResults.forEach(({ modelID, classIndex, id }) => {
    if (!STATE.speciesMap.has(modelID)) {
      STATE.speciesMap.set(modelID, new Map());
    }
    STATE.speciesMap.get(modelID).set(classIndex, id);
  });

  const row = await diskDB.getAsync("SELECT 1 FROM records LIMIT 1");
  if (row) {
    UI.postMessage({ event: "diskDB-has-records" });
  }
  return diskDB;
}

const getSplitChar = () => STATE.model === "perch v2" ? /[,~]/ : /[,_]/;
/**
 * Updates the application's species label list based on current inclusion filters.
 *
 * Retrieves all species labels from the database and caches them if regeneration is requested or labels are not yet loaded. Filters the labels according to the current inclusion list and sends the filtered labels to the UI.
 *
 * @param {Object} options
 * @param {boolean} options.regenerate - If true, forces reloading of labels from the database.
 */
async function setLabelState({ regenerate }) {
  if (regenerate || !STATE.modelLabelsMap) {
    DEBUG && console.log("Getting labels from disk db");
    const res = await diskDB.allAsync(
      `SELECT classIndex + 1 as id, sname || ',' || cname AS labels, modelID 
      FROM species WHERE modelID = ? ORDER BY id`, STATE.modelID
    );

    // Map from species ID to label
    STATE.modelLabelsMap = new Map(res.map(obj => [obj.id, obj.labels]));

    // Also keep a flat list of all labels (optional, if still useful for 'everything')
    STATE.modelLabels = res.map(obj => obj.labels);
  }

  const included = await getIncludedIDs(); // assumes array of species.id values

  STATE.filteredLabels = STATE.list === 'everything'
    ? STATE.modelLabels
    : included.map(id => STATE.modelLabelsMap.get(id)).filter(Boolean);

  UI.postMessage({ event: "labels", labels: STATE.filteredLabels });
}

async function upsertTag(tag) {
  const databases = [...new Set([memoryDB, diskDB].filter(Boolean))];
  if (!databases.length) return;

  await dbMutex.lock();
  try {
    const sameNameRows = await Promise.all(
      databases.map(db => db.getAsync("SELECT id FROM tags WHERE name = ?", tag.name))
    );
    const oldNameRows = tag.oldName && tag.oldName !== tag.name
      ? await Promise.all(
        databases.map(db => db.getAsync("SELECT id FROM tags WHERE name = ?", tag.oldName))
      )
      : [];
    let tagID = oldNameRows.find(Boolean)?.id ?? sameNameRows.find(Boolean)?.id;

    if (tagID === undefined) {
      const maxIDRows = await Promise.all(
        databases.map(db => db.getAsync("SELECT COALESCE(MAX(id), -1) AS id FROM tags"))
      );
      tagID = Math.max(-1, ...maxIDRows.map(row => Number(row?.id ?? -1))) + 1;
    }

    await Promise.all(databases.map(async (db, index) => {
      if (sameNameRows[index]) return;
      if (oldNameRows[index]) {
        await db.runAsync(
          "UPDATE tags SET name = ? WHERE id = ?",
          tag.name,
          oldNameRows[index].id
        );
        return;
      }
      await db.runAsync("INSERT OR IGNORE INTO tags (id, name) VALUES (?, ?)", tagID, tag.name);
    }));
  } finally {
    dbMutex.unlock();
  }
}


/**
 * Dispatches worker messages by action and performs the corresponding application operation, sending back UI events as needed.
 *
 * Expects the event's `data` to include an `action` string and any action-specific parameters; handles initialization, analysis/control commands, worker and model management, audio/file operations, DB updates, import/export, tagging, list/locale changes, and related UI notifications.
 * @param {Object} e - Message event whose `data` property contains an `action` field and associated parameters. 
 */
async function handleMessage(e) {
  const args = e.data;
  const action = args.action;
  DEBUG && console.log("message received", action);
  if (! ["_init_", "update-state", "create message port", "cancel-model-download"].includes(action)) {
    // Wait until _init_ or onLaunch completes before processing other messages
    await INITIALISED;
  }
  switch (action) {
    case "cancel-model-download": {
      if (modelDownloadWorker !== null) {
        predictWorkers[modelDownloadWorker]?.postMessage({ message: "cancel-model-download" });
      }
      break;
    }
    case "_init_": {
      let { model, batchSize, threads, backend, list, modelPath, windowSize } = args;
      const t0 = Date.now();
      STATE.detect.backend = backend;
      const restoreOptions = getModelRestoreOptions(args);
      try {
        await (async () => {
          LIST_WORKER = await spawnListWorker().catch(error => console.warn('Otherwise unhandled error spawning listworker', error.message));
          try {
            await onLaunch({
              model,
              batchSize,
              threads,
              backend,
              list,
              modelPath,
              windowSize
            });
          } catch (e) {
            if (e.name === "AbortError") {
              await terminateWorkers();
              await onLaunch(restoreOptions);
              UI.postMessage({
                event: "model-download-cancelled",
                restoredModel: restoreOptions.model,
              });
            } else {
              if (e.code !== "INSUFFICIENT_MODEL_DISK_SPACE") {
                generateAlert({message: `Model ${model} failed to load.`});
              }
              console.warn (`Model ${model} failed to load with ${backend} backend`, e.message || e)
            }
          }
        })();  
        initialiseResolve();        // resolve INITIALISED
      } catch (err) {
        console.error("Initialisation failed:", err.message);
        initialiseReject(err);      // propagate failure
      }
      break;
    }
    case "abort": {
      await onAbort(args);
      break;
    }
    case "analyse": {
      if (!predictWorkers.length) {
        generateAlert({
          type: "Error",
          message: "noLoad",
          variables: { model: STATE.model },
        });
        UI.postMessage({ event: "analysis-complete", quiet: true });
        break;
      }
      await onAnalyse(args);
      break;
    } 
    case "change-batch-size": {
      BATCH_SIZE = IS_APPLE_SILICON && STATE.model === "birdnet+"
        ? 16
        : args.batchSize;
      await onAbort({});
      await resetEstimates();
      break;
    }
    case "change-threads": {
      const threads = args.threads;
      const onnxGPU = ['birdnet+', 'perch v2'].includes(STATE.model) && STATE.detect.backend === 'webgpu';
      if (onnxGPU) return; // ONNX GPU models only work with 1 thread
      const desiredWorkers = getPredictWorkerCount(STATE.model, threads);
      const delta = desiredWorkers - predictWorkers.length;
      if (delta > 0) {
        spawnPredictWorkers(STATE.model, BATCH_SIZE, threads);
      } else {
        while (predictWorkers.length > desiredWorkers) {
          const worker = predictWorkers.pop();
          worker.terminate();
        }
        NUM_WORKERS = predictWorkers.length;
      }
      break;
    }
    case "change-mode": {
      const mode = args.mode;
      INITIALISED = await onChangeMode(mode);
      break;
    }
    case "change-window-size": {
      WINDOW_SIZE = IS_APPLE_SILICON && STATE.model === "birdnet+"
        ? 3
        : args.windowSize;
      predictWorkers.forEach(worker => worker.postMessage({ message: "change-window-size", windowSize: WINDOW_SIZE }));
      resetEstimates();
      break;
    }
    case "chart": {

      Object.assign(args, { diskDB, state: STATE, UI });
      await onChartRequest(args);
      break;
    }
    case "convert-dataset": {
      convertSpecsFromExistingSpecs();
      break;
    }
    case "create-dataset": {
      args.included = await getIncludedIDs();
      saveResults2DataSet(args);
      break;
    }
    case "delete": {
      await onDelete(args);
      break;
    }
    case "delete-confidence": {
      await onDeleteConfidence(args);
      break;
    }
    case "delete-species": {
      await onDeleteSpecies(args);
      break;
    }
    case "export-results": {
      args.format === 'summary'
      ? await getSummary(args) 
      : await getResults(args);
      break;
    }
    case "import-results": {
      const {importData} = require('./js/utils/importer.js');
      const {file, format} = args;
      const { lat, lon, place } = STATE;
      const defaultLocation = { defaultLat:lat, defaultLon:lon, defaultPlace:place };
      const result = await importData({db:memoryDB, file, format, defaultLocation, METADATA, setMetadata, UI })
        .catch(error => {
          const {message, variables} = error;
          generateAlert({message, type: 'error', variables})
          
        })
      if (result) {
        const {files, meta, missing} = result;
        if (missing.length) {
          const max = 5;
          const hasMore = missing.length > max;
          const variables = {
            error: missing.slice(0, max).join('<br>') + (hasMore ? '<br>…' : '')
          }
          generateAlert({message: 'noFile', type: 'warning', variables})
        }
        METADATA = meta;
        QUEUE.setFiles(await getFiles({
          files, 
          preserveResults:true, 
          checkSaved: false, 
          skipMetadataScan: true}), 'complete');
        await Promise.all([getSummary(), getResults()]);
      }
      UI.postMessage({ event: "clear-loading"})
      break;
    }
    case "file-load-request": {
      const {preserveResults, file, model} = args;
      index = 0;
      QUEUE.any('inProgress') && await onAbort({model});
      DEBUG && console.log("Worker received audio " + file);
      await loadAudioFile(args).catch((e) => {
        UI.postMessage({event: 'corrupt-file', file})
      });
      if (!preserveResults) {
        // Clear records from the memory db
        await memoryDB.runAsync("DELETE FROM records; VACUUM");
        // const mode = METADATA[file]?.isSaved ? "archive" : "analyse";
        // await onChangeMode(mode);
        // STATE.openFiles = [file];
      }
      break;
    }
    case "filter": {
      if (STATE.db) {
        args.cache = true;
        args.updateSummary &&
          (await getSummary({
            ...args,
            active: args.summaryActive ?? args.active,
          }));
        await getResults(args);
      }
      break;
    }
    case "find-time": {
      const time = args.time;
      await findTime(time);
      break;
    }
    case "find-similar": {
      await getEmbedding(args);
      break;
    }
    case "get-detected-species-list": {
      getDetectedSpecies();
      break;
    }
    case "get-valid-species": {
      getValidSpecies(args.file);
      break;
    }
    case "get-locations": {
      getLocations(args);
      break;
    }
    case "get-models": {
      getModels(args);
      break;
    }
    case "manage-files": {
      try {
        if (!diskDB) throw new Error("No archive database is loaded");
        const files = await diskDB.allAsync(`
          SELECT 
              f.id, f.name, f.archiveName,
              CASE WHEN f.archiveName IS NOT NULL THEN 1 ELSE 0 END AS archived,
              f.filestart, l.place as location
          FROM files f
          LEFT JOIN locations l ON f.locationID = l.id;`);
        UI.postMessage({ event: "database-files", files });
      } catch (error) {
        generateAlert({ type: "error", message: `File list failed: ${error.message}` });
        console.error(error);
      }
      break;
    }
    case "process-video":{
      onProcessVideo(args)
      break;
    }
    case "get-tags": {
      const result = await diskDB.allAsync("SELECT id, name FROM tags ORDER BY id");
      UI.postMessage({ event: "tags", tags: result, init: true });
      break;
    }
    case "delete-files": {
      try {
        const fileIDs = (args.fileIDs ?? [])
          .map(id => Number(id))
          .filter(id => Number.isInteger(id));
        if (!fileIDs.length) break;
        const result = await diskDB.runAsync(
          "DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))",
          JSON.stringify(fileIDs)
        );
        if (result?.changes) {
          const numberOfFiles = result.changes;
          const msg = i18nFiles[STATE.locale] || i18nFiles["en"];
          const message = numberOfFiles === 1 ? `1 ${msg[0]}` : `${numberOfFiles} ${msg[1]}`;
          getDetectedSpecies();
          generateAlert({
            message: "goodFilePurge",
            variables: { file: message },
          });
        }
      } catch (error) {
        generateAlert({ message: `File deletion failed: ${error.message}`, type: 'error' });
        console.error(error);
      }
      break;
    }
    case "update-files": {
      try {
        const fileIDs = (args.fileIDs ?? [])
          .map(id => Number(id))
          .filter(id => Number.isInteger(id));
        if (!fileIDs.length) break;
        const oldValue = args.oldValue;
        const newValue = args.newValue;
        const sql = `UPDATE files SET name = REPLACE(name, ?, ?)
            WHERE id IN (SELECT value FROM json_each(?))
              AND instr(name, ?) > 0`;
        const diskSql = `UPDATE disk.files SET name = REPLACE(name, ?, ?)
            WHERE id IN (SELECT value FROM json_each(?))
              AND instr(name, ?) > 0`;

        let result;
        await dbMutex.lock();
        try {
          await memoryDB.runAsync("BEGIN");
          const diskResult = await memoryDB.runAsync(diskSql, oldValue, newValue, JSON.stringify(fileIDs), oldValue);
          const memoryResult = await memoryDB.runAsync(sql, oldValue, newValue, JSON.stringify(fileIDs) , oldValue);

          if (diskResult.changes !== memoryResult.changes) {
            throw new Error(
              `Database mismatch: disk files changed=${diskResult.changes}, memory files changed=${memoryResult.changes}`
            );
          }

          await memoryDB.runAsync("COMMIT");
          result = memoryResult;
        } catch (error) {
          await memoryDB.runAsync("ROLLBACK");
          throw error;
        } finally {
          dbMutex.unlock();
        }

        if (result?.changes) {
          const numberOfFiles = result.changes;
          const msg = i18nFiles[STATE.locale] || i18nFiles["en"];
          const message = numberOfFiles === 1 ? `1 ${msg[0]}` : `${numberOfFiles} ${msg[1]}`;
          generateAlert({
            message: "goodFileUpdate",
            variables: { file: message },
          });
        } else {
          // oldValue not found in the selected files
          const numberOfFiles = result.changes;
          const msg = i18nFiles[STATE.locale] || i18nFiles["en"];
          const message = numberOfFiles === 1 ? `1 ${msg[0]}` : `${numberOfFiles} ${msg[1]}`;
          generateAlert({
            message: "noFileUpdate",
            variables: { file: message },
          });
        }
      } catch (error) {
        generateAlert({ message: `File update failed: ${error.message}`, type: 'error' });
        console.error(error);
      }
      break;
    }
    case "delete-tag": {
      try {
        const result = await diskDB.runAsync(
          "DELETE FROM tags where name = ?",
          args.deleted
        );
      } catch (error) {
        generateAlert({ message: `Label deletion failed: ${error.message}` });
        console.error(error);
      }
      break;
    }
    case "update-tag": {
      try {
        const tag = args.alteredOrNew;
        if (tag?.name) await upsertTag(tag);
        const result = await STATE.db.allAsync("SELECT id, name FROM tags ORDER BY id");
        UI.postMessage({ event: "tags", tags: result, init: false });
      } catch (error) {
        generateAlert({ message: `Tag update failed: ${error.message}` });
        console.error(error);
      }
      break;
    }
    case "get-valid-files-list": {
      await getFiles({files: args.files});
      break;
    }
    case "insert-manual-record": {
      await onInsertManualRecord(args);
      await Promise.all([
        getSummary({ species: args.speciesFiltered }),
        getResults({ position: args.position, species: args.speciesFiltered }),
      ]);
      STATE.db === memoryDB && UI.postMessage({ event: "unsaved-records" });
      break;
    }
    case "load-model": {
      modelLoadGeneration++;
      const restoreOptions = getModelRestoreOptions(args);
      const run = STATE.currentRun;
      if (run) {
        run.cancelled = true;
        run.abortController.abort();
        STATE.workerQueue?.cancelAll("Prediction aborted");
      }      
      await terminateWorkers();
      INITIALISED = onLaunch(args).catch(error =>
        recoverModelLoad(error, restoreOptions, args.model)
      );
      await INITIALISED;
      await resetEstimates();
      break;
    }
    case "expunge-model": {
      onDeleteModel(args.model)
      break;
    }
    case "post": {
      await uploadOpus(args);
      break;
    }
    case "purge-file": {
      onFileDelete(args.fileName);
      break;
    }
    case "compress-and-organise": {
      convertAndOrganiseFiles();
      break;
    }
    case "relocated-file": {
      onFileUpdated(args.originalFile, args.updatedFile);
      break;
    }
    case "save": {
      DEBUG && console.log("file save requested");
      await saveAudio(
        args.file,
        args.start,
        args.end,
        args.filename,
        args.metadata
      );
      break;
    }
    case "save2db": {
      await onSave2DiskDB(args);
      STATE.library.auto && convertAndOrganiseFiles();
      break;
    }
    case "set-location": {
      onSetLocation(args);
      break;
    }
    case "train-model":{
      const worker = predictWorkers[0];
      worker.postMessage({ message: "train-model", ...args });
      break;
    }
    case "update-buffer": {
      await loadAudioFile(args);
      break;
    }
    case "update-file-start": {
      await onUpdateFileStart(args);
      break;
    }
    case "update-list": {
      try {
        await diskDB.runAsync('DELETE FROM confidence_overrides');
      } catch (e) {
        // no table do nothing
        console.info('no confidence_overrides table?', e)
      }
      if (args.list === "custom") {
        const splitOn = STATE.model === 'perch v2' ? /[,~]/ : /[,_]/;
        for (let i = 0; i < args.customLabels.length; i++) {
          const value = args.customLabels[i];
          const line = i + 1;
          // If no delimiter match, it can't have 2 parts
          if (!splitOn.test(value)) {
            generateAlert({
              message: 'badListFormat',
              variables: { line, value },
              type: 'warning'
            });
            return;
          }
        }
        STATE.customLabels = args.customLabels;
        await createCustomListMap(args.customLabels, splitOn, args.member);
      }
      STATE.list = args.list;
      // Clear the LIST_CACHE & STATE.included keys to force list regeneration
      LIST_CACHE = {};
      STATE.included = {}
      STATE.globalOffset = 0;
      STATE.filteredOffset = {};
      STATE.detect.classes = args.classes || STATE.detect.classes;
      await INITIALISED;
      await setLabelState({regenerate:true});
      const species = args.species;
      resetStmts();
      args.refreshResults && (await Promise.all([getSummary({species}), getResults({species})]));
      break;
    }
    case "update-locale": {
      await onUpdateLocale(args.locale, args.labels, args.refreshResults);
      break;
    }
    case "update-summary": {
      await getSummary(args);
      break;
    }
    case "update-total-batches": {
      processFilesInBatches(args.files);
      break;
    }
    case "update-state": {
      const {path, temp, lat, lon, place, radius} = args;
      appPath = path || appPath;
      tempPath = temp || tempPath;
      if (lat !== undefined && lon !== undefined && place) {
        onSetLocation({ id: 0, lat, lon, place, radius });
      }
      // If we change the speciesThreshold, we need to invalidate any location caches
      if (args.speciesThreshold) {
        for (const key in STATE.included) {
          if (STATE.included[key]?.location) {
            STATE.included[key].location = {};
          }
        }
      }
      // likewise, if we change the "use local birds" setting we need to flush the migrants cache"
      if (args.local !== undefined) {
        for (const key in STATE.included) {
          if (STATE.included[key]?.nocturnal) {
            delete STATE.included[key].nocturnal;
          }
        }
      }
      // Clear cached SQL statements when changing an explore range (from datepicker.js),
      // location or sortOrder
      const resetKeys = ["location", "resultsSortOrder", "resultsMetaSortOrder"];
      if (
        args.explore ||
        resetKeys.some(key => Object.hasOwn(args, key)) ||
        Object.hasOwn(args.detect ?? {}, "nocmig")
      ) resetStmts();
            
      STATE.update(args);
      // Call new db functions when not initial state update (where UUID is sent)
      if (args.database && !args.UUID) {
        // load a new database
        diskDB = await loadDB(STATE.modelPath)
        // Create a fresh memoryDB to attach to it
        memoryDB = await createDB({file: null, diskDB, dbMutex})
        const db = STATE.mode === "analyse" ? memoryDB : diskDB;
        STATE.update({ db });
        invalidateLocations(-1); // invalidate all location caches
      }
      if (args.labelFilters) {
        const species = args.species;
        resetStmts();
        await Promise.all([
          getSummary({ species }),
          getResults({ species, offset: 0 }),
        ]);
      }
      DEBUG = STATE.debug;
      break;
    }
    default: {
      UI.postMessage("Worker communication lines open");
    }
  }
}

async function recoverModelLoad(error, restoreOptions, requestedModel) {
  const cancelled = error.name === "AbortError";
  if (!cancelled) {
    if (error.code !== "INSUFFICIENT_MODEL_DISK_SPACE") {
      generateAlert({ message: `Model ${requestedModel} failed to load.` });
    }
    console.warn(`Model ${requestedModel} failed to load`, error.message || error);
  }

  try {
    await terminateWorkers();
  } catch (recoveryError) {
    console.error("Could not stop workers after model load failure:", recoveryError);
  }
  try {
    await onLaunch(restoreOptions);
  } catch (recoveryError) {
    console.error(`Could not restore model ${restoreOptions.model}:`, recoveryError);
    generateAlert({
      type: "error",
      message: `Could not restore model ${restoreOptions.model}: ${recoveryError.message}`,
    });
  }

  UI.postMessage({
    event: cancelled ? "model-download-cancelled" : "model-load-failed",
    restoredModel: restoreOptions.model,
  });
}

function getModelRestoreOptions(requestedOptions) {
  if (
    STATE.model &&
    STATE.model !== requestedOptions.model &&
    predictWorkers.length
  ) {
    return {
      model: STATE.model,
      batchSize: BATCH_SIZE,
      threads: predictWorkers.length || NUM_WORKERS || 1,
      backend: STATE.detect.backend,
      modelPath: STATE.modelPath,
      windowSize: WINDOW_SIZE,
    };
  }
  return {
    model: "birdnet",
    batchSize: 8,
    threads: requestedOptions.threads || 1,
    backend: "tensorflow",
    windowSize: 3,
  };
}

ipcRenderer.on("new-client", async (event) => {
  [UI] = event.ports;
  UI.onmessage = handleMessage;
});

ipcRenderer.on("close-database", async () => {
  try {
    await checkpoint(diskDB);
    await closeDatabase(diskDB, STATE.database);
  } catch (error) {
    console.error("Error closing database:", error.message);
  } finally {
    diskDB = null;
    ipcRenderer.send("database-closed");
  }
});

/**
 * Creates a custom list mapping from species names to call types, along with optional date ranges and confidence thresholds.
 *
 * This function processes an array of custom label strings, each expected to contain species name, call type, optional start/end dates, and an optional confidence value, separated by a delimiter (comma or tilde depending on the model).
 * It validates the format of the start/end date values (expecting 'DD-MM') and the confidence value (expecting a number between 0 and 1), generating warnings for any malformed entries.
 * Valid entries are used to build a mapping of species base names to arrays of call type objects, which include the call type suffix, optional date range, and confidence threshold.
 * If the `member` parameter is false, date and confidence values are ignored and not included in the mapping.
 * @param {*} customLabels 
 * @param {*} member 
 */

async function createCustomListMap(customLabels, splitOn, member) {
  STATE.customLabelsMap = {};

  for (const line of customLabels) {
    let [_sname, cname, start, end, confidence] =
      line.split(splitOn).map(v => v.trim());

    if (!member) {
      start = undefined;
      end = undefined;
      confidence = undefined;
    } else {
      // Validate start/end
      if (
        (start && !/^\d{1,2}-\d{1,2}$/.test(start)) ||
        (end && !/^\d{1,2}-\d{1,2}$/.test(end))
      ) {
        const message =
          `Custom list start/end value malformed, it should be 'DD-MM': ${line}`;
        generateAlert({ message, type: 'warning' });
        console.warn(message);
        start = undefined;
        end = undefined;
      }

      // Validate confidence
      if (confidence && (isNaN(confidence) || confidence < 0 || confidence > 1)) {
        const message =
          `Custom list confidence value must be a number between 0 and 1: ${line}`;
        generateAlert({ message, type: 'warning' });
        console.warn(message);
        confidence = undefined;
      } else if (confidence) {
        await diskDB.runAsync(
          `
          INSERT OR IGNORE INTO confidence_overrides (speciesID, minConfidence)
          SELECT id, ?
          FROM species
          WHERE cname = ?
          `,
          Number(confidence) * 1000,
          cname
        );
      }
    }

    const { base, suffix } = cname
      ? parseCnames([cname])[0]
      : { base: null, suffix: null };

    if (!base) continue;

    if (!STATE.customLabelsMap[base]) {
      STATE.customLabelsMap[base] = [];
    }

    STATE.customLabelsMap[base].push({
      callType: suffix || '',
      start: start || null,
      end: end || null,
      confidence: confidence ? Number(confidence) * 1000 : null
    });
  }
  await checkCustomCnames();
}

async function checkCustomCnames(){
  const cnames = Object.keys(STATE.customLabelsMap);
  if (!cnames.length) return;
  const values = cnames.map(() => "(?)").join(", ");

  const rows = await STATE.db.allAsync(`
    WITH custom_cnames(cname) AS (
      VALUES ${values}
    )
    SELECT custom_cnames.cname
    FROM custom_cnames
    WHERE NOT EXISTS (
      SELECT 1
      FROM species s
      WHERE s.modelID = ${STATE.modelID}
      AND s.cname LIKE custom_cnames.cname || '%'
    )
  `, ...cnames);
  const missing = []
  for (const { cname } of rows) {
    missing.push(cname)
  }
  if (missing.length) {
    const cnames = ': ' + missing.join(', ');
    generateAlert({message: 'noSpecies', type:'warning', variables: {cname: cnames}, autohide: false})
  }
}

/**
 * Check whether every requested file is represented in the disk database.
 *
 * Files may match by their source name or by an archive-relative name. The
 * result is also posted to the UI; a missing database produces an alert and
 * returns `false`.
 *
 * @param {string[]} fileList - File paths or names to check.
 * @returns {Promise<boolean>} Whether all files were found.
 */
async function savedFileCheckAsync(fileList) {
  if (diskDB) {
    fileList = fileList.map(f => (METADATA[f]?.name || f));
    const library = STATE.library.location + p.sep;
    const newList = fileList.map(file => file.replace(library, ''));
    // detect which entries had the library prefix stripped
    const libraryFiles = newList.filter((item, i) => item !== fileList[i]);

    // Helper to run the count query against a given slice of names/libraryFiles
    const countSaved = async (names, libFiles) => {
      const query1 = `SELECT COUNT(*) AS count FROM files WHERE name IN (SELECT value FROM json_each(?))`;
      let query = query1;
      const parameters = [JSON.stringify(names)];

      if (libraryFiles.length) {
        query += ` OR archiveName IN (SELECT value FROM json_each(?))`;
        parameters.push(JSON.stringify(libFiles));
      }

      const result = await diskDB.getAsync(query, ...parameters);
      return result?.count || 0;
    };

    // 1. Quick check: first 10 files only
    const firstSliceSize = Math.min(10, fileList.length);
    const firstNames = fileList.slice(0, firstSliceSize);
    //  derive libraryFiles specific to this slice 
    const firstNewList = newList.slice(0, firstSliceSize);
    const firstLibFiles = firstNewList.filter((item, i) => item !== firstNames[i]);

    const firstCount = await countSaved(firstNames, firstLibFiles);

    if (firstCount < firstSliceSize) {
      UI.postMessage({
        event: "all-files-saved-check-result",
        result: false,
      });
      return false;
    }

    // 2. If the whole list was <= 10, we're already done
    if (fileList.length <= firstSliceSize) {
      UI.postMessage({
        event: "all-files-saved-check-result",
        result: true,
      });
      return true;
    }

    // 3. Otherwise, check the remaining files in one go
    const restNames = fileList.slice(firstSliceSize);
    const restNewList = newList.slice(firstSliceSize);
    const restLibFiles = restNewList.filter((item, i) => item !== restNames[i]);

    const restCount = await countSaved(restNames, restLibFiles);
    const allSaved = (firstCount + restCount) === fileList.length;

    UI.postMessage({
      event: "all-files-saved-check-result",
      result: allSaved,
    });
    return allSaved;
  } else {
    generateAlert({ type: "error", message: "dbNotLoaded" });
    return false;
  }
}

function setGetSummaryQueryInterval(threads) {
  const scaleFactor = Math.max(1, Math.floor(index / 1000));
  STATE.incrementor =
    STATE.detect.backend !== "tensorflow" ? threads * 10 * scaleFactor: threads * scaleFactor;
}

/**
 * Recalculate queued-file estimates using the current batch and window sizes.
 *
 * @returns {Promise<void>} Resolves after queued files have been reprocessed for estimation.
 */
async function resetEstimates() {
  // Update time estimates based on file information and current batch/window size
  const files = QUEUE.getAllPaths();
  await processFilesInBatches(files);
}
function findFileAtTime(timeMs) {
  const match = Object.entries(METADATA)
    .find(([_, data]) => {
      const start = data.fileStart;
      const end = start + (data.duration * 1000);
      return timeMs > start && timeMs < end;
    });

  if (!match) return [];

  const [file, data] = match;

  return [{
    file,
    offset: (timeMs - data.fileStart) / 1000
  }];
}

async function findTime(time) {
  let result = await STATE.db.allAsync(`
    SELECT
      name as file,
      (? - filestart) / 1000.0 AS offset
    FROM files
    WHERE filestart <= ?
      AND filestart + (duration * 1000) > ?;
  `, time, time, time);
  if (! result.length){
    result = findFileAtTime(time)
  }
  UI.postMessage({ event: "found-time", result });
}

/**
 * Switches the application to a new operational mode, initializing the in-memory database if needed and notifying the UI.
 *
 * If the mode is different from the current state, this function ensures the memory database is available, updates the application state to reflect the new mode, and posts a "mode-changed" event to the UI.
 *
 * @param {string} mode - The new mode to activate.
 */
async function onChangeMode(mode) {
  if (!memoryDB){
    memoryDB = await createDB({file: null, diskDB, dbMutex});
  }
  resetStmts()
  STATE.changeMode({
    mode: mode,
    disk: diskDB,
    memory: memoryDB,
  });
  UI.postMessage({ event: "mode-changed", mode: mode });
}


/**
 * Initialize application state, databases, and prediction workers for the specified model.
 *
 * Loads or creates the disk and memory databases as needed, sets the runtime sample rate and detection backend, updates global STATE with model and database info, regenerates label state, and waits for prediction workers to finish loading.
 *
 * @param {Object} options - Launch configuration.
 * @param {string} [options.model="chirpity"] - Model identifier; determines sample rate and which labels/species to load.
 * @param {number} [options.batchSize=32] - Number of audio samples per prediction batch.
 * @param {number} [options.threads=1] - Number of prediction worker threads to spawn.
 * @param {string} [options.backend="tensorflow"] - Detection backend to use.
 * @param {string} [options.modelPath] - Filesystem path containing model files and label definitions; used when adding a new model.
 * @param {number} [options.windowSize=3] - Analysis window in seconds, except for models with a fixed window.
 */

async function onLaunch({
  model = "chirpity",
  batchSize = 32,
  threads = 1,
  backend = "tensorflow",
  modelPath,
  windowSize = 3
}) {
  if (IS_APPLE_SILICON && model === "birdnet+") {
    backend = "webgpu";
    batchSize = 16;
    windowSize = 3;
  }
  SEEN_MODEL_READY = false;
  READY_MODEL_WORKERS = new Set();
  LIST_CACHE = {};
  const sampleRates = {
    chirpity: 24_000,
    nocmig: 24_000,
    'perch v2': 32_000,
    nighthawk: 22_050,
  };
  let perch = model === 'perch v2';
  const nighthawk = model === 'nighthawk';
  // Check correct perch model being used
  if (perch && ! fs.existsSync(p.join(modelPath, 'perch_v2.onnx'))) {
    let message = `<b>'perch_v2.onnx'</b> was not found in ${modelPath}. `;
    if (fs.existsSync(p.join(modelPath, '_internal'))){
      message += 'The version of Perch you have is not compatible with this version of Chirpity. '
    } 
    message += `You can download a working version from the <a href="https://chirpity.net#classifiers" target='_blank'>website</a>.
    For now, the BirdNET model will be loaded instead.`
    model = 'birdnet'; perch = false; modelPath = null;
    generateAlert({message, type:'error'})
  }
  const newWindowSize = perch ? 5 : nighthawk ? 1 : windowSize || 3;

  if (newWindowSize !== WINDOW_SIZE) {
    // Update totalBatches so time estimates remain accurate
    WINDOW_SIZE = newWindowSize;
    await resetEstimates();
  }

  const modelRuntimeReady = new Promise((resolve, reject) => {
    modelRuntimeResolve = resolve;
    modelRuntimeReject = reject;
  });
  modelRuntimeReady.catch(() => {});

  sampleRate = sampleRates[model] || 48_000;
  STATE.detect.backend = backend;
  BATCH_SIZE = batchSize;

  STATE.update({ model, modelPath });
  let modelAssetsReady;
  if (model === "birdnet+") {
    modelAssetsReady = new Promise((resolve, reject) => {
      modelAssetsResolve = resolve;
      modelAssetsReject = reject;
    });
  }
  const onnxGPU = (perch || ['birdnet+'].includes(model))
    && STATE.detect.backend === 'webgpu';
  threads = onnxGPU ? 1 : threads;
  if (modelAssetsReady) {
    spawnPredictWorkers(model, batchSize, threads);
    modelPath = await modelAssetsReady;
    if (!modelPath) {
      throw new Error("BirdNET+ model download completed without a cache directory");
    }
    STATE.update({ modelPath });
  }
  UI.postMessage({
    event: "model-assets-path",
    model,
    path: model === "birdnet+" ? modelPath : null,
  });
  const result = await diskDB?.getAsync('SELECT id FROM models WHERE NAME = ?', model)
  if (!result){
    // The model isn't in the db
    diskDB = await loadDB(modelPath); // load the diskdb with the model species added
  } else {
    STATE.modelID = result.id;
  }
  const {combine, merge} = STATE.detect;
  if (!memoryDB || !(combine || merge)){
    memoryDB = await createDB({file: null, diskDB, dbMutex}); // create new memoryDB
  } else if (!result){
    const labelsLocation = model === "birdnet+"
      ? p.join(modelPath, "BirdNET+_V3.0_Global_12K_Labels.csv")
      : modelPath ? p.join(modelPath, 'labels.txt') : null;
    const modelID = await addNewModel({model, db:memoryDB, dbMutex, labelsLocation});
    checkNewModel(modelID);
  }
  const db = STATE.mode === 'analyse'
    ? memoryDB
    : diskDB;
  STATE.update({ db });
  if (!modelAssetsReady) spawnPredictWorkers(model, batchSize, threads);
  await modelRuntimeReady;
}

function settleModelRuntime(error) {
  const settle = error ? modelRuntimeReject : modelRuntimeResolve;
  modelRuntimeResolve = null;
  modelRuntimeReject = null;
  if (error) settle?.(error);
  else settle?.();
}

/**
 * Validate a model load result and emit an error alert if loading failed.
 *
 * If `modelID` is not an integer, posts an error alert (with a specific message when
 * `modelID.code === "SQLITE_CONSTRAINT"`) and logs the message to the console.
 *
 * @param {number|Object} modelID - The model identifier on success, or an error-like object on failure.
 */
function checkNewModel(modelID){
  if (!Number.isInteger(modelID) ) {
    let message;
    if (modelID.code === "SQLITE_CONSTRAINT"){
      message = 'Model addition failed: There are duplicate species in the label file.';
    } else {
      message = `Cannot load model: ${modelID.message}.`;
    }
    message += ' <b>Remove the model to prevent further errors</b>.';
    // Show an error alert        
    generateAlert({
      type: "error",
      message
    });
    console.error(message);
    return false
  }
  return true
}

/**
 * Spawns a list worker and returns a function to interact with it.
 *
 * This asynchronous function creates a new Web Worker from "./js/models/geomodel.js" and waits until the worker signals it is ready
 * by sending a "list-model-ready" message. During initialization, if a "tfjs-node" message is received, it updates internal state and notifies the UI
 * about backend availability. Once the worker is ready, the function returns another function that sends a message to the worker under a mutex lock
 * and returns a Promise that resolves with the worker's response containing a result and supplemental messages.
 *
 * @returns {Function} A function that accepts a message as its argument and returns a Promise resolving to an object with the following properties:
 *   - result: The outcome of processing the sent message.
 *   - messages: Additional messages or status information from the worker.
 *
 * @throws {Error} Propagates errors encountered during worker initialization or message handling.
 */


async function spawnListWorker() {
  const worker_1 = await new Promise((resolve, reject) => {
    const worker = new Worker("./js/models/geomodel.js", { type: "module" });
    worker.onmessage = function (event) {
      // Resolve the promise once the worker sends a message indicating it's ready
      const message = event.data.message;

      if (message === "list-model-ready") {
        return resolve(worker);
      } else if (message === "tfjs-node") {
        STATE.hasNode = event.data.available;
        if (!event.data.available) {
          console.error(event.data.error);
          STATE.detect.backend = "webgpu";
        }
        UI.postMessage({ event: "tfjs-node", hasNode: STATE.hasNode });
      } else if (message === "no-onnx-gpu"){
        UI.postMessage({event: "no-onnx-gpu"})
        STATE.noOnnxGPU = true;
      } else if (message === 'onnxruntime-load-failure') {
        const {cause, model} = event.data;
        generateAlert({message: 'noDLL', type: 'error', variables: {cause: cause || '', model}});
        console.warn(`${model} load failure: `, cause);
      }
    };

    worker.onerror = function (error) {
      console.warn('Unexpected listworker error:', error.message || error)
      reject(error);
    };

  });
  const pendingRequests = new Map();
  let requestId = 0;
  worker_1.onmessage = function (event_1) {
    const { result, messages, message, requestId: responseRequestId, cause } = event_1.data;
    const pending = pendingRequests.get(responseRequestId);
    if (!pending) return;
    if (message === "your-list-sir") {
      pendingRequests.delete(responseRequestId);
      pending.resolve({ result, messages });
    } else if (message === "onnxruntime-load-failure" || message === "model-run-failure") {
      generateAlert({message: 'No Geomodel', type: 'warning'});
      console.warn(`List model ${message}:`, cause);
    }
  };
  worker_1.onerror = function (error_1) {
    pendingRequests.forEach(({ reject }) => reject(error_1));
    pendingRequests.clear();
  };

  return function listWorker(message_1) {
    return new Promise((resolve_1, reject_1) => {
      const currentRequestId = ++requestId;
      pendingRequests.set(currentRequestId, { resolve: resolve_1, reject: reject_1 });

      DEBUG && console.log("getting a list from the list worker");
      dbMutex
        .lock()
        .then(() => worker_1.postMessage({ ...message_1, requestId: currentRequestId }))
        .catch((error_1) => {
          pendingRequests.delete(currentRequestId);
          reject_1(error_1);
        })
        .finally(() => dbMutex.unlock());
    });
  };
}

/**
 * Generates a list of supported audio files, recursively searching directories.
 * Sends this list to the UI
 * @param {*} files must be a list of file paths
 */
const getFiles = async ({files, image, preserveResults, checkSaved = true, skipMetadataScan = false}) => {
  const supportedFiles = image ? [".png"] : SUPPORTED_FILES;
  let folderDropped = false;
  let filePaths = [];

  for (const path of files) {
    try {
      const stats = fs.lstatSync(path);
      if (!stats.isDirectory() && stats.size === 0) { 
        if (files.length === 1) {
          generateAlert({
            type: "warning",
            message: "corruptFile",
            variables: { files: path },
            autohide: false,
          });
        }
        continue; // skip empty files
      }
      if (stats.isDirectory()) {
        folderDropped = true;
        // Retrieve files in the directory and filter immediately
        const dirFiles = (await getFilesInDirectory(path)).filter(
          (file) =>
            supportedFiles.some((ext) => file.toLowerCase().endsWith(ext)) &&
            !p.basename(file).startsWith(".")
        );
        for (const file of dirFiles) {
          filePaths.push(file);
        }
      } else if (
        !p.basename(path).startsWith(".") &&
        supportedFiles.some((ext) => path.toLowerCase().endsWith(ext))
      ) {
        filePaths.push(path);
      }
    } catch (error) {
      if (error.code === "EACCES") {
        generateAlert({
          type: "error",
          message: `Permission Denied while attempting to access ${path}`,
        });
      } else {
        generateAlert({ type: "error", message: error.message });
      }
      throw error;
    }
  }
  STATE.openFiles = filePaths;
  if (!filePaths.length) {
    QUEUE.setFiles([]);
    UI.postMessage({ event: "files", filePaths: [], preserveResults, checkSaved });
    return filePaths;
  }
  const fileOrFolder = folderDropped ? "Open Folder(s)" : "Open Files(s)";
  trackEvent({uuid: STATE.UUID, event: "UI", action: "Drop", name: fileOrFolder, value: filePaths.length, version: STATE.VERSION});
  UI.postMessage({ event: "files", filePaths, preserveResults, checkSaved });
  const allSaved = checkSaved ? await savedFileCheckAsync(filePaths) : false;
  QUEUE.setFiles(filePaths);
  if (allSaved) {
    await onChangeMode("archive");
    if (STATE.detect.autoLoad){
      STATE.originalFiles = filePaths;
      await Promise.all([getSummary(), getResults()]);
    }
  } else if (!skipMetadataScan) {
    // Start gathering metadata for new files
    processFilesInBatches(filePaths, 10);
  }

  return filePaths;
};

/**
 * Process a list of files in concurrent batches to gather metadata and update aggregate state.
 *
 * Processes filePaths in groups of up to batchSize, invoking setMetadata for each file and accumulating
 * per-file durations into STATE.allFilesDuration and estimated batch counts into STATE.totalBatches.
 * Files that fail metadata extraction are skipped.
 *
 * @param {string[]} filePaths - Array of file paths to process.
 * @param {number} [batchSize=20] - Maximum number of files to process concurrently per batch.
 */
async function processFilesInBatches(filePaths, batchSize = 20) {
  const runId = ++processFilesInBatchesRunID;
  const isStale = () => runId !== processFilesInBatchesRunID;
  STATE.totalBatches = 0;
  STATE.allFilesDuration = 0;
  const t0 = Date.now();
  for (let i = 0; i < filePaths.length; i += batchSize) {
    if (isStale()) {
      DEBUG && console.log(`Run ${runId} superseded — stopping before batch at ${i}`);
      return;
    }
    const batch = filePaths.slice(i, i + batchSize);
    // Run the batch in parallel
    const results = await Promise.all(
      batch.map(file =>
        setMetadata({ file }).then(fileMetadata => {
          if (isStale()) return fileMetadata;
          const duration = fileMetadata.duration || 0;
          STATE.allFilesDuration += duration;
          STATE.totalBatches += getBatchesToSend(duration);
          return fileMetadata;
        }).catch ((_e) => {
          console.warn(`Failed to get metadata for file: ${file}`);
          if (!isStale()) QUEUE.setStatus(file, 'invalid')
          return null; 
        }
      ))
    );
    if (isStale()) return; // check again after the await
    DEBUG && console.log(`Processed ${i + results.length} of ${filePaths.length}`);
  }
  if (isStale()) return;
  if (QUEUE.any('invalid')) {
    generateAlert({
      type: "warning",
      message: "corruptFile",
      variables: { files: '<br>' + QUEUE.getAllPaths('invalid').join("<br>") },
      autohide: false,
    });
  }
  DEBUG && console.log(`All files processed in ${Date.now() - t0}ms`);
}

const getFilesInDirectory = async (dir) => {
  const files = [];
  const stack = [dir];
  const { readdir } = require("node:fs/promises");
  while (stack.length) {
    const currentDir = stack.pop();
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "EPERM" || err.code === "EACCES") {
        console.warn(`Skipping unreadable folder due to permissions: ${currentDir}`);
        continue; // skip this folder and move on
      } else {
        throw err; // rethrow other errors
      }
    }    
    for (const dirent of dirents) {
      const path = p.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(path);
      } else {
        const filename = p.basename(path);
        filename.startsWith(".") || files.push(path);
      }
    }
  }
  return files;
};

/**
 * Constructs an SQL filter clause and parameter list for file record queries based on date range and application mode.
 *
 * If a date range is provided, filters records by `dateTime` between the specified start (inclusive) and end (exclusive) values.
 * In "archive" mode, filters records where the file name or archive name matches entries in the current analysis file list, adjusting paths as needed.
 * In "analyse" mode, filters by file name if applicable.
 *
 * @param {Object} [range] - Optional date range for filtering.
 * @param {(number|string)} range.start - Inclusive start of the date range.
 * @param {(number|string)} range.end - Exclusive end of the date range.
 * @returns {Array<string | any[]>} An array containing the SQL condition string and its associated parameter values.
 */
function getFileSQLAndParams(range) {
  const params = [];
  let SQL = "";
  if (range?.start) {
    // Prioritise range queries
    SQL += " AND dateTime >= ? AND dateTime < ? ";
    params.push(range.start, range.end);
  } else {
    const files = QUEUE.getAllPaths();
    if (!files.length) {
      console.warn('getFileSQLAndParams', 'QUEUE.getAllPaths() returned 0 files')
      SQL += " AND 1 = 0 ";
      return [SQL, params];
    }
    const fileParams = JSON.stringify(files);
    SQL += ` AND ( file IN  (SELECT value FROM json_each(?)) `;
    const originalFiles = files.map((item) => (METADATA[item]?.name || item));
    STATE.originalFiles = originalFiles;
    params.push(fileParams);
    SQL += ` OR archiveName IN  (SELECT value FROM json_each(?)) ) `;

    const archivePath = STATE.library.location + p.sep;
    const archive_names = files.map((item) => item.replace(archivePath, ""));
    const archiveParams = JSON.stringify(archive_names);
    params.push(archiveParams);
  }
  return [SQL, params];
}


/**
 * Parse an array of CNAMES into objects with full, base, and suffix components.
 *
 * @param {string[]} cnames - Names that may include a trailing parenthesized suffix or a trailing hyphen (e.g. "Species (call)" or "Species -").
 * @returns {Array<{ full: string, base: string, suffix: string|undefined }>} Array of objects where:
 *  - `full` is the original cname,
 *  - `base` is the cname with any trailing parenthesized suffix removed and trimmed,
 *  - `suffix` is the matched trailing part (including surrounding parentheses or the hyphen) or `undefined` if none.
 */
function parseCnames(cnames) {
  return cnames.map(cname => {
    const match = cname.match(/^(.*?)(\s*\(.*\)|-)?$/);
    return {
      full: cname,
      base: match[1].trim(),
      suffix: match[2]
    };
  });
}


/**
 * Map CNAMES (including variants with suffixes like " (call)" or " (fc)") to species IDs for the current model.
 * @param {string[]} cnames - CNAMES to resolve; elements may include suffixes (e.g., "Species (call)").
 * @returns {number[]} Matching species IDs for STATE.modelID; an empty array if no matches.
 */
async function getMatchingIds(cnames) {
  const parsed = parseCnames(cnames);

  // Collect all possible cname values
  const nameSet = new Set();
  for (const { full, base, suffix } of parsed) {
    nameSet.add(full);
    if (suffix && suffix !== "-") nameSet.add(base);
  }
  if (nameSet.size === 0) return [];
  const names = [...nameSet];
  const results = [];
  const restrictToModel = STATE.detect.combine || STATE.detect.merge ? "" : ` modelID = ${STATE.modelID} AND `;
  const query = `SELECT id FROM species
    WHERE ${restrictToModel} cname IN (SELECT value FROM json_each(?))
  `;
  const rows = await STATE.db.allAsync(query, JSON.stringify(names));
  results.push(...rows.map(r => r.id));
  return results;
}

/**
 * Build an SQL fragment and bound value that filter species for the active list.
 *
 * For the `birds` and `Animalia` lists, the resolved list is treated as an
 * exclusion. Manual records remain included regardless of the list.
 *
 * @param {string} [file] - File whose location and week should determine a location-based list.
 * @returns {Promise<{SQL: string, param: string}|string>} SQL and its JSON-array parameter, or an empty string when an exclusion list removes nothing.
 */
async function getSpeciesSQLAsync(file){
  let SQL = "", param = '';
  const {list, modelLabels} = STATE;
  let typeOfList = 'Included';
  // If we don't have a file, use the first analysed file if available
  file ??=
    QUEUE.getAllPaths('pending')[0] ??
    QUEUE.getAllPaths('inProgress')[0] ??
    QUEUE.getAllPaths('complete')[0];
  if (list !== 'everything') {
    let included = await getIncludedIDs(file);
    // Get the speciesID for relevant models
    // json is fastest here
    const limitToModel = STATE.detect.combine || STATE.detect.merge ? "" : ` AND modelID = ${STATE.modelID} `;
    const query = `
      SELECT cname FROM species 
      WHERE classIndex + 1 IN (SELECT value FROM json_each(?))
      ${limitToModel}
    `;
    const jsonResult = await STATE.db.allAsync(query, JSON.stringify(included));
    const cnames = jsonResult.map(row => row.cname);
    included = cnames.length ? await getMatchingIds(cnames) : [-1];
    DEBUG &&
      console.log(typeOfList, included.length, "# labels", modelLabels.length);
    SQL = ` AND (s.id IN (SELECT value FROM json_each(?)) OR r.modelID = 0) `; // always include records with modelID 0 (manual records)
    param = JSON.stringify(included);
  }
  return {SQL, param}
}

/**
 * Apply application-state filters (date/file range, labels, species/list selection, daylight, and location) to a SQL WHERE fragment.
 *
 * If no explicit range is provided and the app is in "explore" mode, the explore.range is used. When caller is `'results'` and a selection exists, a file filter is applied instead of the species filter.
 *
 * @param {string} stmt - Base SQL fragment to augment.
 * @param {Object} [range] - Optional time range to constrain results (overrides explore.range when provided).
 * @param {string} [caller] - Caller context that can alter behavior (e.g., `'results'` applies selection-based file filtering).
 * @returns {Array} A two-element array: [augmented SQL string, ordered parameters array] for use with a prepared statement.
 */

async function addQueryQualifiers(stmt, params, range, caller) {
  const {mode, explore, labelFilters, detect, location, selection} = STATE;
  
  
  range ??= mode === "explore" ? explore.range : undefined;
  if (mode === 'archive' || range?.start){
    const [SQLtext, fileParams] = getFileSQLAndParams(range);
    (stmt += SQLtext), params.push(...fileParams);
  }
  if (labelFilters.length) {
    stmt += ` AND tagID in (SELECT value FROM json_each(?)) `;
    params.push(JSON.stringify(labelFilters));
  }
  if (selection && caller === 'results') {
    // Only ever 1 file in Queue
    const selectedFile = QUEUE.getAllPaths()[0]
    if (selectedFile) {
      stmt += ` AND file = ? `;
     params.push(selectedFile);
    } else {
      stmt += ` AND 1 = 0 `;
    }
  } 
  const res = await getSpeciesSQLAsync();
  stmt += res.SQL;
  if (res.SQL) params.push(res.param);
  
  if (detect.nocmig) {
    stmt += ` AND isDaylight = ${detect.nocmig === 'day' ? 1 : 0} `;
  }
  if (location !== undefined) {
    const {lat, lon} = location;
    const locations = await getIncludedLocations(diskDB, lat,lon)
    const ids = locations.map(l => l.id);
    stmt +=  " AND (locationID IN (" + ids.join(',') + ") ";
    if (ids.includes(0)) stmt +=  " OR locationID IS NULL";
    stmt += ") ";
  }
  return [stmt, params];
}

const prepSummaryStatement = async () => {
  const { detect } = STATE;
  const topRankin = detect.topRankin;
  const customList = STATE.list === 'custom';

  const partition = detect.merge ? '' : ', r.modelID';
  let summaryStatement = `
    WITH ranked_records AS (
        SELECT r.fileID, r.position, r.position * 1000 + f.filestart as dateTime, r.confidence, f.name as file, f.archiveName, cname, sname, classIndex, COALESCE(callCount, 1) as callCount, isDaylight, tagID, r.modelID
        ${customList ? '' : `, RANK() OVER (PARTITION BY fileID${partition}, r.position ORDER BY r.confidence DESC) AS rank`}
        FROM records r
        JOIN files f ON f.id = r.fileID
        JOIN species s ON s.id = r.speciesID
        WHERE confidence >=  ? `;

  const param = (STATE.list === "custom" ? [0] : [detect.confidence])
  let [stmt, params] = await addQueryQualifiers(summaryStatement, param);
  
  summaryStatement = stmt;
  summaryStatement += `
    )
    SELECT fileID, position, cname, sname, confidence AS score, dateTime AS timestamp, callCount, modelID
    FROM ranked_records
    ${customList ? '' : 'WHERE ranked_records.rank <= ?'}`;
  customList || params.push(topRankin);

  return {sql: summaryStatement, params};
};


const prepResultsStatement = async (
  species,
  limit,
  offset,
  topRankin,
  format
) => {
  const {mode, list, explore, resultsMetaSortOrder, resultsSortOrder, detect, selection} = STATE;
  const partition = detect.merge ? '' : ', r.modelID'; 
  const confidence = list === "custom" ? 0 : detect.confidence;
  const param = [confidence];

  let resultStatement = `
    WITH ranked_records AS (
        SELECT 
        r.position * 1000 + f.filestart as dateTime, 
        f.duration, 
        f.filestart, 
        fileID,
        f.name as file,
        f.archiveName,
        f.locationID,
        r.position, 
        r.speciesID,
        models.name as modelName,
        models.id as modelID,
        s.sname,
        s.cname,
        s.classIndex,
        r.confidence as score, 
        tagID,
        tags.name as label, 
        r.comment, 
        r.end,
        r.callCount,
        r.isDaylight,
        r.reviewed,
        RANK() OVER (PARTITION BY fileID${partition}, r.position ORDER BY r.confidence DESC) AS rank
        FROM records r
        JOIN species s ON r.speciesID = s.id 
        JOIN files f ON r.fileID = f.id 
        JOIN models ON r.modelID = models.id
        LEFT JOIN tags ON r.tagID = tags.id
        WHERE confidence >= ?
        `;
  // // Prioritise selection ranges
  const range = selection?.start
    ? selection
    : mode === "explore"
    ? explore.range
    : null;

  let [stmt, params] = await addQueryQualifiers(resultStatement, param, range, 'results');
  resultStatement = stmt;

  resultStatement += ` )
    SELECT 
    dateTime, 
    dateTime as timestamp,
    score,
    duration, 
    filestart, 
    file,
    archiveName,
    fileID,
    position, 
    speciesID,
    modelName as model,
    modelID,
    sname, 
    cname, 
    score,
    tagID,
    label, 
    comment,
    end,
    callCount,
    isDaylight,
    reviewed,
    rank
    FROM 
    ranked_records 
    WHERE (? IS NULL OR cname = ?) AND rank <= ? `;
  params.push(species, species, topRankin);

  // Because custom list doesn't limit the results, it can get v slow when the archive is large.
  // But, we can use the limit clause if the user is not using a custom list
  const noLimit = limit === Infinity;
  const limitClause = noLimit  ? " " : " LIMIT ?  OFFSET ? ";
  noLimit || params.push(limit, offset);
  const metaSort = resultsMetaSortOrder
    ? `${resultsMetaSortOrder}, `
    : "";
  resultStatement += format ==='audio'
    ? ` ORDER BY RANDOM() ${limitClause}`
    : ` ORDER BY ${metaSort}  ${resultsSortOrder} ${limitClause}`;
  
  return {sql: resultStatement, params};
};



/**
 * Retrieves and merges metadata for a list of audio files from the database and in-memory cache.
 *
 * For each file name, fetches file details, associated location, and per-day durations from the database, then merges these with any existing in-memory metadata. Returns an object keyed by file name containing the combined metadata.
 *
 * @param {string[]} fileNames - List of audio file names to retrieve metadata for.
 * @returns {Promise<Object>} An object mapping each file name to its metadata, including duration, start time, location, and completion status.
 */
async function updateMetadata(fileNames) {
  const finalResult = {};

  // Strip library location prefix if present
  let names = fileNames;
  if (STATE.library.location) {
    const prefix = STATE.library.location + p.sep;
    names = names.map(fileName => fileName.replace(prefix, ''));
  }

  const namesJSON = JSON.stringify(names);

  // 1. Get files and locations — match against name OR archiveName using json_each twice
  const fileQuery = `
      SELECT 
          f.id,
          f.name,
          f.archiveName,
          f.duration,
          f.filestart as fileStart,
          f.metadata,
          f.locationID,
          l.lat,
          l.lon
      FROM files f
      LEFT JOIN locations l ON f.locationID = l.id
      WHERE f.name IN (SELECT value FROM json_each(?))
         OR f.archiveName IN (SELECT value FROM json_each(?))
  `;

  const fileRows = await diskDB.allAsync(fileQuery, namesJSON, namesJSON);

  if (fileRows.length > 0) {
    // Extract file IDs for duration query
    const fileIDs = fileRows.map(row => row.id);
    const fileIDsJSON = JSON.stringify(fileIDs);

    // 2. Get durations
    const durationQuery = `
        SELECT day, duration, fileID 
        FROM duration 
        WHERE fileID IN (SELECT value FROM json_each(?))
    `;
    const durationRows = await diskDB.allAsync(durationQuery, fileIDsJSON);

    // 3. Organise durations by fileID
    const durationMap = {};
    durationRows.forEach(row => {
      if (!durationMap[row.fileID]) durationMap[row.fileID] = {};
      durationMap[row.fileID][row.day] = row.duration;
    });

    // 4. Build object keyed by file name
    fileRows.forEach(row => {
      let { id, name, archiveName, duration, fileStart, metadata, locationID, lat, lon } = row;

      const complete = !!duration && !!fileStart;
      finalResult[name] = {
        archiveName,
        duration,
        fileStart,
        metadata,
        locationID,
        dateDuration: durationMap[id] || {},
        lat,
        lon,
        isSaved: true,
        isComplete: complete
      };
    });
  }
  // 5. Merge with METADATA
  for (const [fileName, metadataObj] of Object.entries(METADATA)) {
    if (finalResult[fileName]) {
      finalResult[fileName] = {
        ...finalResult[fileName],
        ...metadataObj
      };
    } else {
      finalResult[fileName] = { ...metadataObj };
    }
  }
  return finalResult;
}

/**
 * Recreate the temporary embedding table with the active model's vector dimension.
 *
 * @returns {Promise<void>} Resolves after the table is ready.
 */
const resetEmbeddings = async () =>{
  STATE.queryMetadata = undefined;
  const dim = STATE.model === 'perch v2' 
    ? 1536 
    : ['birdnet+'].includes(STATE.model) ? 1280 : 1024;
  await createEmbeddingTable(memoryDB, tempPath, dim);
}
async function getEmbedding({file,cname, sname, max, threshold, queryRegion }){
  const row = await STATE.db.getAsync(
    `INSERT INTO species (sname, cname, modelID, classIndex)
    VALUES (
      ?, ?, ?,
      COALESCE(
        (SELECT MAX(classIndex) + 1 FROM species WHERE modelID = ?),
        0
      )
    )
    ON CONFLICT(modelID, sname, cname)
    DO UPDATE SET
      sname = excluded.sname
    RETURNING id`,
    sname,
    cname,
    0,   // modelID
    0    // modelID again for subquery
  );
  const id = row?.id;
  STATE.queryMetadata = {cname, sname, threshold, max, id};
  if (!STATE.speciesMap.has(0)) {
      STATE.speciesMap.set(0, new Map());
  }
  STATE.speciesMap.get(0).set(1, id);
  const {start, end} = queryRegion;
  await onAnalyse({filesInScope: [file], start, end, resetResults: false })  
}


/**
 * Prepare and start analysis for the given audio files, using cached archive results when available or dispatching files for fresh processing.
 *
 * If all files are present in the disk archive (and `reanalyse` is false) or `circleClicked` is true, summary/results are fetched from the archive; otherwise the function initializes analysis state, refreshes metadata, populates the processing queue, and begins sending work to prediction workers.
 *
 * @param {Object} params - Analysis parameters.
 * @param {string[]} [params.filesInScope=[]] - File paths to analyse (queue order is preserved).
 * @param {number} [params.start] - Optional start time in seconds to restrict analysis for the first file (selection mode).
 * @param {number} [params.end] - Optional end time in seconds to restrict analysis for the first file (selection mode).
 * @param {boolean} [params.reanalyse=false] - When true, force fresh analysis even if cached results exist.
 * @param {boolean} [params.circleClicked=false] - When true, retrieve top results/summary from the archive instead of running a full analysis.
 */
async function onAnalyse({
  filesInScope = [],
  start = undefined,
  end = undefined,
  reanalyse = false,
  circleClicked = false,
}) {
  //Reset GLOBAL variables
  index = 0;
  STATE.incrementor = 1;
  STATE.clippedBatches = 0;
  STATE.clippedFilesDuration = 0;

  STATE.detectionState = Object.create(null),
  STATE.detectionQueues = Object.create(null),
  STATE.nextExpectedIndex = Object.create(null), 
  STATE.detectionRunning = Object.create(null),
  STATE.lastProcessedBatch = Object.create(null);
  STATE.summaryRunning = false;

  predictionsReceived = {};
  batchesToSend = {};
  predictionStart = new Date();

  STATE.currentRun = {
    abortController: new AbortController(),
    cancelled: false,
  };

  STATE.openFiles = filesInScope;

  // Set the appropriate selection range if this is a selection analysis
  STATE.update({
    selection: end ? getSelectionRange(filesInScope[0], start, end) : undefined,
  });
  const selection = STATE.selection; // we only get 'end' during selection analysis

  // We can analyse many files, but if analysing a selection we don't want to reset the queue unless 
  // the named file isn't in the queue (i.e. after switch to explore).
  if (selection) {
    if (! QUEUE.setStatus(filesInScope[0], 'pending')) QUEUE.setFiles(filesInScope, 'pending')
  } else {
    QUEUE.setFiles(filesInScope, 'pending');
    const {combine, merge} = STATE.detect;
    // Clear records from the memory db
    if (!(combine || merge)){
      await memoryDB.runAsync("DELETE FROM records; VACUUM");
    }
    // Clear any location filters set in explore/charts
    STATE.location = undefined;
    // Recaclutate analysis time estimates based on the files in scope
    resetEstimates();
  }

  let count = 0;
  const files = QUEUE.getAllPaths('pending')
  if (DATASET && !selection && !reanalyse) {
    for (let i =  files.length - 1; i >= 0; i--) {
      let file = files[i];
      //STATE.db = diskDB;
      const result = await diskDB.getAsync(
        "SELECT name FROM files WHERE name = ?",
        file
      );
      if (result && result.name !== files[0]) {
        DEBUG && console.log(`Skipping ${file}, already analysed`);
        files.splice(i, 1);
        count++;
        continue;
      }
      DEBUG && console.log(`Adding ${file} to the queue.`);
    }
  } else {
    // check if results for the files are cached
    // we only consider it cached if all files have been saved to the disk DB)
    // BECAUSE we want to change state.db to disk if they are
    const allSaved = await savedFileCheckAsync(files);
    METADATA = await updateMetadata(files)
    const retrieveFromDatabase =
      (allSaved && !reanalyse && !selection) || circleClicked;
    if (retrieveFromDatabase) {
      if (circleClicked) {
        // handle circle here
        await getResults({ topRankin: 5, offset: 0, cache: false });
      } else {
        await onChangeMode("archive");
        files.forEach((file) => {
          if (!METADATA[file]) {
            const entry = Object.values(METADATA)
              .find(item => item.archiveName === file);
            if (entry) {
              METADATA[file] = entry;
            } else {
              console.warn(`Metadata for file ${file} not found in updateMetadata results`);
              METADATA[file] = { duration: 0 }; // fallback to prevent errors
            }
          }
          UI.postMessage({
            event: "update-audio-duration",
            value: METADATA[file].duration,
          })
        });
        QUEUE.setAll('complete');
        await Promise.all([getSummary(), getResults()] );
      }
      return;
    }
  }
  DEBUG &&
    console.log("queue has", files.length, "files", count, "files ignored");
  if (!selection) {
    await onChangeMode("analyse");
    await resetEmbeddings();
  }
  STATE.workerQueue = createMultiWorkerQueue(predictWorkers, parsePredictions);
  for (let i = 0; i < predictWorkers.length; i++) {
    processNextFile({ start, end, worker: i });
  }
}

/**
 * Stop ongoing audio processing and prediction, clear transient run state, and restart prediction workers.
 *
 * This sets the abort flag, clears file and prediction queues, cancels backlog intervals, terminates existing prediction workers, and spawns a fresh set of workers for the provided model identifier.
 *
 * @param {Object} params - Options for aborting and restarting.
 * @param {string} [params.model=STATE.model] - Model identifier for the replacement workers.
 */
async function onAbort({ model = STATE.model }) {
  const loadGeneration = modelLoadGeneration;
  const run = STATE.currentRun;
  if (run) {
    run.cancelled = true;
    // Stop all pipelines immediately
    run.abortController.abort();
    // Reject all pending worker promises
    try {
      STATE.workerQueue?.cancelAll("Prediction aborted");
    } catch (e) {
        console.error("Error occurred while cancelling worker queue", e);
    }
    if (QUEUE.any('inProgress')) UI.postMessage({ event: "analysis-complete" });
    QUEUE.moveAll(['pending', 'inProgress'], 'complete');
  }

  //restart the workers
  await terminateWorkers();
  if (loadGeneration === modelLoadGeneration) {
    spawnPredictWorkers(model, BATCH_SIZE, NUM_WORKERS, false);
  }
}

const measureDurationWithFfmpeg = (src) => {
  return new Promise((resolve, reject) => {
    const { PassThrough } = require("node:stream");
    const stream = new PassThrough();
    let totalBytes = 0;

    const sampleRate = 24000; // Hz
    const channels = 1;       // mono
    const bytesPerSample = 2; // s16le = 2 bytes

    const bytesPerSecond = sampleRate * channels * bytesPerSample;

    ffmpeg(src)
      .format("s16le") // raw PCM
      .audioChannels(channels)
      .audioFrequency(sampleRate)
      .on("error", (err) => {
        QUEUE.setStatus(src, 'invalid');
        stream.destroy();
        reject(err);
      })
      .pipe(stream);

    stream.on("data", (chunk) => {
      totalBytes += chunk.length;
    });

    stream.on("end", () => {
      const duration = totalBytes / bytesPerSecond;
      stream.destroy();
      resolve(duration);
    });
    stream.on("error", (err) => {
      generateAlert({
        type: "error",
        message: `Audio stream error: ${err.message}`,
      });
      stream.destroy();
      reject(err);
    });
  });
};

const getDuration = async (src) => {
  // Speedy WAVE parsing
  if (src.toLowerCase().endsWith(".wav")) {
    try {
      return await getWaveDuration(src)
    } catch (e) {
      if (e.message.includes("Truncated WAV header")) {
        throw e;// no point trying to decode with ffmpeg if the file is truncated
      }
      console.warn('Decode audio failed', `${e.message}`)
    }
  } 
  
  let audio;
  return new Promise(function (resolve, reject) {
    audio = new Audio();
    const removeAudio = (audio) => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load(); // forces media pipeline teardown
      audio.remove();
    }
    audio.src = src.replaceAll("#", "%23").replaceAll("?", "%3F"); // allow hash and ? in the path (https://github.com/Mattk70/Chirpity-Electron/issues/98)
    audio.addEventListener("loadedmetadata", function () {
      const duration = audio.duration;
      removeAudio(audio)
      if (duration === Infinity || !duration || isNaN(duration)) {
        // Fallback: decode entire file with ffmpeg
        measureDurationWithFfmpeg(src)
          .then((realDuration) => resolve(realDuration))
          .catch((err) => {
            err.message = `${err.message} (file: ${src})`;
            return reject(err)
          });
      } else {
        resolve(duration);
      }
    });
    audio.addEventListener("error", (_error) => {
      removeAudio(audio)
      measureDurationWithFfmpeg(src)
          .then((realDuration) => resolve(realDuration))
          .catch((err) => {
            err.message = `${err.message} (file: ${src})`;
            return reject(err)
          });
    });
  });
};

/**
 * getWorkingFile's purpose is to locate a file and set its metadata.
 * @param file: full path to source file
 * @returns {Promise<boolean|*>}
 */
async function getWorkingFile(file) {
  // find the file
  const source_file = fs.existsSync(file) ? file : await locateFile(file);
  if (!source_file) {
    const i18n = {
      en: "File not found",
      da: "Fil ikke fundet",
      de: "Datei nicht gefunden",
      es: "Archivo no encontrado",
      fr: "Fichier non trouvé",
      ja: "ファイルが見つかりません",
      nl: "Bestand niet gevonden",
      pt: "Arquivo não encontrado",
      ru: "Файл не найден",
      sv: "Fil kunde inte hittas",
      zh: "文件未找到",
    };
    const message = i18n[STATE.locale] || i18n["en"];
    throw new Error(`${message}: ${file}`);
  }
  const meta = await setMetadata({ file: file, source_file: source_file });
  if (!meta) throw new Error(`No metadata set for: ${file}`);

  METADATA[source_file] = METADATA[file];
  return source_file;
}

/**
 * Attempts to locate a missing file by searching the archive or the original directory for files with the same base name and a supported extension.
 *
 * If the file is archived, returns its path in the library location. Otherwise, searches the original directory for a file with the same base name and a supported audio extension.
 *
 * @param {string} file - The full path of the missing file.
 * @returns {Promise<string|null>} The full path to the located file, or null if not found.
 *
 * @remark Generates an error alert if the directory cannot be read.
 */
async function locateFile(file) {
  // Check if the file has been archived
  const row = await diskDB.getAsync(
    "SELECT archiveName from files WHERE name = ?",
    file
  );
  if (row?.archiveName) {
    if (STATE.library.location){
      const fullPathToFile = p.join(STATE.library.location, row.archiveName);
      if (fs.existsSync(fullPathToFile)) {
        return fullPathToFile;
      }
    } else {
      console.warn('Library location is not set') // TODO: Needs translations
    }
  }
  // Not there, search the directory
  const dir = p.dirname(file); // Get directory of the provided file
  const baseName = p.basename(file, p.extname(file)); // Get the base name without extension

  // Read all files in the directory
  try {
    const files = fs.readdirSync(dir);

    // Search for a file with the same base name
    for (const currentFile of files) {
      const currentBaseName = p.basename(currentFile, p.extname(currentFile));

      // Check if the base name matches before comparing the extension
      if (currentBaseName === baseName) {
        const currentExt = p.extname(currentFile);

        if (SUPPORTED_FILES.includes(currentExt)) {
          return p.join(dir, currentFile); // Return the full path of the found file
        }
      }
    }
  } catch (error) {
    if (error.message.includes("scandir")) {
      const match = error.message.match(/'([^']+)'/);
      generateAlert({
        type: "error",
        message: "noDirectory",
        variables: { match: match[0] },
      });
      QUEUE.any('inProgress') && await onAbort({ model: STATE.model })
    }
    console.warn(error.message + " - Disk removed?"); // Expected that this happens when the directory doesn't exist
  }
  return null;
}


/**
 * Loads an audio segment from a file, posts audio data and metadata to the UI, and triggers detection processing.
 *
 * Fetches the specified segment of an audio file, sends the audio buffer and associated metadata to the UI, and initiates detection result posting for the segment. Also updates the UI with the current file's week number if applicable. Generates an error alert and rejects the promise if the file is missing or an error occurs during processing.
 *
 * @param {Object} options - Options for loading the audio file.
 * @param {string} [options.file=""] - Path to the audio file.
 * @param {number} [options.start=0] - Start time (in seconds) of the segment.
 * @param {number} [options.end=20] - End time (in seconds) of the segment.
 * @param {number} [options.position=0] - Playback position offset.
 * @param {boolean} [options.play=false] - Whether to play the audio after loading.
 * @param {boolean} [options.goToRegion=true] - Whether the UI should navigate to a specific region.
 * @returns {Promise<void>} Resolves when the audio is loaded and processed; rejects with an error alert if loading fails.
 */
async function loadAudioFile({
  file = "",
  start = 0,
  end = 20,
  position = 0,
  // region = false,
  play = false,
  goToRegion = true
}) {
  return new Promise((resolve, reject) => {
    if (file) {
      fetchAudioBuffer({ file, start, end })
        .then(([audio, start, channels]) => {
          if (!audio || audio.length === 0) {
            return reject({message: 'No audio data found in file'}) 
          }
          UI.postMessage(
            {
              event: "worker-loaded-audio",
              location: METADATA[file].locationID,
              fileStart: METADATA[file].fileStart,
              fileDuration: METADATA[file].duration,
              windowBegin: start,
              file: file,
              position: position,
              contents: audio,
              play: play,
              metadata: METADATA[file].metadata,
              channels
            },
          );
          let week;

          sendDetections(file, start, end, goToRegion);

          if (STATE.list === "location") {
            week = STATE.useWeek
              ? new Date(METADATA[file].fileStart).getWeekNumber()
              : -1;
            // Send the week number of the surrent file
            UI.postMessage({ event: "current-file-week", week: week });
          } else {
            UI.postMessage({ event: "current-file-week", week: undefined });
          }
          resolve();
        })
        .catch((error) => {
          // notify and throw error if no matching file was found
          if (!fs.existsSync(file)) {
            generateAlert({
              type: "error",
              message: "noFile",
              variables: { error },
              file,
            });
          } else {
            const size = fs.statSync(file).size === 0 ? "0 bytes" : "";
            const message = error.message || `${file}: ${size}`;
            console.warn(message);
            reject(
              generateAlert(
                {
                  type: "error",
                  message: "noFile",
                  variables: { error: message },
                },
                file
              )
            );
          }
        });
    } else {
      const error = "No file";
      reject(
        generateAlert({
          type: "error",
          message: "noFile",
          variables: { error },
        })
      );
    }
  });
}

/**
 * Adds a specified number of days to a given date and returns a new Date object.
 *
 * This function accepts a date provided as a Date object, a date string, or a timestamp, and adds the given number of days.
 * Use negative values for subtracting days. It throws an error if the input date is invalid or if the days parameter is not a valid number.
 *
 * @param {(Date|string|number)} date - The original date to modify. Can be a Date object, a valid date string, or a timestamp.
 * @param {number} days - The number of days to add. Use a negative value to subtract days.
 * @returns {Date} A new Date object representing the date after adding the specified number of days.
 * @throws {TypeError} If the input date is invalid or if days is not a valid number.
 *
 * @example
 * // Add 3 days to the current date
 * const newDate = addDays(new Date(), 3);
 */
function addDays(date, days) {
  if (!(date instanceof Date) && isNaN(Date.parse(date))) {
    throw new TypeError("Invalid date parameter");
  }
  if (typeof days !== "number" || isNaN(days)) {
    throw new TypeError("Days must be a valid number");
  }
  let result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

/**
 * Retrieves detection records for a specified audio file and time range, filtered by confidence and species, and sends the top-ranked results to the UI.
 *
 * Queries the database for detections within the given segment of the audio file, applies relevant filters, and posts the results for display or navigation.
 *
 * @param {string} file - Identifier of the audio file.
 * @param {number} start - Start time in seconds from the beginning of the file.
 * @param {number} end - End time in seconds from the beginning of the file.
 * @param {boolean} goToRegion - If true, instructs the UI to navigate to the detected region.
 */
async function sendDetections(file, start, end, goToRegion) {
  const {list, db, detect} = STATE;
  const partition = detect.merge ? "" : ', r.modelID';
  const customList = list === "custom";
  const confidence = customList ? 0 : detect.confidence;
  const params = [confidence, file, start, end];
  const res = await getSpeciesSQLAsync(file);
  const includedSQL = res.SQL
  if (includedSQL) params.push(res.param);

  let SQL =     `
        WITH RankedRecords AS (
            SELECT 
                position AS start, 
                end, 
                cname, 
                ROW_NUMBER() OVER (PARTITION BY fileID${partition}, r.position * 1000 + f.filestart ORDER BY confidence DESC) AS rank,
                confidence as score,
                name,
                position * 1000 + f.filestart as timestamp,
                speciesID,
                r.modelID,
                classIndex
            FROM records r
            JOIN species s ON speciesID = s.ID
            JOIN files f ON fileID = f.id
            WHERE confidence >= ?
            AND name = ? 
            AND start BETWEEN ? AND ?
            ${includedSQL}
        )
        SELECT start, end, cname, score, timestamp, modelID
        FROM RankedRecords
        WHERE rank <= ${detect.topRankin}
        `;
  
  let result = await db.allAsync(SQL,...params);
  if (customList){
    result = result.map( (r) => allowedByList(r) ? r : null).filter(r => r !== null);
  }

  UI.postMessage({
    event: "window-detections",
    detections: result,
    goToRegion,
  });
}

const roundedFloat = (string) => Math.round(parseFloat(string) * 10000) / 10000;

/**
 * Parse BExt origination date and time strings into a local timestamp.
 * 
 * @param {string} originationDate - Date string in "YYYY-MM-DD" format from BExt metadata.
 * @param {string} originationTime - Time string in "HH:MM:SS" format from BExt metadata.
 * @returns {number|undefined} The local epoch timestamp (milliseconds) corresponding to the parsed date/time, or `undefined` if parsing fails.
 */
function parseBextLocalDate(originationDate, originationTime) {
  const [year, month, day] = originationDate.split('-').map(Number);
  const [hour, minute, second] = originationTime.split(':').map(Number);
  // month is 0-based in JS
  const parsedDate =  new Date(year, month - 1, day, hour, minute, second);
  const timestamp = parsedDate.getTime()
  return isNaN(timestamp) ? undefined : timestamp;
}

/**
 * Called by getWorkingFile, setLocation
 * Assigns file metadata to a metadata cache object. file is the key, and is the source file
 * @param file: the file name passed to the worker
 * @param source_file: the file that exists ( will be different after compression)
 * @returns {Promise<unknown>}
 */

const metadataLocks = {}; // file -> Promise

const setMetadata = async ({ file, source_file = file }) => {
  // If another call is already running for this file, wait for it
  if (metadataLocks[file]) {
    return metadataLocks[file];
  }

  // Create a promise for the current run and store it
  const run = (async () => {
    let fileMeta = METADATA[file] || {};
    if (fileMeta.isComplete) return fileMeta;
    // CHeck the database first, so we honour any manual updates.
    const savedMeta = await getSavedFileInfo(file).catch((error) =>
      console.warn("getSavedFileInfo error", error)
    );
    if (savedMeta) {
      fileMeta = savedMeta;
      if (savedMeta.locationID)
        UI.postMessage({
          event: "file-location-id",
          file,
          id: savedMeta.locationID,
        });
      fileMeta.isSaved = true; // Queried by UI to establish saved state of file.
    } 

    let guanoTimestamp, bextTimestamp, recorderModel, lat, lon, place;
    // savedMeta may just have a locationID if it was set by onSetLocation
    if (!savedMeta?.duration) {
      fileMeta.duration = await getDuration(file);
      if (file.toLowerCase().endsWith("wav")) {
        const t0 = Date.now();
        const wavMetadata = await extractWaveMetadata(file).catch(console.warn);
        const metaKeys = wavMetadata ? Object.keys(wavMetadata): [];
        if (metaKeys.length){
          if (metaKeys.includes("guano")) {
            const guano = wavMetadata.guano;
            recorderModel = guano.Model;
            const locPosition = guano["Loc Position"];
            place = guano["Site Name"] || locPosition;
            if (locPosition) {
              [lat, lon] = locPosition.split(" ");
              if (Number.isFinite(parseFloat(lat)) && Number.isFinite(parseFloat(lon))) {
                fileMeta.lat = roundedFloat(lat);
                fileMeta.lon = roundedFloat(lon);
              }
            }
            guanoTimestamp = Date.parse(guano.Timestamp);
            if (guanoTimestamp) fileMeta.fileStart = guanoTimestamp;
            if (guano.Length){
              let duration = parseFloat(guano.Length);
              if (guano.Model?.startsWith('Echo Meter Touch 2')
                && guano['Firmware Version']?.startsWith('App 2')) {
                  // This firmware records length in milliseconds
                  duration /= 1000
                }
              fileMeta.duration = duration;
            }
          }
          else if (metaKeys.includes("bext")) {
            const {Originator, OriginationDate, OriginationTime} = wavMetadata.bext;
            // Remove trailing null chars
            recorderModel = Originator?.replace(/\0+$/, '');
            if (OriginationDate && OriginationTime){
              bextTimestamp = parseBextLocalDate(OriginationDate, OriginationTime)
            }
          }
          fileMeta.metadata = JSON.stringify(wavMetadata);
          DEBUG &&
            console.log(`GUANO search took: ${(Date.now() - t0) / 1000} seconds`);
        }
      }
    }
    let fileStart, fileEnd;
    // Prepare to set dateDurations
    if (savedMeta?.fileStart) {
      // Saved timestamps have the highest priority allowing for an override of Guano timestamp/file mtime
      fileStart = new Date(savedMeta.fileStart);
      fileEnd = new Date(fileStart.getTime() + fileMeta.duration * 1000);
    } else if (guanoTimestamp) {
      // Guano has second priority
      fileStart = new Date(guanoTimestamp);
      fileEnd = new Date(guanoTimestamp + fileMeta.duration * 1000);
    } else if (bextTimestamp) {
      const fileStarters = ["zoom", "sounddev"]
      const matches = fileStarters.some(starter => recorderModel?.toLowerCase().includes(starter));
      // Then BEXT 3rd
      if (matches || STATE.fileStartMtime){
        fileStart = new Date(bextTimestamp);
        fileEnd = new Date(bextTimestamp + fileMeta.duration * 1000);
      } else {
        fileEnd = new Date(bextTimestamp);
        fileStart = new Date(bextTimestamp - fileMeta.duration * 1000);
      }
    } else {
      // Least preferred
      const stat = await fs.promises.stat(source_file);
      if (STATE.fileStartMtime) {
        fileStart = new Date(stat.mtimeMs);
        fileEnd = new Date(stat.mtimeMs + fileMeta.duration * 1000);
      } else {
        fileEnd = new Date(stat.mtimeMs);
        fileStart = new Date(stat.mtimeMs - fileMeta.duration * 1000);
      }
    }
    fileMeta.fileStart = fileStart.getTime();

    if (recorderModel && recorderModel !== STATE.recorderModel) {
      STATE.recorderModel = recorderModel;
      console.info('Recorder model', recorderModel);
    } 
    // split  the duration of this file across any dates it spans
    fileMeta.dateDuration = {};
    const key = new Date(fileStart);
    key.setHours(0, 0, 0, 0);
    const keyCopy = addDays(key, 0).getTime();
    if (fileStart.getDate() === fileEnd.getDate()) {
      fileMeta.dateDuration[keyCopy] = fileMeta.duration;
    } else {
      const key2 = addDays(key, 1);
      const key2Copy = addDays(key2, 0).getTime();
      fileMeta.dateDuration[keyCopy] = (key2Copy - fileStart) / 1000;
      fileMeta.dateDuration[key2Copy] =
        fileMeta.duration - fileMeta.dateDuration[keyCopy];
    }

    if (fileMeta.duration) {
      // Set complete flag
      fileMeta.isComplete = true;
    }
    METADATA[file] = {...METADATA[file],...fileMeta};
    if (place  && Number.isFinite(parseFloat(lat)) && Number.isFinite(parseFloat(lon))) {
      await onSetLocation({ lat, lon, place, files: [file], manualUpdate: false });
    }
    return METADATA[file];
  })();

  metadataLocks[file] = run;

  try {
    const result = await run;
    return result;
  } finally {
    // Free the lock once finished
    delete metadataLocks[file];
  }
};


const getPredictBuffers = async ({ file = "", start = 0, end = undefined, run }) => {
  const isCurrentRun = () => Boolean(run && STATE.currentRun === run && !run.cancelled);
  if (!isCurrentRun()) return;
  if (!fs.existsSync(file)) {
    const found = await getWorkingFile(file);
    if (!isCurrentRun()) return;
    if (!found) {
      QUEUE.setStatus(file, 'missing');
      throw new Error(`File unavailable for prediction: ${file}`);
    }
    if (found !== file) {
      QUEUE.renameFile(file, found);

      if (file in predictionsReceived) {
        predictionsReceived[found] = predictionsReceived[file];
        delete predictionsReceived[file];
      }
      if (file in batchesToSend) {
        batchesToSend[found] = batchesToSend[file];
        delete batchesToSend[file];
      }
    }
    file = found;
  }
  // Ensure max and min are within range
  start = Math.max(0, start);
  
  let fileDuration = METADATA[file].duration;
  const slow = STATE.model.includes("batpack");
  if (slow) {
    end = (end - start) * 10 + start;
  } else {
    end = Math.min(fileDuration, end);

  }
  if (start > fileDuration) {
    return;
  }

  if (!isCurrentRun()) return;
  await processAudio(file, start, end, run);
};

/**
 * Stream audio from a file, split it into model-sized chunks, and queue those chunks for prediction.
 *
 * Processes the specified time range of the file into byte-aligned buffers, applies configured audio filters, handles encoder padding for compressed formats, and manages backpressure to limit in-memory backlog while feeding prepared batches to the prediction queue.
 *
 * @param {string} file - Path to the audio file to process.
 * @param {number} start - Start time in seconds for extraction (may be adjusted slightly to compensate encoder padding).
 * @param {number} endTime - End time in seconds for extraction.
 * @param {Object} run - The analysis run that owns this audio processing task.
 * @returns {Promise<void>} Resolves when all audio chunks for the requested range have been prepared and queued for prediction.
 */
async function processAudio(
  file,
  start,
  endTime,
  run
) {
  const isCurrentRun = () => Boolean(run && STATE.currentRun === run && !run.cancelled);
  if (!isCurrentRun()) return;
  let remainingTrimSeconds = 0;
  if (!(file.toLowerCase().endsWith(".wav") || file.toLowerCase().endsWith(".flac"))) { 
    const adjustment = 0.05; 
    if (start >= adjustment) {
       remainingTrimSeconds = adjustment;
       start -= adjustment; 
      } 
    }
  const additionalFilters = STATE.filters.sendToModel ? setAudioFilters() : [];
  const command = await setupFfmpegCommand({ file, start, end:endTime, sampleRate, additionalFilters, });
  if (!isCurrentRun()) return;
  
  const prepareAudio = new PCMChunker({
    sampleRate,
    windowSeconds: WINDOW_SIZE,
    overlap: STATE.detect.overlap,
    startTime: Math.round(start * sampleRate),
    file,
    endTime,
    trimSeconds: remainingTrimSeconds,
    alertFn: generateAlert,
    onComplete: (bytes) => {
      if (!isCurrentRun()) return;
      const durationMeasured = bytes / (2 * sampleRate);
      updateBatches(file, durationMeasured, start, endTime);
    }
  });

  const workerQueue = STATE.workerQueue;
  const sendToModel = createPredictSender(workerQueue, run);
  // As there is a queue per file, we don't want the concurrency across all queues
  // to exceed 2x the number of workers
  const concurrency = Math.max(2, Math.round(predictWorkers.length / QUEUE.getSize()));
  
  const bufferAndSend = new PredictionWritable(sendToModel, {batchSize: BATCH_SIZE, concurrency});

  try {
    await pipeline(
      command.pipe(), // ffmpeg stdout
      prepareAudio,   // PCM → channelData objects
      bufferAndSend,   // Buffer channelData objects, send to model
      { signal: run.abortController.signal }
    )
  } catch (err) {
    if (err.name === "AbortError") {
      // Expected — ignore
      console.info("Prediction aborted", `After ${(Date.now() - predictionStart)/1000} seconds`);
      return;
    }
    if (err.code === "PREDICTION_SEND_FAILED") {
      abortPredictionRun(err, run);
    }
    throw err; // real error
  }
  DEBUG && console.log("All chunks processed for", file);
}

function abortPredictionRun(error, run) {
  if (!run || STATE.currentRun !== run || run.cancelled) return;

  run.cancelled = true;
  console.error("Error in sendToModel", error.cause || error);
  generateAlert({
    type: "error",
    message: "predictionFailed",
    variables: {
      error: String(error.cause?.message ?? error.cause ?? error.message ?? error),
    },
  });
  run.abortController.abort();
  STATE.workerQueue?.cancelAll("Prediction aborted");
  QUEUE.moveAll(["pending", "inProgress"], "complete");
  UI.postMessage({ event: "analysis-complete", quiet: true });
}



/**
 * Called when file first loaded, when result clicked and when saving or sending file snippets
 * @param {Object} params - The parameters for fetching the audio buffer.
 * @param {string} params.file - The file path.
 * @param {number} params.start - The start time in seconds.
 * @param {number} [params.end] - The end time in seconds.
 * @returns {Promise<Buffer[]>} - The audio buffer and start time.
 */
const fetchAudioBuffer = async ({ file = "", start = 0, end, format = 'wav', sampleRate }) => {
  if (!fs.existsSync(file)) {
    const result = await getWorkingFile(file);
    if (!result) throw new Error(`Cannot locate ${file}`);
    file = result;
  }
  if (!sampleRate) sampleRate = STATE.model.includes("batpack") ? 240_000 : 24_000;
  await setMetadata({ file });
  const fileDuration = METADATA[file].duration// (STATE.model === 'batpack') ? METADATA[file].duration*10 : METADATA[file].duration;
  if (!fileDuration) return [null, start]
  end ??= fileDuration;

  if (start < 0) {
    // Work back from file end
    start += fileDuration;
    end += fileDuration;
  }

  // Ensure start is a minimum 0.1 seconds from the end of the file, and >= 0
  start =
    fileDuration < 0.1
      ? 0
      : Math.min(fileDuration - 0.1, start);
  end = Math.min(end, fileDuration);

  // Validate start time
  if (isNaN(start)) throw new Error(`fetchAudioBuffer: start is NaN: ${start}`);
  const {channels} = await getAudioCodec(file);
  return new Promise((resolve, reject) => {
    const additionalFilters = setAudioFilters(format, channels);
    setupFfmpegCommand({
      file,
      start,
      end,
      sampleRate,
      format,
      channels,
      additionalFilters,
    }).then(command => {
    const stream = command.pipe();
    let concatenatedBuffer = Buffer.alloc(0);

    command.on("error", (error) => {
      generateAlert({ type: "error", message: "ffmpeg", variables: { error } });
      reject(
        new Error(
          `fetchAudioBuffer: Error extracting audio segment: ${JSON.stringify(
            error
          )}`
        )
      );
    });

    stream.on("readable", () => {
      const chunk = stream.read();
      if (chunk === null) {
        // Last chunk
        resolve([concatenatedBuffer, start, channels]);
        stream.destroy();
      } else {
        concatenatedBuffer = concatenatedBuffer.length
          ? Buffer.concat([concatenatedBuffer, chunk])
          : chunk;
      }
    });
    })
  });
};

/**
 * Constructs the audio filter chain from the current STATE.filters and STATE.audio settings.
 *
 * If filters are not active, returns an empty array.
 * @returns {Array<Object>} An array of filter configuration objects representing an ffmpeg-style filter chain; empty if no filters are active.
 */
function setAudioFilters(codec, channels) {
  const {
    active,
    lowShelfAttenuation: attenuation,
    lowShelfFrequency: lowShelf,
    highPassFrequency: highPass,
    lowPassFrequency: lowPass,
    normalise
  } = STATE.filters;

  const layoutPin = (channels) =>
  channels === 1 ? "mono" :
  channels === 2 ? "stereo" :
  channels > 2 ? `${channels}c` :
  "mono|stereo"; // unknown: keep the current behaviour

  const useAdvanced = !['pcm_s32le', 'pcm_s24le'].includes(codec);
  if (!active) return [];

  const filters = [];

  // === Filter chain logic ===
  const batModel = STATE.model.includes('batpack');
  if (!batModel && (highPass || (lowPass < 15_000 && lowPass > 0))) {
    const options = {};
    if (highPass) options.hp = highPass;
    if (lowPass < 15_000) options.lp = lowPass;
    // Give the IR the same number of channels as the audio
    const copies = Array.from({ length: channels }, (_, i) => `c${i}=c0`).join('|');
    const multi = channels > 1;
    // Use sinc + afir
    filters.push(
      {
        filter: 'sinc',
        options: { ...options, att: 80 },
        outputs: multi ? undefined : 'ir'
      },
      ...(multi
        ? [{ filter: 'pan', options: `${channels}c|${copies}`, outputs: 'ir' }]
        : []),
      { filter: 'afir', inputs: ['a', 'ir'] }
    );
  }
  // Low shelf filter
  if (lowShelf && attenuation) {
    filters.push({
      filter: "lowshelf",
      options: `gain=${attenuation}:f=${lowShelf}`
    });
  }

  // Gain
  if (STATE.audio.gain > 0) {
    filters.push({
      filter: "volume",
      options: `volume=${STATE.audio.gain}dB`
    });
  }

  // Normalisation
  if (normalise && useAdvanced) {
    filters.push({
      filter: "loudnorm",
      options: "TP=-3.0"
    }, {
      filter: "aformat",
      options: `channel_layouts=${layoutPin(channels)}`
    });
  }

  return filters;
}


/**
 * Determine whether a timestamp falls within civil daylight (between dawn and dusk) for a geographic location.
 * @param {number} datetime - Epoch milliseconds (Date.now()-style value) to test.
 * @param {number} lat - Latitude in degrees (−90 to 90).
 * @param {number} lon - Longitude in degrees (−180 to 180).
 * @returns {boolean} `true` if `datetime` is between local dawn and dusk at the given location, `false` otherwise.
 */
function isDuringDaylight(datetime, lat, lon) {
  const date = new Date(datetime);
  const { dawn, dusk } = SunCalc.getTimes(date, lat, lon);
  return datetime >= dawn && datetime <= dusk;
}

function createPredictSender(workerQueue, run) {
  return function sendToModel(channelDataArray, chunkStarts, file, endTime, batchIndex) {

    if (!run || STATE.currentRun !== run || run.cancelled) {
      return Promise.reject(new Error("Prediction run is no longer active"));
    }

    const payload = {
      message: "predict",
      fileStart: METADATA[file].fileStart,
      file,
      start: chunkStarts,
      duration: endTime,
      resetResults: !STATE.selection,
      queryMode: !!STATE.queryMetadata,
      context: STATE.detect.contextAware,
      confidence: STATE.detect.confidence,
      chunks: channelDataArray,
      batchIndex
    };

    const transferList = channelDataArray.map(a => a.buffer);

    return workerQueue.send(payload, transferList);
  };
}
/**
 * Probe the first audio stream in a file.
 *
 * @param {string} file - Audio file to inspect.
 * @returns {Promise<{audioCodec: string|null, sampleRate: number|null, channels: number|null}>} Stream codec, sample rate, and channel count.
 */
const getAudioCodec = (file) => {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe("file:" + file, (err, metadata) => {
      if (err) {
        reject(err);
        return;
      }

      const audioStream = metadata.streams.find(
        stream => stream.codec_type === "audio"
      );
      const audioCodec = audioStream?.codec_name
                          ?.replace('mp3', 'libmp3lame') ?? null;
      const sampleRate = audioStream?.sample_rate
                          ? parseInt(audioStream.sample_rate)
                          : null;
      const channels = audioStream?.channels
                          ? parseInt(audioStream.channels)
                          : null;           
      resolve({audioCodec, sampleRate, channels});
    });
  });
};

/**
 * Export an audio segment with the configured filters and encoding settings.
 *
 * Missing source files are resolved through the application's file lookup. If
 * source and destination are the same, the original is replaced only after a
 * successful temporary export.
 *
 * @param {Object} options - Export options.
 * @param {string} options.file - Source audio path.
 * @param {number} [options.start=0] - Segment start in seconds.
 * @param {number} [options.end=WINDOW_SIZE] - Segment end in seconds.
 * @param {Object} [options.meta={}] - Metadata passed to FFmpeg.
 * @param {string} [options.format=STATE.audio.format] - Output format.
 * @param {string} [options.folder] - Destination directory, defaulting to the temporary directory.
 * @param {string} options.filename - Destination filename.
 * @returns {Promise<string|undefined>} Exported path, or `undefined` when the source cannot be found.
 */
const bufferToAudio = async ({
  file = "",
  start = 0,
  end = WINDOW_SIZE,
  meta = {},
  format = STATE.audio.format,
  folder = undefined,
  filename = undefined
}) => {
  if (!fs.existsSync(file)) {
    const found = await getWorkingFile(file);
    if (!found) return;
    file = found;
  }

  const destination = p.join(folder || tempPath, filename);
  const sourcePath = fs.realpathSync.native(file);
  const destinationPath = fs.existsSync(destination)
    ? fs.realpathSync.native(p.resolve(destination))
    : p.resolve(destination);
  const samePath = p.resolve(sourcePath).toLowerCase() === p.resolve(destinationPath).toLowerCase();
  const tempDestination = samePath
    ? p.join(tempPath, `.${Date.now()}-${Math.random().toString(16).slice(2)}-${p.basename(filename)}`)
    : destination;

  const slow = STATE.model.includes("slow");
  if (slow) {
    end = (end - start) * 10 + start;
  }
  const {padding, downmix, fade, bitrate, quality} = STATE.audio;
  const rate = ["mp3", "aac", "opus"].includes(format) ? bitrate : undefined;
  const audioQuality = ["flac"].includes(format) ? parseInt(quality) : undefined;

  const formatMap = {
    mp3: { audioCodec: "libmp3lame", soundFormat: "mp3" },
    aac: { audioCodec: "aac", soundFormat: "mp4" },
    wav: { audioCodec: "pcm_s16le", soundFormat: "wav" },
    flac: { audioCodec: "flac", soundFormat: "flac" },
    opus: { audioCodec: "libopus", soundFormat: "opus" },
  };
  
  const extension = p.extname(file).toLowerCase();
  if (extension === '.' + format) {
    formatMap[format] = {...formatMap[format], ...await getAudioCodec(file)};
  } else {
    const {sampleRate, channels} = await getAudioCodec(file);
    formatMap[format] = {...formatMap[format], sampleRate, channels};
  }
  const { audioCodec, soundFormat, sampleRate, channels } = formatMap[format];

  if (padding) {
    start = Math.max(0, start - 1);
    await setMetadata({ file });
    end = Math.min(METADATA[file].duration, end + 1);
  }

  return new Promise(function (resolve, reject) {
    const filters = setAudioFilters(audioCodec, channels);
    if (fade && padding) {
      filters.push(
        { filter: "afade", options: `t=in:d=1` },
        { filter: "afade", options: `t=out:st=${end - start - 1}:d=1` }
      );
    }
    
    setupFfmpegCommand({
      file,
      start,
      end,
      sampleRate,
      audioBitrate: rate,
      audioQuality,
      audioCodec,
      format: soundFormat,
      channels: downmix ? 1 : channels,
      metadata: meta,
      additionalFilters: filters
    }).then(command => {

    command.on("error", (err) => {
      if (samePath && fs.existsSync(tempDestination)) {
        try {
          fs.rmSync(tempDestination, { force: true });
        } catch (cleanupError) {
          console.warn("Failed to clean up temp export after ffmpeg error:", cleanupError.message);
        }
      }
      generateAlert({ type: "error", message: "ffmpeg", variables: { error: err.message } });
      reject(console.error("An ffmpeg error occurred: ", err.message));
    });
    command.on("end", function () {
      DEBUG && console.log(format + " file rendered");
      if (samePath) {
        const backupDestination = `${destination}.bak-${Date.now()}`;
        try {
          if (fs.existsSync(destination)) {
            fs.renameSync(destination, backupDestination);
          }
          fs.renameSync(tempDestination, destination);
          fs.rmSync(backupDestination, { force: true });
        } catch (error) {
          if (fs.existsSync(backupDestination)) {
            fs.renameSync(backupDestination, destination);
          }
          return reject(new Error(`Failed to replace destination after export: ${error.message}`));
        }
      }
      // ToDo: do we want to write guano metadata?
      // if (format === 'wav'){
      //   const { addGuano } = require("./js/utils/metadata.js");
      //   addGuano(destination)
      // }
      resolve(destination);
    });
    command.save(tempDestination);
    })
  });
};

/**
 * Export an audio segment or ask the UI to save the temporary export.
 *
 * Multichannel MP3 export is refused when downmixing is disabled, with a
 * localized error shown to the user.
 *
 * @param {string} file - Source audio path.
 * @param {number} start - Segment start in seconds.
 * @param {number} end - Segment end in seconds.
 * @param {string} filename - Output filename.
 * @param {Object} metadata - Metadata passed to the encoder.
 * @param {string} [folder] - Direct destination directory; when omitted, the UI receives a save request.
 * @returns {Promise<void>} Resolves after export or after refusing an unsupported MP3 export.
 */
async function saveAudio(file, start, end, filename, metadata, folder) {
  const {format, downmix} = STATE.audio;
  if (format === 'mp3' && ! downmix){
    // Do a polywav check
    const source = fs.existsSync(file) ? file : await getWorkingFile(file).catch(() => null);
    const {channels} = source
      ? await getAudioCodec(source).catch(() => ({}))
      : {};
    if (channels > 2) {
      const i18n = {
            en: "Cannot export multichannel audio to MP3. Either enable downmixing, or choose a different export format.",
            da: "Kan ikke eksportere multikanalslyd til MP3. Aktiver enten nedmiksning, eller vælg et andet eksportformat.",
            de: "Mehrkanal-Audio kann nicht als MP3 exportiert werden. Aktivieren Sie entweder das Downmixing oder wählen Sie ein anderes Exportformat.",
            es: "No se puede exportar audio multicanal a MP3. Active la mezcla descendente o elija un formato de exportación diferente.",
            fr: "Impossible d’exporter un audio multicanal en MP3. Activez le mixage vers le bas ou choisissez un autre format d’exportation.",
            ja: "マルチチャンネル音声をMP3に書き出すことはできません。ダウンミックスを有効にするか、別の書き出し形式を選択してください。",
            nl: "Kan geen meerkanaalsaudio exporteren naar MP3. Schakel downmixen in of kies een ander exportformaat.",
            pt: "Não é possível exportar áudio multicanal para MP3. Ative a mixagem para baixo ou escolha um formato de exportação diferente.",
            ru: "Невозможно экспортировать многоканальное аудио в MP3. Включите даунмиксинг или выберите другой формат экспорта.",
            sv: "Kan inte exportera flerkanalsljud till MP3. Aktivera antingen nedmixning eller välj ett annat exportformat.",
            zh: "无法将多声道音频导出为 MP3。请启用混缩，或选择其他导出格式。"
          };
          const error = i18n[STATE.locale] || i18n["en"];
          generateAlert({ type: "error", message: error});
          console.warn("Export polyWAV to mp3 attempted.");
          return
    }
  }
  filename = filename.replaceAll(":", "-");
  const convertedFilePath = await bufferToAudio({
    file,
    start,
    end,
    meta: metadata,
    folder,
    filename,
  });
  if (folder) {
    DEBUG && console.log("Audio file saved: ", convertedFilePath);
  } else {
    UI.postMessage({
      event: "audio-file-to-save",
      file: convertedFilePath,
      filename: filename,
      extension: format,
    });
  }
}


/**
 * Ensure the requested number of prediction workers exist for a model.
 *
 * Perch and BirdNET3/BirdNET+ CPU thread settings are converted to worker counts unless
 * adjustment is disabled. Existing workers are retained; only missing workers
 * are created and sent their load configuration.
 *
 * @param {string} model - Model identifier and worker script basename.
 * @param {number} batchSize - Number of items each worker processes per batch.
 * @param {number} threads - Requested CPU-thread budget or, when adjustment is disabled, worker count.
 * @param {boolean} [adjustThreads=true] - Whether to convert the thread budget for models with intra-op threading.
 */
function spawnPredictWorkers(model, batchSize, threads, adjustThreads = true) {
  const currentThreads = predictWorkers.length;
  if (adjustThreads) threads = getPredictWorkerCount(model, threads);
  NUM_WORKERS = threads;
  for (let i = currentThreads; i < threads; i++) {
    let modelFile = 
      ['chirpity','nighthawk','nocmig','perch v2'].includes(model)
      ? model : 'birdnet';
    if (['birdnet+'].includes(model)) {
      modelFile = 'birdnet_plus';
    }
    const worker = new Worker(`./js/models/${modelFile}.js`, { type: "module" });
    // Web worker message event handler
    worker.onmessage = async (msg) => {
      await parseMessage(msg).catch((error) => {
        console.warn("Parse message error", error, msg);
      });
    };
    worker.onerror = (e) => {
      console.warn(
        `Worker ${i} is suffering, shutting it down.`,
        e.message
      );
      settleModelRuntime(new Error(`Prediction worker ${i} failed: ${e.message}`));
      if (modelAssetsReject) {
        const reject = modelAssetsReject;
        modelAssetsResolve = null;
        modelAssetsReject = null;
        reject(new Error(`BirdNET+ worker ${i} failed before its model assets were ready: ${e.message}`));
      }
      predictWorkers.splice(i, 1);
      worker.terminate();
    };
    worker.onmessageerror = (event) => {
      console.error('Worker message error:', event);
    };
    worker.name = model;
    predictWorkers.push(worker);
    DEBUG && console.log("loading a worker");
    // Force birdnet3 / birdnet+ to cpu if not supported on GPU
    const usesCoreML = IS_APPLE_SILICON && model === "birdnet+";
    const backend = !usesCoreML && ['birdnet+'].includes(STATE.model) && STATE.noOnnxGPU
          ? 'cpu' : STATE.detect.backend;
    worker.postMessage({
      message: "load",
      UUID: STATE.UUID,
      version: STATE.VERSION,
      model,
      modelPath: STATE.modelPath,
      modelCachePath: model === "birdnet+" ? p.join(appPath, "models") : undefined,
      batchSize,
      threads,
      backend,
      worker: i,
      locale: STATE.locale.slice(0,2),
      windowSize: WINDOW_SIZE,
    });

  }
}

function getPredictWorkerCount(model, threads) {
  if (model === 'perch v2') {
    return Math.max(1, Math.floor(threads / 4)); // Four intra-op threads per worker
  }
  if (model === 'birdnet+') {
    return Math.max(1, Math.floor(threads / 2)); // Two intra-op threads per worker
  }
  return threads;
}

/**
 * Notify and terminate every prediction worker, then clear the worker list.
 */
const terminateWorkers = () => {
    return new Promise((resolve) => {
        const workers = [...predictWorkers];
        if (workers.length === 0) {
            resolve();
            return;
        }

        let terminated = 0;
        const total = workers.length;

        workers.forEach((worker) => {
            const originalOnError = worker.onerror;
            let timeout;
            let settled = false;
            const settle = (forceTerminate = false) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                worker.removeEventListener('message', handler);
                worker.onerror = originalOnError;
                if (forceTerminate) {
                    try {
                        worker.terminate();
                    } catch (error) {
                        console.warn('Failed to terminate prediction worker:', error);
                    }
                }
                terminated++;
                const idx = predictWorkers.indexOf(worker);
                if (idx !== -1) predictWorkers.splice(idx, 1);
                if (terminated === total) {
                    predictWorkers = predictWorkers.filter(
                        (worker) => !workers.includes(worker)
                    );
                    resolve();
                }
            };
            const handler = (event) => {
                if (event.data?.message === 'terminated') {
                    settle();
                }
            };

            worker.addEventListener('message', handler);
            worker.onerror = (event) => {
                try {
                    originalOnError?.call(worker, event);
                } finally {
                    settle(true);
                }
            };
            timeout = setTimeout(() => settle(true), 5000);
            try {
                worker.postMessage({ message: 'terminate' });
            } catch (error) {
                console.warn('Failed to request prediction worker shutdown:', error);
                settle(true);
            }
        });
    });
};

/**
 * Duplicates all detection records associated with a given identifier, inserting them as new manual records with a specified identifier and label.
 *
 * Retrieves existing records matching `originalCname`, then inserts each as a new manual record with the provided `cname` and `label`. All insertions are performed within a single transaction and mutex lock for atomicity. Triggers a UI update after the final insertion.
 *
 * @param {string} cname - The identifier to assign to the new manual records.
 * @param {string} label - The label to associate with each new record.
 * @param {Array} files - Reserved for future use; currently unused.
 * @param {string} originalCname - The identifier used to select existing records for duplication.
 * @returns {Promise<void>} Resolves when all records have been inserted.
 *
 * @throws {Error} Rolls back all changes if any error occurs during the transaction.
 */
async function batchInsertRecords(cname, label, files, originalCname) {
  const db = STATE.db;
  const t0 = Date.now();
  const {sql, params} = await prepResultsStatement(
    originalCname,
    Infinity,
    undefined,
    STATE.detect.topRankin
  );
  let records = await STATE.db.allAsync(sql, ...params);
  if (STATE.list === 'custom'){
    records = records.map( (r) => allowedByList(r) ? r : null).filter(r => r !== null);
  }
  let count = 0;

  await dbMutex.lock();
  try {
    await db.runAsync("BEGIN");
    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      const { file, position, end, comment, callCount, modelID } = item;
      count += await onInsertManualRecord({
        cname,
        start: position,
        end,
        comment,
        count: callCount,
        file,
        label,
        batch: false,
        originalCname,
        modelID,
        calledByBatch: true,
        updateResults: i === records.length - 1, // trigger a UI update after the last item
      });
    }
    await db.runAsync("END");
  } catch (error) {
    await db.runAsync("ROLLBACK");
    throw error;
  } finally {
    dbMutex.unlock();
  }

  DEBUG &&
    console.log(`Batch record update took ${(Date.now() - t0) / 1000} seconds`);
}

const onInsertManualRecord = async ({
  cname,
  start,
  end,
  comment,
  count,
  file,
  label,
  batch,
  originalCname,
  confidence,
  modelID,
  reviewed = true,
  calledByBatch,
  undo
}) => {
  if (batch)
    return batchInsertRecords(cname, label, file, originalCname, confidence);
  let fileID, fileStart;
  const db = STATE.db;
  const speciesFound = await db.allAsync(
    "SELECT id as speciesID, modelID FROM species WHERE cname = ?",
    cname
  );
  let speciesID;
  if (speciesFound.length) {
    const match = speciesFound.find(s => s.modelID === modelID);
    speciesID = (match || speciesFound[0]).speciesID;
  } else {
    generateAlert({
      message: "noSpecies",
      variables: { cname },
      type: "error",
    });
    return;
  }
  let res = await db.getAsync(
    `SELECT id, filestart FROM files WHERE name = ?`,
    file
  );

  if (!res?.filestart) {
    // Manual records can be added off the bat, so there may be no record of the file in either db
    let duration, metadata, locationID;
    ({fileStart, duration, metadata, locationID} = METADATA[file]);
    res = await db.runAsync(
      `INSERT INTO files ( id, name, duration, filestart, locationID, metadata ) VALUES (?,?,?,?,?,?)
        ON CONFLICT(name) DO UPDATE SET
        duration = EXCLUDED.duration,
        filestart = EXCLUDED.filestart,
        locationID = COALESCE(EXCLUDED.locationID, files.locationID),        
        metadata = EXCLUDED.metadata
        `,
      fileID,
      file,
      duration,
      fileStart,
      locationID,
      metadata
    );
    fileID = res.lastID;
    await insertDurations(file, fileID)
  } else {
    fileID = res.id;
    fileStart = res.filestart;
  }
  const datetime = fileStart + (start * 1000);
  const isDaylight = isDuringDaylight(datetime, STATE.lat, STATE.lon);

  // Delete an existing record if species was changed
  if (cname !== originalCname) {
    const result = await db.allAsync(
      `SELECT id as originalSpeciesID FROM species WHERE cname = ?`,
      originalCname
    );
    if (result.length) {
      const ids = result.map(r => r.originalSpeciesID);
      const placeholders = ids.map(() => '?').join(',');
      const res = await db.runAsync(
        `DELETE FROM records WHERE position = ? AND speciesID in (${placeholders}) AND fileID = ?`,
        start,
        ...ids,
        fileID
      );
      if (!undo){
        // Manual record
        modelID = 0;
        confidence = 2000; 
      }
    }
  } else {
    // New record
    confidence ??= 2000;
  }
  const result = await db.getAsync("SELECT id FROM tags WHERE name = ?", label);
  const tagID = result?.id;
  if (calledByBatch && cname === originalCname) {
    await db.runAsync(
      `UPDATE records SET tagID = ?, comment = ?, reviewed = 1 
        WHERE position = ? AND fileID = ? AND speciesID = ?`,
      tagID,
      comment,
      start,
      fileID,
      speciesID
    );
  } else {
    const result = await db.runAsync(
      `INSERT OR REPLACE INTO records (position, fileID, speciesID, modelID, confidence, tagID, comment, end, callCount, isDaylight, reviewed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      start,
      fileID,
      speciesID,
      modelID,
      confidence,
      tagID,
      comment,
      end,
      count,
      isDaylight,
      reviewed
    );
  }
};

const insertDurations = async (file, id) => {
  const durationSQL = Object.entries(METADATA[file].dateDuration)
    .map((entry) => `(${entry.toString()},${id})`)
    .join(",");
  const _result = await STATE.db.runAsync(
    `INSERT OR REPLACE INTO duration VALUES ${durationSQL}`
  );
};

const generateInsertQuery = async (detections, file, modelID) => { 
  const db = STATE.db;
  let { fileStart, metadata, duration, lat, lon, locationID } = METADATA[file];
  const predictionLength = STATE.model.includes("batpack") ? 0.3 : WINDOW_SIZE;
  let fileID;
  await dbMutex.lock();
  try {
    await db.runAsync("BEGIN");
    // Fetch or Insert File ID
    const res = await db.getAsync("SELECT id, filestart, locationID FROM files WHERE name = ?", file);
    fileID = res?.id; 
    locationID = res?.locationID ?? locationID;
    const start = res?.filestart;
    if ((lat == null || lon == null) && locationID) {
      const locationRow = await db.getAsync(
        "SELECT lat, lon FROM locations WHERE id = ?",
        locationID
      );
      lat ??= locationRow?.lat;
      lon ??= locationRow?.lon;
    }
    if (!start) {
      // If we need it, extract location from GUANO metadata
      if (!locationID && metadata) {
        const meta = JSON.parse(metadata);
        const guano = meta.guano;
        if (guano && guano["Loc Position"]) {
          [lat, lon] = guano["Loc Position"].split(" ");
          const place = guano["Site Name"] || guano["Loc Position"];

          // Use INSERT OR IGNORE + RETURNING to avoid extra SELECT
          const result = await db.getAsync(
            `INSERT OR IGNORE INTO locations (lat, lon, place) 
             VALUES (?, ?, ?) RETURNING id`,
            roundedFloat(lat),
            roundedFloat(lon),
            place
          );
          locationID = result?.id;
        }
      }

      // Use RETURNING to get fileID immediately
      const fileInsert = await db.getAsync(
        `INSERT INTO files (name, duration, filestart, locationID, metadata) 
         VALUES (?, ?, ?, ?, ?) 
         ON CONFLICT(name) DO UPDATE SET 
         duration = EXCLUDED.duration,
         filestart = EXCLUDED.filestart,
         locationID = COALESCE(EXCLUDED.locationID, files.locationID),
         metadata = EXCLUDED.metadata 
         RETURNING id`,
        file, duration, fileStart, locationID, metadata
      );

      fileID = fileInsert.id;

      // Insert duration information
      await insertDurations(file, fileID);
    }

    // Extract species and confidence data
    const minConfidence = Math.min(STATE.detect.confidence, 150); 



    // **Use batch inserts instead of string concatenation**
    const insertValues = [];
    const insertPlaceholders = [];
    for (let i = 0; i < detections.length; i++) {
      const detection = detections[i];
      const key = parseFloat(detection.start);
      const timestamp = fileStart + (key * 1000);
      const isDaylight = isDuringDaylight(timestamp, lat ?? STATE.lat, lon ?? STATE.lon);
      const confidence = detection.confidence;
      const modelSpeciesID = detection.species;
      const speciesID = STATE.speciesMap.get(modelID).get(modelSpeciesID);
      const end = detection.end;
      insertPlaceholders.push("(?, ?, ?, ?, ?, ?, ?, ?)");
      insertValues.push(key, fileID, speciesID, modelID, confidence, end, isDaylight, 0); 
    }

    if (insertValues.length) {
      await db.runAsync(
        `INSERT OR IGNORE INTO records 
         (position, fileID, speciesID, modelID, confidence, end, isDaylight, reviewed) 
         VALUES ${insertPlaceholders.join(", ")}`,
        ...insertValues
      );
    }

    await db.runAsync("END");
  } catch (error) {
    await db.runAsync("ROLLBACK");
    console.error("Transaction error during insert:", error);
    fileID = undefined;
    throw error;
  } finally {
    dbMutex.unlock();
  }
  return fileID
};

async function prepareQuery(query){
  const {cname, max, threshold} = STATE.queryMetadata;
  const matches = await queryEmbeddings(memoryDB, query, max, threshold);
  for (let i = 0; i < matches.length; i++){
    const [fileID, offset, score] = matches[i];
    const row = await STATE.db.getAsync(
      'SELECT name AS file FROM files WHERE id = ?',
      fileID);
    if (! row) continue
    const {file} = row;
    const detection = {start: offset, end: offset + WINDOW_SIZE, species: 1, confidence: Math.round(score*1000)}
    await generateInsertQuery([detection], file, 0, false);
  }
  STATE.selection = false;
  await Promise.all([getResults({species: cname}), getSummary({species: cname})])
}

async function completeQueryBatch(file) {
  predictionsReceived[file]++;
  if (predictionsReceived[file] < (batchesToSend[file] || 1)) return;

  const queryMetadata = STATE.queryMetadata;
  try {
    if (queryMetadata?.embeddingCount) {
      const queryEmbedding = queryMetadata.embeddingSum;
      for (let d = 0; d < queryEmbedding.length; d++) {
        queryEmbedding[d] /= queryMetadata.embeddingCount;
      }
      let norm = 0;
      for (const value of queryEmbedding) norm += value * value;
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (let d = 0; d < queryEmbedding.length; d++) {
          queryEmbedding[d] /= norm;
        }
      }
      await prepareQuery(queryEmbedding);
    }
  } finally {
    STATE.queryMetadata = undefined;
    updateQueue(file);
  }
}

/**
 * Update in-memory detection merging state from a batch of model predictions and return any completed detections.
 *
 * When `merge` is true, the function updates STATE.detectionState[file] by extending or creating per-species open detections using the provided timestamps, species ids, and confidences; it closes and returns detections whose end time is passed by incoming timestamps (honoring `dropSingles` to omit single-frame detections). When `merge` is false, the function performs a fast pass that emits detections per timestamp without modifying STATE.detectionState (threshold is clamped to at most 150 in this path). In both modes confidences from `confidenceBatch` are scaled by 1000. Custom-list detections outside selection mode defer confidence filtering to the species-specific custom-list rules.
 *
 * @param {Object} params
 * @param {string} params.file - File key used to scope detection state.
 * @param {number[]} params.keysArray - Array of timestamps (start times in the model's time units) corresponding to each prediction frame.
 * @param {number[][]} params.speciesIDBatch - Parallel array where each element is an array of predicted species IDs for the corresponding timestamp.
 * @param {number[][]} params.confidenceBatch - Parallel array of confidence arrays matching speciesIDBatch; values in [0,1] prior to scaling.
 * @param {number} params.threshold - Confidence threshold (same units as returned confidences after scaling to 0–1000); used to filter low-confidence predictions.
 * @param {number} params.predictionLength - Duration to assign to a single prediction frame; used to set detection `end = start + predictionLength`.
 * @param {boolean} params.dropSingles - If true, completed detections with count === 1 are omitted from returned results.
 * @param {boolean} params.isCustomList - If true, apply custom-list filtering outside selection mode.
 * @param {boolean|Object} params.selection - Truthy in selection mode, where the fixed confidence threshold is preserved.
 * @param {(species:number, start:number, confidence:number) => boolean} [params.isDetectionAllowed] - Applies custom-list rules to each frame before emitting or merging it.
 * @param {boolean} [params.merge=true] - If true, enable merge-mode which maintains and updates per-species open detections; if false, use the fast non-merging path.
 * @returns {Array<{species:number,start:number,end:number,confidence:number}>} An array of completed detection objects (species id, absolute start, end, and max confidence scaled to 0–1000). In merge mode this contains detections closed by the processed timestamps; in non-merge mode it contains detections emitted directly from the batch.
 */
function updateDetectionState({
  file,
  keysArray,
  speciesIDBatch,
  confidenceBatch,
  threshold,
  predictionLength,
  dropSingles,
  isCustomList,
  selection,
  isDetectionAllowed,
  merge = true,
}) {
  const completed = [];
  if (isCustomList && !selection) threshold = 0;

  /*
  ----------------------------------
  FAST PATH: NO MERGING (unchanged)
  ----------------------------------
  */
  if (!merge) {
    threshold = Math.min(150, threshold);
    for (let i = 0; i < keysArray.length; i++) {
      const t = keysArray[i];
      const ids = speciesIDBatch[i];
      const confs = confidenceBatch[i];

      for (let j = 0; j < ids.length; j++) {
        const species = ids[j];
        const conf = confs[j] * 1000;

        if (
          isCustomList &&
          !selection &&
          isDetectionAllowed &&
          !isDetectionAllowed(species, t, conf)
        ) {
          continue;
        }
        if (conf < threshold) {
          if (isCustomList) continue;
          else break;
        }

        completed.push({
          species,
          start: t,
          end: t + predictionLength,
          confidence: conf
        });

      }
    }
    return completed;
  }

  /*
  ----------------------------------
  MERGE MODE (Map-based)
  ----------------------------------
  */

  const detectionState = STATE.detectionState;

  if (!detectionState[file]) {
    detectionState[file] = new Map();
  }

  const state = detectionState[file];
  for (let i = 0; i < keysArray.length; i++) {
    const t = keysArray[i];
    const ids = speciesIDBatch[i];
    const confs = confidenceBatch[i];

    /*
    ----------------------------------
    CLOSE EXPIRED DETECTIONS
    ----------------------------------
    */

    for (const [species, det] of state) {
      if (t > det.end) {
        if (!dropSingles || det.count > 1) {
          completed.push({
            species,
            start: det.start,
            end: det.end,
            confidence: det.maxConf
          });
        }
        state.delete(species);
      }
    }

    /*
    ----------------------------------
    PROCESS DETECTIONS (START / EXTEND)
    ----------------------------------
    */

    for (let j = 0; j < ids.length; j++) {
      const species = ids[j];
      const conf = confs[j] * 1000;

      if (
        isCustomList &&
        !selection &&
        isDetectionAllowed &&
        !isDetectionAllowed(species, t, conf)
      ) {
        continue;
      }
      if (conf < threshold) {
        if (isCustomList) continue;
        else break;
      }

      const existing = state.get(species);

      if (existing) {
        existing.end = t + predictionLength;
        if (conf > existing.maxConf) existing.maxConf = conf;
        existing.count++;
      } else {
        state.set(species, {
          start: t,
          end: t + predictionLength,
          maxConf: conf,
          count: 1
        });
      }
    }
  }
  return completed;
}

// This because we need detection processing to be serialised
function enqueueDetectionUpdate(file, batchIndex, task) {
  if (!STATE.detectionQueues[file]) {
    STATE.detectionQueues[file] = new Map();
    STATE.nextExpectedIndex[file] = 0;
  }
  const queue = STATE.detectionQueues[file];
  queue.set(batchIndex, task);
  void processDetectionQueue(file);
}

/**
 * Serially processes queued detection-update tasks for a single file and finalizes detections when the queue drains.
 *
 * Runs only one processor per file; it consumes tasks in order starting at STATE.nextExpectedIndex[file], invokes each task (synchronously) to produce detection objects, and for non-selection runs inserts detections into the disk DB, sends detections to the UI, and requests an interim summary. When the final expected batch is processed and the per-file queue is empty, it triggers onDetectionComplete(file). The function updates per-file STATE flags and indices (STATE.detectionRunning, STATE.lastProcessedBatch, STATE.nextExpectedIndex) as it progresses.
 *
 * @param {string} file - The file path (key) whose detection queue will be processed.
 */
async function processDetectionQueue(file) {
  const run = STATE.currentRun;
  const isCurrentRun = () => STATE.currentRun === run;
  if (STATE.detectionRunning[file]) return;
  STATE.detectionRunning[file] = true;
  try {
    const queue = STATE.detectionQueues[file];
    let {lat, lon} = METADATA[file];
    lat ??= STATE.lat;
    lon ??= STATE.lon;
    const {modelID, list, selection} = STATE;
    const isCustomList = list === 'custom';

    while (true) {
      const nextIndex = STATE.nextExpectedIndex[file];
      if (!queue.has(nextIndex)) break;
      const task = queue.get(nextIndex);
      queue.delete(nextIndex);
      const result = task(); // synchronous
      if (result.length){
          if (!selection) {
            await generateInsertQuery(result, file, modelID, isCustomList);
            if (!isCurrentRun()) return;
          }
          await sendResultsToUI(
          result,
          file,
          modelID,
          lat,
          lon,
          isCustomList,
          run
        );
        if (!isCurrentRun()) return;
        if (!selection && STATE.increment() === 0) {
          await getSummary({interim: true, run}).catch(console.warn);
          if (!isCurrentRun()) return;
        }
      }
      if (!isCurrentRun()) return;
      STATE.lastProcessedBatch[file] = nextIndex;
      STATE.nextExpectedIndex[file]++;
      if (
        STATE.lastProcessedBatch[file] === batchesToSend[file] - 1 &&
        STATE.detectionQueues[file].size === 0
      ) {
        await onDetectionComplete(file, run);
        if (!isCurrentRun()) return;
      } 
    }
  } finally {
    if (isCurrentRun()) STATE.detectionRunning[file] = false;
  }
}

function flushDetectionState(file, dropSingles) {
  const state = STATE.detectionState[file];
  if (!state) return [];

  const completed = [];

  for (const [species, det] of state) {
    if (!dropSingles || det.count > 1) {
      completed.push({
        species,
        start: det.start,
        end: det.end,
        confidence: det.maxConf
      });
    }
  }

  delete STATE.detectionState[file];

  return completed;
}

const parsePredictions = async (response) => {
  const { file, worker, batchIndex, result: latestResult } = response;
  const predictionLength =
    STATE.model.includes("batpack") ? 0.3 : WINDOW_SIZE;
  if (!latestResult.length) {
    if (STATE.queryMetadata) {
      await completeQueryBatch(file);
    } else {
      predictionsReceived[file]++;
      enqueueDetectionUpdate(file, batchIndex, () => []);
    }
    return worker;
  }
  const [keysArray, speciesIDBatch, confidenceBatch, embeddingsBatch] =
    latestResult;
  const { modelID, selection, detect } = STATE;
  const metadata = METADATA[file];
  const lat = metadata.lat || STATE.lat;
  const lon = metadata.lon || STATE.lon;
  const isCustomList = STATE.list === "custom";

  /*
  ----------------------------------
  QUERY MODE (embeddings only)
  ----------------------------------
  */

  if (STATE.queryMetadata) {
    if (embeddingsBatch?.length) {
      const queryMetadata = STATE.queryMetadata;
      const dim = embeddingsBatch[0].length;
      queryMetadata.embeddingSum ??= new Float32Array(dim);
      for (const embedding of embeddingsBatch) {
        for (let d = 0; d < dim; d++) {
          queryMetadata.embeddingSum[d] += embedding[d];
        }
      }
      queryMetadata.embeddingCount =
        (queryMetadata.embeddingCount || 0) + embeddingsBatch.length;
    }

    await completeQueryBatch(file);
    return worker;
  }

  /*
  ----------------------------------
  DETECTION EXTRACTION
  ----------------------------------
  */

  const {overlap, mergeOverlaps, dropSingles, confidence} = STATE.detect;
  const threshold = selection ? 50 : confidence;
  const dropSingle = !selection && !!overlap && dropSingles;
  const mergeOverlap = !!overlap && mergeOverlaps;


  enqueueDetectionUpdate(file, batchIndex, () => {
    return updateDetectionState({
      file,
      keysArray,
      speciesIDBatch,
      confidenceBatch,
      threshold,
      predictionLength,
      dropSingles: dropSingle,
      isCustomList,
      selection,
      isDetectionAllowed: isCustomList && !selection
        ? (species, start, score) =>
          isCustomListFrameAllowed(species, start, score, metadata.fileStart, modelID)
        : undefined,
      merge: mergeOverlap,
    });
  });

  /*
  ----------------------------------
  STORE EMBEDDINGS
  ----------------------------------
  */

  if (!selection && embeddingsBatch) {
    STATE.fileIDMap ??= new Map;
    const fileIDMap = STATE.fileIDMap
    if (!fileIDMap.get(file)) {
      const row = await STATE.db.getAsync('SELECT id FROM files WHERE name = ?', file);
      fileIDMap.set(file, row?.id);
    }
    const fileID = fileIDMap.get(file);
    if (fileID !== undefined) {
      await storeEmbeddings({
        db: STATE.db,
        dbMutex,
        fileID,
        embeddings: embeddingsBatch,
        keys: keysArray
      });
    }
  }


  /*
  ----------------------------------
  PIPELINE MANAGEMENT
  ----------------------------------
  */

  predictionsReceived[file]++;
  const received = sumObjectValues(predictionsReceived);
  if (!selection && worker === 0) {
    estimateTimeRemaining(received);
  }
  DEBUG && console.log(`file: ${file}, duration: ${METADATA[file].duration}, batches: ${batchesToSend[file]}, received: ${predictionsReceived[file]}`)
  return worker;
};

/**
 * Finalize merged detections for a file: flush in-memory detections, 
 * persist them when appropriate, send them to the UI, update the processing queue, 
 * and emit completion alerts if the run produced no detections.
 *
 * If detections remain after flushing, this function inserts them into the disk database 
 * unless a selection is active, posts them to the UI, and requests an interim summary. 
 * It uses file metadata (latitude/longitude) and current STATE (model, detection settings, list)
 *  to determine persistence and alert behavior. 
 * When all queued files are complete and this worker produced no detections (global index === 0),
 *  it emits a `noDetections` or `noDetectionsDetailed2` alert depending on whether the run was 
 * a selection.
 *
 * @param {string} file - Path of the audio file whose detection processing is completing.
 * @param {Object} run - The detection run that owns this completion.
 */
async function onDetectionComplete(file, run) {
  const isCurrentRun = () => STATE.currentRun === run;
  const { modelID, detect, selection, list } = STATE;
  const {overlap, dropSingles, confidence} = detect;
  const dropSingle = !selection && !!overlap && dropSingles;
  const metadata = METADATA[file];
  const lat = metadata.lat || STATE.lat;
  const lon = metadata.lon || STATE.lon;
  const isCustomList = STATE.list === "custom";

  const remaining = flushDetectionState(file, dropSingle);

  if (remaining.length) {
    if (!selection) {
      await generateInsertQuery(
        remaining,
        file,
        modelID,
        isCustomList
      ).catch(console.warn);
      if (!isCurrentRun()) return;
    }

    await sendResultsToUI(
      remaining,
      file,
      modelID,
      lat,
      lon,
      isCustomList,
      run
    );
    if (!isCurrentRun()) return;
    if (!selection && STATE.increment() === 0) {
      await getSummary({interim: true, run}).catch(console.warn);
      if (!isCurrentRun()) return;
    }
  }
  if (!isCurrentRun()) return;
  updateQueue(file);

  if (QUEUE.allComplete()) {
      if (index === 0) {
        if (selection) {
          generateAlert({ message: "noDetections" });
        } else {
          generateAlert({
            message: "noDetectionsDetailed2",
            variables: {
              file,
              list,
              confidence: confidence / 10
            }
          });
        }
      }
    }
}
/**
 * Limit detections to the top-ranked entries within each identical time window.
 *
 * Groups consecutive detections that share the same `start` and `end`, sorts each
 * group by confidence score (descending), and keeps up to `topRankin` items from
 * each group.
 *
 * @param {Array<Object>} detections - Array of detection objects containing at least `start`, `end`, and `confidence` (or `score`) numeric properties.
 * @param {number} topRankin - Maximum number of detections to keep per identical `(start,end)` group.
 * @returns {Array<Object>} An array of detections with at most `topRankin` items per identical time window, sorted by confidence within each group.
 */
function filterDetectionsByRank(detections, topRankin) {
  const result = [];
  let i = 0;

  while (i < detections.length) {
    const current = detections[i];
    const { start, end } = current;

    // Collect all items with same start/end
    let j = i;
    while (
      j < detections.length &&
      detections[j].start === start &&
      detections[j].end === end
    ) {
      j++;
    }

    // Extract the group and sort by confidence descending
    const group = detections.slice(i, j);
    group.sort((a, b) => (b.confidence || b.score || 0) - (a.confidence || a.score || 0));

    // Take top topRankin items from the sorted group
    const limit = Math.min(group.length, topRankin);
    for (let k = 0; k < limit; k++) {
      result.push(group[k]);
    }

    // Skip entire group
    i = j;
  }

  return result;
}
/**
 * Filters detection objects, converts them to UI-ready result records, and emits them to the UI.
 *
 * Processes each detection by applying confidence and inclusion-list thresholds, computes absolute
 * timestamps and daylight status, splits model labels into scientific/common names, optionally
 * applies custom-list acceptance, and sends each approved result via sendResult. When many results
 * are emitted, schedules interim summary queries.
 *
 * @param {Array<Object>} detections - Array of detection objects with keys `{species, start, end, confidence}` where `start`/`end` are seconds relative to the file and `confidence` is a numeric score.
 * @param {string} file - File path or identifier for the audio file the detections belong to.
 * @param {number} modelID - Model identifier (passed for context; not used to transform results here).
 * @param {number} lat - Latitude used to compute daylight for each detection timestamp.
 * @param {number} lon - Longitude used to compute daylight for each detection timestamp.
 * @param {boolean} isCustomList - If true, apply additional per-result acceptance via allowedByList (skipped for selection mode).
 * @param {Object} run - The detection run that owns these results.
 */
async function sendResultsToUI(detections, file, modelID, lat, lon, isCustomList, run) {
  const { selection, detect, modelLabels, model } = STATE;
  const { confidence: threshold, topRankin } = detect;
  const included = await getIncludedIDs(file).catch(console.warn);
  if (STATE.currentRun !== run) return;
  const metadata = METADATA[file];

  const filteredDetections = [];

  for (const det of detections) {
    const { species, start, end, confidence } = det;
    if (!isCustomList && confidence < (selection ? 50 : threshold)) continue;
    const [sname, cname] = modelLabels[species].split(getSplitChar());
    if (included.length && !included.includes(species + 1)) continue;
    const timestamp = metadata.fileStart + start * 1000;
    const result = {
      timestamp,
      position: start,
      end,
      file,
      cname,
      sname,
      isDaylight: isDuringDaylight(timestamp, lat, lon),
      score: confidence,
      model,
      modelID
    };
    if (isCustomList && !selection && !allowedByList(result)) continue;
    filteredDetections.push(det);
  }

  const rankedDetections = selection
    ? filteredDetections
    : filterDetectionsByRank(filteredDetections, topRankin);

  for (const det of rankedDetections) {
    const { species, start, end, confidence: score } = det;
    const [sname, cname] = modelLabels[species].split(getSplitChar());
    const timestamp = metadata.fileStart + start * 1000;
    const result = {
      timestamp,
      position: start,
      end,
      file,
      cname,
      sname,
      isDaylight: isDuringDaylight(timestamp, lat, lon),
      score,
      model,
      modelID
    };

    sendResult(++index, result, false);
    if (index > 499) setGetSummaryQueryInterval(NUM_WORKERS);
  }
}
/**
 * Update the UI footer with a localized estimate of remaining analysis time based on processed batches.
 *
 * Calculates percent complete, estimated minutes remaining, and processing speed, then sends a localized
 * progress message to the UI. If there are no total batches or progress cannot be determined, no message is sent.
 *
 * @param {number} batchesReceived - Number of analysis batches processed so far for the current run.
 */
async function estimateTimeRemaining(batchesReceived) {
  const {totalBatches, clippedBatches} = STATE;
  if (!totalBatches) return;
  const remainingBatches = totalBatches - clippedBatches;
  const progress = remainingBatches > 0 ? batchesReceived / remainingBatches : 0;
  if (progress === 0 || remainingBatches === 0) return; // No batches to process
  const elapsedMinutes = (Date.now() - predictionStart) / 60_000;
  const estimatedTime = elapsedMinutes / progress;
  const processedMinutes = ((STATE.allFilesDuration - STATE.clippedFilesDuration) / 60) * progress;
  const remaining = estimatedTime - elapsedMinutes;
  const speed = (processedMinutes / elapsedMinutes).toFixed(0);
  const i18n = {
    en: { less: 'Less than a minute remaining', min: 'minutes remaining' },
    da: { less: 'Mindre end et minut tilbage', min: 'minutter tilbage' },
    de: { less: 'Weniger als eine Minute verbleibend', min: 'Minuten verbleibend' },
    es: { less: 'Queda menos de un minuto', min: 'minutos restantes' },
    fr: { less: 'Moins d’une minute restante', min: 'minutes restantes' },
    ja: { less: '残り1分未満', min: '分残り' },
    nl: { less: 'Minder dan een minuut resterend', min: 'minuten resterend' },
    pt: { less: 'Menos de um minuto restante', min: 'minutos restantes' },
    ru: { less: 'Осталось меньше минуты', min: 'минут осталось' },
    sv: { less: 'Mindre än en minut kvar', min: 'minuter kvar' },
    zh: { less: '剩余不到一分钟', min: '分钟剩余' }
  }  
  const locale = STATE.locale in i18n ? STATE.locale : 'en';
  const text =
    remaining < 1
      ? `${i18n[locale].less} (${speed}x)`
      : `${remaining.toFixed(0)} ${i18n[locale].min} (${speed}x)`;

  sendProgress(text, progress*100);

}

/**
 * Dispatches and handles messages received from worker threads, updating worker state,
 * forwarding results to parsers, emitting UI events, and generating alerts as appropriate.
 *
 * Accepts messages with a `data.message` field such as `"model-ready"`, `"prediction"`,
 * `"spectrogram"`, `"training-progress"`, and `"training-results"` and performs the
 * corresponding application updates (marking workers ready/available, parsing predictions
 * and advancing file processing, producing spectrogram files, posting footer progress,
 * and creating alerts).
 *
 * @param {MessageEvent} e - Worker message event whose `data` object contains the message type and payload.
 */
async function parseMessage(e) {
  const response = e.data;

  switch (response.message) {

    case "model-download-progress": {
      if (modelDownloadWorker === null) {
        modelDownloadWorker = response.worker;
        UI.postMessage({ event: "model-download-state", active: true });
      }
      sendProgress(
        "Downloading ${model} on first use",
        response.percent,
        "model-download-progress-text",
        { model: response.model }
      );
      break;
    }
    case "model-assets-ready": {
      if (modelDownloadWorker === response.worker) {
        modelDownloadWorker = null;
        UI.postMessage({ event: "model-download-state", active: false });
      }
      if (modelAssetsResolve) {
        const resolve = modelAssetsResolve;
        modelAssetsResolve = null;
        modelAssetsReject = null;
        resolve(response.modelAssetsPath);
      }
      break;
    }
    case "model-download-cancelled": {
      if (modelDownloadWorker === response.worker) {
        modelDownloadWorker = null;
        UI.postMessage({ event: "model-download-state", active: false });
        sendProgress("", 100);
        if (modelAssetsReject) {
          const reject = modelAssetsReject;
          modelAssetsResolve = null;
          modelAssetsReject = null;
          const error = new Error("Model download cancelled");
          error.name = "AbortError";
          reject(error);
        }
      }
      break;
    }
    case "model-ready": {
      if (!SEEN_MODEL_READY) {
        READY_MODEL_WORKERS.add(response.worker);
        if (READY_MODEL_WORKERS.size >= predictWorkers.length) {
          SEEN_MODEL_READY = true;
          sampleRate = response.sampleRate;
          const backend = response.backend;
          DEBUG && console.log(backend);
          settleModelRuntime();

          UI.postMessage({
            event: "model-ready",
            message: "Give It To Me Baby. Uh-Huh Uh-Huh",
          });
        }
      }
      break;
    }
    case "onnxruntime-load-failure": {
      modelDownloadWorker = null;
      UI.postMessage({ event: "model-download-state", active: false });
      sendProgress("", 100);
      const {cause, model} = response;
      const error = new Error(`${model} failed to load: ${cause || "unknown error"}`);
      settleModelRuntime(error);
      if (modelAssetsReject) {
        const reject = modelAssetsReject;
        modelAssetsResolve = null;
        modelAssetsReject = null;
        reject(error);
      }
      generateAlert({message: 'noDLL', type: 'error', variables: {cause: cause || '', model}});
      console.warn(`${model} load failure: `, cause);
      UI.postMessage({event: "model-ready", message: "Model failed to load"});
      break;
    }
    case "model-error": {
      modelDownloadWorker = null;
      UI.postMessage({ event: "model-download-state", active: false });
      sendProgress("", 100);
      if (!SEEN_MODEL_READY) {
        SEEN_MODEL_READY = true;
        const errorInfo = response.error || {};
        const error = new Error(errorInfo.message || "Unknown error");
        if (errorInfo.code) error.code = errorInfo.code;
        settleModelRuntime(error);
        if (modelAssetsReject) {
          const reject = modelAssetsReject;
          modelAssetsResolve = null;
          modelAssetsReject = null;
          reject(error);
        }

        if (error.message === "Failed to fetch") {
          error.message = "Model files missing or inaccessible";
        }

        generateAlert({
          type: "error",
          message: error.code === "INSUFFICIENT_MODEL_DISK_SPACE"
            ? "modelDownloadInsufficientSpace"
            : error.message
        });

        UI.postMessage({
          event: "model-ready",
          message: "Model failed to load",
        });
      }
      break;
    }

    case "spectrogram": {
      onSpectrogram(
        response.filepath,
        response.file,
        response.width,
        response.height,
        response.image,
        response.channels
      );
      break;
    }

    case "training-progress": {
      const { progress, text } = response;
      sendProgress(text, progress);
      break;
    }

    case "training-results": {
      generateAlert({
        type: response.type,
        autohide: response.autohide,
        message: response.notice,
        variables: response.variables,
        complete: response.complete,
        history: response.history
      });
      break;
    }

  }
}

/**
 * Mark a file as finished processing and begin processing the next
 *
 * @param {string|object} file - File identifier (file path or file record) to remove from the processing list.
 */
function updateQueue(file) {
  // This method to determine file complete
  QUEUE.markComplete(file)
  if (DEBUG) console.log(
    "queue length is: ", QUEUE.getSize('inProgress') + QUEUE.getSize('pending')
    );
  processNextFile();
}


/**
 * Dequeues the next file from the prediction queue, determines analysis time boundaries, and schedules prediction for each boundary segment.
 *
 * If a file cannot be located or processed, posts a warning and continues with the next file. Updates UI progress state and internal counters as segments are dispatched.
 *
 * @param {Object} [options] - Options to override default boundary selection and worker assignment.
 * @param {number} [options.start] - Explicit start time (seconds) for analysis on the dequeued file; when provided, a single boundary segment from `start` to `end` is used.
 * @param {number} [options.end] - Explicit end time (seconds) for analysis on the dequeued file; used together with `start`.
 * @param {Worker} [options.worker] - Prediction worker to handle the scheduled prediction, if a specific worker is required.
 */
async function processNextFile({
  start = undefined,
  end = undefined
} = {}) {
  const run = STATE.currentRun;
  const isCurrentRun = () => Boolean(run && STATE.currentRun === run && !run.cancelled);
  if (!isCurrentRun()) return;
  const files = QUEUE.getAllPaths('pending');
  if (files.length === 0) {
    if (QUEUE.getSize('inProgress') === 0) {
      if (!STATE.selection) {
        await getSummary({run}).catch(console.warn);
        if (!isCurrentRun()) return;
        // Clear the prepared statements & params
        resetStmts();
      }
      DEBUG && console.log("All files processed.");
      UI.postMessage({ event: "analysis-complete" });
    }
    return;
  }
  let file = files.shift();
  QUEUE.setStatus(file, 'inProgress')
  predictionsReceived[file] = 0;
  const found = await getWorkingFile(file).catch((error) => {
    if (!isCurrentRun()) return;
    if (error instanceof Event)
      error = `Event passed ${error.type}, attached to ${error.currentTarget}`;
    const message = error.message || error;
    if (QUEUE.transition(file, 'inProgress', 'missing')) {
      console.warn("Error in getWorkingFile", message);
      generateAlert({
        type: "warning",
        message: "noFile",
        variables: { error: message },
      });
    }
  });
  if (!isCurrentRun()) return;
  if (found) {
    STATE.lastProcessedBatch[file] = -1;
    let boundaries = [];
    if (start === undefined)
      try {
        boundaries = await setStartEnd(file);
      } catch (error) {
        if (!isCurrentRun()) return;
        console.warn("Error in setStartEnd", error);
        updateQueue(file);
        return;
      }
    else {
      boundaries.push({ start: start, end: end });
      batchesToSend[file] = getBatchesToSend(end - start - EPSILON);
    }
    for (let i = 0; i < boundaries.length; i++) {
      if (!isCurrentRun()) return;
      const { start, end } = boundaries[i];
      if (start === null || start === end) {
        // Nothing to do for this file
        generateAlert({ message: "noNight", variables: { file } });
        DEBUG && console.log("Recursion: start = end");
        updateQueue(file);
        continue;
      } else {
        if (!STATE.selection && !sumObjectValues(predictionsReceived)) {
        const awaiting = {
          en: "Awaiting detections",
          da: "Afventer detektioner",
          de: "Warten auf Erkennungen",
          es: "Esperando detecciones",
          fr: "En attente des détections",
          ja: "検出を待機中",
          nl: "Wachten op detecties",
          pt: "Aguardando detecções",
          ru: "Ожидание обнаружений",
          sv: "Väntar på detektioner",
          zh: "等待检测",
        };
          sendProgress(awaiting[STATE.locale] || awaiting["en"], 0);
        }
        UI.postMessage({
          event: "update-audio-duration",
          value: end - start,
        });
        try {
          await getPredictBuffers({ file, start, end, run });
        } catch (error) {
          if (!isCurrentRun()) return;
          console.warn(error);
          updateQueue(file);
          return; // stop processing this file after queue advancement
        }
      }
    }
  } else {
    DEBUG && console.log("Recursion: file not found");
    QUEUE.transition(file, 'inProgress', 'missing'); // Ensure missing files are marked as such in the queue
    updateQueue(file); // advances queue; markComplete no-ops on terminal states
  }
}

function sumObjectValues(obj) {
  let total = 0;
  for (const key in obj) {
    total += obj[key];
  }
  return total;
}

/**
 * Compute active time intervals within a file for a given daylight period ("day" or "night") and update batching/clipping state.
 *
 * Calculates one or more intervals (in seconds, relative to the file start) where the requested period is active inside the file's time range. Clips day/night boundaries to the file start/end, records how much time was excluded, updates STATE.clippedBatches and STATE.clippedFilesDuration, and sets batchesToSend[file] to the number of processing batches for the kept intervals.
 *
 * @param {string} file - Identifier or path of the file used as key in batchesToSend.
 * @param {number} fileStart - File start timestamp in milliseconds (local time).
 * @param {number} fileEnd - File end timestamp in milliseconds (local time).
 * @param {number} latitude - Latitude used for sunrise/sunset calculations.
 * @param {number} longitude - Longitude used for sunrise/sunset calculations.
 * @param {'day'|'night'} period - Period to compute intervals for; "day" returns dawn→dusk intervals, "night" returns dusk→next dawn intervals.
 * @returns {Array<{start: number, end: number}>} Array of intervals in seconds relative to the file start; returns [{start:0, end:0}] when no active period is found.
 */

function calculateTimeBoundaries(
  file,
  fileStartMs,
  fileEndMs,
  latitude,
  longitude,
  period
) {
  const intervals = getIntervals(fileStartMs, fileEndMs, latitude, longitude, period);

  const fileDurationSeconds = (fileEndMs - fileStartMs) / 1000;
  // Sum kept (active) time
  const keptSeconds = intervals.reduce((sum, i) => sum + (i.end - i.start), 0);
  // Amount clipped from the file
  const clippedSeconds = Math.max(0, fileDurationSeconds - keptSeconds);
  // Update global state
  STATE.clippedBatches += getBatchesToSend(clippedSeconds);
  STATE.clippedFilesDuration += clippedSeconds;
  batchesToSend[file] = intervals.reduce((total, interval) => {
    if (interval.start == null || interval.end == null) return total;
    return total + getBatchesToSend(interval.end - interval.start - EPSILON);
  }, 0);
  return intervals;
}

function getIntervals(fileStartMs, fileEndMs, latitude, longitude, period) {
  const intervals = [];
  const startDay = new Date(fileStartMs);
  startDay.setHours(12, 0, 0, 0);
  if (period !== 'day') {
    startDay.setDate(startDay.getDate() - 1);
  }
  const endDay = new Date(fileEndMs);
  endDay.setHours(12, 0, 0, 0);
  for (
    let day = new Date(startDay);
    day <= endDay;
    day.setDate(day.getDate() + 1)
  ) {
    const today = SunCalc.getTimes(day, latitude, longitude);
    let periodStart, periodEnd;
    if (period === 'day') {
      // day
      periodStart = today.dawn.getTime();
      periodEnd = today.dusk.getTime();
    } else {
      const nextDay = new Date(day);
      nextDay.setDate(day.getDate() + 1);
      const tomorrow = SunCalc.getTimes(nextDay, latitude, longitude);
      periodStart = today.dusk.getTime();
      periodEnd = tomorrow.dawn.getTime();
    }

    // Clip to file range
    const clippedStart = Math.max(periodStart, fileStartMs);
    const clippedEnd = Math.min(periodEnd, fileEndMs);
    if (clippedStart < clippedEnd) {
      intervals.push({
        start: (clippedStart - fileStartMs) / 1000,
        end: (clippedEnd - fileStartMs) / 1000,
      });
    }
  }
  return intervals.length ? intervals : [{ start: null, end: null }];
}

/**
 * Determine the processing intervals within an audio file based on metadata and detection mode.
 *
 * If nocturnal-migration mode is enabled, returns intervals clipped to computed dawn/dusk (or dusk→dawn) boundaries for the file using its timestamp and location; otherwise returns a single interval covering the file and sets batchesToSend[file] to the number of processing batches for that duration.
 *
 * @param {string} file - The file key used to look up metadata in METADATA.
 * @returns {Promise<Array<{start: number, end: number}>>} An array of intervals with `start` and `end` in seconds, relative to the start of the file.
 
*/
async function setStartEnd(file) {
  const meta = METADATA[file];
  const nocmig = STATE.detect.nocmig;
  let boundaries; 
  //let start, end;
  if (nocmig) {
    const fileEnd = meta.fileStart + meta.duration * 1000;
    // Note diskDB used here
    const result = await STATE.db.getAsync(
      "SELECT * FROM locations WHERE id = ?",
      meta.locationID
    );
    const { lat, lon } = result
      ? { lat: result.lat, lon: result.lon }
      : { lat: STATE.lat, lon: STATE.lon };
    boundaries = calculateTimeBoundaries(
      file,
      meta.fileStart,
      fileEnd,
      lat,
      lon,
      nocmig
    );
  } else {
    boundaries = [{ start: 0, end: meta.duration }];
    batchesToSend[file] = getBatchesToSend(meta.duration);
  }
  return boundaries;
}

/**
 * Compute how many prediction batches are required to cover an audio segment.
 *
 * If the current model includes "batpack", the duration is treated as ten times longer
 * to account for model-specific time scaling.
 *
 * @param {number} duration - Audio segment length in seconds.
 * @returns {number} The positive integer count of batches needed to process the segment.
 */
function getBatchesToSend(duration) {
  if (!duration || duration <= 0) return 0;
  if (STATE.model.includes('batpack')) duration *= 10;
  const overlap = STATE.detect.overlap;
  const stepSamples = Math.round(sampleRate * WINDOW_SIZE * (1 - overlap));
  const durationSamples = Math.round(duration * sampleRate);
  const windows = Math.floor((durationSamples - 1) / stepSamples) + 1;
  return Math.max(1, Math.ceil(windows / BATCH_SIZE));
}



const resetStmts = () => {
  Object.assign(STATE.database, {
    summaryStmt: null,
    summaryParams: null,
    resultsStmt: null,
    resultsParams: null
  });
}
async function getSummaryRows(cache) {
  let { summaryStmt, summaryParams } = STATE.database;
  if (!summaryStmt || !cache) {
    DEBUG && console.log('Regenerating summary SQL')
    const { sql, params } = await prepSummaryStatement();
    summaryStmt = STATE.db.prepare(sql);
    summaryParams = params;
    STATE.database.summaryStmt = summaryStmt;
    STATE.database.summaryParams = summaryParams;
  }
  // First param is always confidence
  const {confidence, topRankin} = STATE.detect;
  summaryParams[0] = STATE.list === 'custom' ? 0 : confidence;
  if (STATE.list !== 'custom') {
    summaryParams[summaryParams.length - 1] = topRankin;
  }
  return await summaryStmt.allAsync(...summaryParams);
}

function rankCustomSummaryRows(rows, merge, topRankin) {
  const partitions = new Map();
  for (const row of rows) {
    const key = JSON.stringify(
      merge ? [row.fileID, row.position] : [row.fileID, row.modelID, row.position]
    );
    const partition = partitions.get(key) || [];
    partition.push(row);
    partitions.set(key, partition);
  }

  const rankedRows = [];
  for (const partition of partitions.values()) {
    partition.sort((a, b) => b.score - a.score);
    let rank = 0;
    partition.forEach((row, index) => {
      if (index === 0 || row.score !== partition[index - 1].score) {
        rank = index + 1;
      }
      if (rank <= topRankin) rankedRows.push(row);
    });
  }
  return rankedRows;
}

const getSummary = async ({
  format,
  path,
  headers,
  species,
  active,
  interim = false,
  action,
  cache = true,
  run
} = {}) => {
  if (run && STATE.currentRun !== run) return;
  if (interim && STATE.summaryRunning) return;
  try{
    STATE.summaryRunning = true;
    const t0 = Date.now();
    const offset = species ? STATE.filteredOffset[species] : STATE.globalOffset;
    const rows = await getSummaryRows(interim || cache);
    if (run && STATE.currentRun !== run) return;
    DEBUG && console.log(`getting summary took ${Date.now() - t0} ms`)
    const allowedRows =
      STATE.list === 'custom'
        ? rankCustomSummaryRows(
            rows.filter(allowedByList),
            STATE.detect.merge,
            STATE.detect.topRankin
          )
        : rows;
    let summary = Object.create(null);

    for (const row of allowedRows) {
      const key = row.cname;

      if (!summary[key]) {
        summary[key] = {
          cname: row.cname,
          sname: row.sname,
          count: 0,
          calls: 0,
          max: 0
        };
      }

      summary[key].count += 1;
      summary[key].calls += row.callCount || 1;
      summary[key].max = Math.max(summary[key].max, row.score);
    }
    const [field, direction] = STATE.summarySortOrder.split(" ");
    const sortFunctions = {
      count: (a, b) => direction === "ASC" ? a.count - b.count : b.count - a.count, 
      calls: (a, b) => direction === "ASC" ? a.calls - b.calls : b.calls - a.calls,
      max: (a, b) => direction === "ASC" ? a.max - b.max : b.max - a.max,
      cname: (a, b) => direction === "ASC" ? a.cname.localeCompare(b.cname) : b.cname.localeCompare(a.cname),
      sname: (a, b) => direction === "ASC" ? a.sname.localeCompare(b.sname) : b.sname.localeCompare(a.sname),
    };
    summary = Object.values(summary).sort(sortFunctions[field]);
    if (format){ // Export called
      await exportData(summary, path, format, headers);
    } else {
      const event = interim ? "update-summary" : "summary-complete";
      UI.postMessage({
        event: event,
        summary: summary,
        offset: offset,
        filterSpecies: species,
        active: active,
        action: action,
      });
    }
  } finally{
    if (!run || STATE.currentRun === run) STATE.summaryRunning = false;
  }
};


async function getResultsRows(cache, species, limit, offset, topRankin, format) {
  let { resultsStmt, resultsParams } = STATE.database;
  if (!resultsStmt || !cache) {
    DEBUG && console.log('Regenerating results SQL')
    const {sql, params} = await prepResultsStatement(
      species,
      limit,
      offset,
      topRankin,
      format
    );
    resultsStmt = STATE.db.prepare(sql);
    resultsParams = params;
    if (cache){
      STATE.database.resultsStmt = resultsStmt;
      STATE.database.resultsParams = resultsParams;
    }
  }
  // Handle bound parameter changes
  // First param is always confidence
  resultsParams[0] = STATE.list === 'custom' ? 0 : STATE.detect.confidence;
  // Handle species filter and pagination changes
  if (limit !== Infinity) {
    resultsParams[resultsParams.length - 1] = offset;
    resultsParams[resultsParams.length - 3] = topRankin;
    resultsParams[resultsParams.length - 4] = species;
    resultsParams[resultsParams.length - 5] = species;

  } else {
    resultsParams[resultsParams.length - 1] = topRankin;
    resultsParams[resultsParams.length - 2] = species;
    resultsParams[resultsParams.length - 3] = species;
  }
  try {
    return await resultsStmt.allAsync(...resultsParams);
  } finally {
    if (!cache) resultsStmt.finalize();
  }

}


/**
 *
 * @param files: files to query for detections
 * @param species: filter for SQL query
 * @param limit: the pagination limit per page
 * @param offset: is the SQL query offset to use
 * @param topRankin: return results >= to this rank for each position
 * @param path: if set, will export audio or text of the returned results to this folder
 * @param directory: if set, will export audio of the returned results to this folder
 * @param format: whether to export audio or text
 *
 * @returns {Promise<integer> } A count of the records retrieved
 */

const getResults = async ({
  species = undefined,
  limit = STATE.limit,
  offset = undefined,
  topRankin = STATE.detect.topRankin,
  path = undefined,
  format = undefined,
  active = undefined,
  position = undefined,
  cache = format === undefined, // Don't cache for exports
} = {}) => {
  let confidence = STATE.detect.confidence;
  const customList = STATE.list === 'custom';
  if (position) {
    offset = (position.page - 1) * limit;
    // We want to consistently move to the next record. If results are sorted by time, this will be row + 1.
    active = position.row; //+ 1;
  }
  offset =
    offset ??
    (species ? STATE.filteredOffset[species] ?? 0 : STATE.globalOffset);
  if (species) STATE.filteredOffset[species] = offset;
  else STATE.update({ globalOffset: offset });

  let index = offset;
  const t0 = Date.now();

  let result = await getResultsRows(
    cache, 
    species, 
    customList ? Infinity : limit, 
    offset, 
    topRankin, 
    format);
  // Apply custom list filtering
  if (customList){
    result = result.map( (r) => allowedByList(r) ? r : null).filter(r => r !== null).slice(offset, offset + limit);
  }
  if (["text", "eBird", "Raven"].includes(format)) {
    await exportData(result, path, format);
  } else if (format === "Audacity") {
    await exportAudacity(result, path);
  } else {
    let count = 0;
    const savingFiles = {
      en: "Saving files:",
      da: "Gemmer filer:",
      de: "Dateien werden gespeichert:",
      es: "Guardando archivos:",
      fr: "Enregistrement des fichiers :",
      ja: "ファイルを保存中：",
      nl: "Bestanden opslaan:",
      pt: "A guardar ficheiros:",
      ru: "Сохранение файлов:",
      sv: "Sparar filer:",
      zh: "正在保存文件：",
    };
    const savingText = savingFiles[STATE.locale] || savingFiles["en"];
    // Prepare circle statement
    let qualifier = '';
    let speciesParam;
    if (STATE.list !== 'everything'){
      const result = await getSpeciesSQLAsync();
      qualifier = result.SQL;
      speciesParam = result.param;
    }
    const circleStmt = STATE.db.prepare(`
      SELECT r.position * 1000 + f.filestart as timestamp, cname, confidence AS score, r.modelID FROM records r
        JOIN species s ON r.speciesID = s.id
        JOIN files f ON f.id = r.fileID
        WHERE position = ?
        AND confidence >= ? and fileID = ? ${qualifier}`);
    for (let i = 0; i < result.length; i++) {
      count++;
      const r = result[i];
      if (format === "audio") {
        if (limit) {
          // Audio export. Format date to YYYY-MM-DD-HH-MM-ss
          const date = new Date(r.timestamp);
          const dateArray = date.toString().split(" ");
          const dateString = dateArray
            .slice(0, 5)
            .join(" ")
            .replaceAll(":", "_");

          const filename = `${r.cname.replaceAll('/', '-')}_${dateString}.${count}.${STATE.audio.format}`;
          DEBUG &&
            console.log(
              `Exporting from ${r.file}, position ${r.position}, into folder ${path}`
            );
          await saveAudio(
            r.file,
            r.position,
            r.end,
            filename,
            { Artist: "Chirpity" },
            path
          );
          // Progress updates
          sendProgress(`${savingText} ${filename}`, (count / result.length)*100);

          i === result.length - 1 &&
            generateAlert({
              message: "goodAudioExport",
              variables: { number: result.length, path },
            });
        }
      } else if (species && STATE.mode !== "explore") {
        const t0 = Date.now();
        // get a number for the circle
        const params = [r.position, customList ? 0 : confidence, r.fileID];
        speciesParam && params.push(speciesParam);
        let res = await circleStmt.allAsync(...params);
        if (customList) {
          res = res.map(r => allowedByList(r)).filter(Boolean)
        }
        r.count = res.length;
        DEBUG && console.log(`checking for the circle took ${Date.now() - t0} ms`)
        sendResult(++index, r, true);
      } else {
        sendResult(++index, r, true);
      }
      if (i === result.length - 1)
        UI.postMessage({ event: "processing-complete" });
    }
    if (!result.length) {
      if (STATE.selection) {
        // No more detections in the selection
        generateAlert({ message: "noDetections" });
      } else {
        species = species || "";
        const i18 = {
          en: { night: 'nocturnal', day: 'diurnal' },
          da: { night: 'nataktiv', day: 'dagaktiv' },
          de: { night: 'nachtaktiv', day: 'tagaktiv' },
          es: { night: 'nocturno', day: 'diurno' },
          fr: { night: 'nocturne', day: 'diurne' },
          ja: { night: '夜行性', day: '昼行性' },
          nl: { night: 'nachtactief', day: 'dagactief' },
          pt: { night: 'noturno', day: 'diurno' },
          ru: { night: 'ночной', day: 'дневной' },
          sv: { night: 'nattaktiv', day: 'dagaktiv' },
          zh: { night: '夜行性', day: '昼行性' }
        };
        let period, nocmigMode = STATE.detect.nocmig;
        if (nocmigMode) {
          period = nocmigMode === true ? 'night' : 'day';
          period = (i18[STATE.locale] || i18["en"])[period];
        }
        const nocmig = STATE.detect.nocmig ? `<b>${period}</b>` : "";
        const archive = STATE.mode === "explore" ? "in the Archive" : "";
        generateAlert({
          message: `noDetectionsDetailed`,
          variables: { nocmig, archive, species, list: STATE.list },
        });
      }
    }
    (STATE.selection && topRankin !== STATE.detect.topRankin) ||
      UI.postMessage({
        event: "database-results-complete",
        active,
        select: position?.start,
      });
  }
  DEBUG && console.log(`GetResults took ${Date.now() - t0} ms`)
};

/**
 * Exports detection results as Audacity label track files grouped by audio file.
 *
 * Each output file contains tab-delimited start and end times with species names and confidence scores, formatted for Audacity label import.
 *
 * @param {Array<Object>} result - Detection results to export, each containing file, position, end, cname, and score.
 * @param {string} directory - Directory where the label track files will be saved.
 */
function reportSaveError(filePath, error) {
  const code = error?.code;
  const readableError =
    code === "ENOSPC" || code === "EDQUOT"
      ? "saveBlockedDiskFull"
      : ["EBUSY", "EACCES", "EPERM"].includes(code)
        ? "saveBlockedInUse"
        : "saveBlockedUnknown";
  generateAlert({
    type: "warning",
    message: "saveBlocked",
    variables: {
      filePath,
      readableError,
      errorMessage: error?.message || String(error),
    },
  });
}

async function exportAudacity(result, directory) {
  const { writeToPath } = require("@fast-csv/format");
  const groupedResult = result.reduce((acc, item) => {
    // Check if the file already exists as a key in acc
    const filteredItem = {
      start: item.position,
      end: item.end,
      cname: `${item.cname} ${item.score / 10}%`,
    };
    if (!acc[item.file]) {
      // If it doesn't, create an array for that file
      acc[item.file] = [];
    }
    // Push the item into the array for the matching file key
    acc[item.file].push(filteredItem);
    return acc;
  }, {});
  let savedCount = 0;
  for (const [file, rows] of Object.entries(groupedResult)) {
    const suffix = p.extname(file);
    const filename = p.basename(file, suffix) + ".txt";
    const filePath = p.join(directory, filename);
    try {
      await new Promise((resolve, reject) => {
        writeToPath(filePath, rows, {
          headers: false,
          delimiter: "\t",
        })
          .once("error", reject)
          .once("finish", resolve);
      });
      savedCount++;
    } catch (error) {
      reportSaveError(filePath, error);
      if (error?.code === "ENOSPC" || error?.code === "EDQUOT") break;
    }
  }
  if (savedCount) {
    generateAlert({
      message: "goodAudioExport",
      variables: { number: savedCount, path: directory },
    });
  }
}


/**
 * Export detection or summary records to a CSV file in the specified format.
 *
 * Supports formats: "text", "eBird", "Raven", and "summary". "Raven" output uses a tab delimiter and assigns selection numbers and cumulative file offsets. "eBird" output aggregates species counts by Start Time, Common name, and Species. "summary" output applies the provided header mapping and converts the `max` field by dividing it by 1000.
 *
 * @param {Array<Object>} result - Array of detection or summary records to export.
 * @param {string} filename - Destination filesystem path for the exported CSV.
 * @param {string} format - Export format: "text", "eBird", "Raven", or "summary".
 * @param {Object} [headers] - Optional mapping of source keys to column headers (used for "summary" format).
 */
async function exportData(result, filename, format, headers) {
  const formatFunctions = {
    text: "formatCSVValues",
    eBird: "formateBirdValues",
    Raven: "formatRavenValues",
  };
  let formattedValues = [];
  const BATCH_SIZE = 10_000;
  const { writeToPath } = require("@fast-csv/format");
  if (format === 'summary'){
    formattedValues = result.map(item => {
      const renamedItem = {};
      for (const key in headers) {
        key === 'max' && (item[key] /= 1000)
        renamedItem[headers[key]] = item[key];
      }
      return renamedItem;
    });
  } else {
    const { ExportFormatter } = require("./js/utils/exportFormatter.js");
    const formatter = new ExportFormatter(STATE);
    const locationMap = await formatter.getAllLocations();
    let ravenOffsets;
    if (format === "Raven") {
      const filePaths = STATE.openFiles?.length
        ? STATE.openFiles
        : QUEUE.getAllPaths();
      const archivePrefix = STATE.library.location
        ? STATE.library.location + p.sep
        : "";
      const getArchiveName = file =>
        archivePrefix && file.startsWith(archivePrefix)
          ? file.slice(archivePrefix.length)
          : file;
      const archiveNames = filePaths.map(getArchiveName);
      const fileRows = filePaths.length
        ? await STATE.db.allAsync(`
            SELECT name, archiveName, duration, filestart
            FROM files
            WHERE name IN (SELECT value FROM json_each(?))
               OR archiveName IN (SELECT value FROM json_each(?))
            ORDER BY filestart, id
          `, JSON.stringify(filePaths), JSON.stringify(archiveNames))
        : [];
      const filesByName = new Map(
        fileRows.map(row => [row.name, {
          name: row.name,
          duration: row.duration,
          filestart: row.filestart,
        }])
      );
      const databaseNames = new Set(fileRows.map(row => row.name));
      const databaseArchiveNames = new Set(
        fileRows.map(row => row.archiveName).filter(Boolean)
      );

      for (const file of filePaths) {
        const metadata = METADATA[file];
        if (!metadata) continue;
        const archiveName = getArchiveName(file);
        const hasDatabaseRow =
          databaseNames.has(file) || databaseArchiveNames.has(archiveName);
        if (!hasDatabaseRow && !filesByName.has(file)) {
          filesByName.set(file, {
            name: file,
            duration: metadata.duration,
            filestart: metadata.fileStart,
          });
        }
      }

      for (const item of result) {
        if (!filesByName.has(item.file)) {
          filesByName.set(item.file, {
            name: item.file,
            duration: item.duration,
            filestart: item.filestart,
          });
        }
      }

      const timeline = [...filesByName.values()].sort((a, b) =>
        (a.filestart ?? Infinity) - (b.filestart ?? Infinity)
      );
      ravenOffsets = new Map();
      let offset = 0;
      for (const file of timeline) {
        ravenOffsets.set(file.name, offset);
        offset += file.duration || 0;
      }
    }
    // CSV export. Format the values
    for (let i = 0; i < result.length; i += BATCH_SIZE) {
      const batch = result.slice(i, i + BATCH_SIZE);
      const processedBatch = await Promise.all(
        batch.map(async (item, index) => {
          if (format === "Raven") {
            item = { ...item, selection: index + i +  1 }; // Add a selection number for Raven
            item.offset = ravenOffsets.get(item.file);
          }
          return formatter[formatFunctions[format]](item, locationMap);
        })
      );
      formattedValues.push(...processedBatch);
    }

    if (format === "eBird") {
      // Group the data by "Start Time", "Common name", and "Species" and calculate total species count for each group
      const summary = formattedValues.reduce((acc, curr) => {
        const key = `${curr["Start Time"]}_${curr["Common name"]}_${curr["Species"]}`;
        if (!acc[key]) {
          acc[key] = {
            "Common name": curr["Common name"],
            // Include other fields from the original data
            Genus: curr["Genus"],
            Species: curr["Species"],
            "Species Count": 0,
            "Species Comments": curr["Species Comments"],
            "Location Name": curr["Location Name"],
            Latitude: curr["Latitude"],
            Longitude: curr["Longitude"],
            Date: curr["Date"],
            "Start Time": curr["Start Time"],
            "State/Province": curr["State/Province"],
            Country: curr["Country"],
            Protocol: curr["Protocol"],
            "Number of observers": curr["Number of observers"],
            Duration: curr["Duration"],
            "All observations reported?": curr["All observations reported?"],
            "Distance covered": curr["Distance covered"],
            "Area covered": curr["Area covered"],
            "Submission Comments": curr["Submission Comments"],
          };
        }
        // Increment total species count for the group
        acc[key]["Species Count"] += curr["Species Count"];
        return acc;
      }, {});
      // Convert summary object into an array of objects
      formattedValues = Object.values(summary);
    }
  }
  const filePath = filename;
  // Create a write stream for the CSV file
  writeToPath(filePath, formattedValues, {
    headers: true,
    writeBOM: format !== "Raven", // Raven doesn't like BOM
    delimiter: format === "Raven" ? "\t" : ",",
  })
    .on("error", (error) => reportSaveError(filePath, error))
    .on("finish", () => {
      generateAlert({ message: "goodSave", variables: { filePath } });
    });
}

/**
 * Compute the day-of-year for a given Date.
 * @param {Date} date - The date to evaluate.
 * @returns {number} The day number within the year (1 through 365, or 366 in a leap year).
 */
function dayOfYear(date) {
  const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const year = date.getFullYear();
  // Leap year adjustment
  if (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) {
    monthLengths[1] = 29;
  }
  let day = date.getDate();
  for (let m = 0; m < date.getMonth(); m++) {
    day += monthLengths[m];
  }
  return day;
}


/**
 * Convert a day-month string into the corresponding day-of-year for a given year.
 *
 * @param {string} dayMonth - Day and month in the form "D-M" or "DD-MM" (e.g., "5-1" or "05-01").
 * @param {number} year - Four-digit year used to account for leap years.
 * @returns {number} The 1-based day of year corresponding to the provided date.
 */
function dayMonthToDayOfYear(dayMonth, year) {
  const [day, month] = dayMonth.split("-").map(Number);
  return dayOfYear(new Date(year, month - 1, day));
}

/**
 * Determine whether a timestamp falls within an inclusive day/month range, correctly handling ranges that wrap across the end of the year.
 * @param {number} epochMs - Timestamp in milliseconds since the Unix epoch.
 * @param {*} startDM - Start day/month specifier accepted by dayMonthToDayOfYear (e.g., a "MM-DD" string or equivalent format used by that helper).
 * @param {*} endDM - End day/month specifier accepted by dayMonthToDayOfYear.
 * @returns {boolean} `true` if the timestamp's day-of-year is between startDM and endDM inclusive, `false` otherwise.
 */
function epochInDayMonthRange(epochMs, startDM, endDM) {
  const date = new Date(epochMs);
  const year = date.getFullYear();

  const targetDay = dayOfYear(date);
  const startDay = dayMonthToDayOfYear(startDM, year);
  const endDay = dayMonthToDayOfYear(endDM, year);

  // Normal range (e.g. Mar → Oct)
  if (startDay <= endDay) {
    return targetDay >= startDay && targetDay <= endDay;
  }

  // Wraps year boundary (e.g. Oct → Mar)
  return targetDay >= startDay || targetDay <= endDay;
}

/**
 * Determine whether a detection is permitted by the active custom label list.
 *
 * Checks that the detection's species (cname) exists in STATE.customLabelsMap, that the detection timestamp falls within the species' optional start/end day-month range, and that the detection score meets the species-specific confidence threshold (falls back to STATE.detect.confidence when no species-specific threshold is set).
 * @param {{timestamp:number, cname:string, score:number}} result - Detection object with epoch milliseconds `timestamp`, canonical species name `cname`, and detection confidence `score`.
 * @returns {boolean} `true` if the detection passes the custom-list filters, `false` otherwise.
 */
function allowedByList(result){
  // Handle enhanced lists. 
  // Calltype always undefined here:
  let { timestamp, cname, score, modelID, callType, confidenceCheck } = result;
  if (score === 2000) return true; // Manual records always allowed
  if (modelID === 0) return score >= STATE.detect.confidence;
  if (/\(|-$/.test(cname)){
    // Strip suffixes
    const parsed = parseCnames([cname]);
    cname = parsed[0].base;
    callType = parsed[0].suffix;
  }

  let conditionsList = STATE.customLabelsMap[cname];

  if (!confidenceCheck) {
    if (!conditionsList || conditionsList.length === 0) {
      return false; // Species not in the custom list
    }

    // Find at least one matching condition
    const matchingCondition = conditionsList.find(cond => {

      // Date range check
      if (cond.start && cond.end) {
        if (!epochInDayMonthRange(timestamp, cond.start, cond.end)) {
          return false;
        }
      }

      // Call type check
      if (callType && cond.callType && cond.callType !== callType) {
        return false;
      }

      return true;
    });

    if (!matchingCondition) {
      return false; // No matching condition found
    }

    // Confidence override comes from the matched condition
    const minConfidence =
      matchingCondition.confidence ??
      (confidenceCheck
        ? Math.min(STATE.detect.confidence, 150)
        : STATE.detect.confidence);

    return score >= minConfidence;
  }

  // Confidence-only mode (no seasonal / calltype filtering)
  const speciesOverride =
    conditionsList?.find(c => c.confidence != null)?.confidence;

  const minConfidence =
    speciesOverride ??
    (confidenceCheck
      ? Math.min(STATE.detect.confidence, 150)
      : STATE.detect.confidence);

  return score >= minConfidence;
}

function isCustomListFrameAllowed(species, start, score, fileStart, modelID) {
  const label = STATE.modelLabels[species];
  if (typeof label !== "string") {
    throw new Error(`Missing model label for species ${species}`);
  }
  const [, cname] = label.split(getSplitChar());
  return allowedByList({
    timestamp: fileStart + start * 1000,
    cname,
    score,
    modelID,
  });
}

const sendResult = (index, result, fromDBQuery) => {
  const model = result.model.includes('batpack')  
  ? 'batpack'
  : result.model;

  result.model = model.replace(' v2','');

  UI.postMessage({
    event: "new-result",
    file: result.file,
    result: result,
    index: index,
    isFromDB: fromDBQuery,
    selection: STATE.selection,
  });
};

const getSavedFileInfo = async (file) => {
  if (diskDB) {
    let row;
    try {
      const prefix = STATE.library.location + p.sep;
      // Get rid of archive (library) location prefix
      const archiveFile = file.replace(prefix, "");
      row = await diskDB.getAsync(
        ` SELECT duration, filestart AS fileStart, metadata, locationID
          FROM files LEFT JOIN locations ON files.locationID = locations.id 
          WHERE name = ? OR archiveName = ?`,
        file,
        archiveFile
      );
      if (!row) {
        const baseName = file.replace(/^(.*)\..*$/g, "$1%");
        row = await diskDB.getAsync(
          "SELECT * FROM files LEFT JOIN locations ON files.locationID = locations.id WHERE name LIKE (?)",
          baseName
        );
      }
    } catch (error) {
      console.warn(error);
    }
    return row;
  } else {
    generateAlert({ type: "error", message: "dbNotLoaded" });
    return undefined;
  }
};

function recordRowToAllowedInput(row) {
  return {
    timestamp: row.filestart + (row.position * 1000),
    cname: row.cname,
    score: row.confidence,
    modelID: row.modelID,
    callType: row.callType || null
  };
}

/**
 * Persist eligible in-memory files, metadata, and detections to the disk database.
 *
 * Detection rows are filtered by the active list, confidence, daylight, and
 * custom-list settings. The operation is transactional and reports success or
 * failure through application alerts.
 *
 * @param {Object} options - Save options.
 * @param {string} options.file - File used when refreshing locations after a successful save.
 * @returns {Promise<void>} Resolves after the transaction and UI notifications complete.
 */
const onSave2DiskDB = async ({ file }) => {
  const t0 = Date.now();
  if (STATE.db === diskDB) {
    generateAlert({ message: "NoOP" });
    return; // nothing to do. Also will crash if trying to update disk from disk.
  }

  let response;
  await dbMutex.lock();
  let inserted = 0;
  try {
    await memoryDB.runAsync("BEGIN");
    await memoryDB.runAsync(`
      INSERT OR IGNORE INTO disk.locations (id, lat, lon, place, radius)
      SELECT id, lat, lon, place, radius FROM locations;
    `);
    await memoryDB.runAsync(`
      INSERT OR IGNORE INTO disk.species (id, sname, cname, modelID, classIndex)
      SELECT id, sname, cname, modelID, classIndex FROM species
      WHERE modelID = 0;
    `);
    await memoryDB.runAsync(
    // Don't coalesce locationID here, because we want to preserve NULLs for files without location
    `INSERT INTO disk.files (name, duration, filestart, locationID, archiveName, metadata)
      SELECT name, duration, filestart, locationID, archiveName, metadata FROM files
      WHERE filestart IS NOT NULL
      ON CONFLICT(name) DO UPDATE SET
        duration     = excluded.duration,
        filestart    = excluded.filestart,
        locationID   = excluded.locationID,
        archiveName  = excluded.archiveName,
        metadata     = excluded.metadata;`
    );
    await memoryDB.runAsync(
      `INSERT OR IGNORE INTO disk.tags SELECT * FROM tags`
    );

    // Update the duration table
    response = await memoryDB.runAsync(
      "INSERT OR REPLACE INTO disk.duration SELECT * FROM duration"
    );
    DEBUG &&
      console.log(response.changes + " date durations added to disk database");
    // now update records
    let res = await getSpeciesSQLAsync();
    let filterClause = res.SQL;
    const params = res.param ? [res.param] : [];
    if (STATE.detect.nocmig) {
      const condition = STATE.detect.nocmig === 'day';
      filterClause += ` AND isDaylight = ${condition} `;
    }
    const candidates =  await memoryDB.allAsync(`
      SELECT 
          r.position, r.fileID, r.speciesID, r.modelID, r.confidence, 
          r.comment, r.end, r.callCount, r.isDaylight, r.reviewed, r.tagID,
          f.filestart, f.name AS fileName, s.cname
      FROM records r
      JOIN species s ON r.speciesID = s.id
      JOIN files f ON r.fileID = f.id
      ${filterClause}`,...params);
    
    let allowed = [];
    if (STATE.list === 'custom') {
      for (const row of candidates) {
        const allowedInput = recordRowToAllowedInput(row);
        if(allowedByList(allowedInput)) allowed.push(row);
      }
    } else {
      allowed = candidates.filter(row => row.confidence >= STATE.detect.confidence  );
    }

    // Build bulk INSERT using filestart as stable identifier to resolve disk DB fileIDs
    if (allowed.length > 0) {
      const rowsJSON = JSON.stringify(allowed.map(row => ({
        position: row.position,
        speciesID: row.speciesID,
        modelID: row.modelID,
        confidence: row.confidence,
        comment: row.comment ?? null,
        end: row.end,
        callCount: row.callCount ?? null,
        isDaylight: row.isDaylight,
        reviewed: row.reviewed,
        tagID: row.tagID ?? null,
        fileName: row.fileName
      })));

      const insertResult = await memoryDB.runAsync(`
        INSERT OR IGNORE INTO disk.records (
          position, speciesID, modelID, confidence,
          comment, end, callCount, isDaylight, reviewed, tagID, fileID
        )
        SELECT
          json_extract(v.value, '$.position'),
          json_extract(v.value, '$.speciesID'),
          json_extract(v.value, '$.modelID'),
          json_extract(v.value, '$.confidence'),
          json_extract(v.value, '$.comment'),
          json_extract(v.value, '$.end'),
          json_extract(v.value, '$.callCount'),
          json_extract(v.value, '$.isDaylight'),
          json_extract(v.value, '$.reviewed'),
          json_extract(v.value, '$.tagID'),
          d.id
        FROM json_each(?) v
        JOIN disk.files d ON json_extract(v.value, '$.fileName') = d.name
      `, rowsJSON);

      inserted = insertResult?.changes ?? 0;
    }
    DEBUG && console.log(inserted + " records added to disk database");
    await memoryDB.runAsync("END");
    if (allowed.length) {
      UI.postMessage({ event: "diskDB-has-records" });
      if (!DATASET) {
        // Now we have saved the records, set state to DiskDB
        await onChangeMode("archive");
        await getLocations({ file: file });
      }
      // Set the saved flag on files' METADATA
      Object.values(METADATA).forEach((file) => (file.isSaved = true));
    }
    const total = allowed.length;
    const seconds = (Date.now() - t0) / 1000;
    generateAlert({
      message: "goodDBUpdate",
      variables: { total, seconds },
      updateFilenamePanel: true,
      database: true,
    });
    DEBUG && console.log("transaction ended successfully");
  } catch (error) {
    await memoryDB.runAsync("ROLLBACK");
    console.error("Transaction error during save to disk:", error);
  } finally {
    dbMutex.unlock();
  }
};

const filterLocation = () => {
  let SQL = '';
  if (STATE.location) {
    if (STATE.location.id === 0) {
      SQL = " AND (files.locationID IS NULL OR files.locationID = 0) ";
    } else {
      SQL = ` AND files.locationID = ${STATE.location.id} `;
    }
  }
  return SQL;
}

/**
 * getDetectedSpecies generates a list of species to use in dropdowns for chart and explore mode filters
 * It doesn't really make sense to use location specific filtering here, as there is a location filter in the
 * page. For now, I'm just going skip the included IDs filter if location mode is selected
 */
const getDetectedSpecies = async () => {
  const range = STATE.explore.range;
  const confidence = STATE.detect.confidence;
  const splitChar = ',';
  let sql = `SELECT sname || '${splitChar}' || cname as label, locationID
    FROM records
    JOIN species ON species.id = records.speciesID 
    JOIN files on records.fileID = files.id
    LEFT JOIN locations l on files.locationID = l.id`;

  if (STATE.mode === "explore") sql += ` WHERE confidence >= ${confidence}`;
  // if (!["location", "everything"].includes(STATE.list)) {
  //   const included = await getIncludedIDs();
  //   sql += ` AND speciesID IN (${included.join(",")})`;
  // }
  if (range?.start)
    sql += ` AND position * 1000 + files.filestart BETWEEN ${range.start} AND ${range.end}`;
  sql += filterLocation();
  sql += " GROUP BY cname ORDER BY cname";
  diskDB.all(sql, (err, rows) => {
    err
      ? console.error(err)
      : UI.postMessage({ event: "seen-species-list", list: rows });
  });
};

/**
 *  getValidSpecies generates a list of species included/excluded based on settings
 *  For week specific lists, we need the file
 * @returns Promise <void>
 */
const getValidSpecies = async (file) => {
  const included = await getIncludedIDs(file); // classindex values
  const meta = METADATA[file];
  const lat = meta?.lat;
  const lon = meta?.lon;
  const i18 = {
    en: 'this location was found in the current file&apos;s metadata',
    da: 'denne placering blev fundet i den aktuelle fils metadata',
    de: 'Dieser Speicherort wurde in den Metadaten der aktuellen Datei gefunden',
    es: 'esta ubicación se encontró en los metadatos del archivo actual',
    fr: 'cet emplacement a été trouvé dans les métadonnées du fichier actuel',
    ja: 'この場所は現在のファイルのメタデータで見つかりました',
    nl: 'deze locatie is gevonden in de metadata van het huidige bestand',
    pt: 'esta localização foi encontrada nos metadados do ficheiro atual',
    ru: 'это местоположение найдено в метаданных текущего файла',
    sv: 'den här platsen hittades i den aktuella filens metadata',
    zh: '此位置是在当前文件的元数据中找到的'
  };
  const locationID = meta?.locationID ?? STATE.location?.id;
  const {place} = (locationID != undefined
    ? await STATE.db.getAsync(
         "SELECT place FROM locations WHERE id = ?",
        locationID )
    : undefined) ?? {
      place: Number.isFinite(lat) && Number.isFinite(lon)
       ? `${lat}, ${lon} (${i18[STATE.locale] || i18["en"]})` 
       : STATE.place
    };
  const includedSpecies = [];
  const excludedSpecies = [];
  let customCnames = [], customCnamesWithCallType = [];
  const customList = STATE.list === 'custom';
  const labelMap = STATE.customLabelsMap;
  if (customList){
  customCnames = Object.keys(labelMap);
  customCnamesWithCallType = Object.entries(labelMap)
    .flatMap(([species, conditions]) =>
      conditions.map(cond =>
        cond.callType
          ? `${species}${cond.callType}`
          : species
      )
    );
  }
  const splitChar = getSplitChar();
  for (const [index, speciesName] of STATE.modelLabels.entries()) {
    const i = index + 1;
    const [cname, sname] = speciesName.split(splitChar).reverse();
    if (cname.includes("ackground") || cname.includes("Unknown")) continue; // skip background and unknown species
    if (customList && ! customCnames.includes(cname)) {
      // Check for nocmig models
      if (['nocmig', 'chirpity'].includes(STATE.model)){
        // Wildcard entry (no call-type) should match all variants — check base name too
        const { base: cnameBase } = parseCnames([cname])[0];
        if (!customCnames.includes(cnameBase) && !customCnamesWithCallType.includes(cname)) {
          excludedSpecies.push({cname, sname});
          continue
        }
      } else {
        excludedSpecies.push({cname, sname});
        continue
      }
    }
    (!included.length || included.includes(i) ) 
      ? includedSpecies.push({cname, sname})
      : excludedSpecies.push({cname, sname});
  }

  // Sort both arrays by cname
  includedSpecies.sort((a, b) => a.cname.localeCompare(b.cname));
  excludedSpecies.sort((a, b) => a.cname.localeCompare(b.cname));

  UI.postMessage({
    event: "valid-species-list",
    included: includedSpecies,
    excluded: excludedSpecies,
    place
  });
};

const onUpdateFileStart = async (args) => {
  let file = args.file;
  const newfileMtime = new Date(
    Math.round(args.start + METADATA[file].duration * 1000)
  );

  const { utimesSync } = require("utimes");
  utimesSync(file, { atime: Date.now(), mtime: newfileMtime });

  METADATA[file].fileStart = args.start;
  delete METADATA[file].isComplete;
  let db = STATE.db;
  let row = await db.getAsync(
    "SELECT id, locationID FROM files  WHERE name = ?",
    file
  );

  if (!row) {
    DEBUG && console.log("File not found in database, adding.");
    const result = await db.runAsync(
      `INSERT INTO files (id, name, duration, filestart) values (?, ?, ?, ?) 
      ON CONFLICT(name) DO UPDATE SET 
      filestart = EXCLUDED.filestart,
      duration = EXCLUDED.duration`,
      undefined,
      file,
      METADATA[file].duration,
      args.start
    );
    // update file metadata
    await setMetadata({ file });
    await insertDurations(file, result.lastID);
    // If no file, no records, so we're done.
  } else {
    const { id, locationID } = row;
    let { changes } = await db.runAsync(
      "UPDATE files SET filestart = ? where id = ?",
      args.start,
      id
    );
    DEBUG && console.log(changes ? `Changed ${file}` : `No changes made`);
    // update file metadata
    delete METADATA[file];
    await setMetadata({ file });
    // Update dateDuration
    let result;
    result = await db.runAsync("DELETE FROM duration WHERE fileID = ?", id);
    DEBUG && console.log(result.changes, " entries deleted from duration");
    await insertDurations(file, id);
    // Update file records isDaylight info
    const fileStart = METADATA[file].fileStart;
    const fileEnd = fileStart + METADATA[file].duration * 1000;
    if (locationID) {
      row = await db.getAsync(
        "SELECT lat, lon FROM locations WHERE id = ?",
        locationID
      );
    } else row = null;
    const { lat, lon } = row || { lat: STATE.lat, lon: STATE.lon };
    const intervals = getIntervals(fileStart, fileEnd, parseFloat(lat), parseFloat(lon), 'day');
    // Build SQL fragments
    const conditions = intervals
      .map(() => `(position BETWEEN ? AND ?)`)
      .join(' OR ');

    // Flatten params
    const params = intervals.flatMap(i => [i.start, i.end]);

    const sql = `
      UPDATE records
      SET isDaylight =
        CASE
          WHEN ${conditions} THEN 1
          ELSE 0
        END
      WHERE fileID = ?
    `;
    result = await db.runAsync(sql, ...params, id);
    DEBUG && console.log(result.changes, " records updated with new isDaylight");

  }
  if (args.refreshResults) await Promise.all([getResults(), getSummary()])
};

/**
 * Deletes detection records from the database matching the specified file, time range, species, and model.
 *
 * If records are deleted, updates the summary and detected species list or notifies the UI of unsaved records, depending on the database context.
 *
 * @param {Object} params - Parameters specifying which records to delete, including file name, start and end times, species name, model ID, and filtering options.
 */
async function onDelete({
  file,
  start,
  end,
  species,
  modelID,
  active,
  // need speciesfiltered because species triggers getSummary to highlight it
  speciesFiltered,
}) {
  const {db} = STATE;
  const { id } = await db.getAsync(
    "SELECT id from files WHERE name = ?",
    file
  );
  end = parseFloat(end); start = parseFloat(start);
  const params = [id, start, end];
  let sql = "DELETE FROM records WHERE fileID = ? AND position = ? AND end = ?";
  const {combine, merge} = STATE.detect;
  if (!(combine || merge)){
    params.push(modelID)
    sql += " AND modelID = ?";
  }
  if (species) {
    sql += " AND speciesID IN (SELECT id FROM species WHERE cname = ?)";
    params.push(species);
  }
  let { changes } = await db.runAsync(sql, ...params);
  if (changes) {
    if (STATE.mode !== "selection") {
      // Update the summary table
      if (speciesFiltered === false) {
        delete arguments[0].species;
      }
      await getSummary(arguments[0]);
    }
    // Update the seen species list
    if (db === diskDB) {
      getDetectedSpecies();
    } else {
      UI.postMessage({ event: "unsaved-records" });
    }
  }
}

/**
 * Deletes all detection records for a specified species from the database, applying current mode filters.
 *
 * In "analyse" mode, only records from files currently being analyzed are deleted. In "explore" mode, deletions are limited to the selected date range. After deletion, updates the detected species list or notifies the UI if records remain unsaved.
 *
 * @param {Object} params
 * @param {string} params.species - The common name of the species to delete records for.
 * @param {string} [params.speciesFiltered] - Used for UI highlighting; does not affect deletion logic.
 */
async function onDeleteSpecies({species, active}) {
  const db = STATE.db;
  const params = [species];
  let SQL = `DELETE FROM records 
    WHERE speciesID IN (SELECT id FROM species WHERE cname = ?)`;
  if (STATE.mode === "archive") {
    const filePaths = STATE.openFiles;
    if (!filePaths.length) return;
    const rows = await db.allAsync(
      `SELECT id FROM files WHERE NAME IN (SELECT value FROM json_each(?))`,
      JSON.stringify(filePaths)
    );
    if (!rows.length) return;
    const ids = rows.map((row) => row.id).join(",");
    SQL += ` AND fileID in (${ids})`;
  }
  else if (STATE.mode === "explore") {
    const { start, end } = STATE.explore.range;
    if (start) {
      SQL += ` AND rowid IN (
        SELECT r.rowid
        FROM records r
        JOIN files f ON f.id = r.fileID
        WHERE (r.position * 1000 + f.filestart) BETWEEN ? AND ?
      )`;
      params.push(start, end);
    }
    if (STATE.location) {
      SQL += ` AND fileID IN (SELECT id FROM files WHERE locationID = ?)`;
      params.push(STATE.location.id);
    }
  }
  let { changes } = await db.runAsync(SQL, ...params);
  if (changes) {
    if (db === diskDB) {
      // Update the seen species list
      getDetectedSpecies();
    } else {
      UI.postMessage({ event: "unsaved-records" });
    }
    await getSummary({active});
  }
}

async function onDeleteConfidence({start, end, species, confidence, modelID}) {
  const db = STATE.db;
  let SQL = `DELETE FROM records
              WHERE rowid IN (
                SELECT r.rowid
                FROM records r
                JOIN files f ON f.id = r.fileID
                WHERE r.confidence <= ?`;
  const params = [confidence];
  if (start && end) {
    SQL += " AND position * 1000 + f.filestart BETWEEN ? AND ?";
    params.push(start, end);
  }
  if (species) {
    SQL += " AND speciesID IN (SELECT id FROM species WHERE cname = ?)";
    params.push(species);
  }
  if (modelID) {
    SQL += " AND modelID = ?";
    params.push(modelID);
  }
  if (STATE.location){
    SQL += ` AND fileID IN (SELECT id FROM files WHERE locationID = ?)`;
    params.push(STATE.location.id);
  }
  SQL += ')';
  let { changes } = await db.runAsync(SQL, ...params);
  if (changes) {
    if (db === diskDB) {
      // Update the seen species list
      getDetectedSpecies();
    } else {
      UI.postMessage({ event: "unsaved-records" });
    }
  }
}
async function onFileUpdated(oldName, newName) {
  const newDuration = Math.round(await getDuration(newName));
  try {
    const result = await STATE.db.runAsync(
      `UPDATE files SET name = ? WHERE name = ? AND duration BETWEEN ? - 1 and ? + 1`,
      newName,
      oldName,
      newDuration,
      newDuration
    );
    if (result.changes) {
      generateAlert({ message: "fileLocationUpdated" });
    } else {
      generateAlert({ type: "error", message: "durationMismatch" });
    }
  } catch (err) {
    if (err.code === "SQLITE_CONSTRAINT" && err.message.includes("UNIQUE")) {
      // Unique constraint violation, show specific error message
      generateAlert({ type: "warning", message: "duplicateFile" });
    } else {
      // Other types of errors
      const message = err.message;
      generateAlert({
        type: "error",
        message: "fileUpdateError",
        variables: { message },
      });
    }
  }
}

const onFileDelete = async (fileName) => {
  const result = await diskDB.runAsync(
    "DELETE FROM files WHERE name = ?",
    fileName
  );
  if (result?.changes) {
    // remove the saved flag
    delete METADATA[fileName]?.isSaved;
    //await onChangeMode('analyse');
    getDetectedSpecies();
    generateAlert({
      message: "goodFilePurge",
      variables: { file: fileName },
      updateFilenamePanel: true,
    });
    await Promise.all([getSummary(), getResults()]);
  } else {
    generateAlert({
      message: "failedFilePurge",
      variables: { file: fileName },
    });
  }
};

/**
 * Updates species common names in the database based on provided label mappings.
 *
 * Updates matching scientific names, including old-taxonomy equivalents, while
 * retaining supported call-type suffixes from existing common names. All
 * updates are performed within one transaction.
 *
 * @param {object} db - Database connection supporting async methods (`runAsync`, `prepare`, `finalize`).
 * @param {string[]} labels - Scientific and localized common names separated by the active model's label delimiter.
 * @returns {Promise<void>} Resolves when all updates are committed.
 *
 * @throws {Error} If any database operation fails during the transaction.
 */

async function _updateSpeciesLocale(db, labels) {
  await dbMutex.lock();

  const updateStmt = db.prepare(
    "UPDATE species SET cname = ? WHERE sname = ? AND cname = ? AND modelID = ?"
  );

  try {
    await db.runAsync("BEGIN");

    // 1. Build a map: sname => translated cname (label version)
    const labelMap = new Map();
    const splitChar = getSplitChar();
    for (const label of labels) {
      const [sname, translatedCname] = label.split(splitChar);
      labelMap.set(sname, translatedCname); // only one cname per sname in labels
      if (NEW_TO_OLD_TAXONOMY[sname]) {
        const oldSname = NEW_TO_OLD_TAXONOMY[sname];
        labelMap.set(oldSname, translatedCname); // also map old sname to the same cname
      }
    }

    // 2. Query all matching species rows
    const snames = [...labelMap.keys()];
    const speciesRows = await db.allAsync(
      `SELECT sname, cname, modelID FROM species WHERE sname IN (SELECT value from json_each(?))`,
      JSON.stringify(snames)
    );

    // 3. Helpers
    const extractCallType = str =>
    str.match(/\s+\((?:call|flight call|song|booming)\)$|-$/u)?.[0] || "";
    // const stripCallType = str => str.replace(/\s+\([^)]+\)$|[^\p{L}\p{N}\s]+$/u, "");

    // 4. Determine required updates
    const updatePromises = [];

    for (const row of speciesRows) {
      const { sname, cname, modelID } = row;
      const translatedBase = labelMap.get(sname); // cname from labels (no call type)
      if (!translatedBase) continue;

      const existingCallType = extractCallType(cname);
      const newCname = translatedBase + existingCallType;

      if (newCname !== cname) {
        updatePromises.push(
          updateStmt.runAsync(newCname, sname, cname, modelID)
        );
      }
    }

    await Promise.all(updatePromises);
    await db.runAsync("END");
  } catch (error) {
    console.error(`_updateSpeciesLocale Transaction failed: ${error.message}`);
    await db.runAsync("ROLLBACK");
    throw error;
  } finally {
    dbMutex.unlock();
    updateStmt.finalize();
  }
}



/**
 * Updates the application's locale and species labels, and optionally refreshes analysis results.
 *
 * Sets the new locale in the global state and updates species labels in both disk and memory databases. If requested, refreshes the application's results and summary to reflect the new locale.
 *
 * @param {string} locale - Locale column suffix to select, such as `en` or `en_GB`.
 * @param {string[]} labels - Label lines, either already paired or from the multilingual label CSV.
 * @param {boolean} refreshResults - Whether to refresh results and summary after updating the locale.
 */
async function onUpdateLocale(locale, labels, refreshResults) {
  if (DEBUG) t0 = Date.now();
  labels = prepareLocalLabels(labels, locale);
  DEBUG && console.log(`Preparing labels took ${Date.now() - t0}ms `);
  try {
    STATE.update({ locale });
    for (const db of [diskDB, memoryDB]) {
      db.locale = locale;
      await _updateSpeciesLocale(db, labels);
    }
    if (refreshResults) await Promise.all([getSummary(), getResults()]);
  } catch (error) {
    throw error;
  } finally {
    DEBUG &&
      console.log(`Locale update took ${(Date.now() - t0) / 1000} seconds`);
    
  }
  await setLabelState({regenerate:true})
}

/**
 * Select scientific and localized common-name columns from multilingual CSV rows.
 *
 * If the requested translation column is absent, English common names are
 * used. Inputs without a `sci_name` header are returned unchanged.
 *
 * @param {string[]} labels - CSV rows including the header row.
 * @param {string} locale - Locale suffix used to select `common_name_<locale>`.
 * @returns {string[]} Scientific/common-name pairs, including the transformed header row.
 */
const prepareLocalLabels = (labels, locale) => {
  if (!labels?.length) return [];
  const headers = labels[0].split(",");
  // Catch 'zh' without zh_CH
  locale = locale.startsWith('zh') ? 'zh_CN' : locale;
  const names = ["sci_name", `common_name_${locale}`];
  const indices = names.map(name => headers.indexOf(name));
  const com_name_index = headers.indexOf("com_name");
  if (indices[0] === -1 ) return labels;
  if (indices[1] === -1)  {
    locale !== 'en' && console.warn('Missing translation', `No translation available for ${locale}`)
    indices[1] = com_name_index; // English fallback
  }
  return labels.map(row => {
    const values = row.split(",");
    return indices.map(index => values[index] || values[com_name_index]).join(","); // Use com_name if there is no translation for the locale
  });
}

/**
 * Sets or removes a custom location for a group of files and updates their metadata and UI.
 *
 * If a place name is provided, inserts or updates the location in the database and assigns its ID to each file. If no place is provided, deletes the location matching the given latitude and longitude. Updates in-memory metadata and notifies the UI of changes.
 *
 * @param {Object} params - Parameters for setting or removing the location.
 * @param {number} params.lat - Latitude of the location.
 * @param {number} params.lon - Longitude of the location.
 * @param {string} [params.place] - Name of the location. If omitted, the location is deleted.
 * @param {string[]} params.files - List of file names to update.
 * @param {Object} [params.db] - Database instance to use.
 * @param {boolean} [params.manualUpdate=true] - Whether to overwrite the place name if the location already exists.
 */
async function onSetLocation({
  lat,
  lon,
  place,
  radius = 30,
  files,
  id,
  db = STATE.db,
  remove,
  manualUpdate = true,
}) {
  lat = roundedFloat(lat);
  lon = roundedFloat(lon);
  let dbErrors = false;
  place = place?.trim();
  if (["Fetching...", "No location found for this map point"].includes(place)) place = `${lat} ${lon}`;
  const inMemory = db === memoryDB;
  let locationsChanged = false, fileLocationChanged = false;
  if (remove) return deleteLocation({ id });

  if (id !== undefined && place && (!files || !files.length)) {
    // Location update
    await INITIALISED;
    for (const db of [diskDB, memoryDB]) {
      try {
        await db.runAsync(`
          INSERT INTO locations (id, lat, lon, place, radius)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              lat    = excluded.lat,
              lon    = excluded.lon,
              place  = excluded.place,
              radius = excluded.radius
          `, id, lat, lon, place, radius);
      } catch (err) {
        generateAlert({ type: "warning", message: "badLocationUpdate" });
        dbErrors = true;
        break; // exit the loop immediately
      }
    }
    if (dbErrors) return;
    if (id === 0) Object.assign(STATE, { lat, lon, place, radius });
    invalidateLocations(id);
    getLocations({ file: null });
    return;
  }
  let nearby = [];
  if (!manualUpdate) {
    // Location set by metadata
    nearby = await getNearbyLocationsCached(lat, lon);
    if (nearby.length) {
      const closest = nearby[0];
      if (closest.distance > 0){
        // Snap the file location to the highest priority existing location
        const {lat:overrideLat, lon:overrideLon, id:overrideID, place:overridePlace, radius:overrideRadius} = closest;
        lat = overrideLat, lon = overrideLon; id = overrideID; place = overridePlace; radius = overrideRadius;
      } 
    }
  }

 if (id === null || id === undefined) {
    let row = await db.getAsync('SELECT id FROM locations WHERE lat = ? AND lon = ? AND place = ? AND COALESCE(radius, 30) = ?',
      lat, lon, place, radius);
    let SQL;
    if (!row){
      SQL = manualUpdate
        ? `INSERT INTO locations (lat, lon, place, radius)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(lat, lon)
          DO UPDATE SET
            place = excluded.place,
            radius = excluded.radius
          RETURNING id;`
        : `INSERT OR IGNORE INTO locations (lat, lon, place, radius)
          VALUES (?, ?, ?, ?)
          RETURNING id;`;

      row = await db.getAsync(SQL, lat, lon, place, radius);
      if (manualUpdate && inMemory){
        await diskDB.getAsync(SQL, lat, lon, place, radius);
      }
    }
    if (row?.id) {
      id = row.id;
      locationsChanged = true;
      if (radius !== 30) console.info("Non-default radius was set", radius);
    }
  }
// TODO: check if file in audio library and update its location on disk and in library
// await checkLibrary(file, lat,lon, place)


  for (const file of files) { 
    if (METADATA[file]?.locationID !== id) {
      fileLocationChanged = true;
      METADATA[file] = { ...METADATA[file], locationID: id, lat, lon };
      UI.postMessage({ event: "file-location-id", file, id });
    }
  }
  // Update the files' locationid in the db

  if (fileLocationChanged) {
    for (const db of [diskDB, memoryDB]) {
      await db.runAsync(
        `UPDATE files SET locationID = ?
        WHERE name IN (SELECT value FROM json_each(?))`,
        id, JSON.stringify(files)
      );
    }
  }
  if (locationsChanged)  {
    invalidateLocations(id);
    getLocations({ file: null });
  }
}

let locationsCache = null;
let locationsPromise = null;
function invalidateLocations(id) {
  locationsCache = null;
  STATE.nearbyLocationCache.clear();
  for (const meta of Object.values(METADATA)) {
    if (!meta) continue;
    if (id === -1 || meta.locationID === id) {
      meta.locationID = undefined;
    }
  }
}

async function deleteLocation({ id }) {
    // Delete the location
    if (id > 0){
      for (const db of [diskDB, memoryDB]) {
          await db.runAsync("DELETE FROM locations WHERE id = ?", id);
        }
      invalidateLocations(id);
      UI.postMessage({ event: "delete-location-id", id });
      getLocations({ file: null });
      return
    }
    
}


function getLocations({ file, db = STATE.db, id }) {
  // 1️⃣ Return cached value immediately
  if (locationsCache) {
    UI.postMessage({
      id,
      event: "location-list",
      data: locationsCache,
      currentLocation: METADATA[file]?.locationID,
    });
    return Promise.resolve(locationsCache);
  }

  // 2️⃣ Reuse in-flight fetch
  if (!locationsPromise) {
    locationsPromise = (async () => {
      let locations = await db.allAsync(
        "SELECT * FROM locations ORDER BY place"
      );

      if (!locations?.length) {
        locations = [{
          id: 0,
          lat: STATE.lat,
          lon: STATE.lon,
          place: STATE.place.trim(),
        }];
      }

      locationsCache = locations;
      return locations;
    })().finally(() => {
      locationsPromise = null;
    });
  }

  return locationsPromise.then(locations => {
    UI.postMessage({
      id,
      event: "location-list",
      data: locations,
      currentLocation: METADATA[file]?.locationID,
    });
    return locations;
  });
}

async function getModels({id}){
  const rows = await STATE.db.allAsync('SELECT name FROM models');
  const models = rows.map(r => r.name);
      UI.postMessage({
      id,
      event: "model-list",
      data: models,
    });
}


async function getNearbyLocationsCached(lat, lon) {
  const key = `${lat} ${lon}`;
  const cache = STATE.nearbyLocationCache;
  if (!cache.has(key)) {
    const promise = _getNearbyLocations(lat, lon).catch(err => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, promise);
  }
  return cache.get(key);
}

/**
 * _getNearbyLocations
 * Fetches locations from the database that are within a specified radius of given latitude and longitude using the Haversine formula.
 * Priority (first in the list is the point with the smallest radius. If radii are equal, then the nearest point will be used)
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<Array.<{id: number, lat: number, lon: number, place: string, radius: number, distance: number}>>}
*/

async function _getNearbyLocations(lat, lon) {
  const R = 6_371_000; // Radius of the Earth in metres
  return await STATE.db.allAsync(`
    SELECT *
      FROM (
        SELECT
          id, lat, lon, place, COALESCE(radius, 30) AS radius,
          (${R} * acos(
            min(1, max(-1,
              cos(radians(?)) * cos(radians(lat)) *
              cos(radians(lon) - radians(?)) +
              sin(radians(?)) * sin(radians(lat))
            ))
          )) AS distance
        FROM locations
      )
      WHERE distance <= radius 
      ORDER BY radius ASC, distance ASC`, lat, lon, lat);
}

/**
 * Determine which species IDs are included by the current list settings, optionally using a file's location/week context.
 *
 * When a file is provided, its metadata (lat/lon and week) is used to resolve location- or week-specific inclusion; otherwise global STATE values are used. The function will fetch and cache inclusion data from the list worker when a cache miss occurs.
 *
 * @param {string} [file] - Optional file key whose metadata should be used to derive location and week context.
 * @returns {Promise<number[]>} An array of species IDs included according to the current STATE list and any file-specific context.
*/
async function getIncludedIDs(file) {
  if (STATE.list === "everything") return [];
  let latitude, longitude, week;
  const {list, local, lat, lon, useWeek, included, model, modelID, speciesMap, detect} = STATE;
  if (
    list === "location" ||
    (list === "nocturnal" && local)
  ) {
    if (file) {
      const meta = METADATA[file] ?? await setMetadata({file});
      week = useWeek ? new Date(meta.fileStart).getWeekNumber() : "-1";
      latitude = meta.lat || lat;
      longitude = meta.lon || lon;
      STATE.week = week;
    } else {
      // summary context: use the week, lat & lon from the first file??
      (latitude = lat), (longitude = lon);
      week = useWeek ? STATE.week : "-1";
    }
    const location = latitude.toString() + longitude.toString();
    if (
      included?.[model]?.[list]?.[week]?.[location] ===
      undefined
    ) {
      // Cache miss
      await LIST_WORKER;
      await setIncludedIDs(latitude, longitude, week);
    }
    let include;
    if (file) include =  STATE.included[model][list][week][location];
    else {
      include = deepMergeLists(model, list)
    }
    return include;
  } else {
    if (included?.[model]?.[list] === undefined) {
      // The object lacks the week / location
      await LIST_WORKER;
      await setIncludedIDs();
    }
    let include = STATE.included[model][list];
    return include
  }
}

/**
 * Recursively merges all numeric species IDs from a nested inclusion list for a given model into a flat array.
 *
 * @param {string|number} model - The model identifier.
 * @param {string} list - The inclusion list key.
 * @returns {number[]} An array of unique species IDs included for the specified model and list.
 */
function deepMergeLists(model, list) {
  if (!STATE.included?.[model]?.[list]) return [];
  let mergedSet = new Set();
  function collectValues(obj) {
      if (Array.isArray(obj)) {
          obj.forEach(num => mergedSet.add(num));
      } else if (typeof obj === 'object' && obj !== null) {
          Object.values(obj).forEach(collectValues);
      }
  }
  collectValues(STATE.included[model][list]);
  return [...mergedSet];
}

/**

 * setIncludedIDs
 * Calls list_worker for a new list, checks to see if a pending promise already exists
 * @param {*} lat
 * @param {*} lon
 * @param {*} week
 * @returns {Array.<(Number[])>}
 */

let LIST_CACHE = {};

/**
 * Load and cache the species ID inclusion list for a given location and week and merge it into STATE.included.
 *
 * Requests an inclusion list from the list worker using the current model, labels, list settings, selected taxonomic classes, and the provided
 * latitude/longitude/week (falling back to STATE values), caches the in-flight request to avoid duplicate calls,
 * merges the returned IDs into STATE.included, and emits warnings for any unrecognized labels reported by the worker.
 *
 * @param {number|string} lat - Latitude to use for location-specific lists (falls back to STATE.lat if falsy).
 * @param {number|string} lon - Longitude to use for location-specific lists (falls back to STATE.lon if falsy).
 * @param {number|string} week - Week number for seasonal filtering (falls back to STATE.week if falsy).
 * @returns {Object} The updated STATE.included object after merging the retrieved included species IDs.
 */
async function setIncludedIDs(lat, lon, week) {
  const key = `${lat}-${lon}-${week}-${STATE.model}-${STATE.list}`;
  if (LIST_CACHE[key]) {
    // If a promise is in the cache, return it
    return LIST_CACHE[key];
  }
  DEBUG && console.log("calling for a new list");
  // Store the promise in the cache immediately
  LIST_CACHE[key] = (async () => {
    const { model, modelPath, modelLabels:labels, list:listType, customLabels, local:localBirdsOnly, speciesThreshold:threshold, useWeek } = STATE;
    const { result, messages } = await LIST_WORKER({
      message: "get-list",
      model,
      modelPath,
      labels,
      listType,
      customLabels: customLabels,
      lat: lat || STATE.lat,
      lon: lon || STATE.lon,
      week: week || STATE.week,
      useWeek,
      localBirdsOnly,
      threshold,
      classes: STATE.detect.classes,
    });
    // // Add the *label* id of "Unknown Sp." to all lists
    STATE.list !== "everything" 
      && result.push(STATE.modelLabels.indexOf('Unknown Sp.,Unknown Sp.') + 1);

    let includedObject = {};
    if (
      STATE.list === "location" ||
      (STATE.list === "nocturnal" && STATE.local)
    ) {
      const location = lat.toString() + lon.toString();
      includedObject = {
        [STATE.model]: {
          [STATE.list]: {
            [week]: {
              [location]: result,
            },
          },
        },
      };
    } else {
      includedObject = {
        [STATE.model]: {
          [STATE.list]: result,
        },
      };
    }

    if (STATE.included === undefined) STATE.included = {};
    STATE.included = merge(STATE.included, includedObject);
    messages.splice(2) // Prevent spanning with 1000's messages, limit to 2
    messages.forEach((message) => {
      message.model = message.model.replace("chirpity", "Nocmig");
      generateAlert({
        type: "warning",
        message: "noSnameFound",
        variables: {
          sname: message.sname,
          line: message.line,
          model: message.model,
          splitChar: getSplitChar(),
        },
      });
    });
    if (messages.length) {
      const {sname, model} = messages[0];
      console.warn(`Unrecognised labels in ${model} custom list, e.g:`, sname);
    }
    return STATE.included;
  })();

  // Await the promise
  return await LIST_CACHE[key];
}

///////// Database compression and archive ////

const pLimit = require("p-limit");

/**
 * Convert and organize audio files into the configured archive using year/month/place folders.
 *
 * @param {number} [threadLimit=4] - Maximum number of concurrent conversion tasks.
 * @returns {boolean|undefined} `false` if the archive directory is missing or not writable; otherwise `undefined` after scheduling and completing conversion tasks.
 */
async function convertAndOrganiseFiles(threadLimit = 4) {
  const {location, clips, backfill} = STATE.library;
  // SANITY checks: archive location exists and is writeable?
  if (!fs.existsSync(location)) {
    generateAlert({
      type: "error",
      message: "noArchive",
      variables: { location },
    });
    return false;
  }
  try {
    fs.accessSync(location, fs.constants.W_OK);
  } catch {
    generateAlert({
      type: "error",
      message: "noWriteArchive",
      variables: { location },
    });
    return false;
  }
  const limit = pLimit(threadLimit);

  const db = diskDB;
  const fileProgressMap = {};
  const conversions = []; // Array to hold the conversion promises

  // Query the files & records table to get the necessary data
  const params = [];
  let query =
    "SELECT DISTINCT f.id, f.name, f.archiveName, f.duration, f.filestart, l.place FROM files f LEFT JOIN locations l ON f.locationID = l.id";
  // If just saving files with records
  if (clips) query += " INNER JOIN records r ON r.fileID = f.id";
  if (!backfill) query += " WHERE f.archiveName is NULL";
  if (STATE.mode === "archive") {
    // Only add current results
    const keyword = backfill ? " WHERE" : " AND";
    const files = QUEUE.getAllPaths('complete');
    if (!files.length) {
      generateAlert({ message: "libraryUpToDate" });
      return;
    }
    query += `${keyword} f.name IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(files));
  }
  t0 = Date.now();
  const rows = await db.allAsync(query, ...params);
  DEBUG && console.log(`db query took ${Date.now() - t0}ms`);
  const ext = "." + STATE.library.format;
  for (const row of rows) {
    row.place ??= STATE.place;
    const fileDate = new Date(row.filestart);
    const year = String(fileDate.getFullYear());
    const month = fileDate.toLocaleString("default", { month: "long" });
    const place = row.place?.replace(/[\/\\?%*:|"<>]/g, "_").trim();

    const inputFilePath = row.name;

    // Does the file we want to convert exist?
    if (!fs.existsSync(inputFilePath)) {
      generateAlert({
        type: "warning",
        variables: { file: inputFilePath },
        message: `fileToConvertNotFound`,
        file: inputFilePath,
      });
      continue;
    }

    const outputDir = p.join(place, year, month);
    const outputFileName =
      p.basename(inputFilePath, p.extname(inputFilePath)) + ext;

    const fullPath = p.join(STATE.library.location, outputDir);
    const fullFilePath = p.join(fullPath, outputFileName);
    const dbArchiveName = p.join(outputDir, outputFileName);

    const archiveName = row.archiveName;
    if (archiveName === dbArchiveName && fs.existsSync(fullFilePath)) {
      DEBUG &&
        console.log(
          `File ${inputFilePath} already converted. Skipping conversion.`
        );
      continue;
    }


    // Ensure the output directory exists
    if (!fs.existsSync(fullPath)) {
      try {
        fs.mkdirSync(fullPath, { recursive: true });
      } catch (err) {
        generateAlert({
          type: "error",
          message: "mkDirFailed",
          variables: { path: fullPath, error: err.message },
        });
        continue;
      }
    }

    // Add the file conversion to the pool
    fileProgressMap[inputFilePath] = 0;
    conversions.push(
      limit(() =>
        convertFile(
          inputFilePath,
          fullFilePath,
          row,
          db,
          dbArchiveName,
          fileProgressMap
        )
      )
    );
  }

  Promise.allSettled(conversions).then((results) => {
    // Oftentimes, the final percent.progress reported is < 100. So when finished, send 100 so the progress panel can be hidden
    sendProgress('',100);

    // Summarise the results
    let successfulConversions = 0;
    let failedConversions = 0;
    let failureReasons = [];

    results.forEach((result) => {
      if (result.status === "fulfilled") {
        successfulConversions++;
      } else {
        failedConversions++;
        failureReasons.push(result.reason); // Collect the reason for the failure
      }
    });
    const attempted = successfulConversions + failedConversions;

    let type = "info";

    if (attempted) {
      generateAlert({
        message: "conversionComplete",
        variables: {
          successTotal: successfulConversions,
          failedTotal: failedConversions,
        },
        autohide: false
      });
      if (failedConversions > 0) {
          // Create a summary message
        let summaryMessage = `There were ${failedConversions} failures. `;
        type = 'warning';
        summaryMessage += `<br>Failed conversion reasons:<br><ul>`;
        failureReasons.forEach(reason => {
            summaryMessage += `<li>${reason}</li>`;
        });
        summaryMessage += `</ul>`;
        generateAlert({message: summaryMessage, type:'warning'})
      }
    } else {
      generateAlert({ message: "libraryUpToDate" });
    }
  });
}

/**
 * Convert an audio file into the archive format, optionally trim it to computed boundaries, update the file's mtime and database record, and report conversion progress.
 *
 * @param {string} inputFilePath - Path to the source audio file.
 * @param {string} fullFilePath - Destination path for the converted file.
 * @param {object} row - File metadata object containing at least `id`, `duration`, and `filestart`. If trimming is applied, `row.duration` will be updated to the trimmed duration.
 * @param {object} db - SQLite database handle used to update the file record.
 * @param {string} dbArchiveName - Archive name to store in the database for the converted file.
 * @param {Object.<string, number>} fileProgressMap - Map tracking per-file conversion progress (percent values), keyed by input file path; used to compute aggregate progress reported to the UI.
 * @returns {Promise<void>} Resolves when the conversion, file timestamp update, and database update complete.
 * @throws {Error} If FFmpeg reports an error during conversion (promise will reject).
 */
async function convertFile(
  inputFilePath,
  fullFilePath,
  row,
  db,
  dbArchiveName,
  fileProgressMap
) {
  await setMetadata({ file: inputFilePath });
  const boundaries = await setStartEnd(inputFilePath);
  const conversionProgress = {
    en: "Conversion progress",
    da: "Konverteringsstatus",
    de: "Konvertierungsfortschritt",
    es: "Progreso de conversión",
    fr: "Progression de la conversion",
    ja: "変換の進行状況",
    nl: "Conversievoortgang",
    pt: "Progresso da conversão",
    ru: "Ход преобразования",
    sv: "Konverteringsförlopp",
    zh: "转换进度",
  };
  const conversionText = conversionProgress[STATE.locale] || conversionProgress['en'];
  return new Promise((resolve, reject) => {
    let command = ffmpeg("file:" + inputFilePath);

    if (STATE.library.format === "ogg") {
      command
        .audioBitrate("128k")
        .audioChannels(1) // Set to mono
        .audioFrequency(32_000); // Set sample rate for BirdNET/Perch
    }

    let scaleFactor = 1;
    if (STATE.library.trim) {
      if (boundaries.length > 1) {
        generateAlert({
          type: "warning",
          message: "multiDay",
          variables: { file: inputFilePath },
        });
      } else {
        const { start, end } = boundaries[0];
        if (start === null) {
          generateAlert({
            type: "warning",
            message: "allDaylight",
            variables: { file: inputFilePath },
          });
          return resolve();
        }
        command.seekInput(start).duration(end - start);
        scaleFactor = row.duration / (end - start);
        row.duration = end - start;
      }
    }
    command
      .output(fullFilePath)
      .on("start", function (commandLine) {
        DEBUG && console.log("FFmpeg command: " + commandLine);
      })
      .on("end", () => {
        const newfileMtime = new Date(
          Math.round(row.filestart + row.duration * 1000)
        );

        const { utimesSync } = require("utimes");
        utimesSync(fullFilePath, { atime: Date.now(), mtime: newfileMtime });

        db.run(
          "UPDATE files SET archiveName = ?, duration = ? WHERE id = ?",
          [dbArchiveName, row.duration, row.id],
          (err) => {
            if (err) {
              console.error("Error updating the database:", err);
            } else if (DEBUG) {
              generateAlert({
                message: "conversionDone",
                variables: { file: inputFilePath },
              });
            }
            resolve();
          }
        );
      })
      .on("error", (err) => {
        generateAlert({
          type: "error",
          message: "badConversion",
          variables: { file: inputFilePath, error: err },
        });
        reject(err);
      })
      .on("progress", (progress) => {
        if (!isNaN(progress.percent)) {
          fileProgressMap[inputFilePath] = progress.percent * scaleFactor;
          const values = Object.values(fileProgressMap);
          const sum = values.reduce(
            (accumulator, currentValue) => accumulator + currentValue,
            0
          );
          const average = sum / values.length;
          const text = `${conversionText}: ${average.toFixed(1)}%`
          sendProgress(text, average);
        }
      })
      .run();
  });
}
/**
 * Send a progress update to the UI with the given text and percentage.
 * @param {*} text 
 * @param {*} progress 
 */
function sendProgress(text, progress, translationKey, variables){
  UI.postMessage({
    event: "footer-progress",
    progress: { percent: progress },
    text,
    ...(translationKey ? { translationKey, variables } : {}),
  });
}

async function onDeleteModel(model){
  let message, type;
  let diskTransactionStarted = false;
  let memoryTransactionStarted = false;
  await dbMutex.lock();
  try {
    for (const db of  [diskDB, memoryDB]) {
      let row = await db.getAsync('SELECT id FROM models WHERE name = ?', model);
      if (row){
        if (db === diskDB) diskTransactionStarted = true;
        if (db === memoryDB) memoryTransactionStarted = true;
        await db.runAsync("PRAGMA foreign_keys = OFF");
        await db.runAsync('BEGIN');
        await db.runAsync('DELETE FROM records WHERE modelID = ?', row.id);
        await db.runAsync('DELETE FROM species WHERE modelID = ?', row.id);
        await db.runAsync('DELETE FROM models WHERE name = ?', model);
        await db.runAsync('COMMIT');
        message = `Model ${model} successfully removed`;
      } else {
        message =  `Model ${model} was not found in the database`;
        type = 'error';
        break;
      }
    }
  } catch (e) {
    if (diskTransactionStarted) await diskDB.runAsync('ROLLBACK');
    if (memoryTransactionStarted) await memoryDB.runAsync('ROLLBACK');
    console.error(e)
    message =  `Failed to remove model <b>${model}</b>: ${e.message}`;
    type = 'error'
  } finally {
    if (diskTransactionStarted) await diskDB.runAsync("PRAGMA foreign_keys = ON");
    if (memoryTransactionStarted) await memoryDB.runAsync("PRAGMA foreign_keys = ON");
    dbMutex.unlock()
    generateAlert({message, type, model})
  }
}

/**
 * Copy captured video into an MP4 with AAC audio and reply to the UI with its ArrayBuffer.
 * File I/O and FFmpeg failures are sent as error replies; temporary-file deletion is
 * attempted after processing, with deletion failures ignored.
 *
 * @param {Object} options - Video-processing request.
 * @param {string} options.id - Request identifier used for the reply and temporary filenames.
 * @param {Blob} options.blob - Captured MP4 to process.
 * @returns {Promise<void>} Resolves after the reply and cleanup attempts.
 * @throws {Error} Rejects if reading the input blob fails before processing, or sending
 * an error reply fails.
 */
async function onProcessVideo({ id, blob }){
  const buf = await blob.arrayBuffer();
  const inPath = p.join(tempPath, `rec-in-${id}.mp4`);
  const outPath = p.join(tempPath, `rec-out-${id}.mp4`);

  try {
    await fs.promises.writeFile(inPath, Buffer.from(buf));

await new Promise((resolve, reject) => {
  ffmpeg("file:" + inPath)
    .videoCodec('copy') // Viseo format is good
    .audioCodec('aac') // AAC is widely supported - need to change from opus;
    .on('start', (commandLine) => {
      DEBUG && console.log('Spawned FFmpeg with command: ' + commandLine);
    })
    .on('error', (err) => {
      reject(err)
    })
    .on('end', resolve)
    .save(outPath);
});

    const out =  await fs.promises.readFile(outPath); // arrives in the renderer as a Uint8Array
    const file =  out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    UI.postMessage({ id, event: "ignore-me", data: file }, [file] )
  } catch (error) {
      UI.postMessage({
        id,
        event: "ignore-me",
        error: error.message
      });
  }
  finally {
    // clean up both temp files, ignoring errors if one doesn't exist
    await Promise.allSettled([fs.promises.unlink(inPath), fs.promises.unlink(outPath)]);
  }
}