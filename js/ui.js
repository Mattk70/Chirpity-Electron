/**
 * @file User Interface code.
 * Contains functions for rendering the spectrogram, updating settings, rendering the screen
 */
// Get the modules loaded in preload.js
const fs = window.module.fs;
const p = window.module.p;
const si = window.module.si;
import {
  customURLEncode,
  installConsoleTracking,
  trackVisit as _trackVisit,
  trackEvent as _trackEvent,
} from "./utils/tracking.js";
import {plotTrainingHistory} from './components/charts.js';
import { checkMembershipWithFallback, isValidUUID } from "./utils/member.js";
import { DOM } from "./utils/DOMcache.js";
import { IUCNtaxonomy, IUCNCache } from "./utils/IUCNcache.js";
import { XCtaxonomy as XCtaxon } from "./utils/XCtaxonomy.js";
import { CustomSelect } from "./components/custom-select.js";
import createFilterDropdown from "./components/custom-filter.js";
import { Pagination } from "./components/pagination.js";
import { initialiseDatePicker } from "./components/datePicker.js";
import {
  fetchIssuesByLabel,
  renderIssuesInModal,
  parseSemVer,
  isNewVersion,
} from "./utils/getKnownIssues.js";
import * as i18n from "./utils/i18n.js";
import * as utils from "./utils/utils.js";
import { UIState as State } from "./utils/UIState.js";
import { ChirpityWS } from './components/spectrogram.js';


let LOCATIONS, pagination,
  locationID = undefined,
  loadingTimeout,
  LIST_MAP;

let VERSION;
let APPLICATION_LOADED = false;
let LABELS = [],
  HISTORY = [];

window.addEventListener("unhandledrejection", function (event) {
  if (isTestEnv) return
  // Extract the error message and stack trace from the event
  const reason = event.reason;
  const errorMessage = reason?.message ?? String(reason ?? "Unknown rejection");
  const stackTrace = reason?.stack ?? "";

  // Track the unhandled promise rejection
  trackEvent(
    {uuid:config?.UUID,
    event: "Unhandled UI PR",
    action: errorMessage,
    name: customURLEncode(stackTrace),
    version: config?.VERSION}
  );
});

window.addEventListener("rejectionhandled", function (event) {
  if (isTestEnv) return
  // Extract the error message and stack trace from the event
  const reason = event.reason;
  const errorMessage = reason?.message ?? String(reason ?? "Unknown rejection");
  const stackTrace = reason?.stack ?? "";

  // Track the unhandled promise rejection
  trackEvent(
      {uuid:config?.UUID,
      event: "Handled UI PR",
      action: errorMessage,
      name: customURLEncode(stackTrace),
      version: config?.VERSION}
  );
});


const state = new State();
let STATE = state.state;
window.STATE = STATE; // Expose state as a global for CI


const GLOBAL_ACTIONS = {
  // Handle number keys 1-9 dynamically
  handleNumberKeys: (e) => {
    if (/^[0-9]$/.test(e.key)) {
      // number keys here
      if (activeRow) {
        recordUpdate(e);
      }
    }
  },
  a: (e) => {
    if ((e.ctrlKey || e.metaKey) && STATE.currentFile) {
      const element = e.shiftKey ? "analyseAll" : "analyse";
      document.getElementById(element).click();
    }
  },
  A: (e) => {
    (e.ctrlKey || e.metaKey) &&
      STATE.currentFile &&
      document.getElementById("analyseAll").click();
  },
  c: (e) => {
    const selection = window.getSelection().toString();
    if (selection) {
      navigator.clipboard.writeText(selection).catch((err) => {
        console.warn("Clipboard write failed:", err)
      })
      return
    }
    (e.ctrlKey || e.metaKey) && STATE.fileLoaded && spec.centreSpec()},
  D: (e) => {
       if (e.ctrlKey || e.metaKey) document.getElementById('debug-mode').click()
  },
  e: (e) => (e.ctrlKey || e.metaKey) && STATE.activeRegion && exportAudio(),
  g: (e) => (e.ctrlKey || e.metaKey) && showGoToPosition(),
  o: async (e) =>
    (e.ctrlKey || e.metaKey) && (await showOpenDialog("openFile")),
  p: async () => STATE.activeRegion && await playRegion(),
  q: (e) => e.metaKey && isMac && window.electron.exitApplication(),
  s: (e) =>
    (e.ctrlKey || e.metaKey) && document.getElementById("save2db").click(),
  t: (e) => (e.ctrlKey || e.metaKey) && timelineToggle(true),
  v: (e) => {
    if (activeRow && (e.ctrlKey || e.metaKey)) {
      const {species, start, end,  label, callCount, comment, file, modelID} = addToHistory(activeRow);
      insertManualRecord({
        files: file,
        cname: species,
        start,
        end,
        label,
        comment,
        count: callCount,
        action: "Update",
        batch: false,
        originalCname: species,
        modelID
      });
    }
  },
  z: (e) => {
    if ((e.ctrlKey || e.metaKey) && HISTORY.length)
      insertManualRecord({...HISTORY.pop(), undo: true});
  },
  Escape: () => {
    if (MODEL_DOWNLOAD_ACTIVE) {
      worker.postMessage({ action: "cancel-model-download" });
      return;
    }
    if (PREDICTING || STATE.training) {
      worker.postMessage({
        action: "abort",
        model: config.selectedModel,
        threads: config[config.models[config.selectedModel].backend].threads,
        list: config.list,
      });
      STATE.training && document.getElementById('train').classList.remove('disabled')
      PREDICTING = false; STATE.training = false; powerSave(false);
      disableSettingsDuringAnalysis(false);
      const summarySpecies = DOM.summaryTable.querySelectorAll(".cname");
      summarySpecies.forEach(row => row.classList.replace("not-allowed","pointer"));
      STATE.analysisDone = true;
      STATE.diskHasRecords && utils.enableMenuItem(["explore", "charts"]);
      generateToast({ message: "cancelled" });
      displayProgress({percent: 100, text:''})
    }
  },
  Home: () => {
    if (STATE.fileLoaded) {
      STATE.windowOffsetSecs = 0;
      postBufferUpdate({});
    }
  },
  End: () => {
    if (STATE.fileLoaded) {
      STATE.windowOffsetSecs = STATE.currentFileDuration - STATE.windowLength;
      postBufferUpdate({ begin: STATE.windowOffsetSecs, position: 1 });
    }
  },
  PageUp: () => {
    if (STATE.fileLoaded) {
      const position = utils.clamp(
        spec.wavesurfer.getCurrentTime() / STATE.windowLength,
        0,
        1
      );
      STATE.windowOffsetSecs = STATE.windowOffsetSecs - STATE.windowLength;
      const fileIndex = STATE.openFiles.indexOf(STATE.currentFile);
      let fileToLoad;
      if (fileIndex > 0 && STATE.windowOffsetSecs < 0) {
        STATE.windowOffsetSecs = -STATE.windowLength;
        fileToLoad = STATE.openFiles[fileIndex - 1];
      } else {
        STATE.windowOffsetSecs = Math.max(0, STATE.windowOffsetSecs);
        fileToLoad = STATE.currentFile;
      }
      postBufferUpdate({
        file: fileToLoad,
        begin: STATE.windowOffsetSecs,
        position: position,
      });
    }
  },
  ArrowUp: () => {
    if (activeRow) {
      activeRow.classList.remove("table-active");
      activeRow = activeRow.previousSibling || activeRow;
      if (!activeRow.classList.contains("text-bg-dark")) activeRow.click();
    }
  },
  PageDown: () => {
    if (STATE.fileLoaded) {
      let position = utils.clamp(
        spec.wavesurfer.getCurrentTime() / STATE.windowLength,
        0,
        1
      );
      STATE.windowOffsetSecs = STATE.windowOffsetSecs + STATE.windowLength;
      const fileIndex = STATE.openFiles.indexOf(STATE.currentFile);
      let fileToLoad;
      if (
        fileIndex < STATE.openFiles.length - 1 &&
        STATE.windowOffsetSecs >= STATE.currentFileDuration - STATE.windowLength
      ) {
        // Move to next file
        fileToLoad = STATE.openFiles[fileIndex + 1];
        STATE.windowOffsetSecs = 0;
        position = 0;
      } else {
        STATE.windowOffsetSecs = Math.max(0,Math.min(
          STATE.windowOffsetSecs,
          STATE.currentFileDuration - STATE.windowLength
        ));
        fileToLoad = STATE.currentFile;
      }
      postBufferUpdate({
        file: fileToLoad,
        begin: STATE.windowOffsetSecs,
        position: position,
      });
    }
  },
  ArrowDown: () => {
    if (activeRow) {
      activeRow.classList.remove("table-active");
      activeRow = activeRow.nextSibling || activeRow;
      if (!activeRow.classList.contains("text-bg-dark")) activeRow.click();
    }
  },
  ArrowLeft: () => {
    const skip = STATE.windowLength / 100;
    if (STATE.fileLoaded) {
      spec.wavesurfer.setTime(spec.wavesurfer.getCurrentTime() - skip);
      let position = utils.clamp(
        spec.wavesurfer.getCurrentTime() / STATE.windowLength,
        0,
        1
      );
      if (spec.wavesurfer.getCurrentTime() < skip && STATE.windowOffsetSecs > 0) {
        STATE.windowOffsetSecs -= skip;
        postBufferUpdate({
          begin: STATE.windowOffsetSecs,
          position: (position += skip / STATE.windowLength),
          play: spec.wavesurfer.isPlaying(),
        });
      }
    }
  },
  ArrowRight: () => {
    const skip = STATE.windowLength / 100;
    if (STATE.fileLoaded) {
      const now = spec.wavesurfer.getCurrentTime();
      // This will trigger the finish event if at the end of the window
      spec.wavesurfer.setTime(now + skip);
    }
  },
  "=": (e) => STATE.fileLoaded && (spec.wavesurfer && (e.metaKey || e.ctrlKey) ? config.FFT = spec.reduceFFT() : spec.zoom("In")),
  "+": (e) => STATE.fileLoaded && (spec.wavesurfer && (e.metaKey || e.ctrlKey) ? config.FFT = spec.reduceFFT() : spec.zoom("In")),
  "-": (e) => STATE.fileLoaded && (spec.wavesurfer && (e.metaKey || e.ctrlKey) ? config.FFT = spec.increaseFFT() : spec.zoom("Out")),
  F1: () => document.getElementById("navbarSettings").click(),
  F4: () =>  STATE.fileLoaded && (spec.wavesurfer && (config.FFT = spec.increaseFFT())),
  F5: () =>  STATE.fileLoaded && (spec.wavesurfer && (config.FFT = spec.reduceFFT())),
  " ": async (e) => { STATE.fileLoaded  && await WSPlayPause()},
  Tab: (e) => {
    if ((e.metaKey || e.ctrlKey) && !PREDICTING && STATE.diskHasRecords) {
      // If you did this when predicting, your results would go straight to the archive
      const modeToSet =
        STATE.mode === "explore" ? "active-analysis" : "explore";
      document.getElementById(modeToSet).click();
    } else if (activeRow) {
      activeRow.classList.remove("table-active");
      if (e.shiftKey) {
        activeRow = activeRow.previousSibling || activeRow;
        activeRow.scrollIntoView({ behavior: "instant", block: "nearest" });
      } else {
        activeRow = activeRow.nextSibling || activeRow;
        activeRow.scrollIntoView({ behavior: "instant", block: "nearest" });
      }
      if (!activeRow.classList.contains("text-bg-dark")) {
        activeRow.click();
      }
    }
  },
  Delete: (e) => STATE.fileLoaded && activeRow && deleteRecord(e),
  Backspace: (e) => STATE.fileLoaded && activeRow && deleteRecord(e),
};

/**
 * Helper function to ensure play promise has resolved before calling ws.pause().
 * A workaround for https://github.com/katspaugh/wavesurfer.js/issues/4047
 */
const WSPlayPause = async () => await spec.wavesurfer?.playPause();

//Open Files from OS "open with"
let OS_FILE_QUEUE = [];
window.electron.onFileOpen((filePath) => {
  if (APPLICATION_LOADED) filterValidFiles({ filePaths: [filePath] });
  else OS_FILE_QUEUE.push(filePath);
});


// Is this CI / playwright?
const isTestEnv = window.env.TEST_ENV === "true";
const trackVisit = isTestEnv ? () => {} : _trackVisit;
isTestEnv || installConsoleTracking(() => [config.UUID, config.VERSION], "UI");
const trackEvent = isTestEnv ? () => {} : _trackEvent;
isTestEnv && console.log("Running in test environment");

let worker;

/// Set up communication channel between UI and worker window
const establishMessageChannel = new Promise((resolve) => {
  window.onmessage = (event) => {
    // event.source === window means the message is coming from the preload
    // script, as opposed to from an <iframe> or other source.
    if (event.source === window) {
      if (event.data === "provide-worker-channel") {
        [worker] = event.ports;
        worker.postMessage({ action: "create message port" });
        // Once we have the port, we can communicate directly with the worker
        // process.
        worker.onmessage = (e) => {
          resolve(e.data);
        };
      }
    }
  };
}).then(
  (value) => {
    console.log(value);
  },
  (error) => {
    console.log(error);
  }
);

async function getPaths() {
  const appPath = await window.electron.getPath();
  const tempPath = await window.electron.getTemp();
  const locale = await window.electron.getLocale();
  const dirname = await window.electron.getAppPath();
  // console.log('Folder is', dirname, 'data path is', appPath, 'temp is', tempPath, 'raw locale is', locale);
  return [appPath, tempPath, locale, dirname];
}

let DIAGNOSTICS = {};

let appVersionLoaded = new Promise((resolve, reject) => {
  window.electron
    .getVersion()
    .then((appVersion) => {
      VERSION = appVersion;
      console.log("App version:", appVersion);
      DIAGNOSTICS["Chirpity Version"] = VERSION;
      resolve();
    })
    .catch((error) => {
      console.error("Error getting app version:", error);
      reject(error);
    });
});

// Expose modelReady as a global for CI
window.modelReady = false;

let PREDICTING = false,
  app_t0 = Date.now();
let MODEL_DOWNLOAD_ACTIVE = false;
let pendingAnalysisRequest = null;



let activeRow;
let predictions = new Map(),
  clickedIndex;
// Set content container height
DOM.contentWrapper.style.height = document.body.clientHeight - 80 + "px";
let animating = false;
// Mouse down event to start dragging
DOM.controlsWrapper.addEventListener("mousedown", (e) => {
  if (e.target.tagName !== "DIV") return;
  cancelVideoCapture();
  const startY = e.clientY;
  const initialHeight = DOM.waveElement.offsetHeight -20 /* timeline height */;
  let newHeight;
  const adjust = (e) => {
    // Calculate the delta y (drag distance)
    // and clamp newHeight to ensure it doesn't exceed the available height
    newHeight = Math.min(initialHeight + e.clientY - startY, spec.maxHeight(DOM));
    // Adjust the spectrogram dimensions accordingly
    if (!animating) {
      animating = true;
      requestAnimationFrame(() => {
        spec.adjustDims(true, newHeight);
        animating = false;
      });
    }
  }
  const onMouseMove = (e) => adjust(e);
  const onMouseUp = (e) => {
    // Remove event listener on mouseup
    document.removeEventListener('mousemove', onMouseMove)
    adjust(e)
    trackEvent({uuid: config.UUID, event: "Drag", action: "Spec Resize", value: newHeight, version: config.VERSION});
  };
  // Attach event listeners for mousemove and mouseup
  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp, { once: true });
});

//Drag to resize chart
const chartContainer = document.getElementById("chart-outer");
chartContainer.addEventListener("mousedown", (e) => {
  if (e.target.tagName !== "CANVAS") return;
  document.body.style.cursor = "ns-resize";
  const startY = e.clientY;
  const initialHeight = chartContainer.offsetHeight;
  let newHeight;
  const onMouseMove = (e) => {
    newHeight = initialHeight + e.clientY - startY;
    // Clamp newHeight to ensure it doesn't exceed the available height
    newHeight = Math.min(newHeight, document.body.clientHeight - 300);
    chartContainer.style.height = newHeight + "px";
};
  // Remove event listener on mouseup
  const onMouseUp = () => {
    document.body.style.cursor = "default";
    document.removeEventListener("mousemove", onMouseMove);
    trackEvent({uuid: config.UUID, event: "Drag", action: "Chart Resize", value: newHeight, version: config.VERSION});
  };
  // Attach event listeners for mousemove and mouseup
  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp, { once: true });
});


// Set default Options
let config;
const isCoreMLBirdNETPlus = (model) =>
  model === "birdnet+" && window.electron.isAppleSilicon;
const enforceCoreMLSettings = (model) => {
  if (!isCoreMLBirdNETPlus(model)) return;
  config.models[model].backend = "webgpu";
  config.models[model].webgpu.batchSize = 16;
  config.models[model].windowSize = 3;
  config.webgpu.batchSize = 16;
};

/** Collect DIAGNOSTICS Information
DIAGNOSTICS keys:
GPUx - name of GPU(s)
backend: tensorflow backend in use
warmup: time to warm up model (seconds)
"Analysis Duration": time on detections (seconds)
"Audio Duration": length of audio (seconds)
"Chirpity Version": app version
"Model": model in use
"Tensorflow Backend"
Analysis Rate: x real time performance
*/
// Timers
let t0_warmup, t1_warmup, t0_analysis, t1_analysis;

let GPU_RAM = 0;

let diagnosticsReady = (async () => {
  try {
    const [cpuInfo, memInfo, graphics] = await Promise.all([
      si?.cpu?.() ?? Promise.reject(new Error("si.cpu unavailable")),
      si?.mem?.() ?? Promise.reject(new Error("si.mem unavailable")),
      si?.graphics?.() ?? Promise.reject(new Error("si.graphics unavailable")),
    ]);
    DIAGNOSTICS["CPU"] = cpuInfo?.brand ?? "Unknown";
    DIAGNOSTICS["Cores"] = cpuInfo?.cores ?? (navigator.hardwareConcurrency || 1);
    DIAGNOSTICS["Physical Cores"] = cpuInfo?.physicalCores ?? "Unknown";
    DIAGNOSTICS["System Memory"] =
      (((memInfo?.total ?? 0) / (1024 ** 3)) || 0).toFixed(0) + " GB";
    DIAGNOSTICS["GPUs"] = (graphics?.controllers ?? [])
      .map(gpu => `${gpu?.model} (${(gpu?.vram/1024).toFixed(0) ?? "Unknown"} GB)` )
      .filter(Boolean)
      .join(", ");
    // Pick the card with the highest VRAM
    GPU_RAM = graphics.controllers
      .filter(c => typeof c.vram === 'number')  // ensure valid number
      .sort((a, b) => b.vram - a.vram)
    if (GPU_RAM.length > 0) GPU_RAM = GPU_RAM[0].vram;
    else GPU_RAM = memInfo?.total /1024**2 - 2048 || 2048; // Fallback to total system RAM or 2GB
  } catch (err) {
    console.warn("Diagnostics collection failed:", err);
    DIAGNOSTICS["CPU"] = "Unknown";
    DIAGNOSTICS["Cores"] = navigator.hardwareConcurrency || "Unknown";
    DIAGNOSTICS["Physical Cores"] = DIAGNOSTICS["Cores"];
    DIAGNOSTICS["System Memory"] = "Unknown";
    DIAGNOSTICS["GPUs"] = "Unknown";
  }
})();

/**
 * Resets the results display and related UI components to their initial state.
 *
 * @param {Object} [options] - Options for which UI elements to reset.
 * @param {boolean} [options.clearSummary=true] - Whether to clear the summary table.
 * @param {boolean} [options.clearPagination=true] - Whether to hide pagination controls.
 * @param {boolean} [options.clearResults=true] - Whether to clear the results table and header.
 */
function resetResults({
  clearSummary = true,
  clearPagination = true,
  clearResults = true,
} = {}) {
  if (clearSummary) DOM.summaryTable.replaceChildren();
  if (clearPagination) pagination?.hide();
  resultsBuffer = DOM.resultTable.cloneNode(false);
  if (clearResults) {
    DOM.resultTable.replaceChildren();
    DOM.resultHeader.replaceChildren();
  }
  predictions.clear();
}

/**
 * Requests the worker to load an audio file for analysis, resetting file state and specifying the initial audio window.
 *
 * @param {Object} params
 * @param {string} params.filePath - The full filesystem path of the audio file to load.
 * @param {boolean} params.preserveResults - Whether to retain existing analysis results when loading the new file.
 */
function loadAudioFileSync({ filePath = "", preserveResults = false }) {
  STATE.fileLoaded = false;
  locationID = undefined;
  worker.postMessage({
    action: "file-load-request",
    file: filePath,
    start: 0,
    end: STATE.windowLength,
    preserveResults: preserveResults,
    position: 0,
    list: config.list, // list and warmup are passed to enable abort if file loaded during predictions
    warmup: config.warmup,
    splitChannels: config.customColormap.splitChannels
  });
}


const postBufferUpdate = ({
  file = STATE.currentFile,
  begin = 0,
  position = 0,
  play = false,
  resetSpec = false,
  goToRegion = false,
}) => {
  if (!file) return;
  STATE.fileLoaded = false;
  worker.postMessage({
    action: "update-buffer",
    file: file,
    position: position,
    start: begin,
    end: begin + STATE.windowLength,
    play: play,
    resetSpec: resetSpec,
    goToRegion: goToRegion,
    splitChannels: config.customColormap.splitChannels
  });
  // In case it takes a while:
  loadingFiles({hide:false})
};

const resetRegions = (clearActive) => {
  if (spec.wavesurfer) spec.REGIONS.clearRegions();
  clearActive && (STATE.activeRegion = null);
  STATE.selection = false;
  worker.postMessage({ action: "update-state", selection: false });
  utils.disableMenuItem(["analyseSelection", "export-audio"]);
  if (STATE.fileLoaded) utils.enableMenuItem(["analyse"]);
};

/**
 * Resets the active audio region and clears the corresponding UI selection.
 *
 * This function forcefully resets all defined audio regions by calling
 * `resetRegions(true)`. It then checks if an active table row exists and,
 * if so, removes the "table-active" class from it to remove any UI highlighting.
 * Finally, it clears the `activeRow` reference to ensure that no table row remains marked as active.
 *
 * @returns {void}
 */
function clearActive() {
  resetRegions(true);
  activeRow?.classList.remove("table-active");
  activeRow = undefined;
}




/**
 * Opens an audio file or folder selection dialog and processes the selected paths.
 * @param {string} fileOrFolder - Specifies whether the dialog selects files or a folder.
 */
async function showOpenDialog(fileOrFolder) {
  const defaultPath = localStorage.getItem("lastOpenFolder") || "";
  const files = await window.electron.openDialog("showOpenDialog", {
    type: "audio",
    fileOrFolder: fileOrFolder,
    multi: "multiSelections",
    defaultPath,
  });
  if (!files.canceled) {
    filterValidFiles({ filePaths: files.filePaths });
    localStorage.setItem("lastOpenFolder", p.dirname(files.filePaths[0]));
  }
}

function powerSave(on) {
  return window.electron.powerSaveBlocker(on);
}

const openFileInList = async (e) => {
  const target = e.target;
  if (!PREDICTING && (target.type === "submit" || target.tagName === "A")) {
    loadAudioFileSync({
      filePath: target.id || STATE.currentFile,
      preserveResults: true,
    });
  }
};

const buildFileMenu = (e) => {
  e.stopImmediatePropagation();
  const disabled = PREDICTING ? "disabled" : "";
  const menu = DOM.contextMenu;
  const i18 = i18n.get(i18n.Context);
  menu.innerHTML = `
      <a class="dropdown-item ${disabled}" id="setCustomLocation"><span
      class="material-symbols-outlined align-bottom pointer">edit_location_alt</span> ${i18.location}</a>
      <a class="dropdown-item ${disabled}" id="setFileStart"><span
      class="material-symbols-outlined align-bottom pointer">edit_calendar</span> ${i18.time}
      `;
    positionMenu(menu, e);
};

/**
 * Renders a date and time picker form for updating the start time of the current audio file.
 *
 * The form is dynamically created and appended to the filename panel, featuring:
 * - A label and a datetime-local input, with the input's value initialized from STATE.fileStart and its maximum value set to the current datetime.
 * - A submit button that, when activated, converts the selected datetime into a millisecond timestamp, sends an update message to the worker, logs the change, resets analysis results, and updates STATE.fileStart.
 * - A cancel button that removes the form without making any changes.
 *
 * @returns {void}
 */
function showDatePicker() {
  // Check for a form already existing to prevent multiple forms being opened if the user clicks repeatedly before the first form is removed
  const existingForm = document.getElementById("fileStart");
  if (existingForm) return;

  // Create a form element
  const i18 = i18n.get(i18n.Form);
  const form = document.createElement("form");
  form.classList.add(
    "mt-3",
    "mb-3",
    "p-3",
    "rounded",
    "text-bg-light",
    "position-relative"
  );
  form.style.zIndex = "1000";
  // Create a label for the datetime-local input
  const label = document.createElement("label");
  label.innerHTML = i18.select;
  label.classList.add("form-label");
  form.appendChild(label);

  // Create the datetime-local input
  const datetimeInput = document.createElement("input");
  datetimeInput.setAttribute("type", "datetime-local");
  datetimeInput.setAttribute("step", "1");
  datetimeInput.setAttribute("id", "fileStart");
  datetimeInput.setAttribute(
    "value",
    utils.getDatetimeLocalFromEpoch(STATE.fileStart)
  );
  datetimeInput.setAttribute(
    "max",
    utils.getDatetimeLocalFromEpoch(new Date())
  );
  datetimeInput.classList.add("form-control");
  form.appendChild(datetimeInput);

  // Create a submit button
  const submitButton = document.createElement("button");
  submitButton.innerHTML = i18.submit;
  submitButton.classList.add("btn", "btn-primary", "mt-2");
  form.appendChild(submitButton);

  // Create a cancel button
  var cancelButton = document.createElement("button");
  cancelButton.innerHTML = i18.cancel;
  cancelButton.classList.add("btn", "btn-secondary", "mt-2", "ms-2");
  form.appendChild(cancelButton);

  // Append the form to the filename element
  DOM.filename.appendChild(form);
  // Add submit event listener to the form
  form.addEventListener("submit", function (event) {
    event.preventDefault();

    // Get the datetime-local value
    const newStart = document.getElementById("fileStart").value;
    // Convert the datetime-local value to milliseconds
    const timestamp = new Date(newStart).getTime();

    // Send the data to the worker
    worker.postMessage({
      action: "update-file-start",
      file: STATE.currentFile,
      start: timestamp,
      refreshResults: STATE.analysisDone, // Only refresh results if analysis has already been done
    });
    trackEvent({uuid: config.UUID, event: "Settings Change", action: "fileStart", name: newStart, version: config.VERSION});
    resetResults();
    STATE.fileStart = timestamp;
    // Remove the form from the DOM
    form.remove();
  });
  // Add click event listener to the cancel button
  cancelButton.addEventListener("click", function () {
    // Remove the form from the DOM
    form.remove();
  });
}

const filename = DOM.filename;
// This click handler is needed because the file links have their own id, so the global listener doesn't fire.
filename.addEventListener("click", openFileInList);
filename.addEventListener("contextmenu", buildFileMenu);

/**
 * Formats a JSON object as a Bootstrap table
 * @param {object} jsonData - The JSON object to format
 * @returns {string} - HTML string of the formatted Bootstrap table
 */
function formatAsBootstrapTable(jsonData) {
  let parsedData = JSON.parse(jsonData);
  let tableHtml = "<div class='metadata'>";

  for (const [heading, keyValuePairs] of Object.entries(parsedData)) {
    tableHtml += `<h5 class="text-primary">${heading.toUpperCase()}</h5>`;
    tableHtml +=
      "<table class='table table-striped table-bordered'><thead class='text-bg-light'><tr><th>Key</th><th>Value</th></tr></thead><tbody>";

    for (const [key, value] of Object.entries(keyValuePairs)) {
      tableHtml += "<tr>";
      tableHtml += `<td><strong>${key}</strong></td>`;
      if (typeof value === "object") {
        tableHtml += `<td>${JSON.stringify(value, null, 2)}</td>`;
      } else {
        tableHtml += `<td>${value}</td>`;
      }
      tableHtml += "</tr>";
    }

    tableHtml += "</tbody></table>";
  }

  tableHtml += "</div>";
  return tableHtml;
}
function showMetadata() {
  const icon = document.getElementById("metadata");
  if (STATE.metadata[STATE.currentFile]) {
    icon.classList.remove("d-none");
    icon.setAttribute("data-bs-content", "New content for the popover");
    // Reinitialize the popover to reflect the updated content
    const popover = bootstrap.Popover.getInstance(icon);
    popover.setContent({
      ".popover-header": "Metadata",
      ".popover-body": formatAsBootstrapTable(
        STATE.metadata[STATE.currentFile]
      ),
    });
  } else {
    icon.classList.add("d-none");
  }
}

/**
 * Renders the filename panel, displaying the current audio file and a dropdown for switching between multiple open files.
 *
 * Updates the UI to show the active file's name and parent folder, and provides a dropdown menu if multiple files are open. Also adapts the analysis menu based on the file's save state.
 */
function renderFilenamePanel() {
  const i18 = i18n.get(i18n.Titles);
  if (!STATE.currentFile) return;
  const openFile = STATE.currentFile;
  const files = STATE.openFiles;
  showMetadata();
  let filenameElement = DOM.filename;
  filenameElement.innerHTML = "";
  const { parentFolder, fileName } = utils.extractFileNameAndFolder(openFile);
  const label = `${parentFolder}/${fileName}`;
  let appendStr;
  const titleText = `${openFile}\n---\n${i18.filename}`;
  const isSaved = ["archive", "explore"].includes(STATE.mode)
    ? "text-info"
    : "text-warning";
  // Build DOM elements to avoid injecting unescaped HTML into attributes
  const container = document.createElement("div");
  container.id = "fileContainer";
  if (files.length > 1) {
    container.className = "btn-group dropup pointer";

    const nameSpan = document.createElement("span");
    nameSpan.className = `filename ${isSaved}`;
    nameSpan.textContent = label;
    nameSpan.setAttribute("title", titleText);
    container.appendChild(nameSpan);

    const countBtn = document.createElement("button");
    countBtn.id = "filecount";
    countBtn.className = "btn btn-dark dropdown-toggle dropdown-toggle-split";
    countBtn.type = "button";
    countBtn.setAttribute("data-bs-toggle", "dropdown");
    countBtn.setAttribute("aria-haspopup", "true");
    countBtn.setAttribute("aria-expanded", "false");
    countBtn.innerHTML = `+${files.length - 1} <span class="visually-hidden">Toggle Dropdown</span>`;
    container.appendChild(countBtn);

    const menu = document.createElement("div");
    menu.className = "dropdown-menu dropdown-menu-dark";
    menu.setAttribute("aria-labelledby", "dropdownMenuButton");

    files.forEach((item) => {
      if (item !== openFile) {
        const a = document.createElement("a");
        a.setAttribute("id", item);
        a.className = "dropdown-item openFiles";
        a.href = "#";
        const icon = document.createElement("span");
        icon.className = "material-symbols-outlined align-bottom";
        icon.textContent = "audio_file";
        const itemLabel = document.createTextNode(item.split(/[\\/]/).pop());
        a.appendChild(icon);
        a.appendChild(itemLabel);
        menu.appendChild(a);
      }
    });
    container.appendChild(menu);
  } else {
    const button = document.createElement("button");
    button.className = "btn btn-dark";
    button.type = "button";
    button.id = "dropdownMenuButton";

    const nameSpan = document.createElement("span");
    nameSpan.className = `filename ${isSaved}`;
    nameSpan.textContent = label;
    nameSpan.setAttribute("title", titleText);
    button.appendChild(nameSpan);
    container.appendChild(button);
  }

  // Replace container contents safely
  filenameElement.appendChild(container);
  // Adapt menu
  customiseAnalysisMenu(isSaved === "text-info");
}

/**
 * Updates the "Analyse All" menu UI based on whether analysis results are saved.
 *
 * Sets the menu's icon, label, and shortcut text using a platform-specific modifier (⌘ for Mac, Ctrl otherwise). When results are saved, displays an upload icon with a label to retrieve all analyses, enables the "reanalyseAll" and "charts" menu items, and conditionally enables "explore" if not already active. When not saved, displays a search icon with the appropriate label and disables the "reanalyseAll" menu item.
 *
 * @param {boolean} saved - Indicates if the analysis results are saved.
 */
function customAnalysisAllMenu(saved) {
  const analyseAllMenu = document.getElementById("analyseAll");
  const modifier = isMac ? "⌘" : "Ctrl";
  if (saved) {
    analyseAllMenu.innerHTML = `<span class="material-symbols-outlined">upload_file</span> ${STATE.i18n.retrieveAll}
        <span class="shortcut float-end">${modifier}+Shift+A</span>`;
    utils.enableMenuItem(["reanalyseAll", "charts"]);
    STATE.mode === "explore" || utils.enableMenuItem(["explore"]);
  } else {
    analyseAllMenu.innerHTML = `<span class="material-symbols-outlined">search</span> ${STATE.i18n.analyseAll[0]}
        <span class="shortcut float-end">${modifier}+Shift+A</span>`;
    utils.disableMenuItem(["reanalyseAll"]);
  }
}

/**
 * Customizes the analysis menu based on whether an analysis is saved.
 *
 * When the analysis is saved (saved === true), this function updates the menu to display an upload icon and a retrieval label, and it enables the "reanalyse", "charts", and conditionally the "explore" menu items. When the analysis is not saved, it displays a search icon with an analysis label and disables the "reanalyse" menu item.
 *
 * @param {boolean} saved - Indicates if the analysis has been saved, determining the menu's appearance and available options.
 */
function customiseAnalysisMenu(saved) {
  const modifier = isMac ? "⌘" : "Ctrl";
  const analyseMenu = document.getElementById("analyse");
  if (saved) {
    analyseMenu.innerHTML = `<span class="material-symbols-outlined">upload_file</span> ${STATE.i18n.retrieve}
        <span class="shortcut float-end">${modifier}+A</span>`;
    utils.enableMenuItem(["reanalyse", "charts"]);
    STATE.mode === "explore" || utils.enableMenuItem(["explore"]);
  } else {
    analyseMenu.innerHTML = `<span class="material-symbols-outlined">search</span> ${STATE.i18n.analyse[0]}
        <span class="shortcut float-end">${modifier}+A</span>`;
    utils.disableMenuItem(["reanalyse"]);
  }
}

async function generateLocationList(elID, skipDefault = false) {
  const i18 = i18n.get(i18n.All);

  const el = document.getElementById(elID);
  const selectedLocation = elID === "explore-locations" ? el.value : "";
  el.replaceChildren(); // clear options
  LOCATIONS ??= await utils.requestFromWorker(worker, "get-locations", {
    file: STATE.currentFile
  });
  if (skipDefault) {}
  else if (elID === "savedLocations"){
    el.innerHTML = `<option value="">${i18n.get(i18n.Location)['add']}</option>`; 
  } else {
    const defaultText =  i18[1];
    el.innerHTML = `<option value="">${defaultText}</option>`; 
  }
  LOCATIONS.slice() // avoid mutating the original array, just in case
  .sort((a, b) => { // put the default location at the top of the list
    if (a.id === 0) return -1;
    if (b.id === 0) return 1;
    return 0;
  }).forEach((loc) => {
    const {id, place} = loc;
    const option = document.createElement("option");
    option.value = id;
    option.textContent = id === 0 ? place + '*': place;
    el.appendChild(option);
  });
  if (elID === "explore-locations" && selectedLocation) {
    if (LOCATIONS.some(({ id }) => String(id) === selectedLocation)) {
      el.value = selectedLocation;
    } else {
      worker.postMessage({ action: "update-state", location: undefined });
    }
  }
  return el;
}

const FILE_LOCATION_MAP = {};
const onFileLocationID = ({ file, id }) => (FILE_LOCATION_MAP[file] = id);
const onLocationDeleted = ({ id }) => {
  Object.keys(FILE_LOCATION_MAP).forEach(file => {
    if (FILE_LOCATION_MAP[file] === id) {
      delete FILE_LOCATION_MAP[file];
    }
  });
}
const locationModalDiv = document.getElementById("locationModal");
locationModalDiv.addEventListener("shown.bs.modal", async () => {
  const locationID = FILE_LOCATION_MAP[STATE.currentFile] ?? undefined
  await placeMap("customLocationMap", locationID);
});
//document
const locationRadius = document.getElementById("location-radius");
const onRadiusUpdated = (e) => {
  const radius = e.target.valueAsNumber;
  const latEl = document.getElementById("customLat");
  const lonEl = document.getElementById("customLon");
  updateMap(latEl.valueAsNumber, lonEl.valueAsNumber, radius);
}

locationRadius.addEventListener("change", onRadiusUpdated);


// showLocation: Show the currently selected location in the form inputs
const showLocation = async (fromSelect) => {
  const latEl = document.getElementById("customLat");
  const lonEl = document.getElementById("customLon");
  const customPlaceEl = document.getElementById("customPlace");
  const locationSelect = document.getElementById("savedLocations");
  const locationDelete = document.getElementById("delete-location");
  const locationAdd = document.getElementById("set-location");
  // Check if current file has a location id
  const id = fromSelect
    ? locationSelect.value
    : FILE_LOCATION_MAP[STATE.currentFile];

  const location = !id || id === 0
     ? LOCATIONS.find(obj => obj.id === 0) // default location if no selection
     : LOCATIONS.find(obj => obj.id === parseInt(id)) ?? LOCATIONS.find(obj => obj.id === 0);

  const { id: locId, lat, lon, place, radius} = location;
  const radiusValue = radius ?? 30;
  latEl.value = lat;
  lonEl.value = lon;
  customPlaceEl.value = place;
  locationSelect.value = id ?? "0";
  locationRadius.value = radiusValue;
  showRadiusValue(radiusValue);
  locationAdd.classList.toggle("disabled", !customPlaceEl.value.trim());
  locationDelete.classList.toggle('disabled', locationSelect.selectedIndex < 2); // disable delete for default and placeholder options
  // make sure the  map is initialised
  if (!window.map) await placeMap("customLocationMap", locId);
  const latVal = lat === "" ? config.latitude : parseFloat(lat);
  const lonVal = lon === "" ? config.longitude : parseFloat(lon);
  updateMap(latVal, lonVal, radiusValue);
};

/**
 * Helper function to sanitise tained input from API call
 * 
 * @param {*} el container for tainted input
 * @param {*} tainted tainted content
 */

const renderLocation = (el, tainted) =>{
    // Clear existing content
  el.replaceChildren();
  // Icon
  const icon = document.createElement("span");
  icon.className = "material-symbols-outlined";
  icon.textContent = "fmd_good";
  // Text (tainted input)
  const text = document.createTextNode(" " + tainted);
  el.append(icon, text);
}

const displayLocationAddress = async (where) => {
  const custom = where.includes("custom");
  let latEl, lonEl, placeEl, address;
  if (custom) {
    latEl = document.getElementById("customLat");
    lonEl = document.getElementById("customLon");
    placeEl = document.getElementById("customPlace");
    address = await fetchLocationAddress(latEl.valueAsNumber, lonEl.valueAsNumber, false);
    if (address === false) return;
    placeEl.value = address || "Location not available";
    const locationAdd = document.getElementById("set-location")
    locationAdd.classList.remove('disabled')
  } else {
    latEl = DOM.defaultLat;
    lonEl = DOM.defaultLon;
    placeEl = DOM.place;
    address = await fetchLocationAddress(latEl.valueAsNumber, lonEl.valueAsNumber, false);
    if (address === false) return;
    renderLocation(placeEl, address)
    const button = document.getElementById("apply-location");
    button.classList.replace("btn-primary", "btn-danger");
    button.textContent = "Apply";
  }
};

const cancelDefaultLocation = () => {
  const latEl = DOM.defaultLat;
  const lonEl = DOM.defaultLon;
  const placeEl = DOM.place;
  const {lat, lon, place, radius} = LOCATIONS.find((obj) => obj.id === 0);
  latEl.value = lat;
  lonEl.value = lon;
  renderLocation(placeEl, place)
  updateMap(latEl.value, lonEl.value, radius);
  const button = document.getElementById("apply-location");
  button.classList.replace("btn-danger","btn-primary");
  button.innerHTML = 'Set <span class="material-symbols-outlined">done</span>';
};

const checkCoords = (latVal, lonVal) => {
    if (!Number.isFinite(latVal) || !Number.isFinite(lonVal)) return false;
    if (latVal < -90 || latVal > 90 || lonVal < -180 || lonVal > 180) {
      generateToast({ type: "warning", message: "placeOutOfBounds" });
      return false;
    }
    return true;
  }

const setDefaultLocation = () => {
  const latVal = DOM.defaultLat.valueAsNumber;
  const lonVal = DOM.defaultLon.valueAsNumber;
  if (!checkCoords(latVal, lonVal)) return;
  config.latitude = parseFloat(latVal).toFixed(4);
  config.longitude = parseFloat(lonVal).toFixed(4);
  const locationText = DOM.place.textContent.replace("fmd_good", "").trim();
  const isPlaceholder =
    locationText.startsWith("Getting location") ||
    locationText.startsWith("No location found");
  config.location = isPlaceholder
     ? `${config.latitude} ${config.longitude}`
     : locationText;
  const defaultLoc = LOCATIONS.findIndex((obj) => obj.id === 0);
  LOCATIONS[defaultLoc] = {...LOCATIONS[defaultLoc], lat: config.latitude, lon: config.longitude, place: config.location}
  renderLocation(DOM.place, config.location)
  updateMap(config.latitude, config.longitude);
  updatePrefs("config.json", config);
  worker.postMessage({
    action: "update-state",
    lat: config.latitude,
    lon: config.longitude,
    place: config.location,
    radius: config.radius // can only change radius in custom file location
  });
  if (config.list === "location") {
    DOM.speciesThresholdEl.classList.remove("d-none");
    resetResults();
    worker.postMessage({
      action: "update-list",
      list: "location",
      species: isSpeciesViewFiltered(true),
    });
  }
  const button = document.getElementById("apply-location");
  button.classList.replace("btn-danger","btn-primary");
  button.innerHTML = 'Set <span class="material-symbols-outlined">done</span>';
};


/**
 * Creates a table body containing database file rows and deletion checkboxes.
 * @param {Array<Object>} fileList - The files to display.
 * @param {Object} i18n - Localized labels used for boolean and default-location values.
 * @return {HTMLTableSectionElement} The populated table body.
 */
function generateFileRows(fileList, i18n) {
  const tbody = document.createElement("tbody");
  tbody.className = "text-center";
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "medium",
  });
  for (const file of fileList) {
    const tr = document.createElement("tr");
    tr.className = "file-row";
    tr.dataset.search = file.name.toLowerCase();

    const addCell = (text, className) => {
      const td = document.createElement("td");
      td.textContent = text;
      if (className) td.className = className;
      tr.appendChild(td);
      return td;
    };

    addCell(file.name, 'filename text-start');
    addCell(file.archived ? i18n["yes"] : i18n["no"], );
    addCell(Number.isFinite(file.filestart) ? dateFormat.format(file.filestart) : "");
    addCell(file.location ?? i18n["default"]);
    addCell(i18n['Pending'], 'status');

    const td = addCell("");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "form-check-input rm";
    checkbox.dataset.fileId = file.id;
    td.appendChild(checkbox);
    tbody.appendChild(tr);
  }

  return tbody;
}

/**
 * Displays database files in a searchable modal with row selection and deletion controls.
 * @param {Array} fileList - The database files to display.
 */
function onDatabaseFiles(fileList) {
  const i18 = i18n.get(i18n.Database);
  const databaseModalDiv = document.getElementById("databaseModal");
  const contentDiv = databaseModalDiv.querySelector(".modal-body");
  const selectAllButton = databaseModalDiv.querySelector("#selectAllFiles");
  const submitButton = databaseModalDiv.querySelector("#processSelectedFiles");
  const search = document.getElementById("db-filter");
  const replace = document.getElementById("db-replace");

  function getVisibleCheckboxes() {
    return [...databaseModalDiv.querySelectorAll(".rm")]
      .filter(cb => !cb.closest("tr").hidden);
  }

  function updateButtonText() {
    const checkboxes = getVisibleCheckboxes();
    const allSelected = checkboxes.length > 0 && checkboxes.every(cb => cb.checked);

    selectAllButton.textContent =
      `${allSelected ? i18["Deselect All"] : i18["Select All"]} (${checkboxes.length})`;
  }

  function updateSubmitButton() {
    const selected = databaseModalDiv.querySelectorAll(".rm:checked").length;
    submitButton.disabled = selected === 0;
    // If the replace input has text, make the delete button trigger a replace action instead of delete
    submitButton.textContent = replace.value.trim() ? i18["Update Entries"] : i18["Delete Entries"];
    selected && (submitButton.textContent += ` (${selected})`);
  }

  function applyFilter() {
    const filter = search.value.trim().toLowerCase();
    contentDiv.querySelectorAll("tbody tr").forEach(row => {
      row.hidden = filter && !row.textContent.toLowerCase().includes(filter);
      row.querySelectorAll("td").forEach(cell => {
        // Remove previous highlighting
        cell.querySelectorAll("mark").forEach(mark => {
          mark.replaceWith(document.createTextNode(mark.textContent));
        });
        if (!filter || row.hidden) return;
        const text = cell.textContent;
        const lowerText = text.toLowerCase();
        if (!lowerText.includes(filter)) return;
        const fragment = document.createDocumentFragment();
        let start = 0;
        let index;
        while ((index = lowerText.indexOf(filter, start)) !== -1) {
          fragment.appendChild(document.createTextNode(text.slice(start, index)));
          const mark = document.createElement("mark");
          // Stronger highlight for filename column
          if (cell.className.includes("filename")) {
            mark.className = "text-bg-info"; // Bootstrap warning color
          }
          mark.textContent = text.slice(index, index + filter.length);
          fragment.appendChild(mark);
          start = index + filter.length;
        }
        fragment.appendChild(document.createTextNode(text.slice(start)));
        cell.replaceChildren(fragment);
      });
    });
  }

  if (!databaseModalDiv.__dbUIInitialized) {
    databaseModalDiv.addEventListener("change", event => {
      if (event.target.classList.contains("rm")) {
        event.stopPropagation();
        updateSubmitButton();
        updateButtonText();
      }
    });

    selectAllButton.addEventListener("click", () => {
      const checkboxes = getVisibleCheckboxes();
      const allSelected = checkboxes.every(cb => cb.checked);
      checkboxes.forEach(cb => {
        cb.checked = !allSelected;
      });
      updateButtonText();
      updateSubmitButton();
    });

    search.addEventListener("input", e => {
      e.stopPropagation();
      applyFilter();
      if (!databaseModalDiv.querySelector("tbody td.filename mark")){
        replace.value = '';
        replace.disabled =  true;
        updateSubmitButton();
      } else { replace.disabled = false }
      updateButtonText();
    });

    replace.addEventListener("input", e => {
      e.stopPropagation();
      updateSubmitButton();
    });

    submitButton.addEventListener("click", () => {
      const selectedFiles = [...databaseModalDiv.querySelectorAll(".rm:checked")];
      if (selectedFiles.length > 0) {
        const fileIDs = selectedFiles.map(cb => parseInt(cb.dataset.fileId, 10));
        submitButton.disabled = true;
        if (replace.value.trim()) {
          const oldValue = search.value.trim();
          if (!oldValue) return;
          const newValue = replace.value.trim();
          worker.postMessage({ action: "update-files", fileIDs, oldValue, newValue });
        } else {
          worker.postMessage({ action: "delete-files", fileIDs });
        }
        databaseModalDiv.__dbModal.hide();
      }
    });

    databaseModalDiv.__dbModal = new bootstrap.Modal(databaseModalDiv);
    const onModalDismiss = () => {
      STATE.fileValidationController?.abort();
    };
    databaseModalDiv.addEventListener("hide.bs.modal", onModalDismiss);
    databaseModalDiv.__dbUIInitialized = true;
  }

  // Clear previous contents
  contentDiv.replaceChildren();
  const table = document.createElement("table");
  table.className = "table table-hover";
  const thead = document.createElement("thead");
  thead.className = "sticky-top text-bg-dark text-center";
  const headerRow = document.createElement("tr");
  let count = 0;
  ["Filename", "In Audio Library", "File Start", "Location", "Link Status", "Selected"]
    .map(text => i18[text])
    .forEach(text => {
      count++;
      const th = document.createElement("th");
      th.textContent = text;
      if (count === 5) th.id = 'link-check';
      headerRow.appendChild(th);
    });
  thead.appendChild(headerRow);
  table.appendChild(thead);
  table.appendChild(generateFileRows(fileList, i18));
  contentDiv.appendChild(table);
  // Make row click select the record and shift click select multiple rows
  let mouseDownX;
  let mouseDownY;
  let lastClickedRow = null;

  table.querySelector("tbody").addEventListener("mousedown", event => {
    mouseDownX = event.clientX;
    mouseDownY = event.clientY;
    // Prevent browser text selection flash during shift-click selection
    if (event.shiftKey) {
      event.preventDefault();
    }
  });

  table.querySelector("tbody").addEventListener("click", event => {
    const row = event.target.closest(".file-row");
    if (!row) return;
    const moved = Math.abs(event.clientX - mouseDownX) > 5 ||
                Math.abs(event.clientY - mouseDownY) > 5;

    // Ignore clicks that were actually a drag selection
    if (moved) return;
    // Ignore direct checkbox clicks
    if (event.target.classList.contains("rm")) {
      lastClickedRow = row;
      return;
    }
    const rows = [...table.querySelectorAll("tbody .file-row")].filter(row => !row.hidden);
    const checkbox = row.querySelector(".rm");

    const start = event.shiftKey && lastClickedRow ? rows.indexOf(lastClickedRow) : -1;
    if (start !== -1) {
      const end = rows.indexOf(row);
      const from = Math.min(start, end);
      const to = Math.max(start, end);
      const selectState = !checkbox.checked;
      rows.slice(from, to + 1).forEach(r => {
        r.querySelector(".rm").checked = selectState;
      });
    } else {
      checkbox.checked = !checkbox.checked;
    }

    lastClickedRow = row;
    updateSubmitButton();
  });

  search.value = ""; replace.value = ""; replace.disabled = true;
  applyFilter();
  updateButtonText();
  updateSubmitButton();
  // Check files status in the background
  if (fileList.length > 1000) {
    // Trigger check manually
    const linkHeader = document.getElementById('link-check');
    const linkText = linkHeader.textContent;
    const button = document.createElement('button');
    button.id = 'manual-file-check';
    button.value = fileList.length;
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.textContent = 'rule';
    button.append(icon, document.createTextNode(linkText));
    button.className = 'btn btn-outline-secondary text-white fw-bold p-0';
    linkHeader.replaceChildren(button)
    const action = () => {
      linkHeader.replaceChildren(linkText);
      linkHeader.removeEventListener('click', action)
      STATE.fileValidationController = new AbortController();
      const status = databaseModalDiv.querySelector('#validation-status');
      validateFileExistence(fileList, table, (checked, total, missing) => {
        if (checked % ((DIAGNOSTICS["Cores"] || 20)*10 ) !== 0) return
        status.textContent = `Checking files... ${checked} / ${total} (${missing} missing)`;
      }, STATE.fileValidationController.signal).then(result => {
        status.textContent = '';
        STATE.fileValidationController = null;
      });
    }
    linkHeader.addEventListener('click', action)
  } else {
    validateFileExistence(fileList, table);
  }
  databaseModalDiv.__dbModal.show();
}

const checkFileExists = (path) =>  fs.promises.access(path).then(() => true).catch(() => false);


async function validateFileExistence(files, table, progressCallback = null, signal = null) {
  const t0 = Date.now();
  const i18 = i18n.get(i18n.Database);
  const batchSize = DIAGNOSTICS["Cores"] || 20;
  let checked = 0;
  let missing = 0;
  for (let i = 0; i < files.length; i += batchSize) {
    if (signal?.aborted) break;
    const batch = files.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async file => {
        if (signal?.aborted) return;
        const exists = await checkFileExists(file.name);
        if (signal?.aborted) return;
        const checkbox = table.querySelector(
          `input.rm[data-file-id="${file.id}"]`
        );
        const row = checkbox?.closest("tr");
        if (row) {
          const linkCell = row.querySelector('td.status');
          if (exists) linkCell.textContent = i18['OK'];
          else {
            if (file.archived){
              if (await checkFileExists(p.join(config.library.location,file.archiveName))){
                row.classList.add("text-bg-warning")
                linkCell.textContent = i18['OK'];
              } else {
                row.classList.add("text-bg-danger");
                linkCell.textContent = i18['Missing'];
                missing++;
              }
            } else { 
              row.classList.add("text-bg-danger") 
              linkCell.textContent = i18['Missing'];
              missing++;
            }
          }
        }
        checked++;
      })
    );
    if (signal?.aborted) break;
    if (progressCallback) {
      progressCallback(checked, files.length, missing);
    }
  }
  console.info('File exists check', `Checking ${files.length} files' existence took ${((Date.now() - t0)/1000).toFixed(0)} seconds`)
}

  


/**
 * Opens the location editor for the current file or saved locations.
 * Reloads the saved-location list and starts refreshing the Explore location filter.
 *
 * @param {boolean} [manage=false] - If true, manage saved locations; if false, assign
 * a saved location to the current file, with an option to apply it to all open files.
 * @returns {Promise<void>} Resolves after modal setup, without waiting for user input
 * or the Explore refresh.
 * @throws {Error} Rejects if the saved-location request fails or receives no response
 * within 15 seconds.
 */
async function setCustomLocation(manage = false) {
  // Refresh location list
  LOCATIONS = null;
  generateLocationList("explore-locations");
  const savedLocationSelect = await generateLocationList("savedLocations", !manage);
  const latEl = document.getElementById("customLat");
  const lonEl = document.getElementById("customLon");
  const customPlaceEl = document.getElementById("customPlace");
  const locationAdd = document.getElementById("set-location");
  const locationDelete = document.getElementById("delete-location");
  const editSection = document.getElementById("edit-section");
  editSection.classList.toggle("d-none", !manage);
  locationDelete.classList.toggle('d-none', !manage);
  customPlaceEl.toggleAttribute('readonly', !manage);
  const batchWrapper = document.getElementById("location-batch-wrapper");
  batchWrapper.classList.toggle("d-none", !(STATE.openFiles.length > 1 && !manage));
  const locationRadius = document.getElementById("location-radius");

  // Use the current file location for lat, lon, place or use defaults
  showLocation(manage);
  const onSavedLocationChange = () => showLocation(true);
  savedLocationSelect.addEventListener("change", onSavedLocationChange);
  // Translate modal content
  const i18 = i18n.get(i18n.Location);
  // savedLocationSelect.querySelector("option").textContent = i18['add'];
  locationDelete.textContent = i18['delete'];
  locationModalDiv.querySelector("h5").textContent = i18['update'];
  const legends = locationModalDiv.querySelectorAll("legend");
  const items = ['pick','edit', 'radius'];
  for (let i = 0; i < legends.length; i++) {
    legends[i].textContent = i18[items[i]]; // process each node
  }
  locationModalDiv.querySelector('label[for="batchLocations"]').textContent =
    i18['all'];
  document.getElementById("customLatLabel").textContent = i18['lat'];
  document.getElementById("customLonLabel").textContent = i18['lon'];
  const locationModal = new bootstrap.Modal(locationModalDiv);
  locationModal.show();

  // Submit action
  const locationForm = document.getElementById("locationForm");

  const addLocation = (e) => {
    const remove = e.target.id === 'delete-location';
    const parsed = parseInt(savedLocationSelect.value);
    const locationID = Number.isFinite(parsed) ? parsed : undefined;
    const batch = document.getElementById("batchLocations").checked;
    const files = batch ? STATE.openFiles : !manage && STATE.currentFile ? [STATE.currentFile] : [];
    const place = customPlaceEl.value;
    const radius = locationRadius.valueAsNumber;
    const lat = latEl.valueAsNumber;
    const lon = lonEl.valueAsNumber;
    if (!checkCoords(lat, lon)) return;
    worker.postMessage({
      action: "set-location",
      lat,lon,place,radius,files, id: locationID, remove
    });
    if (locationID === 0){
      // Default location updated - update config and UI
      config.latitude = lat;
      config.longitude = lon;
      config.location = place;
      config.radius = radius;
      updatePrefs('config.json', config)
      DOM.defaultLat.value = lat;
      DOM.defaultLon.value = lon;
      renderLocation(DOM.place, place);
    }
    generateLocationList("explore-locations");
    e.target.blur();
    locationModal.hide();
  };
  const toggleSetButton = () => {
    locationAdd.classList.toggle("disabled", isNaN(savedLocationSelect.value) || !customPlaceEl.value.trim());
  };
  toggleSetButton();
  locationAdd.addEventListener("click", addLocation);
  locationDelete.addEventListener("click", addLocation);
  customPlaceEl.addEventListener("input", toggleSetButton);
  const onModalDismiss = () => {
    locationForm.reset();
    locationDelete.classList.add('d-none');
    locationAdd.removeEventListener("click", addLocation);
    locationDelete.removeEventListener("click", addLocation);
    customPlaceEl.removeEventListener("input", toggleSetButton);
    savedLocationSelect.removeEventListener("change", onSavedLocationChange);
    locationModalDiv.removeEventListener("hide.bs.modal", onModalDismiss);
  };
  locationModalDiv.addEventListener("hide.bs.modal", onModalDismiss);
}

/**
 * We post the list to the worker as it has node and that allows it easier access to the
 * required filesystem routines, returns valid audio file list
 * @param filePaths
 */
const filterValidFiles = ({ filePaths }) => {
  worker.postMessage({ action: "get-valid-files-list", files: filePaths });
};

async function sortFilesByTime(fileNames) {
  const fileData = await Promise.all(
    fileNames.map(async (fileName) => {
      const stats = await fs.promises.stat(fileName);
      return { name: fileName, time: stats.mtimeMs, start: stats.birthtimeMs };
    })
  );

  return fileData
    .sort((a, b) => a.time - b.time) // Sort by modification time
    .map((file) => file.name); // Return sorted file names
}
/**
 * Open one or more audio files and prepare the application state and UI for analysis.
 *
 * Loads the specified files (sorting by creation time when multiple are provided), resets pagination, diagnostics, and result state, adjusts relevant menu items and spectrogram visibility, sets the UI mode to analysis, and begins loading the first file.
 *
 * @param {Object} args
 * @param {string[]} args.filePaths - Paths of audio files to open.
 * @param {boolean} [args.checkSaved=true] - If false, mark analysis as complete for the opened files.
 * @param {boolean} [args.preserveResults] - If true, preserve previous analysis results when loading the file.
 */
async function onOpenFiles({ filePaths = [], checkSaved = true, preserveResults } = {}) {
  if (!filePaths.length) return;
  if (STATE?.mode !== 'analyse') showAnalyse()

  // Store the sanitised file list and Load First audio file
  pagination.reset();
  resetResults();
  resetDiagnostics();
  utils.disableMenuItem([
    "analyseSelection",
    "analyse",
    "analyseAll",
    "reanalyse",
    "reanalyseAll",
    "save2db",
  ]);

  // Store the file list and Load First audio file
  STATE.openFiles = filePaths;

  // Reset the buffer playhead and zoom:
  STATE.windowOffsetSecs = 0;
  STATE.windowLength = config.selectedModel.includes('batpack') ? 5 : 20;
  // Reset the mode

  STATE.mode = 'analyse';

  // Reset analysis status - when importing, we want to set analysis done = true
  STATE.analysisDone = !checkSaved;

  // Sort file by time created (the oldest first):
  if (STATE.openFiles.length > 1) {
    if (modelReady) utils.enableMenuItem(["analyseAll", "reanalyseAll"]);
    STATE.openFiles = await sortFilesByTime(STATE.openFiles);
  }
  utils.showElement(["spectrogramWrapper"], false);
  loadAudioFileSync({ filePath: STATE.openFiles[0], preserveResults });
  // Clear unsaved records warning
  window.electron.unsavedRecords(false);
  document.getElementById("unsaved-icon").classList.add("d-none");
}

/**
 * Resets diagnostic metrics and clears the history log.
 *
 * Deletes diagnostic entries for "Audio Duration", "Analysis Rate", and "Analysis Duration" from the DIAGNOSTICS object,
 * and resets the HISTORY array to an empty state.
 */
function resetDiagnostics() {
  delete DIAGNOSTICS["Audio Duration"];
  delete DIAGNOSTICS["Analysis Rate"];
  delete DIAGNOSTICS["Analysis Duration"];
  //reset delete history too
  HISTORY = [];
}

/**
 * Resets the analysis state for a new operation.
 *
 * This function clears any active selections, resets the file number display,
 * clears diagnostic information, and empties the Audacity labels. It also ensures
 * that the progress indicator is visible.
 */
function analyseReset() {
  clearActive();
  resetDiagnostics();
}

/**
 * Updates the UI to display the spectrogram and results table based on the current file and prediction state.
 *
 * Shows the spectrogram when a file is loaded, and displays the results table if predictions are available. Hides all UI elements if no file is loaded and there are no open files.
 */
function refreshResultsView() {
  if (STATE.fileLoaded) {
    utils.hideAll();
    utils.showElement(["spectrogramWrapper"], false);
    if (predictions.size) {
      utils.showElement(["resultTableContainer", "resultsHead"], false);
    }
  } else if (!STATE.openFiles.length) {
    utils.hideAll();
  }
}

// fromDB is requested when circle clicked
const getSelectionResults = (fromDB) => {
  if (!STATE.currentFile) return;
  if (fromDB instanceof PointerEvent) fromDB = false;
  let start = STATE.activeRegion.start + STATE.windowOffsetSecs;
  // Remove small amount of region to avoid pulling in results from 'end'
  let end = STATE.activeRegion.end + STATE.windowOffsetSecs; // - 0.001;
  STATE.selection = {};
  STATE["selection"]["start"] = Number(start.toFixed(3));
  STATE["selection"]["end"] = Number(end.toFixed(3));

  postAnalyseMessage({
    filesInScope: [STATE.currentFile],
    start: STATE["selection"]["start"],
    end: STATE["selection"]["end"],
    offset: 0,
    fromDB,
  });
};


const showQueryModal = () => {
  // i18n
  const modalEl = document.getElementById("query-modal");
  const {find, enterLabel, similarity, max } = i18n.get(i18n.Context);
  const titleEl = document.getElementById('queryModalLabel'); 
  titleEl.textContent = find;
  const {cname, sname} = i18n.get(i18n.SpeciesList);
  const cnameEl = document.getElementById('cnameInput');
  modalEl.querySelector('label[for="cnameInput"]').textContent = cname;
  modalEl.querySelector('label[for="snameInput"]').textContent = sname;
  modalEl.querySelector('legend').textContent = enterLabel;
  const limitEl = document.getElementById('query-limit');
  limitEl.textContent = max;
  const thresholdEl = document.getElementById('query-threshold');
  document.getElementById('similarity-threshold').value = config.detect.confidence;
  thresholdEl.textContent = similarity;
  const submitEl = document.getElementById('query')
  submitEl.textContent = find;

  const queryModel = new bootstrap.Modal(modalEl);
  modalEl.addEventListener('shown.bs.modal', e => {
    cnameEl.focus();
  }, {once: true});
  queryModel.show();
}

/**
 * Reserves and initiates an analysis request, preventing concurrent requests while the model becomes ready.
 *
 * Waits for model readiness, rechecks request ownership before posting, then disables relevant controls and resets the results view for whole-file analysis. If another analysis is active or pending, shows a warning and does nothing.
 *
 * @param {Object} args - Analysis request parameters.
 * @param {number} args.start - Start position (seconds) for the analysis window.
 * @param {number} [args.end] - Optional end position (seconds) for a selection-based analysis.
 * @param {string[]|undefined} [args.filesInScope] - Optional list of file paths to restrict the analysis scope.
 * @param {boolean} [args.reanalyse=false] - If true, instructs the worker to reanalyse already-processed data.
 * @param {boolean} [args.fromDB=false] - If true, indicates the request originates from database navigation (affects UI state handling).
 */
function postAnalyseMessage(args) {
  if (PREDICTING || pendingAnalysisRequest) {
    generateToast({ type: "warning", message: "analysisUnderway" });
    return;
  }

  const request = { cancelled: false };
  pendingAnalysisRequest = request;
  return utils.waitFor(() => request.cancelled || modelReady, 500).then(() => {
    if (pendingAnalysisRequest !== request || request.cancelled) return;
    if (!modelReady) {
      pendingAnalysisRequest = null;
      request.cancelled = true;
      generateToast({
        type: "warning",
        message: "modelNotReady",
      });
      return;
    }

    t0_analysis = Date.now();
    utils.disableMenuItem(["analyseSelection", "explore", "charts", "save2db"]);
    const selection = !!args.end;
    const filesInScope = args.filesInScope;
    if (!args.fromDB) {
      PREDICTING = true;
      powerSave(true);
      disableSettingsDuringAnalysis(true);
    }
    if (!selection) {
      STATE.summary = [];
      analyseReset();
      refreshResultsView();
      resetResults();
      DOM.resultHeader.classList.replace(
        "text-bg-dark",
        "text-bg-secondary"
      );
    }

    if (pendingAnalysisRequest !== request || !modelReady) {
      if (pendingAnalysisRequest === request) {
        pendingAnalysisRequest = null;
        request.cancelled = true;
        if (!args.fromDB) {
          PREDICTING = false;
          powerSave(false);
          disableSettingsDuringAnalysis(false);
        }
      }
      return;
    }

    worker.postMessage({
      action: "analyse",
      start: args.start,
      end: args.end,
      filesInScope,
      reanalyse: args.reanalyse,
      circleClicked: args.fromDB,
    });
    pendingAnalysisRequest = null;
  }).catch(error => {
    if (pendingAnalysisRequest !== request) return;
    pendingAnalysisRequest = null;
    request.cancelled = true;
    if (!args.fromDB) {
      PREDICTING = false;
      powerSave(false);
      disableSettingsDuringAnalysis(false);
    }
    console.error("Analysis request failed:", error);
    generateToast({ type: "error", message: `Analysis request failed: ${error.message}` });
  });
}

function cancelPendingAnalysisRequest() {
  if (pendingAnalysisRequest) pendingAnalysisRequest.cancelled = true;
  pendingAnalysisRequest = null;
}

let openStreetMapTimer,
  currentRequest = null;
async function fetchLocationAddress(lat, lon, pushLocations) {
  if (!checkCoords(lat, lon)) return;
  currentRequest && clearTimeout(openStreetMapTimer); // Cancel pending request

  return new Promise((resolve, reject) => {
    currentRequest = { lat, lon }; // Store the current request details
    const storedLocation = LOCATIONS?.find(obj => {
      // Convert place string to numbers if it exists
      const [placeLatStr, placeLonStr] = (obj.place || "").split(" ");
      const placeLat = parseFloat(placeLatStr);
      const placeLon = parseFloat(placeLonStr);
      // Check if lat/lon match
      if (obj.lat === lat && obj.lon === lon) {
        // If place exactly matches "lat lon" string, treat as falsey
        if (placeLat === lat && placeLon === lon) return false;
        // Otherwise, lat/lon match but place is something else → truthy
        return true;
      }
      // Lat/lon do not match → skip
      return false;
    });

    if (storedLocation) {
      return resolve(storedLocation.place);
    }
    openStreetMapTimer = setTimeout(async () => {
      try {
        if (!LOCATIONS) {
            LOCATIONS = await utils.requestFromWorker(worker, "get-locations", {
              file: STATE.currentFile
            });
        }
        const response = await fetch(
          `https://subscriber.mattkirkland.co.uk/nominatim/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=14`,
          {  headers: {'X-App-Version': config.VERSION, 'X-User-ID': config.UUID}} 
        );

        if (!response.ok) {
          if (response.status === 429){
            generateToast({message: "Too many map clicks, please wait", type: 'warning'})
          }
          return reject(
            new Error(
              `Network error: code ${response.status} fetching location from OpenStreetMap.`
            )
          );
        }
        const data = await response.json();

        let address;
        if (data.error) {
          address = "No location found for this map point";
        } else {
          // Just take the first two elements of the address
          address = data.display_name.split(",").slice(0, 2).join(",").trim();
          pushLocations &&
            LOCATIONS.push({
              id: LOCATIONS.length + 1,
              lat: lat,
              lon: lon,
              place: address,
            });
        }

        resolve(address);
      } catch (error) {
        console.warn(
          `A location for this point (lat: ${lat}, lon: ${lon}) could not be retrieved from OpenStreetMap:`,
          error
        );
        generateToast({ type: "warning", message: "placeNotFound" });
        resolve(`${parseFloat(lat).toFixed(4)}, ${parseFloat(lon).toFixed(4)}`);
      } finally {
        currentRequest = null; // Clear the current request
      }
    }, 1000); // 1 second delay
  });
}

/**
 * Exports audio clips in batch for the currently filtered species.
 *
 * If no species filter is active, displays a warning notification.
 */

async function batchExportAudio() {
  const species = isSpeciesViewFiltered(true);
  species
    ? exportData("audio", species, 1000)
    : generateToast({ type: "warning", message: "mustFilterSpecies" });
}

/**
 * Opens a file dialog to import analysis results data and sends the selected file to the worker for processing.
 *
 * @param {string} format - The format of the data to import (e.g., "CSV").
 */
async function importData(format){
  const defaultPath = localStorage.getItem("lastSaveFolder") || "";
  const files = await window.electron.openDialog("showOpenDialog", {
    type: "CSV",
    defaultPath,
  });
  if (files.canceled) return;
  // remove the d-none class so wavesurfer can render
  utils.showElement(["spectrogramWrapper"], false);
  const file = files.filePaths[0]
  const lastSaveFolder = p.dirname(file);
  localStorage.setItem("lastSaveFolder", lastSaveFolder);
  STATE.summary = [];
  DOM.loadingScreen.classList.remove("d-none");
  worker.postMessage({
    action: "import-results",
    file,
    format
  })
}

/**
 * Exports detection results or summaries in the specified format.
 *
 * Depending on the chosen format, prompts the user to select a directory or file location, then sends an export request to the worker with the relevant parameters and headers. Updates the last used save folder in local storage.
 *
 * @param {string} format - The export format (e.g., "Audacity", "audio", "summary", "Raven").
 * @param {string|string[]} [species] - Species or list of species to include in the export. Defaults to the current species filter.
 * @param {number} [limit=Infinity] - Maximum number of results to export.
 * @param {number} [duration] - Optional duration filter for exported results.
 */
async function exportData(
  format,
  species = isSpeciesViewFiltered(true),
  limit = Infinity,
  duration
) {
  const defaultPath = localStorage.getItem("lastSaveFolder") || "";
  let location, lastSaveFolder, headers;
  if (["Audacity", "audio"].includes(format)) {
    // Audacity exports one label file per file in results
    const response = await window.electron.selectDirectory(defaultPath);
    if (response.canceled) return;
    location = response.filePaths[0];
    lastSaveFolder = location;
  } else {
    let filename;
    if (format === 'summary'){
      filename = 'detection-summary.csv';
      const {cname, sname} = i18n.get(i18n.SpeciesList)
      const {calls, detections, max} = i18n.get(i18n.Headings)
      headers = {cname, sname, count:detections, calls, max};

    } else {
      filename = species || "All";
      filename += format == "Raven" ? `_selections.txt` : "_detections.csv";
    }
    const filePath = p.join(defaultPath, filename);
    location = await window.electron.exportData({ defaultPath: filePath });
    if (!location) return;
    lastSaveFolder = p.dirname(location);
  }
  worker.postMessage({
    action: "export-results",
    path: location,
    format,
    headers,
    duration,
    species,
    files: isExplore() ? [] : STATE.openFiles,
    explore: isExplore(),
    limit,
    range: isExplore() ? STATE.explore.range : undefined,
  });
  localStorage.setItem("lastSaveFolder", lastSaveFolder);
}

const handleLocationFilterChange = (e) => {
  const value = e.target.value;
  const parsed = value === "" ? undefined : parseInt(value, 10);
  const locationID = Number.isFinite(parsed) ? parsed : undefined;
  const location = LOCATIONS.find(loc => loc.id === locationID);

  worker.postMessage({ action: "update-state", location });
  // Update the seen species list
  worker.postMessage({ action: "get-detected-species-list" });
  worker.postMessage({
    action: "update-state",
    globalOffset: 0,
    filteredOffset: {},
  });
  if (STATE.mode === "explore"){
    pagination?.clear(); 
    const species = isSpeciesViewFiltered(true);
    resetResults();
    filterResults({ species });
  } 
};

function saveAnalyseState() {
  if (["analyse", "archive"].includes(STATE.mode)) {
    let active = null;
    if (activeRow && activeRow.rowIndex > 0) {
      active = activeRow?.rowIndex - 1
    }
    // Store a reference to the current file
    STATE.currentAnalysis = {
      currentFile: STATE.currentFile,
      openFiles: STATE.openFiles,
      mode: STATE.mode,
      species: isSpeciesViewFiltered(true),
      offset: STATE.offset,
      active: active,
      analysisDone: STATE.analysisDone,
      resultsSortOrder: STATE.resultsSortOrder,
      resultsMetaSortOrder: STATE.resultsMetaSortOrder,
      summarySortOrder: STATE.summarySortOrder
    };
  }
}

const clearLocationFilter = () =>   // Clear any species/location filters from explore/charts
  worker.postMessage({
    action: "update-state",
    location: undefined,
  });

/**
 * Activates chart visualization mode in the UI.
 *
 * This asynchronous function transitions the application into chart mode by saving the current
 * analysis state, updating menu items to reflect the mode change, and instructing the worker to
 * adjust its mode and fetch detected species. It sets up a location filter with an associated event
 * handler, destroys any existing spectrogram to prevent conflicts, and updates the display to show
 * the records container for chart visualization.
 *
 * @async
 */
async function showCharts() {
  saveAnalyseState();
  clearLocationFilter();
  const state = STATE.currentAnalysis;
  if (state.currentFile) utils.enableMenuItem(["active-analysis"]);
  utils.enableMenuItem(["explore"]);
  utils.disableMenuItem([
    "analyse",
    "analyseSelection",
    "analyseAll",
    "reanalyse",
    "reanalyseAll",
    "charts",
  ]);
  // Tell the worker we are in Chart mode
  worker.postMessage({ action: "change-mode", mode: "chart" });
  // Disable analyse file links
  worker.postMessage({
    action: "get-detected-species-list",
    range: STATE.chart.range,
  });
  const locationFilter = await generateLocationList("chart-locations");
  locationFilter.addEventListener("change", handleLocationFilterChange);
  utils.hideAll();
 
  utils.showElement(["recordsContainer"]);
  callForChart();
}


/**
 * Switches the UI to Explore mode, updating state, menus, and worker communication.
 *
 * Enables relevant menu items, sets analysis state flags, requests detected species and location filters from the worker, and reinitializes the spectrogram. Resets analysis results and adjusts the UI layout for Explore mode.
 */
async function showExplore() {
  // Change STATE.fileLoaded this one time, so a file will load!
  STATE.fileLoaded = true;
  STATE.summary = [];
  saveAnalyseState();
  STATE.openFiles = [];
  const state = STATE.currentAnalysis;
  utils.enableMenuItem([
    "saveCSV",
    "save-eBird",
    "save-summary",
    "save-Raven",
    "charts",
  ]);
  if (state.currentFile) utils.enableMenuItem(["active-analysis"]);

  utils.disableMenuItem(["explore", "save2db"]);
  // Tell the worker we are in Explore mode
  worker.postMessage({ action: "change-mode", mode: "explore" });
  worker.postMessage({
    action: "get-detected-species-list",
    range: STATE.explore.range,
  });
  const locationFilter = await generateLocationList("explore-locations");
  locationFilter.addEventListener("change", handleLocationFilterChange);
  utils.hideAll();
  utils.showElement(["exploreWrapper", "spectrogramWrapper"], false);

    // Analysis is done
  STATE.analysisDone = true;
  filterResults({
    species: undefined,
    range: STATE.explore.range,
  });
  resetResults();
}

/**
 * Prepare the application and worker for performing analysis on the current file.
 *
 * Restores the saved analysis state, switches the UI and worker into analysis mode, ensures the spectrogram
 * is initialized for analysis, updates the worker with the open-files and sort state, and either filters
 * existing results or loads the current file for analysis. Finally, clears and resets the visible results.
 *
 * @async
 */
async function showAnalyse() {
  utils.disableMenuItem(["active-analysis"]);
  //Restore STATE
  if (STATE.currentAnalysis) {
    const { currentAnalysis, ...analysisState } = STATE.currentAnalysis;
    Object.assign(STATE, analysisState);
  }
  resetRegions(true);

  worker.postMessage({ action: "change-mode", mode: STATE.mode});
  worker.postMessage({
    action: "update-state",
    resultsSortOrder: STATE.resultsSortOrder,
    resultsMetaSortOrder: STATE.resultsMetaSortOrder,
    summarySortOrder: STATE.summarySortOrder,
  });
  clearLocationFilter();

  utils.hideAll();
  if (STATE.currentFile) {
    utils.showElement(["spectrogramWrapper"], false);

    if (STATE.analysisDone) {
      pagination?.reset();
      filterResults({
        species: STATE.species,
        offset: STATE.offset,
        active: STATE.active,
        summaryActive:
          Number.isInteger(STATE.active) && STATE.active >= 0
            ? STATE.active + 1
            : undefined,
        updateSummary: true,
      });
    } else {
      loadAudioFileSync({ filePath: STATE.currentFile });
    }
  }
  delete STATE.currentAnalysis;
  resetResults();
}

// const datasetLink = document.getElementById('dataset');
// datasetLink.addEventListener('click', async () => {
//     worker.postMessage({ action: 'create-dataset', species: isSpeciesViewFiltered(true) });
// });

// We add the handler to the whole table as the body gets replaced and the handlers on it would be wiped
const results = document.getElementById("results");
results.addEventListener("click", debounceClick(resultClick));
const selectionTable = document.getElementById("selectionResultTableBody");
selectionTable.addEventListener("click", debounceClick(resultClick));

/**
 * Activates a clicked result row and loads its audio region for the main results table.
 *
 * For a "circle" click, waits for the row's file to load or for the retry limit
 * to be reached, then requests selection results.
 *
 * @param {Event} e - The click event on a result row.
 * @returns {Promise<void>}
 */
async function resultClick(e) {
  let row = e.target.closest("tr");
  if (!row || row.classList.length === 0 || row.closest("#resultsHead")) {
    // 1. clicked and dragged, 2 no detections in file row 3. clicked a header
    return;
  }
  const file = activateResultRow(row, this.closest("#results"));
  if (e.target.classList.contains("circle")) {
    await utils.waitFor(() => STATE.fileLoaded && STATE.currentFile === file);
    if (STATE.currentFile !== file) return;
    getSelectionResults(true);
  }
}

/**
 * Highlights and scrolls to a result row, optionally loading its audio region.
 *
 * @param {HTMLElement} row - Result row containing the file and region metadata.
 * @param {boolean} loadRegion - Whether to load the row's audio region.
 * @returns {string} The row's file path.
 */
function activateResultRow(row, loadRegion) {
  const {file, start, end, cname:label} = unpackNameAttr(row);
  if (activeRow) activeRow.classList.remove("table-active");
  row.classList.add("table-active");
  activeRow = row;
  activeRow.scrollIntoView({ behavior: "instant", block: "nearest",  inline: "nearest" });
  if (loadRegion) loadResultRegion({ file, start, end, label });
  return file;
}

/**
 * Activates the result table row matching the given start time for the current file.
 *
 * Deactivates any previously active row, highlights the matching row, and scrolls it into view.
 *
 * @param {number} start - The start time identifying the row to activate.
 */
function setActiveRow(start) {
  const rows = DOM.resultTable.querySelectorAll("tr");
  for (const r of rows) {
    const {file, start:rowStart} = unpackNameAttr(r);

    if (file === STATE.currentFile && Number(rowStart) === start) {
      // Clear the active row if there's one
      if (activeRow && activeRow !== r) {
        activeRow.classList.remove("table-active");
      }
      // Add the 'table-active' class to the target row
      r.classList.add("table-active");
      activeRow = r; // Update the active row reference

      activeRow.scrollIntoView({ behavior: "instant", block: "center" });
      break; // Exit loop once the target row is found
    }
  }
}

const loadResultRegion = ({
  file = "",
  start = 0,
  end = 3,
  label = "",
} = {}) => {
  start = parseFloat(start);
  end = parseFloat(end);
  // ensure region doesn't spread across the whole window
  STATE.windowLength = Math.max(STATE.windowLength, (end-start) * 1.5);
  let windowOffsetSecs = STATE.windowOffsetSecs;
  const middle = (end-start)/2
  windowOffsetSecs = Math.max(0, start - STATE.windowLength / 2 + middle);
  STATE.activeRegion = {
    start: Math.max(start - windowOffsetSecs, 0),
    end: end - windowOffsetSecs,
    label,
  };
  const position = spec.wavesurfer
    ? utils.clamp(spec.wavesurfer.getCurrentTime() / STATE.windowLength, 0, 1)
    : 0;
  postBufferUpdate({
    file,
    begin: windowOffsetSecs,
    position,
    goToRegion: true,
  });
};


///////////////// Font functions ////////////////
// Function to set the font size scale
async function setFontSizeScale(doNotScroll) {
  document.documentElement.style.setProperty(
    "--font-size-scale",
    config.fontScale
  );
  const decreaseBtn = document.getElementById("decreaseFont");
  const increaseBtn = document.getElementById("increaseFont");

  decreaseBtn.classList.toggle("disabled", config.fontScale === 0.7);
  increaseBtn.classList.toggle("disabled", config.fontScale === 1.1);
  doNotScroll ||
    decreaseBtn.scrollIntoView({ block: "center", behavior: "auto" });
  updatePrefs("config.json", config);
  if (STATE.currentFile) spec.adjustDims();
}


////////// Store preferences //////////

async function updatePrefs(file, data) {
  scheduler.postTask(
    () => {
      try {
        const jsonData = JSON.stringify(data); // Convert object to JSON string
        //const hexData = utf8ToHex(jsonData); // Encode to hex
        const hexData = jsonData;
        fs.writeFileSync(p.join(appPath, file), hexData);
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    },
    {
      priority: "background",
    }
  );
}

/////////////////////////  Window Handlers ////////////////////////////
// Set config defaults
const defaultConfig = {
  // training
  training: {
    datasetLocation: '',
    cacheLocation: '',
    customModel: {location:'', type:'replace'},
    settings: {
      useCache: false,
      lr: 0.001,
      hidden: 0,
      dropout: 0,
      epochs: 10,
      validation: 0.2,
      decay: false,
      mixup: false,
      labelSmoothing: 0,
      useWeights: false,
      useFocal: false,
      useNoise: false
    }
  },
  library: {
    location: undefined,
    format: "ogg",
    auto: false,
    trim: false,
    clips: false,
  },
  database: { location: undefined },
  fontScale: 1,
  seenTour: false,
  lastUpdateCheck: 0,
  installedAt: null,
  UUID: null,
  colormap: "roseus",
  specMaxHeight: 260,
  specLabels: true,
  specDetections: true,
  customColormap: {
    loud: "#ff7b00",
    mid: "#850035",
    quiet: "#000000",
    quietThreshold: 0.0,
    midThreshold: 0.5,
    windowFunc: "hann",
    scale: 'linear',
    alpha: 0.5,
    autoGain: false,
    preEmphasis: 0, // Pre-emphasis filter will be 0 (false) or 6 (true)
    rangeDB: 80, // Range in dB for the spectrogram
    splitChannels: true,
    noverlap: 0.8
  },
  timeOfDay: true,
  list: "birds",
  models: {
    birdnet: {displayName: 'BirdNET', backend: 'webgpu', list: 'birds', webgpu: {threads: 1, batchSize: 8}, tensorflow: {threads: null, batchSize: 8},  customListFile: ''},
    'birdnet+': {displayName: 'BirdNET+', backend: 'webgpu', list: 'birds', webgpu: {threads: 1, batchSize: 8}, tensorflow: {threads: null, batchSize: 8},  customListFile: '', windowSize: 3},
    chirpity: {displayName: 'Nocmig', backend: 'webgpu', list: 'birds', webgpu: {threads: 1, batchSize: 8}, tensorflow: {threads: null, batchSize: 8},  customListFile: ''},
    nocmig: {displayName: 'Nocmig V2 (Beta)', backend: 'webgpu', list: 'birds', webgpu: {threads: 1, batchSize: 8}, tensorflow: {threads: null, batchSize: 8},  customListFile: ''},
  },
  local: true,
  speciesThreshold: 0.1,
  useWeek: false,
  selectedModel: "birdnet",
  locale: "en",
  latitude: 52.87,
  longitude: 0.89,
  location: "Great Snoring, North Norfolk",
  radius: 30,
  detect: {
    nocmig: false,
    autoLoad: false,
    contextAware: false,
    merge: false,
    combine: false,
    mergeOverlaps: true,
    dropSingles: true,
    confidence: 45,
    iucn: true,
    iucnScope: "Global",
    thumbnails: true,
    topRankin: 1,
    overlap: 0,
    classes: ['Aves'],
  },
  filters: {
    active: false,
    highPassFrequency: 0,
    lowPassFrequency: 15000,
    lowShelfFrequency: 0,
    lowShelfAttenuation: 0,
    normalise: false,
    sendToModel: false,
  },
  warmup: true,
  hasNode: true,
  tensorflow: { threads: null, batchSize: 8 },
  webgpu: { threads: 1, batchSize: 8 },
  audio: {
    gain: 0,
    format: "mp3",
    bitrate: 192,
    quality: 5,
    downmix: false,
    padding: false,
    fade: false,
    notification: true,
    frequencyMin: 0,
    frequencyMax: 11950,
  },
  limit: 500,
  debug: false,
  VERSION: VERSION,
  fileStartMtime: false,
  keyAssignment: {},
};
let dirname, appPath, tempPath, systemLocale, isMac, birdnetPlusLabelsPath;

/**
 * Initialize application configuration, model workers, localization, and UI state after the window loads.
 *
 * @returns {Promise<void>} Resolves after startup wiring and initial UI rendering complete.
 */
window.onload = async () => {

  const [, , mac, paths] = await Promise.all([
    window.electron.requestWorkerChannel(),
    diagnosticsReady,
    window.electron.isMac(),
    getPaths(),
    appVersionLoaded
  ]);

  isMac = mac;
  [appPath, tempPath, systemLocale, dirname] = paths;
  defaultConfig.tensorflow.threads = DIAGNOSTICS["Physical Cores"] || 2;
  if (isMac) replaceCtrlWithCommand();
  DOM.contentWrapper.classList.add("loaded");

  // Set default locale
  systemLocale = systemLocale.replace("en-GB", "en_GB");
  systemLocale =
    systemLocale === "en_GB"
      ? systemLocale
      : systemLocale.slice(0, 2).toLowerCase();
  if (STATE.translations.includes(systemLocale)) {
    defaultConfig.locale = systemLocale;
  }
  // establish the message channel
  setUpWorkerMessaging();

  // Set footer year
  document.getElementById("year").textContent = new Date().getFullYear();
  document.getElementById("version").textContent = VERSION;
  const configPath = p.join(appPath, "config.json");
  const configFile = await fs.promises.readFile(configPath, "utf8").catch(err =>{
    console.log("Config not found, using defaults", err);
    config = defaultConfig
  });
  
  if (configFile) {
    config = JSON.parse(configFile);
    //fill in defaults - after updates add new items
    utils.syncConfig(config, defaultConfig);
    // Migrate from old locale format if necessary
    if (config.locale === "en_uk") config.locale = "en_GB";
  }
  const installDate = localStorage.getItem("installDate");
  const configAppId = config.UUID;
  const pendingUUIDKey = "pendingInstallUUID";
  const pendingUUID = localStorage.getItem(pendingUUIDKey);
  const {appId, installedAt} = await window.electron.getInstallInfo(installDate, {
    appId: configAppId,
    installedAt: config.installedAt,
  });
  let membershipUUID = appId;
  if (
    isValidUUID(configAppId) &&
    isValidUUID(pendingUUID) &&
    pendingUUID.toLowerCase() !== configAppId.toLowerCase() &&
    appId.toLowerCase() === configAppId.toLowerCase()
  ) {
    membershipUUID = pendingUUID;
  }
  const identityPending =
    isValidUUID(configAppId) &&
    membershipUUID.toLowerCase() !== configAppId.toLowerCase();
  if (identityPending) {
    localStorage.setItem(pendingUUIDKey, membershipUUID);
    config.UUID = configAppId;
  } else {
    localStorage.removeItem(pendingUUIDKey);
    config.UUID = appId;
  }
  if (!installDate || ! isNaN(Number(installDate))) {
    let effectiveDate = installedAt;
    if (installDate) {
      const localDate = Number(installDate);
      if (!isNaN(localDate) && localDate < new Date(installedAt).getTime())  {
        effectiveDate = new Date(localDate).toISOString();
      }
      console.warn('converting install date to', effectiveDate)
    } 
    localStorage.setItem("installDate", effectiveDate)
  }
  config.installedAt = installedAt;
  updatePrefs("config.json", config);
  if (isTestEnv) console.log(`UUID: ${config.UUID}, `)
  // Attach an error event listener to the window object
  window.onerror = function (message, file, lineno, colno, error) {
    trackEvent(
      {uuid: config.UUID, event: "Error", action: error.message, name: encodeURIComponent(error.stack), version: config.VERSION}
    );
    // Return false not to inhibit the default error handling
    return false;
  };


  const isMember = await membershipCheck(configAppId, membershipUUID, appId)
    .catch(err => {console.error(err); return false});
  STATE.isMember = isMember;

  
  const { library, database, detect, filters, audio, 
    limit, locale, speciesThreshold, list, useWeek, 
    local, debug, fileStartMtime, specDetections, specLabels, UUID } = config;
  
  let modelPath = config.models[config.selectedModel].modelPath;
  if (modelPath){
    const requiredFiles = [], missingFiles = [];
    if (!fs.existsSync(modelPath)) {
      missingFiles.push(modelPath);
    } else if (config.selectedModel === 'perch v2'){
      requiredFiles.push('perch_v2.onnx', 'labels.txt');
    } else {
      requiredFiles.push('model.json', 'weights.bin', 'labels.txt');
    }
    // Check for required files
    for (const file of requiredFiles) {
      if (!fs.existsSync(p.join(modelPath, file))) {
        missingFiles.push(p.join(modelPath, file));
      }
    }
    if (missingFiles.length > 0){
      modelPath = missingFiles.join(', ');
      generateToast({ type: "error", message: "modelPathNotFound", variables: {modelPath} });
      worker.postMessage({action: "update-state",
        modelPath: undefined,
        model: 'birdnet'
      });
      config.selectedModel = 'birdnet';
      modelPath = undefined;
    }
  }
  if (!isMember){
    /^birdnet.+$/.test(config.selectedModel) && (config.selectedModel = 'birdnet');
    config.customColormap.autoGain = false;
    config.customColormap.scale = 'linear';
    config.customColormap.preEmphasis = 0;
    config.customColormap.rangeDB = 80;
    config.customColormap.splitChannels = false;
    config.customColormap.noverlap = 0.5;
  }
  const selectedModel = config.selectedModel;
  if (isTestEnv && !isCoreMLBirdNETPlus(selectedModel)) {
    config.models[selectedModel].backend = "tensorflow";
  }
  enforceCoreMLSettings(selectedModel);

  // Set Local classes to include for BirdNET3
  detect.classes.forEach(cls => {
    const box = document.getElementById(cls);
    if (box) box.checked = true 
  });

  updateListOptions(selectedModel);
  
  
  worker.postMessage({
    action: "update-state",
    model: selectedModel,
    library,
    database,
    path: appPath,
    temp: tempPath,
    lat: config.latitude,
    lon: config.longitude,
    place: config.location,
    radius: config.radius,
    detect,
    filters,
    audio,
    limit,
    locale,
    speciesThreshold,
    list,
    useWeek,
    local,
    UUID,
    debug,
    fileStartMtime,
    specDetections,
    VERSION
  });
  t0_warmup = Date.now();
  const modelOptions = config.models[selectedModel];
  const backend = modelOptions.backend;
  config.models[selectedModel].tensorflow.threads ??= DIAGNOSTICS['Physical Cores'] || 2;
  const {batchSize, threads} = modelOptions[backend];
  config[backend] = {batchSize, threads};
  worker.postMessage({
    action: "_init_",
    model: selectedModel,
    batchSize,
    threads,
    backend,
    list,
    modelPath,
    windowSize: modelOptions.windowSize,
  });

  // set version
  config.VERSION = VERSION;
  DIAGNOSTICS["UUID"] = config.UUID;

  // Set UI option state
  // Fontsize
  config.fontScale === 1 || setFontSizeScale(true);

  // Map slider value to batch size
  DOM.batchSizeSlider.value = batchSize;
  DOM.batchSizeValue.textContent = batchSize;
  DOM.modelToUse.value = selectedModel;
  const backendEL = document.getElementById(backend);
  backendEL.checked = true;
  // Show time of day in results?
  setTimelinePreferences();
  // Show the list in use
  DOM.listToUse.value = modelOptions.list;
  DOM.localSwitch.checked = config.local;
  // Show Locale
  DOM.locale.value = config.locale;
  LIST_MAP = i18n.get(i18n.LIST_MAP);
  // Localise UI
  i18n.localiseUI(DOM.locale.value).then((result) => (STATE.i18n = result));
  initialiseDatePicker(STATE, worker, config, resetResults, filterResults, generateToast);
  STATE.picker.options.lang = DOM.locale.value.replace("_GB", "");

  // remember audio notification setting
  DOM.audioNotification.checked = config.audio.notification;
  // Zoom H1E filestart handling:
  document.getElementById("file-timestamp").checked = config.fileStartMtime;

  // timeline
  DOM.timelineSetting.value = config.timeOfDay ? "timeOfDay" : "timecode";
  // Spectrogram colour
  if (config.colormap === "igreys") config.colormap = "gray";
  DOM.colourmap.value = config.colormap;

  // Spectrogram labels
  DOM.specLabels.checked = specLabels;
  // Show all detections
  DOM.specDetections.checked = specDetections;
  // Spectrogram frequencies
  DOM.fromInput.value = audio.frequencyMin;
  DOM.fromSlider.value = audio.frequencyMin;
  DOM.toInput.value = audio.frequencyMax;
  DOM.toSlider.value = audio.frequencyMax;
  fillSlider(DOM.fromInput, DOM.toInput, "#C6C6C6", "#0d6efd", DOM.toSlider);
  checkFilteredFrequency();
  // Window function, colormap and scale
   document.getElementById("scale").value =
    config.customColormap.scale;
  document.getElementById("window-function").value =
    config.customColormap.windowFunc;
  config.customColormap.windowFunc === "gauss" &&
    document.getElementById("alpha").classList.remove("d-none");
  config.colormap === "custom" &&
    document.getElementById("colormap-fieldset").classList.remove("d-none");
  const {loud, mid, quiet, quietThreshold, midThreshold, alpha, 
    autoGain, preEmphasis, rangeDB, splitChannels, noverlap} = config.customColormap;
  document.getElementById("quiet-color-threshold").textContent = quietThreshold;
  document.getElementById("quiet-color-threshold-slider").value = quietThreshold;
  document.getElementById("mid-color-threshold").textContent = midThreshold;
  document.getElementById("mid-color-threshold-slider").value = midThreshold;
  document.getElementById("loud-color").value = loud;
  document.getElementById("mid-color").value = mid;
  document.getElementById("quiet-color").value = quiet;
  document.getElementById("alpha-slider").value = alpha;
  document.getElementById("alpha-value").textContent = alpha;
  document.getElementById("autogain").checked = autoGain;
  document.getElementById("preemphasis").checked = preEmphasis;
  document.getElementById("range-db").value = rangeDB;
  document.getElementById("split-channels").checked = splitChannels;
  document.getElementById("noverlap").value = noverlap;
  document.getElementById("noverlap-value").innerHTML = `<b>${(noverlap*100).toFixed(0)}%</b>`;
  
  // Audio preferences:
  DOM.gain.value = audio.gain;
  DOM.gainAdjustment.textContent = audio.gain + "dB";
  DOM.normalise.checked = config.filters.normalise;
  DOM.audioFormat.value = audio.format;
  DOM.audioBitrate.value = audio.bitrate;
  DOM.audioQuality.value = audio.quality;
  showRelevantAudioQuality();
  DOM.audioFade.checked = audio.fade;
  DOM.audioPadding.checked = audio.padding;
  DOM.audioFade.disabled = !DOM.audioPadding.checked;
  DOM.audioDownmix.checked = audio.downmix;
  setNocmig(detect.nocmig);
  if (config.detect.combine) document.getElementById('model-icon').classList.remove('d-none')
  document.getElementById("merge-overlaps").checked = detect.mergeOverlaps;
  document.getElementById("drop-uncertain").checked = detect.dropSingles;
  document.getElementById("auto-load").checked = detect.autoLoad;
  document.getElementById("iucn").checked = detect.iucn;
  document.getElementById("iucn-scope").value = detect.iucnScope;
  document.getElementById("thumbnails").checked = detect.thumbnails;
  handleModelChange(selectedModel, false)
  // Detection options
  const mergeSwitch = document.getElementById("merge-detections");
  mergeSwitch.checked = detect.merge;
  if (mergeSwitch.checked) {
    config.detect.combine = true;
    document.getElementById("combine-detections").checked = true;
  } else {
    document.getElementById("combine-detections").checked = config.detect.combine;  
  }
  // List appearance in settings
  DOM.speciesThreshold.value = config.speciesThreshold;
  document.getElementById("species-week").checked = config.useWeek;
  DOM.customListFile.value = config.models[selectedModel].customListFile;
  if (!DOM.customListFile.value) delete LIST_MAP.custom;
  // And update the icon
  updateListIcon();
  setListUIState(list)
  contextAwareIconDisplay();
  DOM.debugMode.checked = config.debug;
  showThreshold(detect.confidence);
  showTopRankin(detect.topRankin)
  showOverlap(detect.overlap);

  // Filters
  document.getElementById("HP-threshold").textContent = formatHz(config.filters.highPassFrequency);
  document.getElementById("highPassFrequency").value = config.filters.highPassFrequency;
  const lowPass = document.getElementById("lowPassFrequency")
  lowPass.value = Number(lowPass.max) - filters.lowPassFrequency;
  document.getElementById("LP-threshold").textContent = formatHz(filters.lowPassFrequency);
  document.getElementById("lowShelfFrequency").value = filters.lowShelfFrequency;
  document.getElementById("LowShelf-threshold").textContent = formatHz(filters.lowShelfFrequency);
  DOM.attenuation.value = -filters.lowShelfAttenuation;
  document.getElementById("attenuation-threshold").textContent = DOM.attenuation.value + "dB";
  DOM.sendFilteredAudio.checked = filters.sendToModel;
  filterIconDisplay();
  if (config.models[config.selectedModel].backend === "webgpu") {
    DOM.threadSlider.max = 6;
  } else {
    DOM.threadSlider.max = DIAGNOSTICS["Cores"];
  }
  DOM.batchSizeSlider.max = Math.max(parseInt(160 / (24576 / GPU_RAM)), 32);
  DOM.threadSlider.value = config[config.models[config.selectedModel].backend].threads;
  DOM.numberOfThreads.textContent = DOM.threadSlider.value;
  const windowSize = config.models[config.selectedModel].windowSize ?? 3;
  DOM.windowSizeSlider.value = windowSize;
  DOM.windowSizeValue.textContent = windowSize;
  DOM.defaultLat.value = config.latitude;
  DOM.defaultLon.value = config.longitude;
  place.innerHTML =
    '<span class="material-symbols-outlined">fmd_good</span>' +
    config.location;
  if (config.library.location) {
    document.getElementById("library-location").value =
      config.library.location;
    document.getElementById("library-format").value = config.library.format;
    const libraryTrim = document.getElementById("library-trim");
    libraryTrim.disabled = false;
    libraryTrim.checked = config.library.trim;
    const libraryClips = document.getElementById("library-clips");
    if (isMember){
      libraryClips.checked = config.library.clips;
      libraryClips.disabled = false;
    } else {
      config.library.clips = false;
    }
    const autoArchive = document.getElementById("auto-library");
    autoArchive.checked = config.library.auto;
    autoArchive.disabled = false;
  }
  if (config.database.location) {
    document.getElementById("database-location").value =
      config.database.location;
    showDBLocation(config.database.location);
  }
  


  // Enable popovers
  const myAllowList = bootstrap.Tooltip.Default.allowList;
  myAllowList.table = []; // Allow <table> element with no attributes
  myAllowList.thead = [];
  myAllowList.tbody = [];
  myAllowList.tr = [];
  myAllowList.td = [];
  myAllowList.th = [];
  const popoverTriggerList = document.querySelectorAll(
    '[data-bs-toggle="popover"]'
  );
  const _ = [...popoverTriggerList].map(
    (popoverTriggerEl) =>
      new bootstrap.Popover(popoverTriggerEl, { allowList: myAllowList })
  );
  // Add cpu model & memory to config
  config.CPU = DIAGNOSTICS["CPU"];
  config.RAM = DIAGNOSTICS["System Memory"];
  config.GPUs = DIAGNOSTICS["GPUs"];
  trackVisit(config);

  // check for new version on Intel mac platform. dmg auto-update not yet working
  // window.electron.isIntelMac() && !isTestEnv && checkForIntelMacUpdates();

  // Set up pagination
  pagination = new Pagination(
    document.querySelector(".pagination"),
    () => STATE, // Returns the current state
    limit, //the current limit
    () => worker,
    {
      isSpeciesViewFiltered,
      filterResults,
      resetResults,
    }
  );
  pagination.init();
};

/**
 * Attach the renderer's message listener after its worker channel is established.
 */
const setUpWorkerMessaging = () => {
  establishMessageChannel.then(() => {
    worker.addEventListener("message", async function (e) {
      const args = e.data;
      const event = args.event;
      switch (event) {
        case "all-files-saved-check-result": {
          customAnalysisAllMenu(args.result);
          break;
        }
        case "analysis-complete": {
          onAnalysisComplete(args);
          break;
        }
        case "audio-file-to-save": {
          onSaveAudio(args);
          break;
        }
        case "chart-data": {
          onChartData(args);
          break;
        }
        case "clear-loading": {
          loadingFiles({hide:true})
          DOM.loadingScreen.classList.add('d-none')
          break;
        }
        case "corrupt-file": {
          removeOpenFile(args.file);
          break;
        }
        case "database-files": {
          onDatabaseFiles(args.files);
          break;
        }
        case "footer-progress": {
          const translatedTemplate = args.translationKey &&
            STATE.i18n?.[args.translationKey]?.[0];
          const text = utils.interpolate(
            translatedTemplate || args.text,
            args.variables || {}
          );
          displayProgress(args.progress, text);
          break;
        }
        case "model-download-state": {
          MODEL_DOWNLOAD_ACTIVE = args.active;
          if (!MODEL_DOWNLOAD_ACTIVE) displayProgress({ percent: 100, text: "" });
          break;
        }
        case "model-download-cancelled": {
          MODEL_DOWNLOAD_ACTIVE = false;
          if (args.restoredModel && config.selectedModel !== args.restoredModel) {
            config.selectedModel = args.restoredModel;
            document.getElementById("model-to-use").value = args.restoredModel;
            handleModelChange(args.restoredModel, false);
            updatePrefs("config.json", config);
          }
          displayProgress({ percent: 100, text: "" });
          generateToast({ message: "cancelled" });
          break;
        }
        case "model-load-failed": {
          MODEL_DOWNLOAD_ACTIVE = false;
          DOM.loadingScreen.classList.add("d-none");
          APPLICATION_LOADED = true;
          if (args.restoredModel && config.selectedModel !== args.restoredModel) {
            config.selectedModel = args.restoredModel;
            document.getElementById("model-to-use").value = args.restoredModel;
            handleModelChange(args.restoredModel, false);
            updatePrefs("config.json", config);
          }
          displayProgress({ percent: 100, text: "" });
          break;
        }
        case "current-file-week": {
          STATE.week = args.week;
          break;
        }
        case "diskDB-has-records": {
          DOM.chartsLink.classList.remove("disabled");
          DOM.exploreLink.classList.remove("disabled");
          config.library.location &&
            document
              .getElementById("compress-and-organise")
              .classList.remove("disabled");
          STATE.diskHasRecords = true;
          break;
        }
        case "file-location-id": {
          onFileLocationID(args);
          break;
        }
        case "delete-location-id": {
          onLocationDeleted(args);
          break;
        }
        case "files": {
          onOpenFiles(args);
          break;
        }
        case "found-time": {
          const result = args.result;
          if (result.length){
            const {file, offset} = result[0];
            STATE.windowLength = 20;
            postBufferUpdate({
              file,
              begin: Math.max(offset - STATE.windowLength / 2, 0),
              position: 0.5,
            });
          } else {
            generateToast({type: "info", message: "Time not found in any file"});
          }
          break;
        }
        case "generate-alert": {
          if (args.message.includes("archive.sqlite")) {
            config.database.location = undefined;
            document.getElementById("database-location").value = '';
            updatePrefs("config.json", config);
          }
          if (args.complete) {
            STATE.training = false;
            powerSave(false);
            disableSettingsDuringAnalysis(false)
            document.getElementById('train').classList.remove('disabled')
          }
          if (args.model) {
            expungeModal.hide();
            document.getElementById('expunge').classList.remove('disabled');
          }
          if (args.history){
            plotTrainingHistory(args.history)
          }
          if (args.updateFilenamePanel) {
            renderFilenamePanel();
            window.electron.unsavedRecords(false);
            document.getElementById("unsaved-icon").classList.add("d-none");
          }
          if (args.file) {
            // Clear the file loading overlay:
            loadingFiles({hide: true})
            const file = args.file;
            const i18 = i18n.get(i18n.Locate);
            args.locate = `
                            <div class="d-flex justify-content-center mt-2">
                                <button id="locate-missing-file"  name="${file}" class="btn btn-primary border-dark text-nowrap" style="--bs-btn-padding-y: .25rem;" type="button">
                                    ${i18.locate}
                                </button>
                                <button id="purge-from-toast" name="${file}" class="ms-3 btn btn-warning text-nowrap" style="--bs-btn-padding-y: .25rem;" type="button">
                                ${i18.remove}
                                </button>
                            </div>
                            `;
          }
          generateToast(args);
          // This is how we know the database update has completed
          if (args.database && config.library.auto)
            document.getElementById("compress-and-organise").click();
          break;
        }
        // Called when last result is returned from a database query
        case "database-results-complete": {
          onResultsComplete(args);
          break;
        }
        case "labels": {
          // Remove duplicate labels
          LABELS = [...new Set(args.labels)];
          let range;
          if (STATE.mode === "explore") { range = STATE.explore.range }
          else if (STATE.mode === "chart") { range = STATE.chart.range }
          worker.postMessage({
            action: "get-detected-species-list",
            range
          });
          // Code below to retrieve Red list data
          // if (!done && LABELS.length){
          //   STATE.IUCNcache = {};
          //   done = true;
          //               for (let i = 0;i< LABELS.length; i++){
          //                   const label = LABELS[i];
          //                   let  sname = label.split(getSplitChar())[0];
          //                   sname = IUCNtaxonomy[sname] || sname;
          //                   if (sname && !  STATE.IUCNcache[sname]) { 
          //                       const result = await getIUCNStatus(sname)
          //                       if (!result) break
          //                       await new Promise(resolve => setTimeout(resolve, 500))
          //                   }
          //               }
          //               }
                        
          break;
        }
        case "label-translation-needed": {
          // Called when the initial system locale isn't english
          let locale = args.locale;
          const labelFile = getLabelFile();
          readLabels({labelFile});
          break;
        }
        case "model-assets-path": {
          birdnetPlusLabelsPath = args.model === "birdnet+" ? args.path : null;
          break;
        }
        case "location-list": {
          LOCATIONS = args.data;
          locationID = args.currentLocation || locationID;
          generateLocationList("explore-locations");
          generateLocationList("chart-locations");
          break;
        }
        case "model-list": {
          // Handled by updateModelOptions
          break
        }
        case "model-ready": {
          if (args.message === "Model failed to load") {
              DOM.loadingScreen.classList.add("d-none");
              APPLICATION_LOADED = true;
              STATE.isMember && updateModelOptions();
          } else {
            onModelReady();
          }
          break;
        }
        case "mode-changed": {
          const mode = args.mode;
          STATE.mode = mode;
          switch (mode) {
            case "analyse": {
              STATE.diskHasRecords &&
                !PREDICTING &&
                utils.enableMenuItem(["explore", "charts"]);
              utils.hideElement(["exploreWrapper"]);
              break;
            }
            case "archive": {
              utils.enableMenuItem(["save2db", "explore", "charts"]);
              utils.hideElement(["exploreWrapper"]);
              break;
            }
          }
          renderFilenamePanel()
          config.debug && console.log("Mode changed to: " + mode);
          if (["archive", "explore"].includes(mode)) {
            utils.enableMenuItem(["purge-file"]);
            // change header to indicate activation
            DOM.resultHeader.classList.replace(
              "text-bg-secondary",
              "text-bg-dark"
            );
          } else {
            utils.disableMenuItem(["purge-file"]);
            // change header to indicate deactivation
            DOM.resultHeader.classList.replace(
              "text-bg-dark",
              "text-bg-secondary"
            );
          }
          spec?.adjustDims();
          break;
        }
        case "summary-complete": {
          onSummaryComplete(args);
          break;
        }
        case "new-result": {
          renderResult(args);
          break;
        }
        case "no-onnx-gpu": {
          const coreMLModel = isCoreMLBirdNETPlus(config.selectedModel);
          if (!coreMLModel) config.models['birdnet+'].backend = 'tensorflow';
          if (['birdnet+'].includes(config.selectedModel) && !coreMLModel) {
            document.getElementById('tensorflow').click();
          }
          updatePrefs('config.json', config)
          console.info("Onnx GPU not available:", DIAGNOSTICS["GPUs"])
          break;
        }
        // called when an analysis ends, or when the filesbeingprocessed list is empty
        case "processing-complete": {
          STATE.analysisDone = true;
          break;
        }
        case "seen-species-list": {
          STATE.seenSpecies = args.list.map((item) => item.label);
          break;
        }
        case "tfjs-node": {
          // Have we gone from a no-node setting to a node one?
          const changedEnv = config.hasNode !== args.hasNode;
          const coreMLModel = isCoreMLBirdNETPlus(config.selectedModel);
          if (!coreMLModel && (changedEnv || !STATE.isMember) && args.hasNode) {
            // If not using tensorflow, switch to the tensorflow backend because this faster under Node
            config.models[config.selectedModel].backend !== "tensorflow" &&
              handleBackendChange("tensorflow");
          }
          config.hasNode = args.hasNode;
          if (!coreMLModel && !config.hasNode && config.models[config.selectedModel].backend !== "webgpu") {
            // No node? Not using webgpu? Force webgpu
            handleBackendChange("webgpu");
            console.warn("tfjs-node could not be loaded, CPU is:", DIAGNOSTICS["CPU"]);
          }
          modelSettingsDisplay();
          break;
        }
        case "valid-species-list": {
          populateSpeciesModal(args);

          break;
        }
        case "tags": {
          STATE.tagsList = args.tags;
          // Init is passed on launch, so set up the UI
          args.init && setKeyAssignmentUI(config.keyAssignment);
          break;
        }
        case "unsaved-records": {
          window.electron.unsavedRecords(true);
          document.getElementById("unsaved-icon").classList.remove("d-none");
          break;
        }
        case "update-audio-duration": {
          DIAGNOSTICS["Audio Duration"] ??= 0;
          DIAGNOSTICS["Audio Duration"] += args.value;
          break;
        }
        case "update-summary": {
          updateSummary(args);
          break;
        }
        case "window-detections": {
          utils.waitFor(() => STATE.fileLoaded).then(() => showWindowDetections(args));
          break;
        }
        case "worker-loaded-audio": {
          onWorkerLoadedAudio(args);
          break;
        }
        case "ignore-me": {
          break
        }
        default: {
          generateToast({
            type: "error",
            message: "badMessage",
            variables: { event: args.event ?? args.message ?? "unknown" },
          });
        }
      }
    });
  });
};

/**
 * Removes the file from the list of open files and re-render the filename panel
 * @param {string} A file path.
 */
function removeOpenFile(file) {
  const index = STATE.openFiles.indexOf(file);
  if (index === -1) return index;

  const removedCurrentFile = STATE.currentFile === file || ! STATE.currentFile;
  STATE.openFiles.splice(index, 1);

  if (removedCurrentFile) {
    const nextIndex = Math.min(index, STATE.openFiles.length - 1);
    const replacementFile = STATE.openFiles[nextIndex] ?? null;
    STATE.currentFile = replacementFile;
    STATE.fileLoaded = false;

    if (replacementFile) {
      loadAudioFileSync({ filePath: replacementFile });
    }
  }

  renderFilenamePanel();
}

/**
 * Return the multilingual label CSV for the selected BirdNET model.
 *
 * @param {string} locale - Reserved for callers selecting a locale; the CSV contains all locales.
 * @returns {string} Path to the label CSV.
 */

const getLabelFile = () => {
    return p.join(dirname, "BirdNET3", "BirdNET+_V3.0_Global_12K_Labels.csv");
}
/**
 * Display regions for detections that fall within the current spectrogram window.
 *
 * For each detection whose start time lies inside the current window, a region is created using times adjusted by the window offset. Only the active detection or detections allowed by configuration are shown. If `goToRegion` is true and a detection is active, the view is repositioned to that region.
 *
 * @param {Object} options - Options for region creation.
 * @param {Array<Object>} options.detections - Array of detection objects. Each object should include `start` and `end` (seconds) and may include `label` or `cname` used for region labeling.
 * @param {boolean} options.goToRegion - If true, reposition the view to the active region when one is present.
 */

function showWindowDetections({ detections, goToRegion }) {
  for (const detection of detections) {
    const start = detection.start - STATE.windowOffsetSecs;
    if (start < STATE.windowLength) {
      const end = detection.end - STATE.windowOffsetSecs;
      const active = start === STATE.activeRegion?.start;
      if (!config.specDetections && !active) continue;
      const colour = active ? STATE.regionActiveColour : null;
      const setPosition = active && goToRegion;
      spec.createRegion(start, end, detection.cname, setPosition, colour);
    }
  }
}

/**
 * Constructs an HTML string of table rows for bird identification data.
 *
 * Iterates through the provided collection of bird records, where each record contains a common name ("cname")
 * and a scientific name ("sname"), and generates a corresponding HTML table row for each.
 *
 * @param {Object[]} rows - Collection of bird records with properties "cname" (common name) and "sname" (scientific name).
 * @returns {string} A string containing HTML table rows for each bird record.
 */
function generateBirdIDList(rows) {
  let listHTML = "";
  for (const item in rows) {
    listHTML += `   <tr><td>${rows[item].cname}</td> <td><i>${rows[item].sname}</i></td></tr>\n`;
  }
  return listHTML;
}


const isSpeciesViewFiltered = (sendSpecies) => {
  const filtered = document.querySelector("#speciesFilter tr.text-warning");
  const species = filtered ? getSpecies(filtered) : undefined;
  return sendSpecies ? species : filtered !== null;
};

/**
 * Extracts and parses metadata fields from the `name` attribute of a table row element.
 *
 * @param {HTMLElement} el - An element within the target table row.
 * @returns {Object} An object containing the file name, start and end times (as numbers), scientific and common names, score, and model ID (as numbers).
 */
function unpackNameAttr(el) {
  const currentRow = el.closest("tr");
  let [file, start, end, sname, cname, score, modelID] = currentRow
    .getAttribute("name")
    .split("|");
  return {
    file, 
    start: parseFloat(start), 
    end: parseFloat(end), 
    sname, 
    cname, 
    score: parseInt(score),
    modelID: parseInt(modelID)
  };
}

/**
 * Retrieves the species name from a table row element.
 *
 * @param {HTMLElement} target - An element within the table row containing the species.
 * @returns {string} The species name extracted from the row.
 */
function getSpecies(target) {
  const row = target.closest("tr");
  const speciesCell = row.querySelector(".cname .cname");
  const species = speciesCell.textContent.split("\n")[0];
  return species;
}



/**
 * Asynchronously saves an audio clip using Electron's file system API.
 *
 * @param {Object} options - Parameters for saving the audio clip.
 * @param {*} options.file - The audio file data to be saved.
 * @param {string} options.filename - The name under which to save the audio file.
 * @param {string} options.extension - The file extension to use for the saved file.
 */
async function onSaveAudio({ file, filename, extension }) {
  if (isTestEnv) {
    window.dispatchEvent(new CustomEvent('audio-file-to-save', {
      detail: filename
    }));
  }
  await window.electron.saveFile({
    file: file,
    filename: filename,
    extension: extension,
  });
}



/**
 * Processes chart data to update the UI and render a new Chart.js chart.
 *
 * This function updates UI elements based on the provided chart data. If a species name is given,
 * it displays the species title and toggles visibility of the associated records table; otherwise,
 * the records table is hidden. It then updates individual record elements with formatted dates or
 * "N/A"/"No Records" messages. Any existing Chart.js instances are destroyed before constructing a new
 * chart on the canvas element with the id "chart-week". The chart configuration includes bar datasets
 * for each year (with an adjustment for hourly data) and, if provided, a line dataset displaying total
 * hours recorded. A custom plugin is used to set the background color of the canvas.
 *
 * @param {Object} args - An object containing chart configuration and data.
 * @param {string} [args.species] - The species name to display; its presence toggles the records table.
 * @param {Object} args.records - A mapping of DOM element IDs to record values (arrays or timestamps) used to update record displays.
 * @param {string} args.aggregation - The aggregation level (e.g., "Hour") which determines chart label generation.
 * @param {number} args.pointStart - The starting timestamp for the data points; may be adjusted for hourly charts.
 * @param {Object} args.results - An object where each key is a year and each value is an array of data points for that year.
 * @param {number[]} [args.total] - Optional dataset representing total hours recorded, rendered as a line chart if provided.
 * @param {number} args.dataPoints - The number of data points to generate date labels for the x-axis.
 * @param {number} args.rate - A data rate value included in the arguments (currently unused in chart rendering).
 */

let chartInstance;

function getDateOfISOWeek(week, year) {
  const simple = new Date(year, 0, 1 + (week - 1) * 7);
  const dayOfWeek = simple.getDay();
  const isoWeekStart = new Date(simple);
  const diff = (dayOfWeek === 0 ? -6 : 1) - dayOfWeek;
  isoWeekStart.setDate(simple.getDate() + diff);
  return isoWeekStart;
}

/**
 * Format an ISO week as a localized start-to-end date range.
 *
 * @param {number} week - ISO week number.
 * @param {number} year - Year containing the ISO week.
 * @returns {string|number} Localized range, or the original week when its date is invalid.
 */
function formatWeekRange(week, year) {
  const locale = config.locale.replace("en_GB", "en-GB").replace('_', '-');

  const start = getDateOfISOWeek(week, year);
  if (isNaN(start.getTime())) return week;
  const end = new Date(start);
  end.setDate(start.getDate() + 6);

  const monthOpts = { month: 'long' };

  const startStr = `${start.toLocaleDateString(locale, { day: 'numeric' })}`;
  const endStr =
    end.toLocaleDateString(locale, { day: 'numeric', ...monthOpts });

  // If start and end are in different months, show both
  if (start.getMonth() !== end.getMonth()) {
    const startFull =
      `${start.toLocaleDateString(locale, { day: 'numeric', ...monthOpts })}`;
    return `${startFull} – ${endStr}`;
  }

  // Same month → “5–11 February”
  return `${startStr}–${endStr}`;
}

function onChartData(args) {
  const i18 = i18n.get(i18n.ChartUI)
  const {records, aggregation, pointStart, results, rate, startX} = args;
  const dataPoints = Object.values(results)[0]?.length;
  const species = args.species || "";
  if (species) {
    utils.showElement(["recordsTableBody"], false);
    const title = document.getElementById("speciesName");
    title.textContent = species;
  } else {
    utils.hideElement(["recordsTableBody"]);
  }
  // Destroy the existing charts (if any)
  const chartInstances = Object.values(Chart.instances);
  chartInstances.forEach((chartInstance) => {
    chartInstance.destroy();
  });

  // Get the Chart.js canvas
  const chartCanvas = document.getElementById("chart-week");

  for (const [key, value] of Object.entries(records)) {
    const element = document.getElementById(key);
    if (value?.constructor === Array) {
      if (isNaN(value[0])) element.textContent = i18.NR
      else {
        element.textContent =
          value[0].toString() +
          " on " +
          new Date(value[1]).toLocaleDateString(undefined, {
            dateStyle: "short",
          });
      }
    } else {
      element.textContent = value
        ? new Date(value).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          })
        : i18.NR;
    }
  }

  const total = args.total;
  // start hourly charts at midday if no filter applied
  const start =
    STATE.chart.range.start || aggregation !== "hour"
      ? pointStart
      : pointStart + 12 * 60 * 60 * 1000;
  const dateLabels = generateDateLabels(aggregation, dataPoints, start, startX);

  // Initialize Chart.js
  const plugin = {
    id: "customCanvasBackgroundColor",
    beforeDraw: (chart, args, options) => {
      const { ctx } = chart;
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = options.color || "#99ffff";
      ctx.fillRect(0, 0, chart.width, chart.height);
      ctx.restore();
    },
  };
  const chartOptions = {
    type: "bar",
    data: {
      labels: dateLabels,
      datasets: Object.entries(results).map(([year, data]) => ({
        label: isNaN(year) ? i18.AY : year,
        data,
        // backgroundColor: 'rgba(255, 0, 64, 0.5)',
        borderWidth: 1,
        // borderColor: 'rgba(255, 0, 64, 0.9)',
        borderSkipped: "bottom", // Lines will appear to rise from the bottom
      })),
    },
    options: {
      scales: {
        y: {
          min: 0,
          ticks: {
            // Force integers on the Y-axis
            precision: 0,
          },
        },
      },
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        title: {
          display: true,
          text: utils.interpolate(i18.NoD, {species}).replace("()", ""),
        },
        customCanvasBackgroundColor: {
          color: "GhostWhite",
        },
        tooltip: aggregation === "week" ? { 
        callbacks: {
          title: (items) => {
            const week = items[0].label;
            const key = items[0].dataset.label;
            const year = isNaN(parseInt(key)) ? new Date().getFullYear() : parseInt(key);
            return formatWeekRange(week, year);
          }
        }
      } : undefined
      },
    },
    plugins: [plugin],
  };
  if (total) {
    chartOptions.data.datasets.unshift({
      label: i18.HR,
      type: "line",
      data: total,
      fill: true,
      //backgroundColor: 'rgba(0, 0, 64, 0.2)',
      borderWidth: 0,
      pointRadius: 0,
      yAxisID: "y1",
      cubicInterpolationMode: "monotone", // Use monotone cubic interpolation for a spline effect
      borderSkipped: "bottom", // Lines will appear to rise from the bottom
    });
    chartOptions.options.scales["y1"] = {
      position: "right",
      title: { display: true, text: i18.HoR },
    };
    chartOptions.options.scales.x = {
      max: 53,
      title: { display: true, text: i18.WiY },
    };
  }
  chartInstance = new Chart(chartCanvas, chartOptions);
}

/**
 * Generate chart-axis labels for consecutive hours, days, or week numbers.
 *
 * @param {string} aggregation - Chart interval: `hour`, `day`, or `week`.
 * @param {number} datapoints - Number of labels to generate.
 * @param {number|string|Date} pointstart - Starting date for hour and day labels.
 * @param {number} startX - First week number for week labels.
 * @returns {Array<string|number>} Generated axis labels.
 */
function generateDateLabels(aggregation, datapoints, pointstart, startX) {
  const dateLabels = [];
  const startDate = new Date(pointstart);
  if (aggregation === "week") {
    return Array.from({length: datapoints }, (_, i) => startX + i);
  }
  for (let i = 0; i < datapoints; i++) {
    // Push the formatted date label to the array
    dateLabels.push(formatDate(startDate, aggregation));

    // Increment the startDate based on the aggregation
    if (aggregation === "hour") {
      startDate.setTime(startDate.getTime() + 60 * 60 * 1000); // Add 1 hour
    } else if (aggregation === "day") {
      startDate.setDate(startDate.getDate() + 1); // Add 1 day
    }
  }
  return dateLabels;
}

// Helper function to format the date as desired
function formatDate(date, aggregation) {
  const options = {};
  let formattedDate = "";
  // Convert to BCP 47 language tag for Intl API (e.g., "en-US" instead of "en_US")
  const locale = config.locale.replace('_', '-');
  if (aggregation === "week") {
    // Add 1 day to the startDate
    date.setHours(date.getDate() );
    const year = date.getFullYear();
    const oneJan = new Date(year, 0, 1);
    const weekNumber = Math.ceil(
      ((date - oneJan) / (24 * 60 * 60 * 1000) + oneJan.getDay() ) / 7
    );
    return weekNumber;
  } else if (aggregation === "day") {
    options.day = "numeric";
    options.month = "short";
  } else if (aggregation === "hour") {
    const timeString = new Intl.DateTimeFormat(locale, {
      hour: 'numeric',
      hour12: true
    }).format(date);
    return timeString;
  }
  
  return formattedDate + date.toLocaleDateString(locale, options);
}

window.addEventListener("resize", function () {
  if (STATE.capturing){
    return
  }
  utils.waitForFinalEvent(
    async function () {
      await spec.adjustDims(true);
    },
    100,
    "id1"
  );
});

/**
 * Debounces keydown event handling for non-input elements.
 *
 * If the keydown event does not originate from an input, textarea, or custom select element, prevents its default action and schedules the keydown handler to run after a short delay.
 *
 * @param {KeyboardEvent} e - The keydown event.
 */
function handleKeyDownDeBounce(e) {
  if (e.key === "Escape" && MODEL_DOWNLOAD_ACTIVE) {
    e.preventDefault();
    e.stopPropagation();
    handleKeyDown(e);
    return;
  }
  const el = e.target;
  if (['range','checkbox','radio','button','submit'].includes(el.type)) {
      e.stopPropagation();
  }
  if (
    ![HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, CustomSelect]
      .some(type => el instanceof type)
  ) {
    e.preventDefault();
    utils.waitForFinalEvent(
      function () {
        handleKeyDown(e);
      },
      50,
      "keyhandler"
    );
  }
}

function debounceClick(handler, delay = 250) {
  let timeout;
  return function (e) {
    if (timeout) {
      // If second click within delay, ignore
      return;
    }
    handler.call(this, e); // Preserve `this` context
    timeout = setTimeout(() => {
      timeout = null;
    }, delay);
  };
}

/**
 * Responds to keydown events by dispatching configured global actions.
 *
 * Logs the pressed key when debugging is enabled. If the pressed key exists in the global actions mapping,
 * hides the context menu, determines the active modifier key (Shift, Control, or Alt; defaults to "no"),
 * tracks the key press event with its modifier via a tracking function, and executes the corresponding action callback.
 * If the key is not mapped, invokes the fallback handler for number keys.
 * Once configuration is available, any key handled here cancels an active video capture
 * before its action is dispatched.
 *
 * @param {KeyboardEvent} e - The keyboard event triggered on key press.
 * @returns {void}
 */
function handleKeyDown(e) {
  let action = e.key;
  if (!config) return;
  config.debug && console.log(`${action} key pressed`);
  if (STATE.capturing) cancelVideoCapture();
  if (action in GLOBAL_ACTIONS) {
    DOM.contextMenu.classList.add("d-none");
    if (
      document === e.target ||
      document.body === e.target ||
      e.target.attributes["data-action"]
    ) {
    }
    const modifier = e.shiftKey
      ? "Shift"
      : e.ctrlKey
      ? "Control"
      : e.metaKey
      ? "Alt"
      : "no";
    trackEvent({uuid: config.UUID, event: "KeyPress", action, name:modifier, version: config.VERSION});
    GLOBAL_ACTIONS[action](e);
  } else {
    GLOBAL_ACTIONS.handleNumberKeys(e);
  }
}



/**
 * Sets the specified audio region as active, updating UI highlights and playhead position.
 *
 * Clears any previously active regions, applies active styling to the selected region, updates the global active region state, and moves the playhead to the region's start. Enables relevant menu items for exporting audio and, if available, analyzing the selection. Optionally activates the corresponding result row in the UI.
 *
 * @param {Object} region - The audio region to activate, containing start and end times and label content.
 * @param {boolean} [activateRow] - If true, also activates the corresponding result row.
 *
 * @remark
 * If the region is invalid (missing or with non-numeric start/end), the function logs an error and does not update the state.
 */
function setActiveRegion(region, activateRow) {
  if (
    !region ||
    typeof region.start !== "number" ||
    typeof region.end !== "number"
  ) {
    console.error("Invalid region:", region);
    return;
  }
  const { start, end, content } = region;
  // Clear active regions
  spec.REGIONS.getRegions().forEach((r) =>
    r.setOptions({
      color: STATE.regionColour,
      content: spec.formatLabel(r.content?.innerText),
    })
  );
  // Set the playhead to the start of the region
  const label = content?.innerText || "";
  const labelEl = spec.formatLabel(label, "gold");
  STATE.activeRegion = { start, end, label };
  region.setOptions({ color: STATE.regionActiveColour, content: labelEl });
  utils.enableMenuItem(["export-audio"]);
  if (modelReady && !PREDICTING) {
    utils.enableMenuItem(["analyseSelection"]);
  }
  activateRow && setActiveRow(start + STATE.windowOffsetSecs);
}

let spec = new ChirpityWS(
  () => STATE, // Returns the current state
  () => config, // Returns the current config
  { postBufferUpdate, trackEvent, setActiveRegion, onStateUpdate: state.update, updatePrefs },
  GLOBAL_ACTIONS
);

/**
 * Rebuild the available list-mode options for a model and persist a valid fallback when needed.
 *
 * @param {string} model - Model whose supported list modes should be displayed.
 */
const updateListOptions = (model) => {
  const select = document.getElementById('list-to-use');
  select.replaceChildren();
  let options;
  if (/perch/i.test(model)) {
    options = ["location", "birds", "everything", "custom"]
  } else  {
    options = ["location", "nocturnal", "birds", "everything", "custom"];
  }
  options.forEach(option => {
    const opt = document.createElement("option");
    opt.value = option;
    opt.textContent = i18n.get(i18n.Lists)[option] || option;
    select.appendChild(opt);
  });
  if (!options.includes(config.list)) {
    config.list = "birds";
    config.models[model].list = 'birds';
    updatePrefs("config.json", config);
    select.value = config.list;
  }
}

/**
 * Render the icon and tooltip for the configured species-list mode.
 */
const updateListIcon = () => {
  const LIST_MAP = i18n.get(i18n.LIST_MAP);
  const {list} = config;
  let node;
  if (["custom"].includes(list)) {
    const iconName = {
      custom: "fact_check"
    }
    node = document.createElement("span");
    node.className = "material-symbols-outlined mt-1";
    node.style.width =  "1.8rem";
    node.style.height =  "1.6rem";
    node.textContent = iconName[list];
  } else {
    if (!['location', 'birds', 'nocturnal', 'everything'].includes(list)) return
    node = document.createElement("img");
    node.className = "icon filter";
    node.setAttribute("src", `img/${list}.png`);
    node.setAttribute("alt", list);
  }
  let customListFile = config.models[config.selectedModel].customListFile;
  let title= LIST_MAP[list] || "Unknown List";
  if (list === "custom") {
    title += customListFile ? ': ' + customListFile.split(/[\\/]/).pop() : "No custom list selected";
  } 
  node.setAttribute("title", title);
  DOM.listIcon.replaceChildren(node);
};

/**
 * Render the selected model's logo, including the BirdNET3 preview badge.
 *
 * @param {string} model - Configured model identifier.
 */
const updateModelIcon = (model) => {
  let title;
  let showVersion3 = false;
  switch (model) {
    case 'birdnet':
      title = "BirdNET";
      break;
    case 'birdnet+':
    case 'birdnet3':
      title = model === 'birdnet3' ? "BirdNET3 (preview 3.1)" : "BirdNET+";
      model = 'birdnet';
      showVersion3 = true;
      break;
    case 'chirpity':
      title = "Nocmig";
      break;
    case 'nocmig':
      title = "Nocmig (beta)";
      break;
    case 'perch v2':
      title = "Perch V2";
      model = 'perch';
      break;
    default:
      if (/batpack/i.test(model)) {
        title = "Bats";
        model = "batpack";
      } else {
        title = i18n.get(i18n.Lists).custom;
        model = "custom"
      }
      
  }
  const img = document.createElement("img");
  img.className = "icon";
  img.setAttribute("src", `img/icon/${model}_logo.png`);
  img.setAttribute("alt", title);
  img.setAttribute("title", title);
  DOM.modelIcon.replaceChildren(img); // Clear existing content
  if (showVersion3) {
    const badge = document.createElement("span");
    badge.className = "position-absolute top-0 start-0 ms-2 mt-1 translate-middle badge rounded-pill";
    badge.textContent = "+";
    DOM.modelIcon.appendChild(badge);
  }
}

DOM.listIcon.addEventListener("click", (e) => {
  e.stopPropagation();
  if (PREDICTING) {
    generateToast({ message: "changeListBlocked", type: "warning" });
    return;
  }
  const model = config.selectedModel;
  const keys = model !== 'perch v2' ? ["location", "nocturnal", "birds", "everything", "custom"] : ["location", "birds", "everything", "custom"];
  const currentListIndex = keys.indexOf(config.list);
  const next = currentListIndex === keys.length - 1 ? 0 : currentListIndex + 1;
  config.list = keys[next];
  config.models[model].list = keys[next];
  updatePrefs("config.json", config);
  updateList();
  setClassesUIState();
});

DOM.customListSelector.addEventListener("click", async () => {
  const defaultPath = localStorage.getItem("customList") || "";
  const files = await window.electron.openDialog("showOpenDialog", {
    type: "Text",
    defaultPath,
  });
  if (!files.canceled) {
    DOM.customListSelector.classList.remove("btn-outline-danger");
    const customListFile = files.filePaths[0];
    config.models[config.selectedModel].customListFile = customListFile;
    DOM.customListFile.value = customListFile;
    readLabels({labelFile:customListFile, updating:"list"});
    LIST_MAP = i18n.get(i18n.LIST_MAP);
    updatePrefs("config.json", config);
    localStorage.setItem("customList", customListFile);
  }
});

/**
 * Request that the analysis worker load the currently configured model.
 */
const loadModel = () => {
  cancelPendingAnalysisRequest();
  PREDICTING = false;
  modelReady = false;
  t0_warmup = Date.now();
  const {selectedModel, warmup} = config;
  enforceCoreMLSettings(selectedModel);
  const backend = isTestEnv && !isCoreMLBirdNETPlus(selectedModel)
    ? 'tensorflow'
    : config.models[selectedModel].backend;
  const modelPath = config.models[selectedModel].modelPath;
  worker.postMessage({
    action: "load-model",
    model: selectedModel,
    batchSize: isCoreMLBirdNETPlus(selectedModel) ? 16 : config[backend].batchSize,
    warmup,
    threads: config[backend].threads,
    backend,
    modelPath,
    windowSize: config.models[selectedModel].windowSize,
  });
};

const handleModelChange = async (model, reload = true) => {
  modelSettingsDisplay();
  DOM.customListFile.value = config.models[model].customListFile;
  DOM.customListFile.value
    ? (LIST_MAP = i18n.get(i18n.LIST_MAP))
    : delete LIST_MAP.custom;
  const backend = config.models[model].backend;
  document.getElementById(backend).checked = true;

  const {combine, merge} = config.detect;
  if (!(combine || merge)) {
    resetResults();
    resetRegions(true);
  }
  if (reload) {
    handleBackendChange(backend);
  }
  updateListOptions(model);
  updateModelIcon(model);
  updateListIcon();
}

/**
 * Apply a backend selection, refresh its controls, persist it, and reload the model.
 *
 * @param {string|Event} backend - Backend name or change event carrying the name.
 */
const handleBackendChange = (backend) => {
  backend = backend instanceof Event ? backend.target.value : backend;
  const model = config.selectedModel;
  enforceCoreMLSettings(model);
  if (isCoreMLBirdNETPlus(model)) backend = "webgpu";
  config.models[model].backend = backend;
  const backendEL = document.getElementById(backend);
  backendEL.checked = true;
  if (backend === "webgpu") {
    DOM.threadSlider.max = 6;
  } else {
    DOM.threadSlider.max = DIAGNOSTICS["Cores"];
    DOM.contextAware.disabled = false;
    if (DOM.contextAware.checked) {
      config.detect.contextAware = true;
    }
  }
  // Update threads and batch Size in UI
  config.models[model][backend].threads ??= DIAGNOSTICS['Physical Cores'] || 2;
  const modelSettings = config.models[model][backend];
  const batchSize = isCoreMLBirdNETPlus(model) ? 16 : modelSettings.batchSize;
  modelSettings.batchSize = batchSize;
  const {threads} = modelSettings;
  config[backend] = { ...config[backend], threads, batchSize };
  DOM.threadSlider.value = threads;
  DOM.numberOfThreads.textContent = threads;
  DOM.batchSizeSlider.value = batchSize;
  DOM.batchSizeValue.textContent = batchSize;
  updateThreadsSlider();
  updatePrefs("config.json", config);
  modelSettingsDisplay();
  loadModel();
};

const setTimelinePreferences = () => {
  const timestampFields = document.querySelectorAll(".timestamp");
  const timeOfDayFields = document.querySelectorAll(".timeOfDay");
  timestampFields.forEach((time) => {
    config.timeOfDay
      ? time.classList.add("d-none")
      : time.classList.remove("d-none");
  });
  timeOfDayFields.forEach((time) => {
    config.timeOfDay
      ? time.classList.remove("d-none")
      : time.classList.add("d-none");
  });
};

const timelineToggle = (fromKeys) => {
  if (fromKeys === true) {
    DOM.timelineSetting.value =
      DOM.timelineSetting.value === "timeOfDay" ? "timecode" : "timeOfDay";
  }
  config.timeOfDay = DOM.timelineSetting.value === "timeOfDay"; //toggle setting
  setTimelinePreferences();
  if (STATE.fileLoaded) {
    // Reload wavesurfer with the new timeline
    const position = utils.clamp(
      spec.wavesurfer.getCurrentTime() / STATE.windowLength,
      0,
      1
    );
    postBufferUpdate({ begin: STATE.windowOffsetSecs, position: position });
  }
  updatePrefs("config.json", config);
};


/**
 * Updates the currently selected record using a key assignment or sets the call count with a modifier key.
 *
 * For members, a configured key updates the corresponding species, label, or comment; Ctrl or Cmd plus a number updates the call count. Does nothing when no row is selected or the user is not a member.
 *
 * @param {KeyboardEvent} e - The keyboard event triggering the update.
 */
function recordUpdate(e) {
  const {key, ctrlKey, metaKey} = e;
  const setCallCount = ctrlKey || metaKey;
  if (!activeRow) {
    console.info("No active row selected for key assignment", key);
    return;
  }
  const assignment = config.keyAssignment["key" + key];
  if ((assignment?.column && assignment?.value) || setCallCount) {
    // const {file, start, end, cname,} = unpackNameAttr(activeRow)
    let newLabel, newName, newCallCount, newConfidence, newComment;
    if (setCallCount && STATE.isMember){
      // Ctrl/Cmd + number to set call count
      newCallCount = Number(key);
    } else if (assignment  && STATE.isMember) {
      const {column, value} = assignment;
      // If we set a new species, we want to give the record a 2000 confidence
      newName = column === "species" ? value : null;
      newConfidence = column === "species" ? 2000 : null;
      newLabel = column === "label" ? value : null;
      newComment = column === "comment" ? value : null;
    } else { return }
    // Save record for undo
    const {species, start, end,  label, callCount, 
      comment, confidence, file, modelID
    } = addToHistory(activeRow, newName);

    insertManualRecord({
      files: file,
      cname: newName ?? species,
      start,
      end,
      comment: newComment ?? comment,
      count: newCallCount ?? callCount,
      label: newLabel ?? label,
      action: "Update",
      batch: false,
      originalCname: species,
      confidence: newConfidence ?? confidence,
      modelID
    });
  }
}

/**
 * Enable or disable settings that cannot change during analysis.
 *
 * @param {boolean} bool - Whether to disable the settings.
 * @throws {Error} If a required control is absent from the DOM cache.
 */
function disableSettingsDuringAnalysis(bool) {
  const elements = [
    "modelToUse",
    "threadSlider",
    "batchSizeSlider",
    "locale",
    "listToUse",
    "customListContainer",
    "localSwitchContainer",
    "speciesThreshold",
    "speciesWeek",
    "contextAware",
    "sendFilteredAudio",
    "databaseLocationSelect",
    "clearDatabaseLocation",
    "windowSizeSlider",
    "startCapture",
  ];
  elements.forEach((el) => {
    if (DOM[el]) DOM[el].disabled = bool;
    else throw new Error(`${el} is not in the DOM cache`);
  });
  if (STATE.isMember){
    DOM.backendOptions?.forEach((backend) => (backend.disabled = bool));
  }
}


// Go to position
const goto = new bootstrap.Modal(document.getElementById("gotoModal"));
const showGoToPosition = () => {
  if (STATE.currentFile) {
    const gotoLabel = document.getElementById("gotoModalLabel");
    const timeHeading = i18n.get(i18n.Context).gotoTimeOfDay;
    gotoLabel.textContent = timeHeading;
    const timeInput = document.getElementById("timeInput");
    timeInput.value = 
    utils.getDatetimeLocalFromEpoch(STATE.fileStart 
      + (spec.wavesurfer.getCurrentTime() + STATE.windowOffsetSecs) * 1000);
    timeInput.focus();
    goto.show();
  }
};


const gotoTime = (e) => {
  if (STATE.currentFile) {
    e.preventDefault();
    const time = document.getElementById("timeInput").value;
    const dateTime = Date.parse(time);
    if (isNaN(dateTime)) return;
    worker.postMessage({ action: "find-time", time: dateTime});
    // Close the modal
    goto.hide();
  }
};

const findSimilar = (e) => {
  e.preventDefault();
  const form = document.getElementById('queryForm');
  if (!form.reportValidity()) return;
  if (! STATE.activeRegion) return;
  const cname = document.getElementById("cnameInput")?.value;
  const sname = document.getElementById("snameInput")?.value;
  const max = document.getElementById("maxResults")?.valueAsNumber;
  const threshold = document.getElementById("similarity-threshold")?.valueAsNumber;
  const {start, end} = STATE.activeRegion;
  const queryRegion = {
    start: start + STATE.windowOffsetSecs,
    end: end + STATE.windowOffsetSecs
  }
  worker.postMessage({ 
    action: "find-similar", 
    cname, sname, threshold, max,
    queryRegion, file: STATE.currentFile});
  const modalEl = document.getElementById("query-modal");
  const modal = bootstrap.Modal.getInstance(modalEl);
  if (modal) modal.hide();
}
/**
 * Custom model modals
 */
const training = new bootstrap.Modal(document.getElementById("training-modal"));
const showTraining = () => {
  const i18 = i18n.get(i18n.Training);
  const trainingTitle = document.getElementById("training-modal-label");
  trainingTitle.textContent = i18["training-modal-label"];
  // Restore training settings:
  const {datasetLocation, cacheLocation, customModel, settings} = config.training;
  const datasetLocationInput = document.getElementById("dataset-location");
  datasetLocationInput.value = datasetLocation;
  const datasetLocationLabel = document.getElementById('dataset-location-select');
  datasetLocationLabel.textContent = i18["dataset-location-select"];
  datasetLocationInput.setAttribute("placeholder", i18["dataset-placeholder"]);
  const cacheLocationInput = document.getElementById("dataset-cache-location");
  cacheLocationInput.value = cacheLocation;
  const cacheLocationLabel = document.getElementById('dataset-cache-location-select');
  cacheLocationLabel.textContent = i18["dataset-cache-location-select"];
  cacheLocationInput.setAttribute("placeholder", i18["cache-placeholder"]);
  const modelLocationInput = document.getElementById("model-location");
  modelLocationInput.value = customModel.location;
  const modelLocationLabel = document.getElementById('model-location-select');
  modelLocationLabel.textContent = i18["model-location-select"];
  modelLocationInput.setAttribute("placeholder", i18["model-placeholder"]);
  document.getElementById(customModel.type).checked = true;
  const replace = document.querySelector('label[for="replace"]');
  replace.textContent = i18["replace"];
  const append = document.querySelector('label[for="append"]');
  append.textContent = i18["append"];

  document.getElementById('training-parameters-title').textContent = i18["training-parameters-title"];
  document.getElementById('augmentations-title').textContent = i18["augmentations-title"];
  document.getElementById('classifier-title').textContent = i18["classifier-title"];


  const hiddenUnitsInput = document.getElementById('hidden-units');
  hiddenUnitsInput.value = settings.hidden;
  const hidden = document.querySelector('label[for="hidden-units"]');
  hidden.textContent = i18["hidden-units"];
  const dropout = document.getElementById('dropout');
  const dropoutLabel = document.querySelector('label[for="dropout"]');
  dropoutLabel.textContent = i18["dropout"];
  dropout.value = settings.dropout;
  dropout.disabled = !settings.hidden;
  const lr = document.getElementById('lr');
  lr.value = settings.lr;
  const lrLabel = document.querySelector('label[for="lr"]');
  lrLabel.textContent = i18["lr"];
  const epochs = document.getElementById('epochs');
  epochs.value = settings.epochs;
  const epochsLabel = document.querySelector('label[for="epochs"]');
  epochsLabel.textContent = i18["epochs"];
  const labelSmoothing = document.getElementById('label-smoothing');
  labelSmoothing.value = settings.labelSmoothing;
  const labelSmoothingLabel = document.querySelector('label[for="label-smoothing"]');
  labelSmoothingLabel.textContent = i18["label-smoothing"];
  const decay = document.getElementById('decay');
  decay.checked = settings.decay;
  const decayLabel = document.querySelector('label[for="decay"]');
  decayLabel.textContent = i18["decay"];
  // Only allow class weights if not using focal loss
  const weights = document.getElementById('weights');
  weights.checked = settings.useWeights;
  weights.disabled = settings.useFocal;
  const weightsLabel = document.querySelector('label[for="weights"]');
  weightsLabel.textContent = i18["weights"];
  document.getElementById('focal').checked = settings.useFocal;
  const focalLabel = document.querySelector('label[for="focal"]');
  focalLabel.textContent = i18["focal"];
  document.getElementById('mixup').checked = settings.mixup;
  const mixupLabel = document.querySelector('label[for="mixup"]');
  mixupLabel.textContent = i18["mixup"];
  document.getElementById('use-noise').checked = settings.useNoise;
  const useNoiseLabel = document.querySelector('label[for="use-noise"]');
  useNoiseLabel.textContent = i18["use-noise"];
  document.getElementById('useCache').checked = settings.useCache;
  const useCacheLabel = document.querySelector('label[for="useCache"]');
  useCacheLabel.textContent = i18["useCache"];
  document.getElementById('validation-split').value = settings.validation;
  const validationSplitLabel = document.querySelector('label[for="validation-split"]');
  validationSplitLabel.textContent = i18["validation-split"];

  document.getElementById('train').textContent = i18["train"];
  document.getElementById('training-dismiss').textContent = i18["training-dismiss"];


  training.show();
}

const importModal = new bootstrap.Modal(document.getElementById("import-modal"));
const showImport = () => {
  const i18 = i18n.get(i18n.ManageModels);
  const importTitle = document.getElementById("import-modal-label");
  importTitle.textContent = i18["import-model-label"];
  const modelName = document.getElementById("model-name-text");
  modelName.textContent = i18["model-name-text"];
  const modelNameInput = document.getElementById("model-name");
  modelNameInput.value = "";
  modelNameInput.setAttribute("placeholder", i18["model-name-placeholder"]);
  const modelFile = document.getElementById("import-location-select");
  modelFile.textContent = i18["import-location-select"];
  const importLocation = document.getElementById("import-location");
  importLocation.setAttribute("placeholder", i18["model-location-placeholder"]);
  const importBtn = document.getElementById("import");
  importBtn.textContent = i18["import"];

  importModal.show();
}

const expungeModal = new bootstrap.Modal(document.getElementById("expunge-modal"));
const showExpunge = () => {
  const i18 = i18n.get(i18n.ManageModels);
  const expungeTitle = document.getElementById("expunge-modal-label");
  expungeTitle.textContent = i18["expunge-modal-label"];
  const expungeModel = document.getElementById("expunge-model");
  expungeModel.textContent = i18["expunge-model"];
  const expungeWarning = document.getElementById("expunge-warning");
  expungeWarning.textContent = i18["expunge-warning"];
  const expungeBtn = document.getElementById("expunge");
  expungeBtn.textContent = i18["expunge"];
  expungeModal.show();
}
/**
 * Handles initialization tasks after the audio model is ready.
 *
 * Updates UI elements based on loaded audio files and regions, logs warm-up and launch times, hides the loading screen, requests tag data from the worker, starts the user tour for new users, and processes any queued OS file inputs.
 */
function onModelReady() {
  modelReady = true;
  updateList({refreshResults: false});
  STATE.isMember && updateModelOptions();
  if (STATE.fileLoaded) {
    utils.enableMenuItem(["analyse"]);
    if (STATE.openFiles.length > 1)
      utils.enableMenuItem(["analyseAll", "reanalyseAll"]);
  }
  if (STATE.activeRegion) utils.enableMenuItem(["analyseSelection"]);
  t1_warmup = Date.now();
  DIAGNOSTICS["Warm Up"] =
    ((t1_warmup - t0_warmup) / 1000).toFixed(2) + " seconds";

  APPLICATION_LOADED ||
    console.info(
      "App launch time",
      `${Math.round((t1_warmup - app_t0) / 1000)} seconds`
    );
  APPLICATION_LOADED = true;

  DOM.loadingScreen.classList.add("d-none");
  // Get all the tags from the db
  worker.postMessage({ action: "get-tags", init: true });
  // New users - show the tour
  if (!isTestEnv && !config.seenTour) {
    config.seenTour = true;
    prepTour();
  }
  if (OS_FILE_QUEUE.length) {
    filterValidFiles({ filePaths: OS_FILE_QUEUE });
    OS_FILE_QUEUE = []; // Clear the queue
  }
}

/**
 * Handle an audio buffer provided by the worker, update application state and metadata, reset regions, refresh the spectrogram, and adjust UI controls.
 *
 * Updates the current buffer, file identifier, start time, and window-length; clears existing regions; instructs the spectrogram to load the buffer at the requested position and playback state; and enables analysis actions when a model is available.
 *
 * @param {Object} params - Parameters for the loaded audio.
 * @param {*} params.location - Identifier for the audio source location.
 * @param {number} [params.fileStart=0] - File start time in milliseconds since the Unix epoch.
 * @param {number} [params.fileDuration] - File duration in seconds.
 * @param {number} [params.windowBegin=0] - Offset in seconds from the file start for the provided window.
 * @param {string} [params.file=""] - Full path or identifier of the audio file.
 * @param {number} [params.position=0] - Normalized playhead position (0 to 1) for the spectrogram.
 * @param {*} [params.contents] - Raw audio buffer (ArrayBuffer/TypedArray) delivered by the worker.
 * @param {boolean} [params.play=false] - Whether playback should start immediately after loading.
 * @param {Object} [params.metadata] - Optional metadata for the audio file to store in STATE.metadata.
 * @returns {Promise<void>} Resolves when the UI state and spectrogram have been updated.
*/
async function onWorkerLoadedAudio({
  location,
  fileStart = 0,
  fileDuration,
  windowBegin = 0,
  file = "",
  position = 0,
  contents,
  play = false,
  metadata,
  channels
}) {
  loadingFiles({hide:true})
  const resetSpec = !STATE.currentFile;
  if (fileDuration) {STATE.currentFileDuration = fileDuration}
  else if (fileDuration === 0) { 
    generateToast({message: `The file ${file} has zero length`, type: 'warning'});
    console.warn(`The file ${file} has zero length`);
    return
    // Else undefined or null - exit
  } else { return }
  //if (preserveResults) completeDiv.hide();
  config.debug &&
    console.log(
      `UI received worker-loaded-audio: ${file}, play: ${play}`
    );
  // Dismiss a context menu if it's open
  DOM.contextMenu.classList.add("d-none");
  STATE.currentBuffer = contents;

  STATE.fileStart = fileStart;
  locationID = location;
  STATE.windowOffsetSecs = windowBegin;
  if (STATE.currentFile !== file) {
    STATE.currentFile = file;
    STATE.metadata[STATE.currentFile] = metadata;
    renderFilenamePanel();
  }

  const initialTime = config.timeOfDay
    ? fileStart
    : new Date(0, 0, 0, 0, 0, 0, 0).getTime();
  STATE.bufferStartTime = new Date(initialTime + windowBegin * 1000);
  const sr = config.selectedModel.includes("batpack") ? 256_000 : 24_000
  STATE.windowLength = contents.byteLength / (sr * 2 * channels);
  resetRegions();
  // Set the spectrogram channel count
  if (spec) spec.channels = channels;

  await spec.updateSpec({
    buffer: STATE.currentBuffer,
    position,
    play,
    resetSpec,
  });
  // Do this after the spec has loaded the file
  STATE.fileLoaded = true;
  if (modelReady) {
    utils.enableMenuItem(["analyse"]);
    if (STATE.openFiles.length > 1) utils.enableMenuItem(["analyseAll"]);
  }
}



/**
 * Configure UI pagination based on the total number of items for the current view.
 *
 * When the computed total exceeds the configured per-page limit, pagination controls are enabled and configured for the total count; otherwise pagination controls are hidden. This function also updates STATE.paginationPending to reflect whether pagination needs to be rendered.
 *
 * @param {string} [species] - Optional canonical species name; when provided, only that species' count is considered. If omitted, the total count across all summary items is used.
 */
function updatePagination(species) {
  const limit = config.limit;
  const total = species 
    ? STATE.summary.find(item => item.cname === species)?.count || 0
    : STATE.summary.reduce((acc, item) => acc + item.count, 0);
  if (total > limit){
      pagination.add(total);
      STATE.paginationPending = true;
   } else {
    pagination.hide(); 
    STATE.paginationPending = false;
  }
}

STATE.failedThumbnails = new Set();

/**
 * Populate summary thumbnails and their license and photographer data attributes.
 * Retrieval failures leave the existing image in place and mark the species to be
 * skipped on later calls for this UI session.
 *
 * @param {DocumentFragment} fragment - Summary markup with img[data-sname] elements.
 * @returns {Promise<DocumentFragment>} The same fragment after retrieval attempts finish;
 * this does not wait for the browser to decode the images.
 */
async function loadSummaryImages(fragment) {
    const images = fragment.querySelectorAll('img[data-sname]');
    const failed = STATE.failedThumbnails;
    await Promise.all([...images].map(async img => {
        const sname = img.dataset.sname;
        if (failed.has(sname)) return;
        try {
            const [imagePath, license, by] =
                await window.electron.retrieveThumbnail(sname);
            img.src = imagePath;
            img.dataset.license = license;
            img.dataset.by = by;
        } catch (error) {
            failed.add(sname);
            console.warn(error); //no tracking needed
        }
    }));
    return fragment;
}

/**
 * Store species totals and schedule replacement of the summary table after thumbnail
 * retrieval. Refresh sorting, autocomplete, and pagination, and scroll to a selected species.
 *
 * @param {Object} options - Summary display options.
 * @param {Array} [options.summary=[]] - Species totals; an empty array clears the table.
 * @param {string} [options.filterSpecies=""] - Common name to highlight and use for pagination.
 * @param {boolean} [options.finished=false] - Enable species pointer styling and image popovers.
 * @returns {void} Returns before the asynchronous table replacement completes.
 */
const updateSummary = ({ summary = [], filterSpecies = "", active = undefined, finished = false }) => {

  STATE.summary = summary;
  const i18 = i18n.get(i18n.Headings);
  const {iucn:showIUCN, thumbnails: showImage} = config.detect;

  let summaryHTML = summary.length
    ? `<table id="resultSummary" class="table table-dark p-1"><thead>
            <tr class="pointer col-auto text-nowrap">
            ${showImage ? '<th scope="col"></th>' : ""}
            <th id="summary-max" scope="col"><span id="summary-max-icon" class="text-muted material-symbols-outlined summary-sort-icon d-none">sort</span>${
              i18.max
            }</th>
            <th id="summary-cname" scope="col">
            <span id="summary-sname-icon" class="text-muted material-symbols-outlined summary-sort-icon">filter_list</span>
            <span id="summary-cname-icon" class="text-muted material-symbols-outlined summary-sort-icon d-none">sort</span>${
              i18.species[0]
            }</th>
            ${showIUCN ? '<th scope="col"></th>' : ""}
            <th id="summary-count" class="text-end" scope="col"><span id="summary-count-icon" class="text-muted material-symbols-outlined summary-sort-icon d-none">sort</span>${
              i18.detections
            }</th>
            <th id="summary-calls" class="text-end" scope="col"><span id="summary-calls-icon" class="text-muted material-symbols-outlined summary-sort-icon d-none">sort</span>${
              i18.calls
            }</th>
            </tr>
            </thead><tbody id="speciesFilter">`
    : "";
  let selectedRow = null;
  const i18nIUCN = i18n.get(i18n.IUCNLabel);
  const selectedSpecies =
      active !== undefined ? summary[active - 1]?.cname ?? "" : filterSpecies;
  for (let i = 0; i < summary.length; i++) {
    const item = summary[i];
    const selected = (active !== undefined ? i + 1 === active : item.cname === filterSpecies)
      ? " text-warning"
      : "";
    if (selected) selectedRow = i + 1;
    const pointer = finished ? 'pointer' : 'not-allowed'
    summaryHTML += `<tr tabindex="-1" class="${selected}">
                ${showImage ? `<td scope="col"><img src="img/not-found.png" 
                  data-sname="${utils.escapeHTML(item.sname)}" 
                  data-cname="${utils.escapeHTML(item.cname)}" 
                  style="height: 40px;width: 60px; cursor: pointer;" 
                  alt="${utils.escapeHTML(item.cname)}"></td>` : ""
                }
                <td class="max">${iconizeScore(item.max)}</td>
                <td class="cname ${pointer}"><span class="cname">${item.cname}</span> <br><i>${item.sname}</i></td>`;

    if (showIUCN) {
      const species = IUCNtaxonomy[item.sname] || item.sname;
      const record = IUCNCache[species];
      // there might not be a record...
      const iucn = record?.scopes.find(
        (obj) => obj.scope === config.detect.iucnScope
      );
      const status = iucn?.status || "NA";
      const url = iucn?.url
        ? "https://www.iucnredlist.org/species/" + iucn.url
        : null;
      summaryHTML += `<td class="text-end"><a id="iucn-link-${
        item.sname
      }" title="${i18nIUCN[status]}" 
                        class="d-inline-block p-1 w-100 rounded text-decoration-none text-center ${
                          IUCNMap[status]
                        } ${!url ? "disabled-link" : ""}"
                        href="${
                          url || "#"
                        }" target="_blank"> ${status}</a></td>`;
    }
    summaryHTML += `<td class="text-end">${item.count}</td>
                    <td class="text-end">${item.calls}</td>
                    </tr>`;
  }
  summary.length && (summaryHTML += "</tbody></table>");
  // Get rid of flicker...
  const old_summary = DOM.summaryTable;
  const fragment = document.createDocumentFragment(); // Create a document fragment
  const tempDiv = document.createElement("div"); // Temporary container for parsing

  // Parse the new HTML into DOM nodes
  tempDiv.innerHTML = summaryHTML;
  // Move parsed child nodes into the fragment
  Array.from(tempDiv.childNodes).forEach((node) => fragment.appendChild(node));
  /**
   * Insert the prepared summary, refresh its controls, and scroll to the selected species.
   * @param {DocumentFragment} fragment - Summary nodes consumed by the table replacement.
   */
  const finaliseSummary = (fragment) => {
    old_summary.querySelectorAll("img").forEach((img) => {
      bootstrap.Popover.getInstance(img)?.dispose();
    });
    old_summary.replaceChildren(fragment);
    showSummarySortIcon();
    setAutocomplete(selectedRow ? selectedSpecies : "");
    updatePagination(selectedSpecies);

    // Scroll to the selected species
    if (selectedRow) {
      const table = document.getElementById("resultSummary");
      table.rows[selectedRow].scrollIntoView({
        behavior: "instant",
        block: "center",
      });
    }
  };
  const token = (updateSummary.seq = (updateSummary.seq || 0) + 1);
  if (showImage) {
    loadSummaryImages(fragment)
      .then((f) => (finished ? initialiseImagePopovers(f) : f))
      .catch((err) => { console.warn("Summary image setup failed", err); return fragment; })
      .then((f) => { if (token === updateSummary.seq) finaliseSummary(f); });
  } else {
    finaliseSummary(fragment);
  }
};



/**
 * Finalizes result rendering and ensures an appropriate result row is activated in the UI.
 *
 * Replaces the results table with the prepared content, clears analysis state, updates sorting and label indicators, and activates (and scrolls to) a result row determined by the provided options or current table state. Also refreshes the filename panel and pagination display as needed.
 *
 * @param {Object} [options={}] - Options controlling which result row to activate.
 * @param {number} [options.active] - Zero-based row index to activate; if not present the function will use `select` or the current/first row.
 * @param {*} [options.select] - Value used to locate a row via the selection helper; used when `active` is not provided.
 */
function onResultsComplete({ active = undefined, select = undefined } = {}) {
  PREDICTING = false; powerSave(false);
  disableSettingsDuringAnalysis(false);
  DOM.resultTable.replaceWith(resultsBuffer.cloneNode(true));
  resultsBuffer.textContent = "";
  const table = DOM.resultTable;
  utils.showElement(["resultTableContainer", "resultsHead"], false);
  const labelSort = document.getElementById("sort-label");
  if (labelSort) {
    labelSort.classList.toggle("text-warning", STATE.labelFilters?.length > 0);
    if (!labelSort.querySelector("span.fs-6")) {
      const span = document.createElement("span");
      span.className = "material-symbols-outlined fs-6";
      span.textContent = "menu_open";
      labelSort.appendChild(span);
      span.classList.add(`${STATE.isMember ? "text-muted" : "locked"}`);
    }
  }
  // Set active Row
  if (active) {
    // Refresh node and scroll to active row:
    activeRow = table.rows[active];
    if (!activeRow) {
      // because: after an edit the active row may not exist
      const rows = table.querySelectorAll("tr.daytime, tr.nighttime");
      if (rows.length) {
        activeRow = rows[rows.length - 1];
      }
    }
  } else if (select) {
    const row = getRowFromStart(table, select);
    activeRow = table.rows[row];
  } else {
    // if (STATE.mode === 'analyse') {
    activeRow = table.querySelector(".table-active");
    if (!activeRow) {
      // Select the first row
      activeRow = table.querySelector("tr:first-child");
    }
  }

  if (activeRow) {
    utils.waitFor(() => STATE.fileLoaded).then(() => activeRow?.click());
  }
  renderFilenamePanel();
  activateResultSort();
  spec.adjustDims();
  STATE.paginationPending && pagination.show();
}


/**
 * Returns the index of the first table row whose parsed start time matches the specified value.
 *
 * @param {HTMLTableElement} table - The table to search.
 * @param {number} start - The start time to match.
 * @returns {number|undefined} The index of the matching row, or undefined if not found.
 */
function getRowFromStart(table, start) {
  for (var i = 0; i < table.rows.length; i++) {
    const row = table.rows[i];
    const startTime = unpackNameAttr(row).start || 0;

    // Check if the second value matches the 'select' variable
    if (parseFloat(startTime) === start) {
      return i;
    }
  }
}

/**
 * Finalizes the audio analysis process by updating application state, restoring UI controls, and logging diagnostics.
 *
 * Resets prediction status, re-enables settings, updates analysis completion state, and manages menu item availability based on whether disk records exist. Hides the progress indicator. If not in quiet mode, logs analysis duration and rate, tracks relevant events, updates diagnostics, and displays a completion notification.
 *
 * @param {Object} options - Analysis completion options.
 * @param {boolean} options.quiet - If true, suppresses diagnostic tracking and notifications.
 */
function onAnalysisComplete({ quiet }) {
  PREDICTING = false; powerSave(false);
  STATE.analysisDone = true;
  disableSettingsDuringAnalysis(false);
  STATE.diskHasRecords && utils.enableMenuItem(["explore", "charts"]);
  if (quiet) {
    displayProgress({percent: 100, text:''});
    return;
  }
  // DIAGNOSTICS:
  t1_analysis = Date.now();
  const analysisTime = ((t1_analysis - t0_analysis) / 1000).toFixed(2);
  const duration = STATE.selection
    ? STATE.selection.end - STATE.selection.start
    : DIAGNOSTICS["Audio Duration"];
  const rate = duration / parseFloat(analysisTime);
  if (rate > 10_000) return // must be a database fetch - skip the diagnostics which are only relevant to audio analysis
  const backend = config.models[config.selectedModel].backend;
  const event = `${config.selectedModel}-${backend}`
  trackEvent(
      {uuid:config.UUID, event, action:"Audio Duration", name: backend, value:Math.round(duration), version: config.VERSION}
  );
  if (!STATE.selection) {
    trackEvent(
      {uuid: config.UUID, event, action: "Analysis Rate", name: backend, value: parseInt(rate), version: config.VERSION}
    );
    trackEvent(
      {uuid: config.UUID, event, action: "Analysis Duration", name: backend, value: parseInt(analysisTime), version: config.VERSION}
    );
    DIAGNOSTICS["Analysis Duration"] = utils.formatDuration(analysisTime);
    DIAGNOSTICS["Analysis Rate"] =
      rate.toFixed(0) + "x faster than real time performance.";
    generateToast({ message: "complete" });
    displayProgress({percent: 100});
    activateResultSort();
  }
}

// function removeNoEntry() {
//   const summarySpecies = DOM.summary.querySelectorAll(".cname");
//   summarySpecies.forEach((row) => {row.classList.replace("not-allowed","pointer")} );
// }

/**
 * Refreshes the UI summary view after summary data is available, applying an optional species filter, updating the summary table rows and hover styling, and enabling or disabling related menu actions.
 * A nonempty summary schedules a table replacement with image popovers; this function
 * returns before that replacement completes. An empty summary leaves the table unchanged.
 *
 * @param {Object} options - Parameters for updating the summary view.
 * @param {string} [options.filterSpecies] - Common name to highlight and use for pagination; all summary rows remain visible.
 * @param {Array} [options.summary=[]] - Array of summary records to render in the summary table.
 */
function onSummaryComplete({ filterSpecies = undefined, summary = [], active }) {
  const menuItems = [
      "saveLabels",
      "saveCSV",
      "save-eBird",
      "save-summary",
      "save-Raven"
    ];
  
  if (summary.length) {
    updateSummary({ 
      summary: summary,
      filterSpecies:filterSpecies,
      active,
      finished: true 
    });
    STATE.mode === 'analyse' && menuItems.push("save2db")
    utils.enableMenuItem(menuItems);
    // Add hover to the summary
    const summaryNode = document.getElementById("resultSummary");
    summaryNode?.classList.add("table-hover");
  } else {
    utils.disableMenuItem(menuItems);
  }
  if (!PREDICTING || STATE.mode !== "analyse") activateResultSort();    
  if (STATE.currentFile) utils.enableMenuItem(["analyse"]);
}



/**
 * Toggle the species filter from a click on the summary table.
 *
 * When a summary row is clicked, either clear an existing species filter (if the
 * row was active) or activate a new species filter by highlighting the row,
 * setting the autocomplete value, updating pagination, refreshing filtered
 * results, and resetting UI components without clearing the summary, pagination,
 * or current result listings.
 *
 * @param {Event} e - Click event originating from the summary table row.
 */
function speciesFilter(e) {
  if (
    PREDICTING ||
    ["TBODY", "TH", "DIV"].includes(e.target.tagName) ||
    window.getSelection().toString()
  )
    return; // on Drag or clicked header
  let species;
  // Am I trying to unfilter?
  if (e.target.closest("tr").classList.contains("text-warning")) {
    e.target.closest("tr").classList.remove("text-warning");
  } else {
    //Clear any highlighted rows
    const tableRows = DOM.summary.querySelectorAll("tr");
    tableRows.forEach((row) => row.classList.remove("text-warning"));
    // Add a highlight to the current row
    e.target.closest("tr").classList.add("text-warning");
    // Clicked on unfiltered species
    species = getSpecies(e.target);
  }
  setAutocomplete(species);
  updatePagination(species);
  filterResults({ updateSummary: false });
  resetResults({
    clearSummary: false,
    clearPagination: false,
    clearResults: false,
  });
}

function setAutocomplete(species) {
  if (isExplore()) {
    const autoComplete = document.getElementById("bird-autocomplete-explore");
    autoComplete.value = species || "";
  }
}

/**
 * Render a single detection row into the results table and update table headers, pagination, and related UI state.
 *
 * When called with index === 1 this ensures the results table header is initialized or reset.
 * Adds pagination entries when results exceed the configured page limit and skips rendering rows beyond that limit for non-database results.
 *
 * @param {Object} options - Rendering options.
 * @param {number} [options.index=1] - Sequential index of the detection within the current result set.
 * @param {Object} [options.result={}] - Detection record (e.g., `timestamp`, `position`, `sname`, `cname`, `score`, `label`, `reviewed`, `model`, `modelID`, `count`, `callCount`, `comment`, `isDaylight`, `active`, `end`).
 * @param {*} [options.file] - Associated audio file reference used for buffer/navigation updates.
 * @param {boolean} [options.isFromDB=false] - If true, treat the result as originating from the database (affects pagination and rendering limits).
 * @param {boolean} [options.selection=false] - If true, render for a selection-specific view (hides per-row UI elements and avoids storing prediction state).
 */

async function renderResult({
  index = 1,
  result = {},
  file = undefined,
  isFromDB = false,
  selection = false,
}) {
  let tr = "";
  if (index <= 1) {
    if (selection) {
      const selectionTable = document.getElementById(
        "selectionResultTableBody"
      );
      selectionTable.textContent = "";
    } else {
      // if (!isFromDB) {
      //     resetResults({clearResults: false, clearSummary: false, clearPagination: false});
      // }
      const i18 = i18n.get(i18n.Headings);
      // const fragment = new DocumentFragment();
      DOM.resultHeader.innerHTML = `
                <tr class="text-nowrap">
                    <th id="sort-time" class="time-sort col text-start timeOfDay" title="${i18.time[1]}"><span class="text-muted material-symbols-outlined time-sort-icon d-none">sort</span> ${i18.time[0]}</th>
                    <th id="sort-position" class="time-sort text-start timestamp" title="${i18.position[1]}"><span class="text-muted material-symbols-outlined time-sort-icon d-none">sort</span> ${i18.position[0]}</th>
                    <th id="confidence-sort" class="text-start" title="${i18.species[1]}"><span class="text-muted material-symbols-outlined species-sort-icon d-none">sort</span> ${i18.species[0]}</th>
                    <th class="text-end">${i18.calls}</th>
                    <th id="sort-label" class="col pointer"><span class="text-muted material-symbols-outlined meta-sort-icon d-none">sort</span> ${i18.label}</th>
                    <th id="sort-comment" class="col pointer text-end"><span class="text-muted material-symbols-outlined meta-sort-icon d-none">sort</span> ${i18.notes}</th>
                    <th id="sort-reviewed" class="col pointer text-end"><span class="text-muted material-symbols-outlined meta-sort-icon d-none">sort</span>${i18.reviewed}</th>
                    <th id="sort-model" class="col pointer text-end"><span class="text-muted material-symbols-outlined meta-sort-icon d-none">sort</span>${i18.model || 'Model'}</th>
                </tr>`;
      setTimelinePreferences();
      // DOM.resultHeader.innerHTML = fragment;
    }
    utils.showElement(["resultTableContainer", "resultsHead"], false);
    // If  we have some results, let's update the view in case any are in the window
    if (
      config.specDetections &&
      !isFromDB &&
      !STATE.selection
    )
      postBufferUpdate({ file, begin: STATE.windowOffsetSecs });
  } else if (!isFromDB && index % (config.limit + 1) === 0) {
    pagination.add(index);
  }
  if (!isFromDB && index > config.limit) {
    return;
  } else {
    const {
      timestamp,
      position,
      active,
      sname,
      cname,
      score,
      label,
      tagID,
      comment,
      end,
      count,
      callCount,
      isDaylight,
      reviewed,
      modelID
    } = result;
    let model = result.model;
    const isBatpack = /batpack/i.test(model ?? "");
    const isBN3 = /birdnet.+/i.test(model ?? "");
    let bn3Badge = '';

    const modelName = isBatpack
      ? "Bats"
      : config.models[model]
      ? utils.escapeHTML(config.models[model].displayName)
      : model === 'birdnet3' ? 'BirdNET+ (preview 3.1)' : 'User';

    if (isBN3) {
      model = model.slice(0, -1);
      bn3Badge = '<span class="position-absolute top-0 start-100 translate-middle badge rounded-pill text-dark fs-5 p-0">+</span>';
    }
    const logo = isBatpack
      ? "batpack"
      : ['birdnet', 'nocmig', 'chirpity', 'perch', 'nighthawk', 'user'].includes(model)
        ? model
        : 'custom';

    const dayNight = isDaylight ? "daytime" : "nighttime";
    const commentHTML = comment
      ? `<span title="${comment.replaceAll(
          '"',
          "&quot;"
        )}" class='material-symbols-outlined pointer'>comment</span>`
      : "";

    const reviewHTML = reviewed
      ? `<span class='material-symbols-outlined'>check_small</span>`
      : "";
    // store result for feedback function to use
    if (!selection) predictions.set(index, result);
    // Format date and position for  UI
    const date = new Date(timestamp);
    const UI_timestamp = date.toLocaleString(
      undefined,
      STATE.dataFormatOptions
    );
    const spliceStart = position < 3600 ? 14 : 11;
    const UI_position = new Date(position * 1000)
      .toISOString()
      .substring(spliceStart, 23);
    const showTimeOfDay = config.timeOfDay ? "" : "d-none";
    const showTimestamp = config.timeOfDay ? "d-none" : "";
    const activeTable = active ? "table-active" : "";
    const labelHTML =
      Number.isInteger(tagID) && label
        ? `<span class="badge text-bg-${
            STATE.labelColors[tagID % STATE.labelColors.length]
          } rounded-pill">${label}</span>`
        : "";
    const hide = selection ? "d-none" : "";
    const countIcon =
      count > 1
        ? `<span class="circle" title="Click to view the ${count} detections at this timecode">${count}</span>`
        : "";
    tr += `<tr tabindex="-1" id="result${index}" name="${file}|${position}|${
      end || position + 3
    }|${sname}|${cname}|${score}|${modelID}" class='${activeTable} border-top border-2 border-secondary ${dayNight}'>
            <td class='text-start timeOfDay ${showTimeOfDay}'>${UI_timestamp}</td>
            <td class="text-start timestamp ${showTimestamp}">${UI_position} </td>
            <td name="${cname}" class='text-start cname'>
            <span class="cname">${cname}</span> ${countIcon} ${iconizeScore(
      score
    )}
            </td>
            <td class="text-end call-count ${hide}">${callCount || "1"} </td>
            
            <td class="label ${hide}">${labelHTML}</td>
            <td class="comment text-end ${hide}">${commentHTML}</td>
            <td class="reviewed text-end ${hide}">${reviewHTML}</td>
            <td class="text-end"><span class="position-relative me-1"><img class="model-logo" src="img/icon/${logo}_logo.png" title="${modelName}" alt="${modelName}">${bn3Badge}</span></td>
            </tr>`;
  }
  updateResultTable(tr, isFromDB, selection);
}

let resultsBuffer = document.getElementById("resultTableBody").cloneNode(false),
  detectionsModal;
const detectionsModalDiv = document.getElementById("detectionsModal");

detectionsModalDiv.addEventListener("hide.bs.modal", (e) => {
  worker.postMessage({ action: "update-state", selection: undefined });
});

const updateResultTable = (row, isFromDB, isSelection) => {
  const table = isSelection
    ? document.getElementById("selectionResultTableBody")
    : document.getElementById("resultTableBody");
  if (isFromDB && !isSelection) {
    resultsBuffer.lastElementChild
      ? resultsBuffer.lastElementChild.insertAdjacentHTML("afterend", row)
      : (resultsBuffer.innerHTML = row);
  } else {
    if (isSelection) {
      if (!detectionsModal || !detectionsModal._isShown) {
        detectionsModal = new bootstrap.Modal("#detectionsModal", {
          backdrop: "static",
        });
        detectionsModal.show();
      }
    }
    table.lastElementChild
      ? table.lastElementChild.insertAdjacentHTML("afterend", row)
      : (table.innerHTML = row);
  }
};

const isExplore = () => {
  return STATE.mode === "explore";
};

/**
 * Updates the global clickedIndex to the row index of the nearest table row ancestor of the given element.
 *
 * If the element is not within a table row, clickedIndex is set to null.
 *
 * @param {HTMLElement} target - The element from which to start the search for a table row.
 */

function setClickedIndex(target) {
  const clickedNode = target.closest("tr");
  clickedIndex = clickedNode?.rowIndex;
}

const deleteSpeciesByConfidence = (species, confidence, modelID) => {
  if (!(STATE.resultsSortOrder.includes("score") && isSpeciesViewFiltered())) return;
  const { start, end } = STATE.mode === "explore" ? STATE.explore.range : {};
  worker.postMessage({
    action: "delete-confidence",
    start,
    end,
    species,
    confidence,
    modelID
  });
  // const currentRow = activeRow.rowIndex;
  // const table = document.getElementById("resultTableBody");
  // for (let i = table.rows.length - 1; i >= currentRow; i--) {
  //   table.deleteRow(i);
  // }
  filterResults();
}


const deleteRecord = (e) => {
  if (! (STATE.fileLoaded && activeRow)) return;
  let target = activeRow;
  setClickedIndex(target);
  // If there is no row (deleted last record and hit delete again):
  if (clickedIndex === -1 || clickedIndex === undefined) return;
  const { species, start, end, confidence, file, setting, modelID } = addToHistory(target);
  if (e?.shiftKey) {
    deleteSpeciesByConfidence(species, confidence, modelID);
    return;
  }
  worker.postMessage({
    action: "delete",
    file,
    start,
    end,
    species,
    speciesFiltered: isSpeciesViewFiltered(),
    modelID
  });
  // Clear the record in the UI
  // there may be no records remaining (no index)
  setting.deleteRow(clickedIndex);
  setting.rows[clickedIndex]?.click();
};

const deleteSpecies = (target) => {
  const row = target.closest("tr");
  worker.postMessage({
    action: "delete-species",
    species: getSpecies(target),
    active: row.rowIndex,
    speciesFiltered: isSpeciesViewFiltered(),
  });
  // Clear the record in the UI
  const table = document.getElementById("resultSummary");
  const rowClicked = row.rowIndex;
  table.deleteRow(rowClicked);
  const resultTable = document.getElementById("resultTableBody");
  resultTable.innerHTML = "";
  // Highlight the next row
  const newRow = table.rows[rowClicked];
  newRow?.click();
};

function sendFile(mode, result) {
  let start, end, filename;
  if (result) {
    start = result.position;
    end = result.end || start + 3;
    const dateArray = new Date(result.timestamp).toString().split(" ");
    const datetime = dateArray.slice(0, 5).join(" ");
    const species = result.cname.replaceAll("/", " - ");
    filename = `${species}_${datetime}.${config.audio.format}`;
  } else if (start === undefined) {
    if (STATE.activeRegion.start) {
      start = STATE.activeRegion.start + STATE.windowOffsetSecs;
      end = STATE.activeRegion.end + STATE.windowOffsetSecs;
    } else {
      start = 0;
      end = STATE.currentBuffer.duration;
    }
    const dateArray = new Date(STATE.fileStart + start * 1000)
      .toString()
      .split(" ");
    const dateString = dateArray.slice(0, 5).join(" ");
    filename = dateString + "." + config.audio.format;
  }

  let metadata = {
    lat: parseFloat(config.latitude),
    lon: parseFloat(config.longitude),
    Artist: "Chirpity " + VERSION.toString(),
  };
  if (result) {
    const date = new Date(result.timestamp);
    metadata = {
      ...metadata,
      //filename: result.file,
      Genre: result.sname.split(" ")[0],
      Title: `${result.cname} - ${result.sname}`,
      Track: parseInt(result.score),
      Year: date.getFullYear(),
    };
  }

  if (mode === "save") {
    worker.postMessage({
      action: "save",
      start: start,
      file: STATE.currentFile,
      end: end,
      filename: filename,
      metadata: metadata,
    });
  } else {
    if (!config.seenThanks) {
      generateToast({ message: "feedback" });
      config.seenThanks = true;
      updatePrefs("config.json", config);
    }
    worker.postMessage({
      action: "post",
      start: start,
      file: STATE.currentFile,
      end: end,
      defaultName: filename,
      metadata: metadata,
      mode: mode,
    });
  }
}

const iconDict = {
  guess:
    '<span class="confidence-row"><span class="confidence bar" style="flex-basis: --%; background: grey">--%</span></span>',
  low: '<span class="confidence-row"><span class="confidence bar" style="flex-basis: --%; background: rgba(255,0,0,0.5)">--%</span></span>',
  medium:
    '<span class="confidence-row"><span class="confidence bar" style="flex-basis: --%; background: #fd7e14">--%</span></span>',
  high: '<span class="confidence-row"><span class="confidence bar" style="flex-basis: --%; background: #198754">--%</span></span>',
  confirmed:
    '<span class="material-symbols-outlined" title="Manual Record">person_add</span>',
};

const iconizeScore = (score) => {
  score = Math.round(score/10);
  const tooltip = score.toString();
  if (score < 50) return iconDict["guess"].replaceAll("--", tooltip);
  else if (score < 65) return iconDict["low"].replaceAll("--", tooltip);
  else if (score < 85) return iconDict["medium"].replaceAll("--", tooltip);
  else if (score <= 100) return iconDict["high"].replaceAll("--", tooltip);
  else return iconDict["confirmed"];
};

// File menu handling

const exportAudio = () => {
  let result;
  if (activeRow && STATE.activeRegion.label) {
    setClickedIndex(activeRow);
    result = predictions.get(clickedIndex);
  }
  sendFile("save", result);
};

/**
 * Loads and localizes a modal's HTML content based on the specified filename and locale.
 *
 * For certain help files ("usage", "settings", "ebird", "training"), loads a locale-specific HTML file directly. For other files, loads the base HTML and applies localization by replacing element contents using a corresponding JSON file if available. Returns the localized HTML as a string, or the original HTML if localization data is missing. Returns null if an error occurs.
 *
 * @param {string} filename - The base name of the modal or help file to load.
 * @param {string} locale - The locale code (e.g., "en", "de") for localization.
 * @returns {Promise<string|null>} The localized HTML content as a string, or null if loading fails.
 */
async function localiseModal(filename, locale) {
  try {
    // Fetch the HTML file
    if (["usage", "settings", "ebird", "training"].includes(filename)) {
      filename = `Help/${filename}.${locale}.html`;
      const htmlResponse = await fetch(filename);
      if (!htmlResponse.ok)
        throw new Error(`Failed to load HTML file: ${filename}`);
      return await htmlResponse.text();
    }
    // Put the filename into its path:
    filename = `Help/${filename}.html`;
    const htmlResponse = await fetch(filename);
    if (!htmlResponse.ok)
      throw new Error(`Failed to load HTML file: ${filename}.html`);

    const htmlContent = await htmlResponse.text();

    // Try fetching the localisation JSON file
    let localisationData = {};
    try {
      // Fetch the localisation JSON file
      const basename = p.basename(filename, ".html");
      const jsonResponse = await fetch(
        p.join("I18n", `${basename}.${locale}.json`)
      );
      if (jsonResponse.ok) {
        localisationData = await jsonResponse.json();
      } else {
        console.warn(
          `JSON file not found: ${filename} parsed to ${locale}.json`
        );
        return htmlContent; // Return unmodified HTML if JSON not found
      }
    } catch (error) {
      console.warn(
        `Failed to fetch JSON file: ${filename} parsed to ${locale}.json`,
        error
      );
      return htmlContent; // Return unmodified HTML if JSON fetch fails
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlContent, "text/html");

    // Update elements in the parsed HTML
    for (const key in localisationData) {
      if (localisationData.hasOwnProperty(key)) {
        const element = doc.getElementById(key);
        if (element) {
          element.innerHTML = Array.isArray(localisationData[key])
            ? localisationData[key].join("<br>")
            : localisationData[key];
        }
      }
    }

    // Return the modified HTML content as a string
    return doc.documentElement.outerHTML;
  } catch (error) {
    console.error("Localisation Error:", error.message);
    return null; // Return null if there was an error
  }
}

const populateHelpModal = async (file, label) => {
  document.getElementById("helpModalLabel").textContent = label;
  let locale = config.locale;
  locale = STATE.translations.includes(locale) ? locale : "en";
  const response = await localiseModal(file, locale);
  document.getElementById("helpModalBody").innerHTML = response;
  const help = new bootstrap.Modal(document.getElementById("helpModal"));
  document.removeEventListener("show.bs.modal", replaceCtrlWithCommand);
  document.addEventListener("show.bs.modal", replaceCtrlWithCommand);
  help.show();
};

function _replaceTextInTitleAttributes() {
  // Select all elements with title attribute in the body of the web page
  const elementsWithTitle = document.querySelectorAll("[title]");

  // Iterate over each element with title attribute
  elementsWithTitle.forEach((element) => {
    // Replace 'Ctrl' with ⌘ in the title attribute value
    element.title = element.title.replaceAll("Ctrl", "⌘");
  });
}

function _replaceTextInTextNode(node) {
  node.nodeValue = node.nodeValue.replaceAll("Ctrl", "⌘");
}

function replaceCtrlWithCommand() {
  if (isMac) {
    // Select all text nodes in the body of the web page
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      null,
      false
    );
    const nodes = [];
    let node;

    // Iterate over each text node
    while ((node = walker.nextNode())) {
      nodes.push(node);
    }

    // Replace 'Ctrl' with ⌘ in each text node
    nodes.forEach((node) => _replaceTextInTextNode(node));

    // Replace 'Ctrl' with ⌘ in title attributes of elements
    _replaceTextInTitleAttributes();
  }
}

/**
 * Render and show the included/excluded species modal for the active list.
 *
 * The modal records `included` for later export and filters the visible tab as
 * the user types in its search field.
 *
 * @param {Object} options - Species-list details.
 * @param {Object[]} options.included - Included species displayed and retained for export.
 * @param {Object[]} [options.excluded] - Excluded species, if that tab is available.
 * @param {string} [options.place] - Location name used in the list explanation.
 * @returns {Promise<void>} Resolves after the modal is displayed.
 */
const populateSpeciesModal = async ({included, excluded, place}) => {
  const i18 = i18n.get(i18n.SpeciesList);
  const headings = i18n.get(i18n.Headings);
  i18.search = headings.search;
  const current_file_text =
    STATE.week !== -1 && STATE.week
      ? utils.interpolate(i18.week, { week: STATE.week })
      : "";
  let model = config.models[config.selectedModel].displayName;
  const localBirdsOnly =
    config.local && config.selectedModel === "birdnet" && config.list === "nocturnal"
      ? i18.localBirds
      : "";
  let species_filter_text = "",
    location_filter_text = "";
  if (config.list === "location") {
    const weekSpecific = config.useWeek ? i18.weekSpecific : "";
    species_filter_text = utils.interpolate(i18.threshold, {
      weekSpecific: weekSpecific,
      speciesThreshold: config.speciesThreshold,
    });
    location_filter_text = utils.interpolate(i18.location, {
      place: place,
      current_file_text: current_file_text,
      species_filter_text: species_filter_text,
    });
  }
  const includedList = generateBirdIDList(included);
  const internalModel = config.selectedModel;
  const classes = ["birdnet+", "perch v2"].includes(internalModel) ? config.detect.classes.join(', ') : "";
  const classesText = ["birdnet+", "perch v2"].includes(internalModel) && ["nocturnal", "location", "birds"].includes(config.list) 
    ? utils.interpolate(i18.classesText, { classes: classes }) : "";
  const depending =
    config.useWeek &&
    config.list === "location" &&
    (STATE.week === -1 || !STATE.week)
      ? i18.depending
      : "";
  const listLabel = i18n.get(i18n.Lists)[config.list];
  const includedContent = utils.interpolate(i18.included, {
    model: model,
    listInUse: listLabel,
    location_filter_text: location_filter_text,
    localBirdsOnly: localBirdsOnly,
    classesText,
    upTo: i18.upTo,
    count: included.length,
    depending: depending,
    includedList: includedList,
  });
  let excludedContent = "", disable = "";
  if (excluded) {
    const excludedList = generateBirdIDList(excluded);

    excludedContent = utils.interpolate(i18.excluded, {
      excludedList: excludedList,
      excludedCount: excluded.length,
      cname: i18.cname,
      sname: i18.sname,
    });
  } else {
    disable = " disabled";
  }
let modalContent = `
    <div class="d-flex align-items-start justify-content-between">
        <ul class="nav nav-tabs" id="myTab" role="tablist">
            <li class="nav-item" role="presentation">
                <button class="nav-link active"
                    id="included-tab"
                    data-bs-toggle="tab"
                    data-bs-target="#included-tab-pane"
                    type="button"
                    role="tab"
                    aria-controls="included-tab-pane"
                    aria-selected="true">
                    ${i18.includedButton}
                </button>
            </li>
            <li class="nav-item" role="presentation">
                <button class="nav-link"
                    id="excluded-tab"
                    data-bs-toggle="tab"
                    data-bs-target="#excluded-tab-pane"
                    type="button"
                    role="tab"
                    aria-controls="excluded-tab-pane"
                    aria-selected="false"
                    ${disable}>
                    ${i18.excludedButton}
                </button>
            </li>
        </ul>

        <div class="input-group ms-3 me-3" style="width: 250px;">
            <input type="search"
                id="species-search"
                class="form-control"
                placeholder="&#x1F50E; ${i18.search}"
                aria-label="Search species">
        </div>
    </div>

    <div class="tab-content" id="included-tabs">
        <div class="tab-pane fade show active"
            id="included-tab-pane"
            role="tabpanel"
            aria-labelledby="included-tab"
            tabindex="0"
            style="max-height: 50vh; overflow: auto">
            ${includedContent}
        </div>

        <div class="tab-pane fade"
            id="excluded-tab-pane"
            role="tabpanel"
            aria-labelledby="excluded-tab"
            tabindex="0"
            style="max-height: 50vh; overflow: auto">
            ${excludedContent}
        </div>
    </div>
`;

document.getElementById("speciesModalBody").innerHTML = modalContent;

document.getElementById("species-search").addEventListener("input", (event) => {
    const search = event.target.value.trim().toLowerCase();

    const activePane = document.querySelector("#included-tabs .tab-pane.active");

    if (!activePane) return;

    activePane.querySelectorAll("tbody>tr").forEach((item) => {
        item.classList.toggle(
            "d-none",
            search && !item.textContent.toLowerCase().includes(search)
        );
    });
});
  document.getElementById("speciesModalLabel").textContent = i18.title;
  const species = new bootstrap.Modal(document.getElementById("speciesModal"));
  species.show();
  STATE.includedList = included;
};

/**
 * Save the current included species list as a plain-text CSV file and start a download named "species_list.csv".
 *
 * Each line contains the species scientific name and common name separated by a comma.
 */
function exportSpeciesList() {
  const included = STATE.includedList;
  // Create a blob containing the content of included array
  const content = included
    .map((item) => `${item.sname},${item.cname}`)
    .join("\n");
  const blob = new Blob([content], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "species_list.csv";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Update the nocmig control's icon, tooltip, and checked state to reflect the given mode.
 *
 * @param {boolean|'day'} on - Mode to set: `true` enables nocmig (night mode), `false` disables it, `'day'` enables day mode styling.
 */
function setNocmig(on = config.detect.nocmig) {
  const i18 = i18n.get(i18n.Titles);
  const btn = DOM.nocmigButton;
  if (on === 'day') {
    btn.textContent = "wb_sunny";
    btn.title = i18.nocmigDay;
    btn.classList.add("text-warning");
    btn.classList.remove("text-info");
  } else if (on) {
    btn.textContent = "nights_stay";
    btn.title = i18.nocmigNight;
    btn.classList.add("text-info");
    btn.classList.remove("text-warning");
  } else {
    btn.textContent = "bedtime_off";
    btn.title = i18.nocmigOff;
    btn.classList.remove("text-info","text-warning");
  }
  const checked = on === true;
  DOM.nocmig.checked = checked;
}

const changeNocmigMode = () => {
  const modes = [true, 'day', false]
  let nocmigMode = config.detect.nocmig;
  const index = (modes.indexOf(nocmigMode) + 1) % modes.length
  nocmigMode = modes[index]
  setNocmig(nocmigMode);
  worker.postMessage({
    action: "update-state",
    detect: { nocmig: nocmigMode },
    globalOffset: 0,
    filteredOffset: {},
  });
  config.detect.nocmig = nocmigMode;
  updatePrefs("config.json", config);
  if (STATE.analysisDone) {
    resetResults({
      clearSummary: false,
      clearPagination: true,
      clearResults: false,
    });
    filterResults();
  }
};

/**
 * Sends a filter request to the worker to process analysis results if the analysis is complete.
 *
 * This function posts a "filter" action message to the worker using the provided filtering options,
 * which include species filtering criteria, a flag to update the results summary, and optional pagination
 * and range parameters. The filtering is applied only if the analysis has been completed.
 *
 * @param {Object} [options={}] - Filter configuration options.
 * @param {*} [options.species] - Species criterion. When omitted, the current species view is used; an explicitly supplied `undefined` is preserved.
 * @param {boolean} [options.updateSummary=true] - Flag indicating whether to update the summary after filtering.
 * @param {number} [options.offset] - Optional starting index for pagination.
 * @param {number} [options.limit=500] - Maximum number of results to process.
 * @param {Object} [options.range] - Optional constraints to limit the range of filtered results.
 * @param {number} [options.active] - Zero-based result row index to restore.
 * @param {number} [options.summaryActive] - One-based summary row index to restore.
 */
function filterResults({
  species,
  updateSummary = true,
  offset = undefined,
  limit = 500,
  range = undefined,
  active,
  summaryActive
} = {}) {
  // This allows you to pass {species: undefined} and override the default
  const effectiveSpecies = Object.hasOwn(arguments[0] ?? {}, 'species')
    ? species
    : isSpeciesViewFiltered(true);
  STATE.analysisDone &&
    worker.postMessage({
      action: "filter",
      species: effectiveSpecies,
      updateSummary,
      offset,
      limit,
      range,
      active,
      summaryActive
    });
}

/**
 * Disable thread selection for ONNX models using WebGPU.
 */
const updateThreadsSlider = () => {
  const isOnnx = ['perch v2', 'birdnet+'].includes(config.selectedModel);
  const isGPU = config.models[config.selectedModel].backend === 'webgpu';
  DOM.threadSlider.disabled = isOnnx && isGPU;
}

/**
 * Update model-specific settings visibility and availability for the active platform and backend.
 */
const modelSettingsDisplay = () => {
  const model = config.selectedModel;
  const coreMLModel = isCoreMLBirdNETPlus(model);
  enforceCoreMLSettings(model);
  // Sets system options according to model or machine capabilities
  // cf. setListUIState
  const chirpityOnly = document.querySelectorAll(
    ".chirpity-only, .chirpity-only-visible"
  );
  const notOnnx = document.querySelectorAll(".not-onnx-gpu");
  if (!['chirpity', 'nocmig'].includes(config.selectedModel)) {
    // hide chirpity-only features
    chirpityOnly.forEach((element) => {
      // element.classList.add('chirpity-only');
      element.classList.replace("chirpity-only-visible", "chirpity-only");
    });
    DOM.contextAware.checked = false;
    DOM.contextAware.disabled = true;
    config.detect.contextAware = false;
    DOM.contextAwareIcon.classList.add("d-none");
  } else {
    // show chirpity-only features
    chirpityOnly.forEach((element) => {
      element.classList.replace("chirpity-only", "chirpity-only-visible");
    });
    DOM.contextAware.checked = config.detect.contextAware;
    DOM.contextAwareIcon.classList.remove("d-none");
  }
  // Nighthawk
  const notNighthawk = document.querySelectorAll(".not-nh");

  if (config.selectedModel === 'nighthawk'){
    notNighthawk.forEach((element) => {
      element.classList.add("d-none");
    });

  } else {
    notNighthawk.forEach((element) => {
      element.classList.remove("d-none");
    });
  }
  // Hide threads slider for Onnx models
  const backend = config.models[model].backend;
  const onnxGPU = ['birdnet+', 'perch v2'].includes(model) && backend === 'webgpu';
  notOnnx.forEach((element) => element.classList.toggle("d-none", onnxGPU));

  const noMac = document.querySelectorAll(".no-mac");
  isMac && noMac.forEach((element) => element.classList.add("d-none"));
  const nodeOnly = document.querySelectorAll(".node-only");
  nodeOnly.forEach((element) => element.classList.toggle("d-none", !config.hasNode));
  document.querySelectorAll(".coreml-backend-settings").forEach((element) => {
    element.classList.toggle("d-none", coreMLModel || !config.hasNode);
  });
  document.querySelectorAll(".coreml-batch-size-settings").forEach((element) => {
    element.classList.toggle("d-none", coreMLModel);
  });
  // Hide train unless BirdNET (and a member)
  const blockTrain = config.selectedModel !== 'birdnet' || ! STATE.isMember;
  DOM.trainNav.classList.toggle('disabled', blockTrain);
  updateThreadsSlider();
  DOM.windowSize.classList.toggle(
    'd-none',
    coreMLModel || !['birdnet+'].includes(model)
  );
  setClassesUIState();
};

/**
 * Show taxonomic-class filters only for supported model and list combinations.
 */
const setClassesUIState = () => {
  const showClasses = ["birdnet+", "perch v2"].includes(config.selectedModel) 
    && ["location", "birds"].includes(config.list);
  DOM.classes.classList.toggle('d-none', !showClasses);
}

const contextAwareIconDisplay = () => {
  const i18 = i18n.get(i18n.Titles);
  if (config.detect.contextAware) {
    DOM.contextAwareIcon.classList.add("text-warning");
    DOM.contextAwareIcon.title = i18.contextModeOn;
  } else {
    DOM.contextAwareIcon.classList.remove("text-warning");
    DOM.contextAwareIcon.title = i18.contextModeOff;
  }
};

const toggleFilters = () => {
  config.filters.active = !config.filters.active;
  worker.postMessage({
    action: "update-state",
    filters: { active: config.filters.active },
  });
  updatePrefs("config.json", config);
  showFilterEffect();
  filterIconDisplay();
};

const toggleContextAwareMode = () => {
  if (PREDICTING) {
    generateToast({ message: "contextBlocked", type: "warning" });
    return;
  }
  if (['chirpity', 'nocmig'].includes(config.selectedModel))
    config.detect.contextAware = !config.detect.contextAware;
  DOM.contextAware.checked = config.detect.contextAware;
  contextAwareIconDisplay();
  worker.postMessage({
    action: "update-state",
    detect: { contextAware: config.detect.contextAware },
  });
  updatePrefs("config.json", config);
};

const diagnosticMenu = document.getElementById("diagnostics");
diagnosticMenu.addEventListener("click", async function () {
  const backend = config.models[config.selectedModel].backend;
  DIAGNOSTICS["Model"] =
    DOM.modelToUse.options[DOM.modelToUse.selectedIndex].text;
  DIAGNOSTICS["Backend"] = backend.replace('tensorflow', 'CPU');
  DIAGNOSTICS["Batch size"] = config[backend].batchSize;
  DIAGNOSTICS["Threads"] = config[backend].threads;
  DIAGNOSTICS["Context"] = config.detect.contextAware;
  DIAGNOSTICS["List"] = config.list;
  let diagnosticTable = "<table class='table-hover table-striped p-2 w-100'>";
  for (let [key, value] of Object.entries(DIAGNOSTICS)) {
    if (key === "Audio Duration") {
      // Format duration as days, hours,minutes, etc.
      value = utils.formatDuration(value);
    }
    if (key === "UUID") {
      diagnosticTable += `<tr><th scope="row">${key}</th><td id="uuid">${value} 
                    <span id ="copy-uuid" data-bs-toggle="tooltip" data-bs-placement="right" title="Copy to clipboard" 
                    class="material-symbols-outlined text-secondary"> content_copy</span></td></tr>`;
    } else {
      diagnosticTable += `<tr><th scope="row">${key}</th><td>${value}</td></tr>`;
    }
  }
  diagnosticTable += "</table>";
  document.getElementById("diagnosticsModalBody").innerHTML = diagnosticTable;
  const testModal = new bootstrap.Modal(
    document.getElementById("diagnosticsModal")
  );
  testModal.show();
});

/**
 * Updates the UI sort indicators based on the current sort configuration.
 *
 * Adjusts the visibility and styling of time, species, and metadata sort icons within the header element
 * according to the global sort settings. When score-based sorting is active, time icons are hidden while species
 * icons reflect the sort order by toggling the "flipped" class for ascending order. Metadata sort icons are similarly
 * updated based on the active metadata sort field and direction. Additionally, the header's background style is
 * updated, and the summary sort indicator is refreshed via showSummarySortIcon().
 *
 * Global State Dependencies:
 * - STATE.resultsSortOrder: Determines if results are sorted by score and the sort direction.
 * - STATE.resultsMetaSortOrder: Specifies the active metadata sort field and sort direction.
 * - DOM.resultHeader: The header element containing sort icons.
 *
 * @returns {void}
 */
function activateResultSort() {
  // Work with the existing header directly.
  const header = DOM.resultHeader;

  const timeHeadings = header.getElementsByClassName("time-sort-icon");
  const speciesHeadings = header.getElementsByClassName("species-sort-icon");
  const metaHeadings = header.getElementsByClassName("meta-sort-icon");

  const sortOrderScore = STATE.resultsSortOrder.includes("score");
  const state = STATE.resultsMetaSortOrder;
  const sortOrderMeta = state.replace(" ASC ", "").replace(" DESC ", "");

  // Update meta headings
  [...metaHeadings].forEach((heading) => {
    const hideIcon =
      state === "" || !heading.parentNode.id.includes(sortOrderMeta);
    heading.classList.toggle("d-none", hideIcon);
    if (state.includes("ASC")) {
      heading.classList.add("flipped");
    } else {
      heading.classList.remove("flipped");
    }
  });

  // Update time sort icons
  [...timeHeadings].forEach((heading) => {
    heading.classList.toggle(
      "flipped",
      !sortOrderScore && STATE.resultsSortOrder.includes("ASC")
    );
    heading.classList.toggle("d-none", sortOrderScore);
    heading.parentNode.classList.add("pointer");
  });

  // Update species sort icons
  [...speciesHeadings].forEach((heading) => {
    heading.parentNode.classList.add("pointer");
    heading.classList.toggle(
      "flipped",
      sortOrderScore && STATE.resultsSortOrder.includes("ASC")
    );
    heading.classList.toggle("d-none", !sortOrderScore);
  });

  // Update the header's background classes
  header.classList.replace("text-bg-secondary", "text-bg-dark");

  // Optionally update the summary icon as needed
  showSummarySortIcon();
}

/**
 * Update the sort icon in the summary table to reflect the current sort order.
 *
 * Extracts the sort column and direction from the STATE.summarySortOrder string (formatted as "column direction"),
 * determines the corresponding icon element by constructing its ID ("summary-{column}-icon"),
 * and then hides all sort icons in the summary table before displaying the relevant icon.
 * The icon is styled with the "flipped" class when the sort direction is "ASC", and without it for other directions.
 *
 * @example
 * // If STATE.summarySortOrder is "duration ASC", then the sort icon for "duration" will be shown with the "flipped" class.
 * showSummarySortIcon();
 */
function showSummarySortIcon() {
  let [column, direction] = STATE.summarySortOrder.split(" ");
  // column = column === "sname" ? "cname" : column;
  const iconId = `summary-${column}-icon`;
  const targetIcon = document.getElementById(iconId);
  if (targetIcon) {
    // Hide all sort icons
    DOM.summaryTable.querySelectorAll(".summary-sort-icon").forEach((icon) => {
      icon.classList.add("d-none");
    });
    direction === "ASC"
      ? targetIcon.classList.add("flipped")
      : targetIcon.classList.remove("flipped");
    targetIcon.classList.remove("d-none");
  }
}

const setSortOrder = (field, order) => {
  STATE[field] = order;
  worker.postMessage({ action: "update-state", [field]: order });
  filterResults();
};

const setSummarySortOrder = (order) => {
  STATE.summarySortOrder = order;
  worker.postMessage({ action: "update-state", summarySortOrder: order });
  refreshSummary();
};

// Drag file to app window to open
document.addEventListener("dragover", (event) => {
  event.preventDefault();
});

document.addEventListener("drop", (event) => {
  event.preventDefault();
  event.stopPropagation();
  if (!modelReady) return;
  const fileList = Array.from(event.dataTransfer.files)
    .filter(
      (file) =>
        !file.name.startsWith(".") &&
        (!file.type ||
          file.type.startsWith("audio/") ||
          file.type.startsWith("video/"))
    );
  if (fileList.length){
    const audioFiles = fileList.map(file => window.electron.showFilePath(file));
    filterValidFiles({ filePaths:audioFiles });
  } else {
    const noSupport = {
        en: 'File type not supported',
        da: 'Filtype understøttes ikke',
        de: 'Dateityp wird nicht unterstützt',
        es: 'Tipo de archivo no admitido',
        fr: 'Type de fichier non pris en charge',
        ja: 'ファイル形式はサポートされていません',
        nl: 'Bestandstype wordt niet ondersteund',
        pt: 'Tipo de ficheiro não suportado',
        ru: 'Тип файла не поддерживается',
        sv: 'Filtypen stöds inte',
        zh: '不支持的文件类型'
    };
    generateToast({message: 'noFile', variables:{error:i18n.get(noSupport)}})
  }
});

// Prevent drag for UI elements
document.body.addEventListener("dragstart", (e) => {
  e.preventDefault();
});

// Make modals draggable
document.querySelectorAll(".modal-header").forEach((header) => {
  header.removeEventListener("mousedown", makeDraggable);
  makeDraggable(header);
});

function makeDraggable(header) {
  header.addEventListener("mousedown", function (mousedownEvt) {
    const draggable = this;
    const modalContent = draggable.closest(".modal-content");
    const initialLeft = parseFloat(getComputedStyle(modalContent).left);
    const initialTop = parseFloat(getComputedStyle(modalContent).top);
    const x = mousedownEvt.pageX - initialLeft,
      y = mousedownEvt.pageY - initialTop;

    function handleDrag(moveEvt) {
      draggable.closest(".modal-content").style.left = moveEvt.pageX - x + "px";
      draggable.closest(".modal-content").style.top = moveEvt.pageY - y + "px";
    }

    function stopDrag() {
      document.body.removeEventListener("mousemove", handleDrag);
      document.body.removeEventListener("mouseup", stopDrag);
      draggable
        .closest(".modal")
        .removeEventListener("hide.bs.modal", stopDrag);
    }

    document.body.addEventListener("mousemove", handleDrag);
    document.body.addEventListener("mouseup", stopDrag);
    draggable.closest(".modal").addEventListener("hide.bs.modal", stopDrag);
  });
}


document.addEventListener("DOMContentLoaded", function () {
  document.addEventListener("keydown", handleKeyDownDeBounce, true);
  // make menu an accordion for smaller screens
  if (window.innerWidth < 768) {
    // close all inner dropdowns when parent is closed
    document
      .querySelectorAll(".navbar .dropdown")
      .forEach(function (everydropdown) {
        everydropdown.addEventListener("hidden.bs.dropdown", function () {
          // after dropdown is hidden, then find all submenus
          this.querySelectorAll(".submenu").forEach(function (everysubmenu) {
            // hide every submenu as well
            everysubmenu.style.display = "none";
          });
        });
      });

    document.querySelectorAll(".dropdown-menu a").forEach(function (element) {
      element.addEventListener("click", function (e) {
        let nextEl = this.nextElementSibling;
        if (nextEl?.classList.contains("submenu")) {
          // prevent opening link if link needs to open dropdown
          e.preventDefault();
          if (nextEl.style.display === "block") {
            nextEl.style.display = "none";
          } else {
            nextEl.style.display = "block";
          }
        }
      });
    });
  }
  const divider = document.getElementById("divider");
  const summary = document.getElementById("summary");
  const resultsDiv = document.getElementById("resultsDiv");

  let isResizing = false;

  divider.addEventListener("mousedown", function (e) {
    isResizing = true;
    document.body.style.cursor = "col-resize";
  });

  document.addEventListener("mousemove", function (e) {
    if (!isResizing) return;

    const containerRect = document
      .getElementById("resultTableContainer")
      .getBoundingClientRect();
    const newSummaryWidth = e.clientX - containerRect.left;
    const newResultsWidth = containerRect.right - e.clientX;

    if (newSummaryWidth > 50 && newResultsWidth > 50) {
      // Minimum width for both divs
      summary.style.width = newSummaryWidth + "px";
      resultsDiv.style.width = newResultsWidth + "px";
    }
  });

  document.addEventListener("mouseup", function () {
    isResizing = false;
    document.body.style.cursor = "default";
  });
});

// Confidence thresholds
const filterPanelThresholdDisplay = document.getElementById("threshold-value"); // confidence % display in panel
const settingsPanelThresholdDisplay =
  document.getElementById("confidence-value"); // confidence % display in settings
const confidenceSliderDisplay = document.getElementById(
  "confidenceSliderContainer"
); // confidence span for slider in panel - show-hide
const filterPanelRangeInput = document.getElementById("confidenceValue"); // panel range input
const settingsPanelRangeInput = document.getElementById("confidence"); // confidence range input in settings

filterPanelThresholdDisplay.addEventListener("click", (e) => {
  e.stopPropagation();
  filterPanelRangeInput.autofocus = true;
  confidenceSliderDisplay.classList.toggle("d-none");
});
filterPanelRangeInput.addEventListener("click", (e) => {
  e.stopPropagation();
});

const hideConfidenceSlider = () => {
  confidenceSliderDisplay.classList.add("d-none");
};

/**
 * Updates the threshold display and input values in both the filter and settings panels.
 * @param {Event|number} e - The input event or numeric threshold value to display and set.
 */
function showThreshold(e) {
  const threshold = e instanceof Event ? e.target.valueAsNumber : e;
  filterPanelThresholdDisplay.innerHTML = `<b>${threshold}%</b>`;
  settingsPanelThresholdDisplay.innerHTML = `<b>${threshold}%</b>`;
  filterPanelRangeInput.value = threshold;
  settingsPanelRangeInput.value = threshold;
}

const showNoverlap = (e) => {
  const overlap = (e instanceof Event ? e.target.valueAsNumber : e) * 100;  
  document.getElementById('noverlap-value').innerHTML = `<b>${overlap.toFixed(0)}%</b>`;

}

const showOverlap = (e) => {
  const overlap = e instanceof Event ? e.target.valueAsNumber : e * 100;  
  document.getElementById('overlap-value').innerHTML = `<b>${overlap}%</b>`;
  document.getElementById('overlap').value = overlap;
  document.getElementById('drop-uncertain').disabled = !overlap;
  document.getElementById('merge-overlaps').disabled = !overlap;
}
/**
 * Updates the radius display in the location modal.
 * @param {Event|number} e - The input event or numeric threshold value to display and set.
 * `@returns` {number} The resolved radius value.
 */
function showRadiusValue(e) {
  const radius = e instanceof Event ? e.target.valueAsNumber : e;
  document.getElementById('radius-value').innerHTML = `<b>${radius}m</b>`;
  return radius
}

/**
 * Updates the UI to display the current topRankin threshold value.
 * 
 * Accepts either an event or a numeric value, updates the display element with the threshold, and sets the input value accordingly.
 */
function showTopRankin(e) {
  const threshold = e instanceof Event ? e.target.valueAsNumber : e;
  const topRankinDisplay = document.getElementById('top-rankin-value')
  topRankinDisplay.innerHTML = `<b>${threshold}</b>`;
  document.getElementById('top-rankin').value = threshold;
}

const handleThresholdChange = (e) => {
  const threshold = e.target.valueAsNumber;
  config.detect.confidence = threshold;
  updatePrefs("config.json", config);
  worker.postMessage({
    action: "update-state",
    detect: { confidence: config.detect.confidence },
  });
  pagination.reset();
  if (STATE.mode === "explore") {
    // Update the seen species list
    worker.postMessage({ action: "get-detected-species-list" });
  }
  if (!PREDICTING && !DOM.resultTableElement.classList.contains("d-none")) {
    worker.postMessage({
      action: "update-state",
      globalOffset: 0,
      filteredOffset: {},
    });
    resetResults({
      clearSummary: false,
      clearPagination: true,
      clearResults: false,
    });
    filterResults();
  }
};



const handleOverlapChange = (e) => {
  const overlap = e.target.valueAsNumber;
  config.detect.overlap = overlap / 100;
  updatePrefs("config.json", config);
  worker.postMessage({
    action: "update-state",
    detect: { overlap: config.detect.overlap },
  });
  worker.postMessage({ action: "update-total-batches", files: STATE.openFiles });
}


// Filter handling
const filterIconDisplay = () => {
  const i18 = i18n.get(i18n.Titles);
  const {
    active, 
    highPassFrequency, 
    lowPassFrequency, 
    lowShelfAttenuation, 
    lowShelfFrequency, 
    normalise} = config.filters;
  if (
    active &&
    (
      highPassFrequency || 
      lowPassFrequency  ||
      (lowShelfAttenuation && lowShelfFrequency) ||
      normalise
    )
  ) {
    DOM.audioFiltersIcon.classList.add("text-warning");
    DOM.audioFiltersIcon.title = i18.audioFiltersOn;
  } else {
    DOM.audioFiltersIcon.classList.remove("text-warning");
    DOM.audioFiltersIcon.title = i18.audioFiltersOff;
  }
};
// High pass threshold
const showFilterEffect = () => {
  if (STATE.fileLoaded) {
    const position = utils.clamp(
      spec.wavesurfer.getCurrentTime() / STATE.windowLength,
      0,
      1
    );
    postBufferUpdate({
      begin: STATE.windowOffsetSecs,
      position: position,
    });
  }
};


const formatHz = (n) => n >= 1000 ? `${(n / 1000).toFixed(1)}kHz` : `${n}Hz`;


function updateDisplay(el, id, unit){
  const display = document.getElementById(id);
  let value = el.value;
  if (el.id === 'lowPassFrequency') value = Number(el.max) - value;
  if (unit === 'Hz'){
    value = formatHz(value);
    unit = null
  }
  display.textContent = value + (unit || '');
}

document.addEventListener("input", (e) =>{
  const el = e.target;
  const target = el.id;
  switch (target){
    case 'mid-color-threshold-slider':{
      updateDisplay(el, "mid-color-threshold")
      break;
    }
    case "quiet-color-threshold-slider": {
      updateDisplay(el, "quiet-color-threshold");
      break;
    }
    case "alpha-slider": {
      updateDisplay(el, "alpha-value");
      break;
    }
    case "highPassFrequency": {
      updateDisplay(el, "HP-threshold", 'Hz');
      break;
    }
    case "lowPassFrequency": {
      updateDisplay(el, "LP-threshold", 'Hz');
      break;
    }
    case "lowShelfFrequency": {
      updateDisplay(el, "LowShelf-threshold", 'Hz');
      break;
    }
    case "attenuation": {
      updateDisplay(el, "attenuation-threshold", 'dB');
      break;
    }
    case "batch-size":{
      DOM.batchSizeValue.textContent = DOM.batchSizeSlider.value;
      break;
    }
    case "confidence":
    case "confidenceValue": {
      showThreshold(e)
      break;
    }
    case "noverlap": {
      showNoverlap(e);
      break; 
    }
    case "overlap": {
      showOverlap(e);
      break; 
    }
    case "location-radius": {
      showRadiusValue(e);
      break
    }
    case "top-rankin": {
      showTopRankin(e);
      config.detect.topRankin = el.valueAsNumber;
      updatePrefs('config.json', config)
      worker.postMessage({
        action: "update-state",
        detect: config.detect,
      });
      break;
    }
    case "thread-slider": {
      DOM.numberOfThreads.textContent = DOM.threadSlider.value;
      break;
    }
    case "window-size-slider": {
      if (isCoreMLBirdNETPlus(config.selectedModel)) {
        DOM.windowSizeSlider.value = 3;
        DOM.windowSizeValue.textContent = "3";
        break;
      }
      DOM.windowSizeValue.textContent = DOM.windowSizeSlider.value;
      break;
    }    
    case "gain": {
      DOM.gainAdjustment.textContent = DOM.gain.value + "dB";
      break;
    }
    default: {
      // Log unhandled input events for debugging
      config.debug && console.log(`Unhandled input event for element: ${target}`);
      break;  
    }
  }
})

const handlePassFilterchange = (el) => {
  const filter = el.id;
  let value = el.valueAsNumber;
  // Invert scale for low pass
  if (filter === 'lowPassFrequency') value = Number(el.max) - value;
  config.filters[filter] = value;
  config.filters.active || toggleFilters();
  worker.postMessage({
    action: "update-state",
    filters: { [filter]: config.filters[filter] },
  });
  showFilterEffect();
  filterIconDisplay();
  // el.blur(); // Fix slider capturing the focus so you can't use spaceBar or hit 'p' directly
};


// Low shelf threshold
const handleLowShelfchange = () => {
  config.filters.lowShelfFrequency = DOM.LowShelfSlider.valueAsNumber;
  config.filters.active || toggleFilters();
  worker.postMessage({
    action: "update-state",
    filters: { lowShelfFrequency: config.filters.lowShelfFrequency },
  });
  showFilterEffect();
  filterIconDisplay();
  // DOM.LowShelfSlider.blur(); // Fix slider capturing thefocus so you can't use spaceBar or hit 'p' directly
};


// Low shelf gain
const handleAttenuationchange = () => {
  config.filters.lowShelfAttenuation = -DOM.attenuation.valueAsNumber;
  config.filters.active = true;
  worker.postMessage({
    action: "update-state",
    filters: { lowShelfAttenuation: config.filters.lowShelfAttenuation },
  });
  showFilterEffect();
  filterIconDisplay();
  DOM.attenuation.blur();
};


/**
 * Plays the active audio region after sanitizing its boundaries.
 *
 * This function locates the active region from spec.REGIONS by matching the
 * region's start time with the global STATE.activeRegion. It then adjusts the region's start and
 * end times to ensure they fall within the valid playback window—ensuring the start is not
 * negative and the end does not exceed 99.5% of the windowLength to avoid triggering a finish
 * event that causes a page reload. Note that if playback is paused at the end of an adjacent region,
 * the subsequent region may not play.
 *
 * Side Effects:
 * - Modifies the region's start and end properties for playback.
 * - Initiates playback by calling the region's play() method.
 *
 * Global Dependencies:
 * - spec.REGIONS: An object containing all audio regions.
 * - STATE.activeRegion: The currently active region used for matching.
 * - STATE.windowLength: The playback window length in seconds.
 *
 * @returns {Promise<void>} Resolves after requesting playback, or without playing if no
 * matching region exists. Does not wait for playback to finish.
 * @throws {Error} Rejects if region lookup or the synchronous playback request throws.
 */
async function playRegion() {
  // Sanitise region (after zoom, start or end may be outside the windowlength)
  // I don't want to change the actual region length, so make a copy
  const region = spec.REGIONS.getRegions().find(
    (region) => region.start === STATE.activeRegion.start
  );
  if (region) {
    const myRegion = region;
    myRegion.start = Math.max(0, myRegion.start);
    // Have to adjust the windowlength so the finish event isn't fired - causing a page reload)
    myRegion.end = Math.min(myRegion.end, STATE.windowLength * 0.995);
    myRegion.play(true);
  }
}
// Audio preferences:

const showRelevantAudioQuality = () => {
  const { format } = config.audio;
  DOM.audioBitrateContainer.classList.toggle(
    "d-none",
    !["mp3", "opus", "aac"].includes(format)
  );
  DOM.audioQualityContainer.classList.toggle("d-none", format !== "flac");
};
document.addEventListener("click", debounceClick(handleUIClicks));
/**
 * Dispatches application actions based on the clicked element's ID.
 *
 * Routes click events to the appropriate UI handlers (file and export operations, analysis and training commands, model management, settings and help dialogs, sorting and filtering, context-menu actions, and other UI updates). Events are ignored until the application has finished loading.
 *
 * @param {MouseEvent} e - Click event whose target (or nearest ancestor with an id) determines which action to invoke.
 */
async function handleUIClicks(e) {
  if (!APPLICATION_LOADED) return;
  const element = e.target;
  const target = element.closest("[id]")?.id;
  if (STATE.capturing && target !== "capture-start") cancelVideoCapture();
  const locale = config.locale.replace(/_.*$/, "");
  switch (target) {
    // Spec outside of region
    case "waveform": {
      resetRegions(false);
      break;
    }
    // File menu
    case "open-file": {
      showOpenDialog("openFile");
      break;
    }
    case "open-folder": {
      showOpenDialog("openDirectory");
      break;
    }
    case "saveLabels": {
      exportData("Audacity");
      break;
    }
    case "saveCSV": {
      exportData("text");
      break;
    }
    case "save-summary": {
      exportData("summary");
      break;
    }
    case "save-eBird": {
      exportData("eBird");
      break;
    }
    case "save-Raven": {
      exportData("Raven");
      break;
    }
    case "export-audio": {
      exportAudio();
      break;
    }
    case "import-csv": {
      STATE.fileLoaded = false;
      if (STATE.mode !== "analyse") showAnalyse();
      importData('csv');
      break;
    }
    case "exit": {
      window.close();
      break;
    }
    case "dataset": {
      worker.postMessage({
        action: "create-dataset",
        species: isSpeciesViewFiltered(true),
      });
      break;
    }

    // Records menu
    case "save2db": {
      if (!element.classList.contains('disabled')) worker.postMessage({ action: "save2db", file: STATE.currentFile });
      break;
    }
    case "charts": {
      showCharts();
      break;
    }
    case "downloadChart": {
      // Download the chart
      element.disabled = true;
      const imageURL = chartInstance.toBase64Image();
      const a = document.createElement('a');
      a.href = imageURL;
      a.download = 'chart.png';
      a.click();
      a.remove();
      element.disabled = false;
      break;
    }
    case "fullscreen-button":{
      goFullscreen();
      break;
    }
    case "explore": {
      showExplore();
      break;
    }
    case "active-analysis": {
      showAnalyse();
      break;
    }
    case "manage-locations": {
      setCustomLocation(true)
      break;
    }
    case "manage-files": {
      worker.postMessage({ action: "manage-files" });
      break;
    }
    case "compress-and-organise": {
      compressAndOrganise();
      break;
    }
    case "purge-file": {
      deleteFile(STATE.currentFile);
      break;
    }

    //Analyse menu
    case "analyse": {
      postAnalyseMessage({ filesInScope: [STATE.currentFile] });
      break;
    }
    case "analyseSelection": {
      getSelectionResults();
      break;
    }
    case "analyseAll": {
      postAnalyseMessage({ filesInScope: STATE.openFiles });
      break;
    }
    case "reanalyse": {
      postAnalyseMessage({
        filesInScope: [STATE.currentFile],
        reanalyse: true,
      });
      break;
    }
    case "reanalyseAll": {
      postAnalyseMessage({ filesInScope: STATE.openFiles, reanalyse: true });
      break;
    }

    case "purge-from-toast": {
      const file = element.name;
      deleteFile(file);
      break;
    }

    // ----
    case "locate-missing-file": {
      const file = element.name;
      (async () => await locateFile(file))();
      break;
    }
    case "clear-custom-list": {
      const model = config.selectedModel;
      config.models[model].customListFile = "";
      delete LIST_MAP.custom;
      config.list = "birds";
      config.models[model].list = "birds";
      DOM.customListFile.value = "";
      updatePrefs("config.json", config);
      resetResults({
        clearSummary: true,
        clearPagination: true,
        clearResults: true,
      });
      updateList();
      break;
    }
    case "clear-database-location": {
      if (PREDICTING) break;
      config.database.location = undefined;
      document.getElementById("database-location").value = "";
      worker.postMessage({
        action: "update-state",
        database: config.database,
      });
      config.list = 'everything';
      config.models[config.selectedModel].list = 'everything'; 
      updateList();
      updatePrefs("config.json", config);
      if (STATE.mode !== "analyse") showAnalyse();
      showDBLocation(null); // removes the database location from the footer
      break;
    }
    // Custom models
    case "open-training": { showTraining(); break }
    case "import-model": { showImport(); break }
    case "remove-model": {
      // Just present custom models to choose from
      await updateModelOptions('customOnly');
      showExpunge();
      break;
    }
    case "dataset-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.training.datasetLocation || ""
        );
        if (!files.canceled) {
          const audioFolder = files.filePaths[0];
          config.training.datasetLocation = audioFolder;
          document.getElementById("dataset-location").value = audioFolder;
          // if we change the dataset location, let's not use the old cached data
          config.training.settings.useCache = false;
          document.getElementById("useCache").checked = false;
          updatePrefs("config.json", config);
        }
      })();
      break;
    }
    case "dataset-cache-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.training.cacheLocation || ""
        );
        if (!files.canceled) {
          const audioFolder = files.filePaths[0];
          config.training.cacheLocation = audioFolder;
          document.getElementById("dataset-cache-location").value = audioFolder;
          updatePrefs("config.json", config);
        }
      })();
      break;
    }
    case "model-type": {
      config.training.customModel.type = element.selected.value
      break
    }
    case "model-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.training.customModel.location || ""
        );
        if (!files.canceled) {
          const modelFolder = files.filePaths[0];
          config.training.customModel.location = modelFolder;
          document.getElementById("model-location").value = modelFolder;
          updatePrefs("config.json", config);
        }
      })();
      break;
    }
    case "import-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.training.customModel.location || ""
        );
        if (!files.canceled) {
          const modelFolder = files.filePaths[0]
          document.getElementById("import-location").value = modelFolder;
          const modelNameInput = document.getElementById("model-name");
          // Prevent people changing Perch v2 or Nighthawk name
          modelNameInput.value = p.basename(modelFolder).replace(/^perch v2.*$/i, 'Perch v2');
          modelNameInput.disabled = ['perch v2', "nighthawk", "european batpack"].includes(modelNameInput.value.toLowerCase());
        }
      })();
      break;
    }
    case "train": {
      e.preventDefault();
      const {customModel, settings, datasetLocation, cacheLocation} = config.training;
      const dataset = datasetLocation;
      const cache = cacheLocation;
      const modelType = customModel.type;
      const modelLocation = customModel.location;

      if (!(settings.lr && settings.epochs)) {
        generateToast({message:'A value for both Epochs and Learning rate is needed', type:'warning'})
        break;
      }
      if (!dataset) {
        generateToast({message:'A location for the training audio is needed', type:'warning'})
        break;
      }
      function isDirectory(entry) {
        const typeSymbol = Object.getOwnPropertySymbols(entry).find(sym => sym.toString().includes('type'));
        return entry[typeSymbol] === 2;
      }
      const entries = fs.readdirSync(dataset, { withFileTypes: true }).filter(e => isDirectory(e) && ! e.name.startsWith('.'));
      const folders = entries.map(entry => entry.name);
      // Check valid formatting
      for (const f of folders) {
        const parts = f.split('_');
        if (parts.length !== 2 && !f.toLowerCase().includes('background') ){
          generateToast({message:`There are audio folders not in the correct format.<br>
              <b>"scientific name_common name"</b> is expected but found:<br>
              <b>${f}</b>`, type: 'warning', autohide: false})
          break
        }
      }
      if (modelType === 'append'){
        function findDuplicateLines() {
          const labels = new Set(LABELS.map(l => l.replace(',', '_')));
          return folders.filter(f => labels.has(f) && f !== '');
        }
        const duplicates = findDuplicateLines();
        if (duplicates.length){
          generateToast({message:`There are audio folders which have the same name as BirdNET labels. 
            When appending labels, the new labels must be unique:<br>
            <b>${duplicates.join('<br>')}</b>`, type: 'warning', autohide: false})
          break;
        }
      }
      const trainBtn = document.getElementById('train');
      trainBtn.classList.add('disabled');
      trainBtn.blur();
      training.hide();
      displayProgress({percent: 0}, 'Starting...')
      disableSettingsDuringAnalysis(true)
      const backend = config.models[config.selectedModel].backend;
      const batchSize = config[backend].batchSize;
      STATE.training = true;
      powerSave(true);
      worker.postMessage({
        action: "train-model", 
        dataset, cache, modelLocation, modelType, batchSize, ...settings});
      break;
    }
    case "import": {
      e.preventDefault();
      const form = e.target.form;
      if (!form.checkValidity()) {
        form.reportValidity(); // Shows the native browser validation messages
        break;
      }
      let displayName = document.getElementById('model-name').value.trim();
      displayName = displayName.replace(/^perch v2.*$/i, 'Perch v2')

      const modelName = displayName.toLowerCase();
      const modelLocation = document.getElementById('import-location').value;
      const requiredFiles = modelName === 'perch v2' 
      ? ['perch_v2.onnx', 'labels.txt'] 
      : ['weights.bin', 'labels.txt', 'model.json'];
      if (config.models[modelName] !== undefined){
        generateToast({message: 'A model with that name already exists', type:'error'})
        break;
      }
      const missingFiles = [];
      requiredFiles.forEach(file => {
        if (!fs.existsSync(p.join(modelLocation, file))) {
          missingFiles.push(file)
        }
      })
      if (missingFiles.length){ 
        const files = missingFiles.join(', ');
        generateToast({message: `
        The chosen location <br>${modelLocation}<br>is missing required files:
        <br> <b>${files}</b>.
        `, type:'error'})
        break
      }
      importModal.hide();
      config.models[modelName] = {
        backend: modelName === 'perch v2' 
          ? 'tensorflow' 
          : config.models['birdnet'].backend, 
        displayName, 
        list: 'everything',
        modelPath:modelLocation,
        tensorflow: {
          threads: config.models['birdnet']['tensorflow'].threads,
          batchSize: config.models['birdnet']['tensorflow'].batchSize
          },
        webgpu: {
          threads: config.models['birdnet']['webgpu'].threads,
          batchSize: config.models['birdnet']['webgpu'].batchSize
          },
        customListFile: ""
      };
      config.selectedModel = modelName;
      const select = document.getElementById('model-to-use');
      const newOption = document.createElement('option');
      newOption.value = modelName;
      newOption.textContent = displayName;
      select.appendChild(newOption);
      // Set list to everything
      config.list = 'everything';
      updatePrefs('config.json', config);
      updateList();
      await updateModelOptions();
      handleModelChange(modelName);
      select.value = modelName;
      select.dispatchEvent(new Event('change'));
      break;
    }
    case "expunge":{
      e.preventDefault();
      const form = e.target.form;
      if (!form.checkValidity()) {
        form.reportValidity();
        break;
      }
      element.classList.add('disabled')
      const model = document.getElementById('custom-models').value;
      worker.postMessage({action:"expunge-model", model})
      delete config.models[model];
      config.selectedModel ===  model && (config.selectedModel = 'birdnet');
      await updateModelOptions();
      const modelSelect = document.getElementById("model-to-use");
      [...modelSelect.options].find((opt) => opt.value === model)?.remove();
      updatePrefs('config.json', config);
      break;
    }
    // Help Menu
    case "keyboardHelp": {
      (async () =>
        await populateHelpModal("keyboard", i18n.Help.keyboard[locale]))();
      break;
    }
    case "settingsHelp": {
      (async () =>
        await populateHelpModal("settings", i18n.Help.settings[locale]))();
      break;
    }
    case "usage": {
      (async () => await populateHelpModal("usage", i18n.Help.usage[locale]))();
      break;
    }
    case "community": {
      (async () =>
        await populateHelpModal("community", i18n.Help.community[locale]))();
      break;
    }
    case "known-issues": {
      const version = VERSION.replace(" (Portable)", "");
      fetchIssuesByLabel(["v" + version, "All versions affected"])
        .then((issues) => renderIssuesInModal(issues, version))
        .catch((error) => console.error("Error getting known issues:", error));
      break;
    }
    case "show-species":
    case "species": {
      e.preventDefault();
      worker.postMessage({
        action: "get-valid-species",
        file: STATE.currentFile,
      });
      break;
    }
    case "startTour": { prepTour(); break }
    case "eBird": {
      (async () => await populateHelpModal("ebird", i18n.Help.eBird[locale]))();
      break;
    }
    case "trainingHelp": {
      (async () => await populateHelpModal("training", i18n.Help.training[locale]))();
      break;
    }
    case "copy-uuid": {
      // Get the value from the input element
      const copyText = document
        .getElementById("uuid")
        .textContent.split("\n")[0];
      // Use the clipboard API to copy text
      navigator.clipboard
        .writeText(copyText)
        .then(function () {
          // Show a message once copied
          DOM.tooltipInstance.setContent({ ".tooltip-inner": "Copied!" });
          DOM.tooltipInstance.show();
          // Reset the tooltip text to default after 2 seconds
          setTimeout(function () {
            DOM.tooltipInstance.hide();
            DOM.tooltipInstance.setContent({
              ".tooltip-inner": "Click to Copy",
            });
          }, 2000);
        })
        .catch((error) => console.warn(error));
      break;
    }

    // Settings
    case "basic":
    case "advanced": { changeSettingsMode(target); break }

    // Context-menu
    case "play-region": { await playRegion(); break }
    case "context-analyse-selection": { getSelectionResults(); break}
    case "context-find-similar":{ showQueryModal(); break }
    case "context-create-clip": {
      element.closest("#inSummary") ? batchExportAudio() : exportAudio();
      break;
    }
    // XC compare play/pause
    case "playComparison": {
      config.selectedModel.includes("batpack") && ws.setPlaybackRate(0.1, false);
      await ws.playPause();
      break;
    }
    // Modal forms
    case "go": { gotoTime(e); break }
    case "query":{ findSimilar(e) ;break }

    case "library-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.library.location || ""
        );
        if (!files.canceled) {
          const archiveFolder = files.filePaths[0];
          config.library.location = archiveFolder;
          DOM.exploreLink.classList.contains("disabled") ||
            document
              .getElementById("compress-and-organise")
              .classList.remove("disabled");
          document.getElementById("library-location").value = archiveFolder;
          const libraryTrim = document.getElementById("library-trim");
          libraryTrim.disabled = false;
          if (STATE.isMember){
            const libraryClips = document.getElementById("library-clips");
            libraryClips.disabled = false;
          }
          const autoArchive = document.getElementById("auto-library");
          autoArchive.disabled = false;
          updatePrefs("config.json", config);
          worker.postMessage({
            action: "update-state",
            library: config.library,
          });
        }
      })();
      break;
    }
    case "database-location-select": {
      (async () => {
        const files = await window.electron.selectDirectory(
          config.database.location || ""
        );
        if (!files.canceled) {
          const archiveFolder = files.filePaths[0];
          config.database.location = archiveFolder;
          document.getElementById("database-location").value = archiveFolder;
          console.info('New database location selected:', archiveFolder);
          // Assume no records in it until we hear otherwise from the worker
          DOM.chartsLink.classList.add("disabled");
          DOM.exploreLink.classList.add("disabled");
          showDBLocation(archiveFolder);
          config.library.location &&
            document
              .getElementById("compress-and-organise")
              .classList.add("disabled");
          STATE.diskHasRecords = false;          
          updatePrefs("config.json", config);
          worker.postMessage({
            action: "update-state",
            database: config.database,
          });
          config.list = 'everything';
          config.models[config.selectedModel].list = 'everything';
          updateList()
          updatePrefs("config.json", config);
          if (STATE.mode !== "analyse") showAnalyse();
        }
      })();
      break;
    }
    case "export-list": { exportSpeciesList(); break }
    case "sort-label":
    case "sort-comment":
    case "sort-reviewed":
    case "sort-model": {
      if (!PREDICTING) {
        const sort = target.slice(5);
        const state = STATE.resultsMetaSortOrder;
        // If no sort is set or the sort column is different, start with DESC.
        if (!state || !state.startsWith(sort)) {
          STATE.resultsMetaSortOrder = `${sort} DESC `;
        } else if (state === `${sort} DESC `) {
          // Second click: switch from DESC to ASC.
          STATE.resultsMetaSortOrder = `${sort} ASC `;
        } else if (state === `${sort} ASC `) {
          // Third click: reset sort order.
          STATE.resultsMetaSortOrder = "";
        }
      }
      setSortOrder("resultsMetaSortOrder", STATE.resultsMetaSortOrder);
      break;
    }

    case "sort-position":
    case "sort-time": {
      if (!PREDICTING) {
        const sortBy =
          STATE.resultsSortOrder === "timestamp ASC"
            ? "timestamp DESC"
            : "timestamp ASC";
        setSortOrder("resultsSortOrder", sortBy);
      }
      break;
    }
    case "confidence-sort": {
      if (!PREDICTING) {
        const sortBy =
          STATE.resultsSortOrder === "score DESC "
            ? "score ASC "
            : "score DESC ";
        setSortOrder("resultsSortOrder", sortBy);
      }
      break;
    }
    case "summary-max": {
      const sortBy =
        STATE.summarySortOrder === "max DESC " ? "max ASC " : "max DESC ";
      setSummarySortOrder(sortBy);
      break;
    }
    case "summary-cname": {
      const sortOptions = [
        "cname ASC",
        "cname DESC",
        "sname ASC",
        "sname DESC",
      ];
      const currentIndex = sortOptions.indexOf(STATE.summarySortOrder);
      const nextIndex = (currentIndex + 1) % sortOptions.length;
      const sortBy = sortOptions[nextIndex];
      setSummarySortOrder(sortBy);
      break;
    }
    case "summary-count": {
      const sortBy =
        STATE.summarySortOrder === "count DESC " ? "count ASC " : "count DESC ";
      setSummarySortOrder(sortBy);
      break;
    }
    case "summary-calls": {
      const sortBy =
        STATE.summarySortOrder === "calls DESC " ? "calls ASC " : "calls DESC ";
      setSummarySortOrder(sortBy);
      break;
    }
    case "reset-defaults": {
      e.preventDefault();
      const i18 = {
        en: "Are you sure you want to revert to the default settings? You will need to relaunch Chirpity to see the changes.",
        da: "Er du sikker på, at du vil gendanne standardindstillingerne? Du skal genstarte Chirpity for at se ændringerne.",
        de: "Sind Sie sicher, dass Sie die Standardeinstellungen wiederherstellen möchten? Sie müssen Chirpity neu starten, um die Änderungen zu sehen.",
        es: "¿Está seguro de que desea restablecer la configuración predeterminada? Tendrá que reiniciar Chirpity para ver los cambios.",
        fr: "Êtes-vous sûr de vouloir rétablir les paramètres par défaut ? Vous devrez relancer Chirpity pour voir les modifications.",
        nl: "Weet u zeker dat u wilt terugkeren naar de standaardinstellingen? U moet Chirpity opnieuw starten om de wijzigingen te zien.",
        pt: "Tem certeza de que deseja restaurar as configurações padrão? Você precisará reiniciar o Chirpity para ver as alterações.",
        ru: "Вы уверены, что хотите восстановить настройки по умолчанию? Вам нужно будет перезапустить Chirpity, чтобы увидеть изменения.",
        sv: "Är du säker på att du vill återställa till standardinställningarna? Du måste starta om Chirpity för att se ändringarna.",
        zh: "您确定要恢复默认设置吗？您需要重新启动 Chirpity 才能看到更改。",
        ja: "デフォルト設定に戻してもよろしいですか？ 変更を反映するには、Chirpityを再起動する必要があります。",
      };
      const message = i18n.get(i18);
      if (confirm(message)) {
        const uuid = config.UUID;
        config = defaultConfig;
        config.UUID = uuid;
        updatePrefs("config.json", config);
      }
      break;
    }
    case "reset-spec-frequency": {
      config.audio.frequencyMin = 0;
      config.audio.frequencyMax = 11950;
      const {frequencyMax, frequencyMin} = config.audio;
      DOM.fromInput.value = frequencyMin;
      // DOM.fromInput.max = frequencyMax;
      DOM.fromSlider.value = frequencyMin;
      // DOM.fromSlider.max = frequencyMax;
      // DOM.toInput.max = frequencyMax;
      DOM.toInput.value = frequencyMax;
      DOM.toSlider.value = frequencyMax;
      // DOM.toSlider.max = frequencyMax;
      fillSlider(
        DOM.fromInput,
        DOM.toInput,
        "#C6C6C6",
        "#0d6efd",
        DOM.toSlider
      );
      checkFilteredFrequency();
      worker.postMessage({ action: "update-state", audio: config.audio });

      spec.setRange({frequencyMin, frequencyMax});
      document
        .getElementById("frequency-range")
        .classList.remove("text-warning");
      updatePrefs("config.json", config);
      break;
    }
    case "increaseFont": {
      const fontScale = parseFloat(
        Math.min(1.1, config.fontScale + 0.1).toFixed(1)
      ); // Don't let it go above 1.1
      config.fontScale = fontScale;
      await setFontSizeScale();
      break;
    }
    case "decreaseFont": {
      const fontScale = parseFloat(
        Math.max(0.7, config.fontScale - 0.1).toFixed(1)
      ); // Don't let it go below 0.7
      config.fontScale = fontScale;
      await setFontSizeScale();
      break;
    }
    case "speciesFilter": { speciesFilter(e); break }
    case "audioFiltersIcon": { toggleFilters(); break }
    case "context-mode": { toggleContextAwareMode(); break }
    case "frequency-range": {
      document
        .getElementById("frequency-range-panel")
        .classList.toggle("d-none");
      document.getElementById("frequency-range").classList.toggle("active");
      break;
    }
    case "model-icon": {
      if (!PREDICTING && modelReady) {
        const el = DOM.modelToUse;
        const numberOfOptions = el.options.length;
        const currentIndex = el.selectedIndex;

        let next = (currentIndex + 1) % numberOfOptions;

        while (el.options[next].disabled && next !== currentIndex) {
          next = (next + 1) % numberOfOptions;
        }

        if (!el.options[next].disabled) {
          config.selectedModel = el.options[next].value;
          el.selectedIndex = next;
          handleModelChange(config.selectedModel);
        }
      }
      break;
    }
    case "nocmigMode": { changeNocmigMode(); break }
    case "apply-location": {
      e.preventDefault();
      setDefaultLocation();
      break;
    }
    case "cancel-location": {
      e.preventDefault();
      cancelDefaultLocation();
      break;
    }

    case "zoomIn":
    case "zoomOut": { spec.zoom(e); break }
    case "cmpZoomIn":
    case "cmpZoomOut": {
      let minPxPerSec = ws.options.minPxPerSec;
      minPxPerSec =
        target === "cmpZoomOut"
          ? Math.max((minPxPerSec /= 2), 10)
          : Math.min((minPxPerSec *= 2), 780);
      ws.zoom(minPxPerSec);
      break;
    }
    // Video capture
    case "capture-start": {
      await videoCapture(element);
      break;
    }
    case "clear-call-cache": {
      e.preventDefault();
      const data = fs.rm(p.join(appPath, "XCcache.json"), (err) => {
        if (err)
          generateToast({ type: "error", message: "noCallCache" }) &&
            config.debug &&
            console.warn("No XC cache found", err);
        else generateToast({ message: "callCacheCleared" });
      });
      break;
    }
    case "playToggle": {
      if (spec.wavesurfer) await WSPlayPause();
        break;      
    }
    case "setCustomLocation": { setCustomLocation(false); break }
    case "setFileStart": { showDatePicker(); break }

    // XC API calls (no await)
    case "context-xc": { getXCComparisons(); break }

  }
  DOM.contextMenu.classList.add("d-none");
  if (
    target != "frequency-range" &&
    !e.target.closest("#frequency-range-panel")
  ) {
    document.getElementById("frequency-range-panel").classList.add("d-none");
    document.getElementById("frequency-range").classList.remove("active");
  }
  if (!target?.startsWith("bird-")) {
    document
      .querySelectorAll(".suggestions")
      .forEach((list) => (list.style.display = "none"));
  }
  hideConfidenceSlider();
  config.debug && console.log("clicked", target);
  target &&
    target !== "result1" &&
    trackEvent({uuid:config.UUID, event: "UI", action: "Click", name: target, version: VERSION});
};

/**
 * Toggles between basic and advanced settings modes in the UI.
 *
 * Updates button styles and shows or hides advanced settings elements based on the selected mode.
 *
 * @param {string} target - The selected mode, either "basic" or "advanced".
 */
function changeSettingsMode(target) {
  // Get references to the buttons
  const basicButton = document.getElementById("basic");
  const advancedButton = document.getElementById("advanced");
  let showAdvanced;
  if (target === "advanced") {
    basicButton.classList.replace("btn-primary", "btn-secondary");
    advancedButton.classList.replace("btn-secondary", "btn-primary");
    showAdvanced = true;
  } else {
    basicButton.classList.replace("btn-secondary", "btn-primary");
    advancedButton.classList.replace("btn-primary", "btn-secondary");
    showAdvanced = false;
  }
  const advancedElements = document.querySelectorAll(
    ".advanced, .advanced-visible"
  );
  advancedElements.forEach((element) => {
    if (showAdvanced) {
      element.classList.replace("advanced", "advanced-visible");
    } else {
      element.classList.replace("advanced-visible", "advanced");
    }
  });
}

/**
 * Displays the database location in the UI.
 * @param {string} location - The database path, from which to display the location.
 */
function showDBLocation(location) {
  document.getElementById('database-display')?.remove();
  // Don't display the database location if it's not set or doesn't exist
  if (location && fs.existsSync(location)) {
    const dbLocation = location.split(/[\\/]/).pop();
    const span = document.createElement("span");
    span.id = "database-display";
    span.classList.add("text-truncate", "small", "text-bg-primary", "float-end");
    span.textContent = dbLocation;
    const icon = document.createElement("span");
    icon.innerHTML = '<span class="material-symbols-outlined text-info">database</span>';
    span.prepend(icon);
    DOM.footer.appendChild(span);
  }
}

/**
 * Updates the species list UI and synchronizes the active list with the worker.
 *
 * If a custom list is selected, loads labels from the specified custom list file. Otherwise, notifies the worker of the list and selected taxonomic classes, and optionally refreshes results based on analysis state.
 */
async function updateList({refreshResults} = {}) {
  updateListIcon();
  setListUIState(config.list);
  pagination.reset();
  refreshResults ??= STATE.analysisDone && STATE.mode !== 'chart';
  if (config.list === "custom") {
    const labelFile = config.models[config.selectedModel].customListFile;
    await readLabels({labelFile, updating:"list", refreshResults});
  } else {
    worker.postMessage({
      action: "update-list",
      species: isSpeciesViewFiltered(true),
      list: config.list,
      classes: config.detect.classes,
      refreshResults
    });
  }
}

/**
 * Refreshes the summary display by sending an update request to the worker.
 *
 * If audio analysis has completed, this function retrieves the filtered species view and dispatches
 * an "update-summary" message to the worker with the current species filter.
 */
function refreshSummary() {
  const species = isSpeciesViewFiltered(true);
  if (STATE.analysisDone) {
    // resetResults({});
    worker.postMessage({ action: "update-summary", species });
  }
}

// Beginnings of the all-powerful document 'change' listener
// One listener to rule them all!
document.addEventListener("change", async function (e) {
  const element = e.target.closest("[id]");
  if (element) {
    const target = element.id;
    config.debug && console.log("Change target:", target);
    // Handle key assignments
    if (/^key\d/.test(target)) {
      if (target.length === 4) {
        // Handle custom-select
        if (e.detail) {
          config.keyAssignment[target] = {
            column: "label",
            value: e.detail.value,
            active: true,
          };
          config.debug &&
            console.log(
              `${target} is assigned to update 'label' with ${e.detail.value}`
            );
        } else {
          setKeyAssignment(element, target);
        }
      } else {
        const key = target.slice(0, 4);
        const inputElement = document.getElementById(key);
        const column = e.target.value;
        const newElement = changeInputElement(column, inputElement, key);
        setKeyAssignment(newElement, key);
      }
    } else {
      switch (target) {
        // -- Training settings
        case "replace":
        case "append":{config.training.customModel.type = element.value; break}
        case "dropout": {
          config.training.settings.dropout = Number(element.value); break}
        case "lr": {
          config.training.settings.lr = element.valueAsNumber; break}
        case "hidden-units": {
          config.training.settings.hidden = Number(element.value); 
          const dropout = document.getElementById('dropout')
          dropout.disabled = !config.training.settings.hidden
          break
        }
        case "validation-split": {
          config.training.settings.validation = Number(element.value); 
          config.training.settings.useCache = false;
          document.getElementById('useCache').checked = false;
          break
        }
        case "epochs": {
          config.training.settings.epochs = element.valueAsNumber; break}
        case "useCache": {config.training.settings.useCache = element.checked; break}
        case "use-noise": {config.training.settings.useNoise = element.checked; break}
        case "mixup": {config.training.settings.mixup = element.checked; break}
        case "decay": {config.training.settings.decay = element.checked; break}
        case "weights": {config.training.settings.useWeights = element.checked; break}
        case "focal": {
          config.training.settings.useFocal = element.checked; 
          config.training.settings.useWeights = !element.checked; 
          // If using focal loss, we don't want class weights too
          const weights = document.getElementById('weights');
          weights.disabled = element.checked;
          element.checked && (weights.checked = false);
          break
        }
        case "label-smoothing": {
          config.training.settings.labelSmoothing = element.valueAsNumber; break}
        // --- Backends
        case "tensorflow":
        case "webgpu": { handleBackendChange(target); break }
        case "species-frequency-threshold": {
          if (isNaN(element.value) || element.value === "") {
            generateToast({ type: "warning", message: "badThreshold" });
            return false;
          }
          config.speciesThreshold = element.value;
          worker.postMessage({
            action: "update-state",
            speciesThreshold: element.value,
          });
          updateList();
          break;
        }
        case "timelineSetting": {
          timelineToggle(e);
          break;
        }
        case "nocmig": {
          changeNocmigMode(e);
          break;
        }
        case "merge-detections": {
          config.detect.merge = element.checked;
          // If merge is enabled, ensure combine is also on
          const combineSwitch = document.getElementById('combine-detections');
          if (element.checked) {
            config.detect.combine = true;
            document.getElementById('model-icon').classList.toggle('d-none', !element.checked)
            combineSwitch.checked = true;
            combineSwitch.disabled = true;
          } else {
            combineSwitch.disabled = false;
          }
          worker.postMessage({
            action: "update-state",
            detect: config.detect,
          });
          filterResults()
          break;
        }
        case "combine-detections": {
          config.detect.combine = element.checked;
          document.getElementById('model-icon').classList.toggle('d-none', !element.checked);
          if (!element.checked){
            document.getElementById('merge-detections').checked = false;
            config.detect.merge = false;
          }
          worker.postMessage({ action: "update-state", detect: config.detect });
          break;
        }
        case "merge-overlaps": {
          config.detect.mergeOverlaps = element.checked;
          worker.postMessage({ action: "update-state", detect: {mergeOverlaps: element.checked} });
          break;
        }
        case "drop-uncertain": {
          config.detect.dropSingles = element.checked;
          worker.postMessage({ action: "update-state", detect: {dropSingles: element.checked} });
          break;
        }
        case "auto-load": {
          config.detect.autoLoad = element.checked;
          worker.postMessage({
            action: "update-state",
            detect: {autoLoad: element.checked},
          });
          break;
        }
        case "iucn": {
          config.detect.iucn = element.checked;
          refreshSummary();
          break;
        }
        case "thumbnails": {
          config.detect.thumbnails = element.checked;
          refreshSummary();
          break;
        }        
        case "iucn-scope": {
          config.detect.iucnScope = element.value;
          refreshSummary();
          break;
        }
        case "auto-library": {
          config.library.auto = element.checked;
          worker.postMessage({
            action: "update-state",
            library: config.library,
          });
          break;
        }
        case "library-trim": {
          config.library.trim = element.checked;
          worker.postMessage({
            action: "update-state",
            library: config.library,
          });
          break;
        }
        case "library-format": {
          config.library.format =
            document.getElementById("library-format").value;
          worker.postMessage({
            action: "update-state",
            library: config.library,
          });
          break;
        }
        case "library-clips": {
          config.library.clips = element.checked;
          worker.postMessage({
            action: "update-state",
            library: config.library,
          });
          break;
        }
        case "confidenceValue":
        case "confidence": {
          handleThresholdChange(e);
          break;
        }
        case "overlap": {
          handleOverlapChange(e);
          break;
        }
        case "context": {
          toggleContextAwareMode(e);
          break;
        }
        case "attenuation": {
          handleAttenuationchange(e);
          break;
        }
        case "lowShelfFrequency": {
          handleLowShelfchange(e);
          break;
        }
        case "highPassFrequency": {
          handlePassFilterchange(DOM.HPSlider);
          break;
        }
        case "lowPassFrequency": {
          handlePassFilterchange(DOM.LPSlider);
          break;
        }
        // Charts
        case "hour":
        case "day":
        case "week": {
          STATE.chart.aggregation = element.value;
          callForChart();
          break;
        }
        case "stackYears": {
          STATE.chart.stackYears = element.checked;
          callForChart();
          break;
        }
        case "chart-locations": {
          const location = element.value ? Number(element.value) : undefined;
          STATE.chart.location = location;
          callForChart();
          break;
        }

        case "file-timestamp": {
          config.fileStartMtime = element.checked;
          worker.postMessage({
            action: "update-state",
            fileStartMtime: config.fileStartMtime,
          });
          break;
        }
        case "audio-notification": {
          config.audio.notification = element.checked;
          break;
        }
        case "species-week": {
          config.useWeek = element.checked;

          if (!config.useWeek) STATE.week = -1;
          worker.postMessage({
            action: "update-state",
            useWeek: config.useWeek,
          });
          updateList();
          break;
        }
        case "list-to-use": {
          config.list = element.value;
          config.models[config.selectedModel].list = element.value;
          updateList();
          setClassesUIState();
          break;
        }
        case "Aves":
        case "Amphibia":
        case "Insecta":
        case "Mammalia":
        case "Reptilia": {
          const includedClasses = ["Aves", "Amphibia", "Insecta", "Mammalia", "Reptilia"]
            .filter(cls => document.getElementById(cls)?.checked);

          if (includedClasses.length === 0) {
            document.getElementById("Aves").checked = true;
            includedClasses.push("Aves");
            }
          config.detect.classes = includedClasses;
          updateList();
          break;
        }
        case "locale": {
          let labelFile;
          if (element.value === "custom") {
            labelFile = config.models[config.selectedModel].customListFile;
            if (!labelFile) {
              generateToast({ type: "warning", message: "labelFileNeeded" });
              return;
            }
          } else {
            labelFile = getLabelFile();
            i18n
              .localiseUI(DOM.locale.value)
              .then((result) => (STATE.i18n = result));
            config.locale = element.value;
            setNocmig(config.detect.nocmig);
            contextAwareIconDisplay();
            updateListIcon();
            filterIconDisplay();
            initialiseDatePicker(STATE, worker, config, resetResults, filterResults, generateToast);
          }
          config.locale = element.value;
          STATE.picker.options.lang = element.value.replace(/_.*$/, "");
          readLabels({labelFile, updating:"locale"});
          break;
        }
        case "local": {
          config.local = element.checked;
          worker.postMessage({ action: "update-state", local: config.local });
          updateList();
          break;
        }
        case "model-to-use": {
          config.selectedModel = element.value;
          handleModelChange(config.selectedModel);
          break;
        }
        case "thread-slider": {
          // change number of threads
          DOM.numberOfThreads.textContent = DOM.threadSlider.value;
          // get backend
          const backend = config.models[config.selectedModel].backend;
          config.models[config.selectedModel][backend].threads =
            DOM.threadSlider.valueAsNumber;
          config[backend].threads = DOM.threadSlider.valueAsNumber;
          worker.postMessage({
            action: "change-threads",
            threads: DOM.threadSlider.valueAsNumber,
          });
          break;
        }
        case "window-size-slider": {
          if (isCoreMLBirdNETPlus(config.selectedModel)) {
            DOM.windowSizeSlider.value = 3;
            DOM.windowSizeValue.textContent = "3";
            break;
          }
          // change window size
          DOM.windowSizeValue.textContent = DOM.windowSizeSlider.value;
          const windowSize = DOM.windowSizeSlider.valueAsNumber;
          const selectedModel = config.selectedModel;
          config.models[selectedModel].windowSize = windowSize;
          worker.postMessage({
            action: "change-window-size",
            windowSize,
          });
          break;
        }        
        case "batch-size": {
          if (isCoreMLBirdNETPlus(config.selectedModel)) {
            DOM.batchSizeSlider.value = 16;
            DOM.batchSizeValue.textContent = "16";
            break;
          }
          DOM.batchSizeValue.textContent = DOM.batchSizeSlider.value;
          // get backend
          const backend = config.models[config.selectedModel].backend;
          config.models[config.selectedModel][backend].batchSize =
            DOM.batchSizeSlider.valueAsNumber;
          config[backend].batchSize = DOM.batchSizeSlider.valueAsNumber;
          worker.postMessage({
            action: "change-batch-size",
            batchSize: DOM.batchSizeSlider.valueAsNumber,
          });
          break;
        }
        case "colourmap": {
          config.colormap = element.value;
          const colorMapFieldset = document.getElementById("colormap-fieldset");
          if (config.colormap === "custom") {
            colorMapFieldset.classList.remove("d-none");
          } else {
            colorMapFieldset.classList.add("d-none");
          }
          if (spec.wavesurfer && STATE.currentFile) {
            spec.setOptions();
          }
          break;
        }
        case "window-function":{
          const windowFunc = document.getElementById("window-function").value;
          document.getElementById("alpha").classList.toggle("d-none", windowFunc !== "gauss")
          config.customColormap = {
              ...config.customColormap, 
              windowFunc
            };
          STATE.fileLoaded && spec.setOptions();
          break
        }
        case "scale":
        case "loud-color":
        case "mid-color":
        case "quiet-color":
        case "mid-color-threshold-slider":
        case "quiet-color-threshold-slider":
        case "autogain":
        case "preemphasis":
        case "range-db":
        case "split-channels":
        case "noverlap":
        case "alpha-slider": {
          const alpha = document.getElementById("alpha-slider").valueAsNumber;
          const autoGain = document.getElementById("autogain").checked;
          const preEmphasis = document.getElementById("preemphasis").checked ? 6 : 0;
          const rangeDB = document.getElementById("range-db").valueAsNumber;
          const splitChannels = document.getElementById("split-channels").checked;
          const noverlap = document.getElementById("noverlap").valueAsNumber;
          const loud = document.getElementById("loud-color").value;
          const mid = document.getElementById("mid-color").value;
          const quiet = document.getElementById("quiet-color").value;
          const quietThreshold = document.getElementById(
            "quiet-color-threshold-slider"
          ).valueAsNumber;
          const midThreshold = document.getElementById(
            "mid-color-threshold-slider"
          ).valueAsNumber;
          const scale = document.getElementById("scale").value;
          config.customColormap = {
            ...config.customColormap,
            loud,
            mid,
            quiet,
            quietThreshold,
            midThreshold,
            alpha,
            autoGain,
            preEmphasis,
            rangeDB,
            scale,
            splitChannels,
            noverlap
          };
          if (spec.wavesurfer && STATE.currentFile) {
            spec.setOptions();
          }
          break;
        }
        case "gain": {
          DOM.gainAdjustment.textContent = element.value + "dB";
          element.blur();
          config.audio.gain = element.value;
          worker.postMessage({ action: "update-state", audio: config.audio });
          config.filters.active || toggleFilters();
          if (STATE.fileLoaded) {
            const position = utils.clamp(
              spec.wavesurfer.getCurrentTime() / STATE.windowLength,
              0,
              1
            );
            postBufferUpdate({
              begin: STATE.windowOffsetSecs,
              position: position,
            });
          }
          break;
        }
        case "spec-labels": {
          const useLabels = element.checked;
          config.specLabels = useLabels;
          if (spec.wavesurfer && STATE.currentFile) {
            spec.spectrogram = spec.initSpectrogram();
            spec.wavesurfer.registerPlugin(spec.spectrogram);
            spec.applyMask();
            spec.reload();
          }
          break;
        }
        case "spec-detections": {
          config.specDetections = element.checked;
          worker.postMessage({
            action: "update-state",
            specDetections: config.specDetections,
          });
          break;
        }
        case "fromInput":
        case "fromSlider": {
          config.audio.frequencyMin = Math.min(element.valueAsNumber, config.audio.frequencyMax - 50);
          DOM.fromInput.value = config.audio.frequencyMin;
          DOM.fromSlider.value = config.audio.frequencyMin;
          spec.setRange({frequencyMin: config.audio.frequencyMin});
          checkFilteredFrequency();
          element.blur();
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }
        case "toInput":
        case "toSlider": {
          config.audio.frequencyMax = Math.max(element.valueAsNumber, config.audio.frequencyMin + 50);
          DOM.toInput.value = config.audio.frequencyMax;
          DOM.toSlider.value = config.audio.frequencyMax;
          spec.setRange({frequencyMax: config.audio.frequencyMax});
          checkFilteredFrequency();
          element.blur();
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }
        case "normalise": {
          config.filters.normalise = element.checked;
          element.checked && (config.filters.active = true);
          worker.postMessage({
            action: "update-state",
            filters: config.filters,
          });
          element.blur();
          if (STATE.fileLoaded) {
            const position = utils.clamp(
              spec.wavesurfer.getCurrentTime() / STATE.windowLength,
              0,
              1
            );
            postBufferUpdate({
              begin: STATE.windowOffsetSecs,
              position: position,
            });
          }
          break;
        }
        case "send-filtered-audio-to-model": {
          config.filters.sendToModel = element.checked;
          worker.postMessage({
            action: "update-state",
            filters: config.filters,
          });
          break;
        }

        case "format": {
          config.audio.format = element.value;
          showRelevantAudioQuality();
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }

        case "bitrate": {
          config.audio.bitrate = e.target.value;
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }

        case "quality": {
          config.audio.quality = element.value;
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }

        case "fade": {
          config.audio.fade = element.checked;
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }

        case "padding": {
          config.audio.padding = e.target.checked;
          DOM.audioFade.disabled = !DOM.audioPadding.checked;
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }

        case "downmix": {
          config.audio.downmix = e.target.checked;
          worker.postMessage({ action: "update-state", audio: config.audio });
          break;
        }
        case "debug-mode": {
          config.debug = !config.debug;
          window.electron.debugMode(config.debug);
          // Tell the worker
          worker.postMessage({ action: "update-state", debug: config.debug });
          break;
        }
      }
    }
    updatePrefs("config.json", config);
    const value = element.type === "checkbox" ? element.checked : element.value;
    target === "fileStart" ||
      trackEvent({uuid:config.UUID, event: "Settings Change", action: target, value: value, version: VERSION});
  }
});


function callForChart() {
  const {species, range, location, aggregation, stackYears: byYear} = STATE.chart;
  worker.postMessage({
    action: "chart",
    species,
    range,
    location,
    aggregation,
    byYear,
  });
}
/**
 * Updates the UI to reflect the selected species list type and displays relevant controls.
 *
 * Shows or hides UI elements based on the chosen list type ("location", "nocturnal", or "custom"). If "custom" is selected and no custom list file is set for the current model, displays a warning toast.
 *
 * @param {string} list - The selected species list type.
 */
function setListUIState(list) {
  // Sets User Preferences for chosen model
  // cf. modelSettingsDisplay
  DOM.listToUse.value = list;
  const listElements = document.querySelectorAll(".list-hidden, .list-visible");
  listElements.forEach((element) => {
    element.classList.replace("list-visible", "list-hidden");
  });
  if (list === "location") {
    DOM.speciesThresholdEl.classList.replace("list-hidden", "list-visible");
  } else if (list === "nocturnal") {
    DOM.localSwitchContainer.classList.replace("list-hidden", "list-visible");
  } else if (list === "custom") {
    DOM.customListContainer.classList.replace("list-hidden", "list-visible");
    if (!config.models[config.selectedModel].customListFile) {
      generateToast({ type: "warning", message: "listFileNeeded" });
    }
  }
}

/**
 * Load labels from a file and apply them to the application's locale labels or custom species list.
 *
 * Ensures an "Unknown Sp.<splitChar>Unknown Sp." entry is present. On success, sends an update to the worker to replace
 * either the locale labels or the custom list and triggers a results refresh when appropriate. On failure, surfaces a
 * user-facing error and highlights the list selector in the UI to prompt correction.
 *
 * @param {string} labelFile - Path or URL to the label file to load.
 * @param {string} [updating] - If set to `"list"`, update the custom species list; otherwise update locale labels.
 * @param {boolean} refreshResults - whether to call for a new set of results with the new list
 */
async function readLabels({labelFile, updating, refreshResults}) {
  try {
    const filecontents = await fs.promises.readFile(labelFile, "utf8");
    const labels = filecontents.trim().split(/\r?\n/);
    const unknown = `Unknown Sp.,Unknown Sp.`;
    const unknownPattern = /^Unknown Sp\.[,_~]Unknown Sp\.$/;
    if (!labels.some(l => unknownPattern.test(l))) labels.push(unknown);
    refreshResults ??= STATE.analysisDone && STATE.mode !== 'chart';
    if (updating === "list") {
      const MAX_LABELS = 15_000;
      const lines = labels.length;
      const validLinePattern = /^[^,_~]+[,_~][^,_~]+([,_~][^,_~]*){0,3}$/;
      // 1️⃣ Guard maximum line count first
      if (lines > MAX_LABELS) {
        generateToast({
          message: 'badListFormat',
          variables: {
            line: MAX_LABELS,
            value: "Too many labels"
          },
          type: 'warning'
        });
        config.list = 'birds';
        config.models[config.selectedModel].list = 'birds';
        updatePrefs("config.json", config);
        updateList({refreshResults})
        return;
      }

      // 2️⃣ Then validate format
      const invalidIndex = labels.findIndex(l => !validLinePattern.test(l));

      if (invalidIndex !== -1) {
        generateToast({
          message: 'badListFormat',
          variables: {
            line: invalidIndex + 1,
            value: labels[invalidIndex]
          },
          type: 'warning'
        });
        config.list = 'birds';
        config.models[config.selectedModel].list = 'birds';
        updatePrefs("config.json", config);
        updateList({refreshResults})
        return;
      }
      worker.postMessage({
        action: "update-list",
        species: isSpeciesViewFiltered(true),
        list: config.list,
        customLabels: labels,
        refreshResults, 
        member: STATE.isMember,
      });
      trackEvent({uuid:config.UUID, event: "UI", action: "Create", name: "Custom list", value: labels.length, version: VERSION});
    } else {
      LABELS = labels;
      worker.postMessage({
        action: "update-locale",
        locale: config.locale,
        labels: LABELS,
        refreshResults: STATE.analysisDone && STATE.mode !== 'chart',
      });
    }
  } catch (error) {
    generateToast({
      type: "error",
      message: "listNotFound",
      variables: { file: labelFile || 'undefined' },
    });
    DOM.customListSelector.classList.add("btn-outline-danger");
    if (!document.getElementById("settings").classList.contains("show")) {
      document.getElementById("navbarSettings").click();
    }
    document.getElementById("list-file-selector").focus();
  }
}

function filterLabels(e) {
  DOM.contextMenu.classList.add("d-none");
  const i18 = i18n.get(i18n.Context);
  createFilterDropdown(
    e,
    STATE.tagsList,
    STATE.labelColors,
    STATE.labelFilters,
    i18
  );
}

/**
 * Creates and displays a custom context menu based on the event target.
 *
 * This asynchronous function handles user interactions for generating a context menu
 * in the spectrogram interface. It performs the following actions:
 * - Pauses playback when a spectrogram interaction identifies a region.
 * - Stops the propagation of the triggering event.
 * - Checks and adjusts for region detection within the spectrogram.
 * - Determines the context (e.g., summary, selection, or results) of the click and sets
 *   visibility flags for specific menu items.
 * - For a result row whose file or region does not match the active region, activates
 *   the row and waits for its file; returns early if that file is still not loaded
 *   when the wait ends. Region boundaries match when both differ by less than
 *   0.001 seconds. A summary target may be clicked to update the selection.
 * - Constructs the HTML for the context menu with options such as playing a region,
 *   analyzing a selection, creating/editing a manual record, exporting a clip, comparing,
 *   or deleting records.
 * - Sets the modal title based on whether the action is to create or edit a record.
 * - Attaches event listeners to handle deletion and record entry actions based on the context.
 * - Adjusts certain menu items' visibility depending on the active context.
 * - Positions the context menu at the event coordinates.
 *
 * @async
 * @param {Event} e - The event object that triggers the context menu (typically a MouseEvent).
 * @returns {Promise<void>} Resolves after scheduling menu positioning, or on an early return.
 */
async function createContextMenu(e) {
  if (!STATE.fileLoaded) return;
  e.stopPropagation();
  if (this.closest("#spectrogramWrapper")){
    const region = spec.checkForRegion(e, true);
    if (!region)  return
      // If we let the playback continue, the region may get wiped
    if (spec.wavesurfer?.isPlaying()) await WSPlayPause();
  }
  const i18 = i18n.get(i18n.Context);
  const target = e.target;
  const resultRow = target.closest("#resultTableBody")
    ? target.closest("tr")
    : null;
  const result = resultRow && unpackNameAttr(resultRow);
  const resultRegionMatches =
    result &&
    result.file === STATE.currentFile &&
    STATE.activeRegion &&
    Math.abs(
      STATE.activeRegion.start + STATE.windowOffsetSecs - result.start
    ) < 0.001 &&
    Math.abs(
      STATE.activeRegion.end + STATE.windowOffsetSecs - result.end
    ) < 0.001;
  if (target.closest("#sort-label")) {
    if (STATE.isMember) filterLabels(e);
    return;
  } else if (target.classList.contains("circle") || target.closest("thead"))
    return;
  let hideInSummary = "", hideInSelection = "", disableWhenPredicting = "", plural = "";
  const inSummary = target.closest("#speciesFilter");
  const resultContext = !target.closest("#summaryTable");
  if (inSummary) {
    hideInSummary = "d-none";
    plural = "s";
  } else if (target.closest("#selectionResultTableBody")) {
    hideInSelection = "d-none";
  }
  if (PREDICTING) disableWhenPredicting = "disabled";
  const hideFindSimilar = (['analyse', 'archive']).includes(STATE.mode) && ! ['chirpity', 'nocmig'].includes(config.selectedModel) ? '' : 'd-none';
  // If we haven't clicked the active row or we cleared the region, load the row we clicked
  if (resultContext || hideInSelection || hideInSummary) {
    // Lets check if the summary needs to be filtered
    if (
      (inSummary && !target.closest("tr").classList.contains("text-warning")) ||
      (resultRow && (resultRow !== activeRow || !resultRegionMatches))
    ) {
      if (resultRow) {
        const file = activateResultRow(resultRow, true);
        await utils.waitFor(
          () => STATE.fileLoaded && STATE.currentFile === file
        );
        if (!STATE.fileLoaded || STATE.currentFile !== file) {
          console.warn("Could not load result file for context menu", file);
          return;
        }
      } else {
        target.click();
        await utils.waitFor(() => STATE.fileLoaded);
      }
    }
  }
  if (!STATE.activeRegion && !inSummary) return;

  const createOrEdit =
    STATE.activeRegion?.label || target.closest("#summary") ? i18.edit : i18.create;
  const disabled = STATE.isMember 
    && STATE.analysisDone ? '' : 'disabled';
  DOM.contextMenu.innerHTML = `
    <div id="${inSummary ? "inSummary" : "inResults"}">
      <ul class="list-unstyled mb-1">
        <li class="dropdown-item ${hideInSummary}" id="play-region"><span class='material-symbols-outlined'>play_circle</span> ${i18.play}</li>
        <li class="dropdown-item ${hideInSummary} ${hideInSelection} ${disableWhenPredicting}" id="context-analyse-selection">
          <span class="material-symbols-outlined">search</span> ${i18.analyse}
        </li>
        <li class="dropdown-item ${disableWhenPredicting} ${hideFindSimilar} ${hideInSummary} ${hideInSelection} ${disabled}" id="context-find-similar">
          <span class="material-symbols-outlined">search</span> ${i18.find}
        </li>
        <div class="dropdown-divider ${hideInSummary}"></div>
        <li class="dropdown-item  ${hideInSelection}" id="create-manual-record">
          <span class="material-symbols-outlined">edit_document</span> ${createOrEdit} ${i18.record}
        </li>
        <li class="dropdown-item" id="context-create-clip">
          <span class="material-symbols-outlined">music_note</span> ${i18.export}
        </li>
          <span class="dropdown-item" id="context-xc" target="xc">
            <img src='img/logo/XC.png' alt='' style="filter:grayscale(100%);height: 1.5em"> ${i18.compare}
          </span>
        <div class="dropdown-divider ${hideInSelection}"></div>
        <li class="dropdown-item ${hideInSelection}" id="context-delete">
          <span class='delete material-symbols-outlined'>delete_forever</span> ${i18.delete}
        </li>
      </ul>
    </div>
    `;
  const modalTitle = document.getElementById("record-entry-modal-label");
  const contextDelete = document.getElementById("context-delete");
  modalTitle.textContent = `${createOrEdit}`;
  if (!hideInSelection) {
    resultContext
      ? contextDelete.addEventListener("click", deleteRecord)
      : contextDelete.addEventListener("click", function () {
          deleteSpecies(target);
        });
  }
  // Add event Handlers
  if (!hideInSelection) {
    document
      .getElementById("create-manual-record")
      .addEventListener("click", function (e) {
        if (e.target.textContent.includes("Edit")) {
          showRecordEntryForm("Update", !!hideInSummary);
        } else {
          showRecordEntryForm("Add", !!hideInSummary);
        }
      });
  }
  if (!(inSummary || STATE.activeRegion?.label || hideInSelection || hideInSummary)) {
    const xc = document.getElementById("context-xc");
    xc.classList.add("d-none");
    contextDelete.classList.add("d-none");
  }
  setTimeout(() => positionMenu(DOM.contextMenu, e), 100);
}

/**
 * Positions a context menu element near the mouse event, ensuring it remains within the visible viewport.
 *
 * Adjusts the menu's top and left coordinates to prevent it from overflowing the right or bottom edges of the window.
 *
 * @param {HTMLElement} menu - The menu element to position.
 * @param {MouseEvent} event - The mouse event triggering the menu display.
 */
function positionMenu(menu, event) {
  menu.classList.remove("d-none");
  // Calculate menu positioning:
  const menuWidth = menu.clientWidth;
  const menuHeight = menu.clientHeight;
  let top = event.pageY - 50;
  let left = event.pageX;
  // Check if the menu would be displayed partially off-screen on the right
  if (left + menuWidth > window.innerWidth) {
    left = window.innerWidth - menuWidth - 15;
  }

  // Check if the menu would be displayed partially off-screen on the bottom
  if (top + menuHeight > window.innerHeight - 90) {
    top = window.innerHeight - menuHeight - 90;
  }

  menu.style.display = "block";
  menu.style.top = top + "px"; 
  menu.style.left = left + "px";
}

[DOM.spectrogramWrapper, DOM.resultTableElement, selectionTable].forEach(
  (el) => {
    el.addEventListener("contextmenu", createContextMenu);
  }
);

const recordEntryModalDiv = document.getElementById("record-entry-modal");
const recordEntryModal = new bootstrap.Modal(recordEntryModalDiv, {
  backdrop: "static",
});

const recordEntryForm = document.getElementById("record-entry-form");

const getSplitChar = () => config.selectedModel === "perch v2" ? /[,~]/ : /[,_]/;
/**
 * Displays and populates the record entry modal for adding or updating audio record details.
 *
 * Automatically fills form fields such as species, call count, comment, model ID, and score based on the current selection or batch mode. Adjusts UI elements for batch operations, updates localized labels, and initializes the label selector with available tags. Focus is set to the bird autocomplete input when the modal appears.
 *
 * @param {string} mode - The record update mode identifier.
 * @param {boolean} batch - Whether to apply batch mode settings.
 * @returns {Promise<void>} Resolves when the record entry form is ready and displayed.
 */
async function showRecordEntryForm(mode, batch) {
  const { activeRegion, windowOffsetSecs} = STATE;
  if (!activeRegion || windowOffsetSecs == null || Number.isNaN(windowOffsetSecs)) {
    console.warn("showRecordEntryForm called without a valid activeRegion/windowOffsetSecs");
    return;
  }

  const i18 = i18n.get(i18n.Headings);
  const cname = batch
    ? document.querySelector("#speciesFilter .text-warning .cname .cname")?.textContent ?? ""
    : activeRegion.label || "";
  let callCount = "",
    commentText = "",
    modelID, score;
  if (cname && activeRow) {
    // Populate the form with existing values
    ({modelID, score} = unpackNameAttr(activeRow))
    commentText = activeRow.querySelector(".comment > span")?.title || "";
    callCount = parseInt(activeRow.querySelector(".call-count").textContent);
  } else {
    // Brand new record
    modelID = 0;
  }
  document
    .querySelectorAll(".species-search-label")
    .forEach((label) => (label.textContent = i18.search));
  const selectedBird = recordEntryForm.querySelector("#selected-bird");
  const autoComplete = document.getElementById("bird-autocomplete");
  autoComplete.value = "";
  const focusBirdList = () => autoComplete.focus();
  const speciesDisplay = document.createElement("div");
  speciesDisplay.className = "border rounded w-100";
  if (cname) {
    const species = LABELS.find(sp => sp.split(getSplitChar(LABELS))[1] === cname);
    if (species) {
      const [sciName, commonName] = species.split(getSplitChar(LABELS));
      const styled = `${commonName}<br/><i>${sciName}</i>`;
      selectedBird.innerHTML = styled;
    } else {
      selectedBird.innerHTML = i18.searchPrompt;
    }
  } else {
    selectedBird.innerHTML = i18.searchPrompt;
  }

  const batchHide = recordEntryForm.querySelectorAll(".hide-in-batch");
  batchHide.forEach((el) =>
    batch ? el.classList.add("d-none") : el.classList.remove("d-none")
  );

  recordEntryForm.querySelector("#call-count").value = callCount || 1;
  recordEntryForm.querySelector("#record-comment").value = commentText;
  recordEntryForm.querySelector("#DBmode").value = mode;
  recordEntryForm.querySelector("#batch-mode").value = batch;
  recordEntryForm.querySelector("#original-id").value = cname;
  recordEntryForm.querySelector("#original-modelID").value = modelID;
  recordEntryForm.querySelector("#original-score").value = score;
  const labelText = activeRow?.querySelector(".label").textContent;

  const labels = STATE.tagsList.map((item) => item.name);
  const i18nOptions = i18n.get(i18n.Select);
  const select = new CustomSelect({
    theme: "light",
    labels: labels,
    i18n: i18nOptions,
    preselectedLabel: labelText,
  });
  const container = document.getElementById("label-container");
  container.textContent = "";
  container.appendChild(select);
  recordEntryModalDiv.addEventListener("shown.bs.modal", focusBirdList);
  recordEntryModal.show();
}

recordEntryForm.addEventListener("submit", function (e) {
  const { activeRegion, windowOffsetSecs} = STATE;
  e.preventDefault();
  if (!activeRegion || windowOffsetSecs == null || Number.isNaN(windowOffsetSecs)) {
    console.warn("submit showRecordEntryForm called without a valid activeRegion/windowOffsetSecs");
    return;
  }
  const action = document.getElementById("DBmode").value;
  // cast boolstring to boolean
  const batch = document.getElementById("batch-mode").value === "true";
  const cname = document
    .getElementById("selected-bird")
    .innerText.split("\n")[0];
  // Check we selected a species
  if (!LABELS.some((item) => item.includes(cname))) return;
  let start, end;
  start = windowOffsetSecs + activeRegion.start;
  end = windowOffsetSecs + activeRegion.end;
  const region = spec.REGIONS.getRegions().find(
    (region) => region.start === STATE.activeRegion.start
  );
  // You can still add a record if you cleared the regions
  region?.setOptions({ content: cname });
  const originalCname = document.getElementById("original-id").value || cname;
  // Update the region label
  const count = document.getElementById("call-count")?.valueAsNumber;
  const comment = document.getElementById("record-comment")?.value;
  const select = document.getElementById("label-container").firstChild;
  const modelID = Number(document.getElementById("original-modelID").value) || 0;
  const confidence = Number(document.getElementById("original-score").value) || null;
  const label = select.selectedValue;

  recordEntryModal.hide();
  insertManualRecord({
    files: STATE.currentFile,
    cname,
    start,
    end,
    comment,
    count,
    label,
    action,
    batch,
    originalCname,
    confidence,
    modelID
  });
});

const insertManualRecord = ( {
  files,
  cname,
  start,
  end,
  comment,
  count,
  label,
  action,
  batch,
  originalCname,
  confidence,
  reviewed,
  modelID,
  undo
}  = {}) => {
  // Prevent null/NaN start/datetime entries
  if (start == null || Number.isNaN(start)) return;
  worker.postMessage({
    action: "insert-manual-record",
    cname,
    originalCname,
    start,
    end,
    comment,
    count,
    file: files,
    label,
    DBaction: action,
    batch,
    confidence,
    position: {
      row: activeRow?.rowIndex - 1,
      page: pagination.getCurrentPage(),
    }, //  have to account for the header row
    speciesFiltered: isSpeciesViewFiltered(true),
    reviewed,
    modelID,
    undo
  });
};

/**
 * Updates the frequency filter UI to indicate whether a custom frequency range is active.
 *
 * Applies warning styles and enables the reset button if the frequency range differs from the default; otherwise, restores default styles and disables the reset button.
 */
function checkFilteredFrequency() {
  const resetButton = document.getElementById("reset-spec-frequency");
  // const defaultMax = config.selectedModel.includes('slow') ? 120000 : 11950;
  const defaultMax = 11950;
  if (config.audio.frequencyMin > 0 || config.audio.frequencyMax < defaultMax) {
    document.getElementById("frequency-range").classList.add("text-warning");
    resetButton.classList.add("btn-warning");
    resetButton.classList.remove("btn-secondary", "disabled");
  } else {
    document.getElementById("frequency-range").classList.remove("text-warning");
    resetButton.classList.remove("btn-warning");
    resetButton.classList.add("btn-secondary", "disabled");
  }
}

async function locateFile(file) {
  const files = await window.electron.openDialog("showOpenDialog", {
    type: "audio",
    fileOrFolder: "openFile",
    buttonLabel: "Select File",
    title: `Select the file to replace ${file}`,
  });
  if (!files.canceled) {
    worker.postMessage({
      action: "relocated-file",
      originalFile: file,
      updatedFile: files.filePaths[0],
    });
    renderFilenamePanel();
  }
}

function deleteFile(file) {
  // EventHandler caller
  if (typeof file === "object" && file instanceof Event) {
    file = STATE.currentFile;
  }
  if (file) {
    const i18nPurge = {
      en: `This will remove ${file} and all the associated detections from the database archive. Proceed?`,
      da: `Dette vil fjerne ${file} og alle tilknyttede registreringer fra databasearkivet. Fortsæt?`,
      de: `Dadurch werden ${file} und alle zugehörigen Erkennungen aus dem Datenbankarchiv entfernt. Fortfahren?`,
      es: `Esto eliminará ${file} y todas las detecciones asociadas del archivo de la base de datos. ¿Continuar?`,
      fr: `Cela supprimera ${file} et toutes les détections associées de l'archive de la base de données. Continuer ?`,
      nl: `Dit verwijdert ${file} en alle bijbehorende detecties uit het databasearchief. Doorgaan?`,
      pt: `Isso removerá ${file} e todas as detecções associadas do arquivo do banco de dados. Prosseguir?`,
      ru: `Это удалит ${file} и все связанные обнаружения из архива базы данных. Продолжить?`,
      sv: `Detta kommer att ta bort ${file} och alla tillhörande detektioner från databasarvet. Fortsätt?`,
      zh: `这将删除 ${file} 及其所有相关检测记录从数据库存档中。继续吗？`,
    };
    const message = i18n.get(i18nPurge);
    if (confirm(message)) {
      worker.postMessage({
        action: "purge-file",
        fileName: file,
      });
      resetResults();
    }
    renderFilenamePanel();
  }
}

function compressAndOrganise() {
  worker.postMessage({
    action: "compress-and-organise",
  });
}

// TOUR functions
const tourModal = document.getElementById("tourModal");
// Initialize the Bootstrap modal

// Function to start the tour
function startTour() {
  var modal = new bootstrap.Modal(tourModal, {
    backdrop: "static", // Prevent closing by clicking outside the modal
    keyboard: false, // Prevent closing by pressing Esc key
  });
  modal.show();
}

// Function to highlight an element on the page
function highlightElement(selector) {
  // Remove any previous highlights
  var highlightedElements = document.querySelectorAll(".highlighted");
  highlightedElements.forEach(function (element) {
    element.classList.remove("highlighted");
  });
  // Add a highlight class to the selected element
  var selectedElement = document.querySelector(selector);
  if (selectedElement) {
    selectedElement.classList.add("highlighted");
  }
}

// Event handler for when the carousel slides
document
  .getElementById("carouselExample")
  .addEventListener("slid.bs.carousel", function () {
    // Get the active carousel item
    var activeItem = document.querySelector(
      "#carouselExample .carousel-inner .carousel-item.active"
    );
    // Get the element selector associated with the current step
    var elementSelector = activeItem.dataset.elementSelector;
    // Highlight the corresponding element on the page
    highlightElement(elementSelector);

    if (elementSelector === "#fileContainer") {
      // Create and dispatch a new 'contextmenu' event
      var element = document.getElementById("filename");
      var contextMenuEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientY: element.offsetTop + 2 * element.offsetHeight,
        clientX: 20,
      });
      buildFileMenu(contextMenuEvent);
    } else {
      DOM.contextMenu.classList.remove("show");
    }
  });

// Event handler for closing the modal
tourModal.addEventListener("hidden.bs.modal", function () {
  // Remove any highlights when the modal is closed
  var highlightedElements = document.querySelectorAll(".highlighted");
  highlightedElements.forEach(function (element) {
    element.classList.remove("highlighted");
  });
  config.seenTour = true;
  updatePrefs("config.json", config);
});

// Event handler for starting the tour
const prepTour = async () => {
  if (!STATE.fileLoaded) {
    const example_file = await window.electron.getAudio();
    // create a canvas for the audio spec
    utils.showElement(["spectrogramWrapper"], false);
    loadAudioFileSync({ filePath: example_file });
  }
  startTour();
};

// Function to display update download progress
const tracking = document.getElementById("update-progress");
const updateProgressBar = document.getElementById("update-progress-bar");
const displayProgress = (progressObj, text) => {
  if (isNaN(progressObj.percent)) return;
  tracking.querySelector('span').textContent = text;
  tracking.classList.remove("d-none");
  // Update your UI with the progress information
  updateProgressBar.value = progressObj.percent;
  if (progressObj.percent > 99.8) tracking.classList.add("d-none");
};
window.electron.onDownloadProgress((_event, progressObj) =>
  displayProgress(progressObj, "Downloading the latest update: ")
);



const loadingFiles = ({hide, content}) => {
  content ??= "Loading file...";
  if (hide){
    clearTimeout(loadingTimeout);
    DOM.loading.classList.add("d-none");
  } else {
    loadingTimeout = setTimeout(() => {
      DOM.loading.querySelector("#loadingText").textContent = content;
      DOM.loading.style.color = spec?.wsTextColour()[0] || 'black';
      DOM.loading.classList.remove("d-none");
    }, 500);
  }
}
const toastContainersWithHandlers = new WeakSet();

/**
 * Installs toast cleanup handlers once per container. Hidden toasts are removed;
 * a clear-all click removes every toast in the container. Any corresponding
 * Bootstrap toast instances are disposed.
 *
 * @param {HTMLElement} container - Container holding the toasts.
 */
function setupToastContainerHandlers(container) {
  if (toastContainersWithHandlers.has(container)) return;
  toastContainersWithHandlers.add(container);

  container.addEventListener("click", (event) => {
    const clearAllButton = event.target.closest("[data-clear-all-toasts]");
    if (!clearAllButton) return;

    container.querySelectorAll(".toast").forEach((toastElement) => {
      bootstrap.Toast.getInstance(toastElement)?.dispose();
      toastElement.remove();
    });
  });

  container.addEventListener("hidden.bs.toast", (event) => {
    const toastElement = event.target.closest(".toast");
    if (!toastElement || !container.contains(toastElement)) return;
    bootstrap.Toast.getInstance(toastElement)?.dispose();
    toastElement.remove();
  });
}

/**
 * Displays a toast notification in the UI with optional localization, icon, and notification sound.
 *
 * The toast can be customized by type (info, warning, error), message variables, and autohide behavior. Its clear-all button removes all toasts in the container. For certain messages, such as analysis completion after a long duration, it may also trigger a desktop notification or play a sound if enabled in the configuration.
 *
 * @param {Object} [options] - Toast configuration options.
 * @param {string} [options.message] - The message key or text to display.
 * @param {string} [options.type] - The type of toast ('info', 'warning', or 'error').
 * @param {boolean} [options.autohide] - Whether the toast should automatically hide. Defaults to true unless the type is 'error'.
 * @param {Object} [options.variables] - Variables for message interpolation.
 * @param {string} [options.locate] - Additional HTML or text to append to the message.
 */
function generateToast({
  message = "",
  type = "info",
  autohide,
  variables = undefined,
  locate = "",
} = {}) {
  // By default toasts are autohidden, unless they are errors
  autohide = autohide === undefined ? type !== "error" : autohide;
  // i18n
  const i18 = i18n.get(i18n.Toasts);
  loadingFiles({hide:true})
  if (message === "predictionFailed") {
    variables = {
      ...variables,
      error: utils.escapeHTML(String(variables?.error ?? "")),
    };
  } else if (message === "saveBlocked") {
    const saveErrorVariables = variables || {};
    variables = {
      ...saveErrorVariables,
      filePath: utils.escapeHTML(String(saveErrorVariables.filePath ?? "")),
      readableError: i18[saveErrorVariables.readableError] || i18.saveBlockedUnknown,
      errorMessage: utils.escapeHTML(String(saveErrorVariables.errorMessage ?? "")),
    };
  }
  if (message === "noFile") {
    // Alow further interactions!!
    STATE.currentFile && (STATE.fileLoaded = true);
  } else if (message === 'corruptFile') {
    const files = variables.files.split('<br>').filter(f => f !== '');
    files.forEach(f => removeOpenFile(f));
    if (!STATE.currentFile) {
      STATE.fileLoaded = false;
    }
  }
  message = variables
    ? utils.interpolate(i18[message], variables)
    : i18[message] || message;
  // add option to locate a missing file
  message += locate;
  const domEl = document.getElementById("toastContainer");
  setupToastContainerHandlers(domEl);

  const wrapper = document.createElement("div");
  // Add toast attributes
  wrapper.setAttribute("class", "toast");
  wrapper.setAttribute("role", "alert");
  wrapper.setAttribute("aria-live", "assertive");
  wrapper.setAttribute("aria-atomic", "true");

  // Create elements
  const toastHeader = document.createElement("div");
  toastHeader.className = "toast-header";

  const iconSpan = document.createElement("span");
  iconSpan.classList.add("material-symbols-outlined", "pe-2");
  iconSpan.textContent = type; // The icon name
  const typeColours = {
    info: "text-primary",
    warning: "text-warning",
    error: "text-danger",
  };
  const typeText = {
    info: i18.info,
    warning: i18.warning,
    error: i18.error,
  };
  iconSpan.classList.add(typeColours[type]);
  const strong = document.createElement("strong");
  strong.className = "me-auto";
  strong.textContent = typeText[type];

  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn-close";
  button.setAttribute("data-bs-dismiss", "toast");
  button.setAttribute("aria-label", "Close");

  const clearAllButton = document.createElement("button");
  clearAllButton.type = "button";
  clearAllButton.id = "clearAllToasts"; // not used for lookup, only logging
  clearAllButton.className =
    "btn btn-sm btn-outline-secondary text-body-secondary text-decoration-none text-nowrap p-1 me-2";
  clearAllButton.textContent = i18n.get(i18n.Context).clearAll;
  clearAllButton.setAttribute("data-clear-all-toasts", "");

  // Append elements to toastHeader
  toastHeader.appendChild(iconSpan);
  toastHeader.appendChild(strong);
  toastHeader.appendChild(clearAllButton);
  toastHeader.appendChild(button);

  // Create toast body
  const toastBody = document.createElement("div");
  toastBody.className = "toast-body";
  toastBody.innerHTML = message; // Assuming message is defined

  // Append header and body to the wrapper
  wrapper.appendChild(toastHeader);
  wrapper.appendChild(toastBody);

  domEl.appendChild(wrapper);
  const toast = new bootstrap.Toast(wrapper, { autohide: autohide });
  toast.show();
  if (message === i18.complete) {
    const duration = utils.parseDuration(
      DIAGNOSTICS["Analysis Duration"]
    );
    if (config.audio.notification && duration > 30) {
      if (Notification.permission === "granted") {
        // Check whether notification permissions have already been granted;
        // if so, create a notification
        const notification = new Notification(
          `Analysis completed in ${duration.toFixed(0)} seconds`,
          { requireInteraction: true, icon: "img/icon/chirpity_logo.png" }
        );
      } else if (Notification.permission !== "denied") {
        // We need to ask the user for permission
        Notification.requestPermission().then((permission) => {
          // If the user accepts, let's create a notification
          if (permission === "granted") {
            const notification = new Notification(
              `Analysis completed in ${duration.toFixed(0)} seconds`,
              { requireInteraction: true, icon: "img/icon/chirpity_logo.png" }
            );
          }
        });
      } else {
        notificationSound = document.getElementById("notification");
        notificationSound.play();
      }
    }
  }
}

/**
 * Fetch and display Xeno-Canto audio comparisons for the currently selected species and call type.
 *
 * Loads cached comparison lists when available; otherwise queries the Xeno-Canto API for several call/type categories, deduplicates and limits results per category, updates the cache, and renders the comparison UI. Shows a user notification when no comparisons are found or when a fetch error occurs.
 */
async function getXCComparisons() {
  if (! activeRow) return
  let {sname, cname} = unpackNameAttr(activeRow);
  cname.includes("call)") ? "call" : "";
  let XCcache;
  try {
    const data = await fs.promises.readFile(
      p.join(appPath, "XCcache.json"),
      "utf8"
    );
    XCcache = JSON.parse(data);
  } catch (err) {
    config.debug && console.log("No XC cache found", err);
    XCcache = {}; // Set XCcache as an empty object
  }

  if (XCcache[sname]) renderComparisons(XCcache[sname], cname);
  else {
    const content = "Loading Xeno-Canto data...";
    loadingFiles({hide:false, content})
    const bats = config.selectedModel.includes('batpack');
    const quality = '+q:">C"';
    const defaultLength = bats ? '+len:"0.5-10"' : '+len:"3-15"';
    sname = XCtaxon[sname] || sname;
    const types = bats
      ? ['distress call', 'feeding buzz', 'social call', 'echolocation', 'song']
      : ['nocturnal flight call', 'flight call', 'call', 'song'];
    const frogs = config.selectedModel.includes('frog');
    if (frogs) types.push('advertisement call', 'territorial call', 'distress call');
    const filteredLists = {}
    types.forEach((type) => {
      filteredLists[type] = []; // Initialize each type with an empty array
    });

    // Create an array of promises—one for each call type
    const fetchRequests = types.map((type) => {
      type = type.replaceAll(" ", "%20"); // Replace spaces with entities for the API query
      // Use a different length parameter for "song"
      const typeLength = type === "song" ? '+len:"10-30"' : defaultLength;
      const query = `https://xeno-canto.org/api/3/recordings?key=d5e2d2775c7f2b2fb8325ffacc41b9e6aa94679e&query=sp:"${sname}"${quality}${typeLength}+type:"${type}"`;
      
      return fetch(query)
        .then((response) =>
          response.json().then((payload) => {
            if (!response.ok) {
              loadingFiles({hide:true})
              generateToast({ type: "error", message: payload.message || "noXC" });
              return null;
            }
            return payload;
          })
        )
        .then((data) => {
          if (!data || !data.recordings) return [];
          // Map each recording to the desired format and filter out empty file URLs
          const recordings = data.recordings
            .map((record) => ({
              file: record.file,    // media file
              rec: record.rec,      // recordist
              url: record.url,      // URL on XC
              type: record.type,    // call type
              smp: record.smp,      // sample rate
              licence: record.lic   // licence
            }))
            .filter((record) => record.file);
          // Shuffle the list so that subsequent slicing gives a different order
          utils.shuffle(recordings);
          return recordings;
        })
        .catch((error) => {
          loadingFiles({hide:true})
          console.warn(`Error getting XC data for type:${type}`, error);
          return [];
        });
    });
    
    // Wait for all four requests to complete
    Promise.all(fetchRequests).then((results) => {
      loadingFiles({hide:true})
      // Use a Set to track unique records by a chosen key, here we use 'file'
      const seenRecords = new Set();
    
      types.forEach((type, index) => {
        // Remove duplicates that have already been added from higher priority types.
        const uniqueRecords = results[index].filter(record => {
          const key = record.file;  // change this key if needed
          if (seenRecords.has(key)) {
            return false;
          } else {
            seenRecords.add(key);
            return true;
          }
        });
        // Limit to 10 records per type after shuffling and de-duplication
        filteredLists[type] = uniqueRecords.slice(0, 10);
      });
      
      // If all lists are empty, notify the user
      if (Object.values(filteredLists).every(arr => arr.length === 0)) {
        generateToast({ type: "warning", message: "noComparisons" });
        return;
      }
    
      // Cache and render the results
      XCcache[sname] = filteredLists;
      updatePrefs("XCcache.json", XCcache);
      // console.log("XC response", filteredLists);
      renderComparisons(filteredLists, cname);
    });
    

  }
}


function renderComparisons(lists, cname) {
  const i18 = i18n.get(i18n.Context);
  const i18nTitle = i18n.get(i18n.Titles);
  cname = cname.replace(/\(.*\)/, "").replace("?", "");
  const compareDiv = document.createElement("div");
  compareDiv.classList.add("modal", "modal-fade", "model-lg");
  compareDiv.id = "compareModal";
  compareDiv.tabIndex = -1;
  compareDiv.setAttribute("aria-labelledby", "compareModalLabel");
  compareDiv.setAttribute("aria-modal", "true");
  compareDiv.setAttribute("data-bs-backdrop", "static");
  const compareHTML = `
        <div class="modal-dialog modal-lg modal-dialog-bottom w-100">
            <div class="modal-content">
                <div class="modal-header pt-1 pb-0 bg-dark bg-opacity-25"><h5>${cname}</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>
                    <div class="modal-body pt-0 pb-1">
                        <ul class="nav nav-tabs navbar navbar-expand p-0 pt-1" id="callTypeHeader" role="tablist"></ul>
                        <div class="tab-content" id="recordings"></div>
                        <div class="modal-footer justify-content-center pb-0">
                            <button id="playComparison" class="p-1 pe-2 btn btn-outline-secondary" title="${i18nTitle.playToggle}">
                                <span class="material-symbols-outlined ">play_circle</span><span
                                class="align-middle d-none d-lg-inline"> ${i18.play} </span>
                                /
                                <span class="material-symbols-outlined">pause</span><span
                                class="align-middle d-none d-lg-inline-block">${i18.pause}</span>
                            </button>
                            <div class="btn-group" role="group">
                                <button id="cmpZoomIn" title="${i18nTitle.zoomIn}" class="btn btn-outline-secondary p-0">
                                <span class="material-symbols-outlined zoom-xc">zoom_in</span>
                                </button>
                                <button id="cmpZoomOut" title="${i18nTitle.zoomOut}" class="btn btn-outline-secondary p-0"
                                style="max-width: 70px"><span class="material-symbols-outlined zoom-xc align-middle">zoom_out</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
  compareDiv.innerHTML = compareHTML;
  //const indicatorList = compareDiv.querySelector('.carousel-indicators');
  const callTypeHeader = compareDiv.querySelector("#callTypeHeader");
  const recordings = compareDiv.querySelector("#recordings");
  let count = 0;
  Object.keys(lists).forEach((callType) => {
    const active = count === 0 ? "active" : "";
    const callTypePrefix = callType.replaceAll(" ", "-").replaceAll('"', '');
    if (lists[callType]?.length) {
      // tab headings
      const tabHeading = document.createElement("li");
      tabHeading.classList.add("nav-item");
      tabHeading.setAttribute("role", "presentation");
      const button = `<button class="nav-link text-nowrap ${active}" id="${callTypePrefix}-tab" data-bs-toggle="tab" data-bs-target="#${callTypePrefix}-tab-pane" type="button" role="tab" aria-controls="${callTypePrefix}-tab-pane" aria-selected="${
        count === 0
      }">${i18[callType.replaceAll('"', '')]}</button>`;
      tabHeading.innerHTML = button;
      callTypeHeader.appendChild(tabHeading);

      // Tab pane for each call type
      const tabContentPane = document.createElement("div");
      tabContentPane.classList.add("tab-pane", "fade");
      count === 0 && tabContentPane.classList.add("show", "active");
      tabContentPane.id = callTypePrefix + "-tab-pane";
      tabContentPane.setAttribute("role", "tabpanel");
      tabContentPane.setAttribute("aria-labelled-by", callTypePrefix + "-tab");
      recordings.appendChild(tabContentPane);
      // Content carousels in each tab-pane
      const carousel = document.createElement("div");
      carousel.classList.add("carousel", "carousel-dark", "slide");
      carousel.id = `${callTypePrefix}-comparisons`;
      carousel.setAttribute("data-bs-ride", "false");
      carousel.setAttribute("data-bs-wrap", "true");
      //carousel indicators
      carousel.innerHTML = `<div class="carousel-inner"></div><div class="carousel-indicators position-relative mt-3"></div> `;
      tabContentPane.appendChild(carousel);
      //carousel items for each recording in the list
      const carouselIndicators = carousel.querySelector(".carousel-indicators");
      const examples = lists[callType];
      const carouselInner = carousel.querySelector(".carousel-inner");
      for (let i = 0; i < examples.length; i++) {
        const recording = examples[i];
        const carouselItem = document.createElement("div");
        const indicatorItem = document.createElement("button");
        indicatorItem.setAttribute(
          "data-bs-target",
          `#${callTypePrefix}-comparisons`
        );
        indicatorItem.setAttribute("data-bs-slide-to", `${i}`);
        carouselItem.classList.add("carousel-item");
        // Need to have waveform and spec in the same container for zoom to work.
        // This css caps the height, and only shows the spec, at the bottom
        carouselItem.style.height = "256px";
        carouselItem.style.display = "flex";
        carouselItem.style.flexDirection = "column";
        carouselItem.style.justifyContent = "flex-end";
        i === 0 && carouselItem.classList.add("active");
        i === 0 && indicatorItem.classList.add("active");
        // create div for wavesurfer
        const mediaDiv = document.createElement("div");
        mediaDiv.id = `${callType}-${i}`;
        const specDiv = document.createElement("div");
        specDiv.id = `${callTypePrefix}-${i}-compareSpec`;
        mediaDiv.setAttribute("name", `${specDiv.id}|${recording.file}`);
        mediaDiv.appendChild(specDiv);
        const creditContainer = document.createElement("div");
        creditContainer.classList.add("text-end");
        creditContainer.style.width = "100%";
        const creditText = document.createElement("div");
        creditText.style.zIndex = 5;
        creditText.style.top = 0;
        creditText.classList.add(
          "float-end",
          "w-100",
          "position-absolute",
          "pe-1"
        );
        const creditLink = document.createElement("a");
        creditLink.classList.add("xc-link");
        creditText.appendChild(creditLink);
        creditContainer.appendChild(creditText);
        carouselItem.appendChild(creditContainer);
        carouselItem.appendChild(mediaDiv);
        creditLink.setAttribute("href", recording.url);
        creditLink.setAttribute("target", "_blank");
        creditLink.innerHTML = "Source: Xeno-Canto &copy; " + recording.rec;
        carouselInner.appendChild(carouselItem);

        carouselIndicators.appendChild(indicatorItem);
      }
      const innerHTML = `
                <!-- Carousel navigation controls -->
                <button class="carousel-control-prev" href="#${callTypePrefix}-comparisons" role="button" data-bs-slide="prev">
                    <span class="carousel-control-prev-icon" aria-hidden="true"></span>
                    <span class="visually-hidden">Previous</span>
                </button>
                <button class="carousel-control-next" href="#${callTypePrefix}-comparisons" role="button" data-bs-slide="next">
                    <span class="carousel-control-next-icon" aria-hidden="true"></span>
                    <span class="visually-hidden">Next</span>
                </button>
            `;
      const controls = document.createElement("div");
      controls.innerHTML = innerHTML;
      carouselIndicators.appendChild(controls);
      count++;
    }
  });

  document.body.appendChild(compareDiv);
  const header = compareDiv.querySelector(".modal-header");
  makeDraggable(header);
  callTypeHeader.addEventListener("click", showCompareSpec);
  const comparisonModal = new bootstrap.Modal(compareDiv);
  compareDiv.addEventListener("hidden.bs.modal", () => {
    STATE.XCcontroller?.abort();
    STATE.XCcontroller = null;
    ws && ws.destroy();
    ws = null;
    compareDiv.remove();
  });
  compareDiv.addEventListener("slid.bs.carousel", () => showCompareSpec());
  compareDiv.addEventListener("shown.bs.modal", () => showCompareSpec());
  comparisonModal.show();
}
import WaveSurfer from "../node_modules/wavesurfer.js/dist/wavesurfer.esm.js";
import Spectrogram from "../node_modules/wavesurfer.js/dist/plugins/spectrogram.esm.js";
import TimelinePlugin from "../node_modules/wavesurfer.js/dist/plugins/timeline.esm.js";

let ws;

/**
 * Download an audio file from the given URL and load it into the provided Wavesurfer instance.
 *
 * If the fetch is aborted or fails, the optional onCleanup callback is invoked and a warning toast is shown.
 *
 * @param {string} url - The remote audio file URL to fetch.
 * @param {Object} wavesurfer - A Wavesurfer instance with a `loadBlob` method.
 * @param {function} [onCleanup] - Optional callback invoked when loading is aborted or on error to clear any loading UI state.
 * @returns {AbortController} An AbortController whose signal can be used to cancel the in-flight fetch.
 */

function loadXCFile(url, wavesurfer, onCleanup) {
  const controller = new AbortController();
  const startTime = Date.now();
  fetch(url, { signal: controller.signal })
    .then((res) => {
      if (!res.ok) {
        throw new Error(`XC audio download failed with HTTP ${res.status}`);
      }
      return res.blob();
    })
    .then(blob => wavesurfer.loadBlob(blob))
    .catch(err => {
      if (err.name === 'AbortError') {
        console.warn(`User Cancelled XC API call after ${Math.round((Date.now() - startTime)/1000)} seconds`);
        onCleanup && onCleanup();
        return;
      }
      console.warn("Failed to load XC audio", err);
      generateToast({ type: "warning", message: "noComparisons" });
      onCleanup && onCleanup();
    });
  return controller; // so caller can cancel
}
const createCompareWS = (mediaContainer) => {
  ws?.destroy();
  const bats = config.selectedModel.includes('batpack');
  ws = WaveSurfer.create({
    container: mediaContainer,
    backgroundColor: "rgba(0,0,0,0)",
    waveColor: "rgba(0,0,0,0)",
    progressColor: "rgba(0,0,0,0)",
    // but keep the playhead
    cursorColor: "#fff",
    hideScrollbar: true,
    cursorWidth: 2,
    height: 256,
    minPxPerSec: 195,
    sampleRate: bats ? 256000 : 24000,
  });
  // set colormap
  const colors = spec.createColormap(config);
  const createCmpSpec = () =>
    ws.registerPlugin(
      Spectrogram.create({
        windowFunc: "hann",
        frequencyMin: 0,
        frequencyMax: bats ? 120_000 : 12_000,
        labels: true,
        fftSamples: 256,
        height: 256,
        colorMap: colors,
        scale: "linear",
      })
    );
  createCmpSpec();
  const createTimeline = () =>
    ws.registerPlugin(
    TimelinePlugin.create({
      timeInterval: 0.25,
      primaryLabelInterval: 1,
      secondaryLabelInterval: 0.25,
      secondaryLabelOpacity: 0,
      style: {
        // boostrap light and dark
        color: '#f8f9fa',
        backgroundColor: '#212529'
      },
    })
  );
  createTimeline();
};

function showCompareSpec() {
  // cancel previous request
  STATE.XCcontroller?.abort();
  const activeCarouselItem = document.querySelector(
    "#recordings .tab-pane.active .carousel-item.active"
  );
  // Hide all xc-links
  document
    .querySelectorAll(".xc-link")
    .forEach((link) => link.classList.add("d-none"));
  // Show the active one
  const activeXCLink = activeCarouselItem.querySelector(".xc-link");
  activeXCLink && activeXCLink.classList.remove("d-none");

  const mediaContainer = activeCarouselItem.lastChild;

  // need to prevent accumulation, and find event for show/hide loading
  const loading = DOM.loading.cloneNode(true);
  loading.classList.remove("d-none", "text-white");
  loading.firstElementChild.textContent = "Loading audio from Xeno-Canto...";
  mediaContainer.appendChild(loading);
  const [_, file] = mediaContainer.getAttribute("name").split("|");
  // Create an instance of WaveSurfer
  createCompareWS(mediaContainer);
  const clearLoading = () => loading.remove();
  ws.once("decode", clearLoading);
  setTimeout(clearLoading, 10_000); // Clear loading after 10 seconds
  STATE.XCcontroller = loadXCFile(file, ws, clearLoading);
}


const IUCNMap = {
  NA: "text-bg-secondary",
  DD: "text-bg-secondary",
  LC: "text-bg-success",
  VU: "text-bg-warning",
  NT: "text-bg-warning",
  EN: "text-bg-danger",
  CR: "text-bg-danger",
  EW: "text-bg-dark",
  RE: "text-bg-dark",
  EX: "text-bg-dark",
};

// Make functions available to the map script in index.html
export { config, displayLocationAddress, LOCATIONS, generateToast, checkCoords};

/**
 * Checks the user's membership status via a remote API and updates the UI to reflect feature access.
 *
 * Determines if the user is a member or within a trial period, unlocking or locking premium features accordingly. If the remote check fails, uses a cached membership status if available and less than one week old. Updates UI elements, feature availability, and branding based on membership state.
 *
 * @returns {Promise<boolean|undefined>} Resolves to `true` if the user is a member or within the trial period, `false` if not, or `undefined` if status cannot be determined and no valid cache exists.
 */
async function membershipCheck(configAppId, primaryUUID = config.UUID, keychainUUID = primaryUUID) {
  const twoWeeks = 14 * 24 * 60 * 60 * 1000; // "It's been two weeks since you looked at me..."
  const cachedStatus = localStorage.getItem("isMember") === 'true';
  config.debug && console.log('cached membership is', cachedStatus)
  const cachedTimestamp = Number(localStorage.getItem("memberTimestamp"));
  const now = Date.now();
  const installDate = new Date(config.installedAt ?? 0).getTime();
  const trialPeriod = await window.electron.trialPeriod();
  const installPeriod = now - installDate;
  const trialDaysLeft = Math.max(Math.ceil((trialPeriod - installPeriod)/86_400_000), 0)
  const inTrial = installPeriod < trialPeriod 
    && ( isTestEnv || ! DIAGNOSTICS.CPU?.toLowerCase().includes('virtual'));

  const lockedElements = document.querySelectorAll(".locked, .unlocked");
  const unlockElements = (inTrial) => {
    const lockClass = inTrial ? 'trial' : 'unlocked';
    lockedElements.forEach((el) => {
      if (el instanceof HTMLSpanElement) {
        el.classList.replace("locked", lockClass);
        el.textContent = "lock_open";
      } else {
        el.classList.remove("locked", "disabled");
        el.disabled = false;
      }
    });
  };

  const setLocks = () =>{
    document.getElementById("buy-me-coffee").classList.remove("d-none");
    config.keyAssignment = {};
    config.specDetections = false;
    config.detect.autoLoad = false;
    config.detect.combine = false;
    config.detect.merge = false;
    config.library.clips = false;
    config.database.location = "";
    config.customColormap.scale = 'linear';
    config.customColormap.autoGain = false;
    config.customColormap.preEmphasis = false;
    config.customColormap.rangeDB = 80;
    config.customColormap.splitChannels = false;
    config.customColormap.noverlap = 0.5;
    document.getElementById('noverlap-value').innerHTML = `<b>50%</b>`;
    // Set all backends to 'tensorflow'
    if (config.hasNode){
      Object.values(config.models).forEach(model => {
        model.backend = 'tensorflow';
      });
    }
    lockedElements.forEach((el) => {
      el.classList.replace("unlocked", "locked");

      if (el instanceof HTMLSpanElement) {
        el.textContent = "lock";
      } else {
        el.classList.remove("locked"); // remove coral color
        if (el instanceof HTMLSelectElement) el.selectedIndex = 0;
        el.classList.add('disabled');
        el.checked = false;
        el.disabled = true;
      }
    });
  }

  const MEMBERSHIP_API_ENDPOINT =
    await window.electron.MEMBERSHIP_API_ENDPOINT();
  return await checkMembershipWithFallback(
    primaryUUID,
    configAppId,
    MEMBERSHIP_API_ENDPOINT
  ).then(async ({ uuid, membership, usedFallback }) => {
      const [isMember, level, expiresIn] = membership;
      const identityPending =
        isValidUUID(localStorage.getItem("pendingInstallUUID")) &&
        uuid.toLowerCase() !== configAppId?.toLowerCase();
      if (usedFallback || (identityPending && isMember === true)) {
        config.UUID = uuid;
        if (uuid.toLowerCase() !== keychainUUID.toLowerCase()) {
          try {
            await window.electron.updateInstallUUID(uuid, config.installedAt);
          } catch (error) {
            console.error("Failed to update the secure install UUID after membership verification:", error);
          }
        }
        const configSaved = await updatePrefs("config.json", config);
        if (configSaved) {
          localStorage.removeItem("pendingInstallUUID");
        }
      }

      if (isMember || inTrial) {
        if (expiresIn && expiresIn < 30) {
          generateToast({
            message: "membershipExpiry",
            type: "warning",
            variables: { expiresIn },
          });
        }
        unlockElements(inTrial);
        if (isMember) {
          document.getElementById("primaryLogo").src =
            `img/logo/chirpity_logo_subscriber_${level}.png`; // bronze / Silver (& Gold) available
        } else {
          document.getElementById("buy-me-coffee").classList.remove("d-none");
        }
        localStorage.setItem("isMember", isMember);
        localStorage.setItem("memberTimestamp", now);
      } else {
        setLocks()
        localStorage.setItem("isMember", false);
        if (!['birdnet', 'nocmig', 'chirpity'].includes(config.selectedModel)) {
          config.selectedModel = 'birdnet'      
        }
      }
      if (!isMember){
        const span = document.createElement('span');
        span.type = 'button';
        span.id = 'trial-notification';
        span.className = 'float-end pe-3';
        const trialText = trialDaysLeft > 0 
          ? `<span class="badge text-bg-info border border-light gb-2">${trialDaysLeft}</span> ` + i18n.get(i18n.Trial) 
          : `<i>${i18n.get(i18n.TrialExpired)}</i>`;
        span.innerHTML = `<small>${trialText}</small>`;
        DOM.footer.appendChild(span);
      }
      console.info(
        `Version: ${VERSION}. Trial: ${inTrial} Subscriber: ${isMember}`, trialDaysLeft
      );
      return isMember || inTrial;
    })
    .catch((error) => {
      // Period of grace
      if (
        cachedStatus === true &&
        cachedTimestamp &&
        now - cachedTimestamp < twoWeeks
      ) {
        console.warn("Using cached membership status during error.", error);
        unlockElements();
        document.getElementById("primaryLogo").src =
          "img/logo/chirpity_logo_subscriber_bronze.png";
        return true;
      } else {
        setLocks()
      }
    });
}

/**
 * Assigns a key binding configuration based on user input.
 *
 * Retrieves the column identifier from the DOM element with the ID matching `${key}-column` 
 * and uses it to update the global key assignment stored in `config.keyAssignment`. 
 * The function trims the value from the input element and sets it to `null` if empty. 
 * It marks the assignment as active when a non-empty value is provided and dynamically 
 * enables or disables the input element based on the presence of a valid column.
 *
 * @param {HTMLInputElement} inputEL - The input element that triggered the change event.
 * @param {string} key - The identifier used to locate the corresponding column element and update the key assignment configuration.
 * @returns {void}
 */
function setKeyAssignment(inputEL, key) {
  // Called on change to inputs
  const columnEl = document.getElementById(key + "-column");
  const column = columnEl.value;
  let active = false;
  const value = inputEL.value?.trim() || null;
  // column === 'label' && worker.postMessage({action: "get-tags"})
  if (column) {
    inputEL.disabled = false; // enable input
    if (value) {
      active = true;
      config.keyAssignment[key] = { column, value, active };
      config.debug &&
        console.log(`${key} is assigned to update ${column} with ${value}`);
    } else {
      config.keyAssignment[key] = { column, value, active };
      config.debug &&
        console.log(`${key} is assigned to update ${column} with ${value}`);
    }
  } else {
    inputEL.disabled = true; // disable input
    config.keyAssignment[key] = { column, value, active };
  }
}

/**
 * Update key assignment UI elements based on the provided configuration.
 *
 * Iterates over each key in the {@code keyAssignments} object, updating the corresponding
 * DOM input elements with their assigned value and column information. If the key's value
 * is not "unused", the input is enabled. Additionally, for key assignments with a column of
 * "label" or "species", the input element is further processed for specialized handling.
 *
 * @param {Object.<string, {value: string, column: string}>} keyAssignments -
 *   An object mapping element IDs to their key assignment configurations. Each configuration object
 *   should contain:
 *   - {@code value}: The assigned key value. Use "unused" to indicate no assignment.
 *   - {@code column}: The column type, typically "label" or "species", affecting further UI processing.
 *
 * @example
 * const keyAssignments = {
 *   "key1": { value: "A", column: "label" },
 *   "key2": { value: "unused", column: "species" }
 * };
 * setKeyAssignmentUI(keyAssignments);
 *
 * @remarks
 * Assumes that DOM elements exist with IDs matching each key in {@code keyAssignments} and their associated
 * column elements using the format {@code key + '-column'}. Relies on a global {@code i18n.get} function and
 * an {@code i18n.Select} parameter to initialize internationalization context.
 */
function setKeyAssignmentUI(keyAssignments) {
  Object.entries(keyAssignments).forEach(([k, v]) => {
    const input = document.getElementById(k);
    input.value = v.value;
    v.value === "unused" || (input.disabled = false);
    document.getElementById(k + "-column").value = v.column;
    if (["label", "species"].includes(v.column))
      changeInputElement(v.column, input, k, v.value);
  });
}

/**
 * Replaces a target DOM element with a custom input component based on the specified column.
 *
 * For a column value of "label", creates a dark-themed custom select populated with labels obtained from STATE.tagsList.
 * Otherwise, creates an input element with a prefilled value; if the column is "species", adds an event listener to update suggestion lists.
 *
 * @param {string} column - Determines the type of input element to generate ("label" for a custom select, "species" for an input with suggestions, or any other value for a generic input).
 * @param {HTMLElement} element - The DOM element to be replaced by the new input component.
 * @param {string} key - A unique identifier used as the new element's ID.
 * @param {string|null} [preSelected=null] - The preselected value to populate the input component.
 * @returns {HTMLElement} The newly created DOM element, either a container with a custom select (for "label") or an input element.
 */
function changeInputElement(column, element, key, preSelected = null) {
  if (column === "label") {
    const i18 = i18n.get(i18n.Select);
    const container = document.createElement("div");
    container.id = key;
    container.className = "form-control-sm bg-dark border-0";
    const labels = STATE.tagsList.map((item) => item.name);
    const select = new CustomSelect({
      theme: "dark",
      labels: labels,
      i18n: i18,
      preselectedLabel: preSelected,
    });
    container.appendChild(select);
    element.replaceWith(container);
    return container;
  } else {
    const input = document.createElement("input");
    input.className = "ms-2 form-control";
    input.id = key;
    input.value = preSelected;
    input.style = "font-size: small";
    if (column === "species") {
      const listContainer = document.getElementById(`bird-list-${key}`);
      input.addEventListener("input", () =>
        updateSuggestions(input, listContainer, true)
      );
    }
    element.replaceWith(input);
    return input;
  }
}



document.addEventListener("labelsUpdated", (e) => {
  const tags = e.detail.tags;
  const tagObjects = tags.map((name, index) => ({ id: index, name }));
  const deleted = e.detail.deleted;
  if (deleted) {
    config.debug && console.log("Tag deleted:", deleted);
    worker.postMessage({ action: "delete-tag", deleted });
    STATE.tagsList = STATE.tagsList.filter((item) => item.name !== deleted);
  } else {
    // Find the new or renamed tag
    const changedIndex = tagObjects.findIndex(
      (tag) => !STATE.tagsList.find((t) => t.name === tag.name)
    );
    const alteredOrNew = tagObjects[changedIndex];
    if (alteredOrNew) {
      const previousTag = STATE.tagsList[changedIndex];
      if (previousTag) alteredOrNew.oldName = previousTag.name;
    }
    config.debug && console.log("Tag updated:", alteredOrNew);
    if (alteredOrNew) worker.postMessage({ action: "update-tag", alteredOrNew });
  }
  config.debug && console.log("Tags list:", STATE.tagsList);
});

/**
 * Returns a sorted list of bird label objects matching a search query.
 *
 * Filters the provided list of bird labels for entries containing the search string (case-insensitive), then splits each label into common and scientific names, and formats them for display. The results are sorted alphabetically by common name according to the application's locale.
 *
 * @param {string} search - The search term to match against bird labels.
 * @param {Array<string>} list - The list of bird labels in "sname_cname" format.
 * @returns {Array<{cname: string, sname: string, styled: string}>} Filtered and sorted bird label objects with display formatting.
 */
function getFilteredBirds(search, list) {
  if (!search || typeof search !== "string") return [];
  // console.warn("Non-string list entries:", list.filter(b => typeof b !== "string"));

  const collator = new Intl.Collator(config.locale.replace(/_.*$/, ""))
  const sortedList = list.filter(bird => typeof bird === "string" && bird.toLowerCase().includes(search))
    .map((item) => {
      // Flip sname and cname from "sname_/~cname"
      const [cname, sname] = item.split(getSplitChar(list)).reverse();
      return { cname, sname, styled: `${cname} <br/><i>${sname}</i>` };
    })
    .sort((a, b) =>
      collator.compare(
        a.cname,
        b.cname
      )
    );
  return sortedList;
}

/**
 * Updates the suggestions list  based on the input search query.
 *
 * Uses the lowercase value of the provided input element to filter bird suggestions via the global
 * getFilteredBirds function. If the search query is shorter than 2 characters, the suggestion element
 * is hidden. Otherwise, a list of matching suggestions is created where each suggestion, when clicked,
 * updates the selected bird display (the element with ID "selected-bird"), conditionally modifies the
 * input value based on the preserveInput flag, dispatches a change event on the input, and hides the
 * suggestion element.
 *
 * @param {HTMLInputElement} input - The input element containing the current search query.
 * @param {HTMLElement} element - The DOM element that displays the list of filtered suggestions.
 * @param {boolean} preserveInput - Determines whether to keep the input’s value after a suggestion is selected.
 */
function updateSuggestions(input, element, preserveInput) {
  const search = input.value.toLowerCase();
  element.textContent = ""; // Clear any existing suggestions
  // Close any open lists
  const suggestionLists = document.querySelectorAll(".suggestions");
  suggestionLists.forEach((list) => (list.style.display = "none"));
  const label = document.querySelector(`label[for="${input.id}"]`);
  const list = [
    "bird-autocomplete-explore",
    "bird-autocomplete-chart",
  ].includes(input.id)
    ? STATE.seenSpecies
    : LABELS;
  let span;
  if (label) {
    span = label.querySelector("span"); // Check if a span already exists

    if (!span) {
      span = document.createElement("span");
      label.appendChild(span); // Append to label
    }
    span.textContent = ` (${list.length})`; // Update existing span
  }
  if (search.length < 2) {
    const oldSpecies = STATE.chart.species;
    STATE.chart.species = null;
    if (oldSpecies) callForChart();
    element.style.display = "none";
    return;
  }

  const filtered = getFilteredBirds(search, list);
  if (span) span.textContent = ` (${filtered.length})`;
  const fragment = document.createDocumentFragment();
  // Populate the suggestion list
  filtered.forEach((item) => {
    const li = document.createElement("li");
    li.className = "list-group-item";

    const text = document.createElement("span");
    text.textContent = item.cname;
    const italic = document.createElement("i");
    italic.textContent = item.sname;
    li.appendChild(text);
    li.appendChild(document.createElement("br"));
    li.appendChild(italic);

    li.addEventListener("click", () => {
      const selectedBird = document.getElementById("selected-bird");
      selectedBird.replaceChildren(
        text.cloneNode(true),
        document.createElement("br"),
        italic.cloneNode(true)
      );
      input.value = preserveInput ? item.cname : "";
      const label = document.querySelector(`label[for="${input.id}"]`);
      if (label) {
        const span = label.querySelector("span");
        if (span) {
          span.remove(); // Removes the span if it exists
        }
      }

      if (input.id === "bird-autocomplete-explore") {
        // Mark the summary table row for the species selected
        const td = [...document.querySelectorAll('#speciesFilter td.cname')]
          .find(td => td.querySelector('span.cname')?.textContent.trim() === item.cname);

        td?.click();

        td?.scrollIntoView({
          behavior: 'smooth',
          block: 'center'
        });

      } else if (input.id === "bird-autocomplete-chart") {
        STATE.chart.species = item.cname;
        callForChart();
      }
      input.dispatchEvent(new Event("change", { bubbles: true })); // fire the change event
      element.style.display = "none";
    });
    fragment.appendChild(li);
  });
  element.appendChild(fragment);
  element.style.display = filtered.length ? "block" : "none";
  // Make sure the dropdown is visble
  element.getBoundingClientRect().bottom > window.innerHeight &&
    element.scrollIntoView({ behavior: "smooth", block: "end" });
}

// Update suggestions on each input event
const autocomplete = document.querySelectorAll(".autocomplete");
autocomplete.forEach((input) => {
  const listContainer = input
    .closest(".bird-search")
    .querySelector(".suggestions");
  input.addEventListener("input", () =>
    updateSuggestions(input, listContainer, true)
  );
});

// Toggle the display of the suggestion list when the caret is clicked
const dropdownCaret = document.querySelectorAll(".input-caret");
dropdownCaret.forEach((caret) =>
  caret.addEventListener("click", (e) => {
    const suggestionsList = e.target
      .closest(".bird-search")
      .querySelector(".suggestions");
    if (suggestionsList.style.display === "block") {
      suggestionsList.style.display = "none";
    } else {
      const inputField = e.target
        .closest(".bird-search")
        .querySelector("input");
      updateSuggestions(inputField, suggestionsList);
    }
  })
);

/**
 * Adds a record's metadata to the global history and returns its extracted details.
 *
 * Extracts species, time range, confidence, label, call count, comment, file, row, table, and model ID from a DOM record element. Optionally overrides the species name with a provided canonical name. Returns an object with the extracted data if the record is within a table; otherwise, returns undefined.
 *
 * @param {HTMLElement} record - The DOM element representing the detection record.
 * @param {string} [newCname] - Optional canonical species name to override the extracted value.
 * @returns {Object|undefined} Extracted record details if the element is within a table; otherwise, undefined.
 */
function addToHistory(record, newCname) {
  // prepare the undelete record
  const {file, start, end, cname: species, score: confidence, modelID} = unpackNameAttr(record);
  const setting = record.closest("table");
  if (setting) {
    const comment = record.querySelector(".comment").innerText;
    const label = record.querySelector(".label").innerText;
    let callCount = Number(record.querySelector(".call-count").innerText || 1);
    let reviewed = !!record.querySelector(".reviewed").innerText;
    HISTORY.push({
      files:file,
      cname: species,
      start,
      end,
      comment,
      count: parseInt(callCount),
      label,
      originalCname: newCname || species,
      confidence,
      modelID,
      reviewed,
    });
    return {
      species,
      start,
      end,
      confidence,
      label,
      callCount,
      comment,
      file,
      row: record.closest('tr'),
      setting,
      modelID
    };
  }
}

document.addEventListener("filter-labels", (e) => {
  STATE.labelFilters = e.detail.filters;
  worker.postMessage({
    action: "update-state",
    labelFilters: STATE.labelFilters,
    species: isSpeciesViewFiltered(true),
  });
});


/**
 * Rebuild a model selector from configuration.
 *
 * Custom-only selectors exclude bundled models and keep local models selectable
 * for removal. The main selector disables database-only models.
 *
 * @param {boolean} customOnly - Whether to populate only custom models.
 */
async function updateModelOptions(customOnly){
  const dbModels = await utils.requestFromWorker(worker, "get-models");
  const allModels = [...new Set([
    ...Object.keys(config.models),
    ...dbModels
  ])];
  const formElement = customOnly ? 'custom-models' : 'model-to-use';
  const select = document.getElementById(formElement);
  // Update the model selector options
  select.replaceChildren();
  // Add options
  const freeModels = ['nocmig', 'chirpity', 'birdnet'];
  const modelOptions = allModels.filter(model =>
    !customOnly || !freeModels.includes(model)
  );
  // Add new options from the list
  for (const model of modelOptions) {
    if (model ==='user' || (model === 'birdnet3' && !customOnly)) continue;

    const option = document.createElement('option');
    option.value = model;
    option.disabled = !customOnly && (
      !Object.hasOwn(config.models, model) ||
      (!freeModels.includes(model) && !STATE.isMember)
    );
    // Get the display name from config.models where available
    option.textContent = config.models[model]?.displayName ?? model;

    select.appendChild(option);
  }
  customOnly || (select.value = config.selectedModel)
}


// async function getIUCNStatus(sname = "Anser anser") {
//   if (!Object.keys(STATE.IUCNcache).length) {
//     const path = p.join(appPath, 'IUCNcache.json');
//     // const path = window.location.pathname
//     //   .replace(/^\/(\w:)/, "$1")
//     //   .replace("index.html", "IUCNcache.json");
//     // window.electron.getPath()
//     if (fs.existsSync(path)) {
//       const data = await fs.promises.readFile(path, "utf8").catch((err) => {});
//       STATE.IUCNcache = JSON.parse(data);
//     } else {
//       STATE.IUCNcache = {};
//     }
//   }
//   Object.entries(STATE.IUCNcache).forEach(([key, entry]) => {
//     if (
//         !Array.isArray(entry.scopes) ||
//         entry.scopes.length === 0 ||
//         entry.scopes.some(scope => scope.url == null)
//     ) {
//         delete STATE.IUCNcache[key];
//     }
// });

//     updatePrefs("IUCNcache.json", STATE.IUCNcache);
//     return true; // Optionally return the data if you need to use it elsewhere

//   // return STATE.IUCNcache[sname];

//   /* The following code should not be called in the packaged app */

//   const [genus, species] = sname.split(" ");

//   const headers = {
//     Accept: "application/json",
//     Authorization:"API_KEY", // Replace with the actual API key
//     keepalive: true,
//   };

//   try {
//     const response = await fetch(
//       `https://api.iucnredlist.org/api/v4/taxa/scientific_name?genus_name=${genus}&species_name=${species}`,
//       { headers }
//     );

//     if (!response.ok) {
//       throw new Error(
//         `Network error: code ${response.status} fetching IUCN data.`
//       );
//     }

//     const data = await response.json();

//     // Filter out all but the latest assessments
//     const filteredAssessments = data.assessments.filter(
//       (assessment) => assessment.latest
//     );
//     const speciesData = { scopes: [] };

//     // Fetch all the assessments concurrently
//     const assessmentResults = await Promise.all(
//       filteredAssessments.map(async (item) => {
//         const response = await fetch(
//           `https://api.iucnredlist.org/api/v4/assessment/${item.assessment_id}`,
//           { headers }
//         );
//         if (!response.ok) {
//           throw new Error(
//             `Network error: code ${response.status} fetching IUCN data.`
//           );
//         }
//         const data = await response.json();
//         await new Promise((resolve) => setTimeout(resolve, 500));
//         return data;
//       })
//     );

//     // Process each result
//     for (let item of assessmentResults) {
//       const scope = item.scopes?.[0]?.description?.en || "Unknown";
//       const status = item.red_list_category?.code || "Unknown";
//       const url = item.url.replace('https://www.iucnredlist.org/species/', '') || "No URL provided";
//       speciesData.scopes.push({ scope, status, url });
//     }

//     console.log(speciesData);
//     STATE.IUCNcache[sname] = speciesData;
//     updatePrefs("IUCNcache.json", STATE.IUCNcache);
//     return true; // Optionally return the data if you need to use it elsewhere
//   } catch (error) {
//     if (error.message.includes("404")) {
//       generateToast({
//         message: "noIUCNRecord",
//         variables: { sname: sname },
//         type: "warning",
//       });
//       STATE.IUCNcache[sname] = {
//         scopes: [{ scope: "Global", status: "NA", url: null }],
//       };
//       updatePrefs("IUCNcache.json", STATE.IUCNcache);
//       return true;
//     }
//     console.error("Error fetching IUCN data:", error.message);
//     throw error
    
//   }
// }

let recorder, captureChunks = [], stream;

/**
 * Start recording the displayed spectrogram with audio, or stop an active recording.
 * Playback restarts at zero and is requested through 0.05 seconds before the window end.
 * Stopping attempts to process and download the captured MP4 unless capture was aborted.
 * Setup and playback-start errors are caught and trigger capture cleanup.
 *
 * @param {HTMLElement} btn - Capture control; its text-danger class selects the stop action.
 * @returns {Promise<void>} Resolves after starting playback or requesting a stop, or
 * immediately if no player exists. Does not wait for recording or download completion.
 * @throws {Error} Rejects on manual-stop errors, or if cleanup itself fails.
 */
async function videoCapture(btn) {
  const waveElement = DOM.waveElement;
  const ws = spec.wavesurfer;
  if (!ws ) return;
  let blocker;

  if (btn.classList.contains('text-danger')) {
    // Manual stop
    ws.pause();
    if (recorder?.state !== 'inactive') {
      recorder.stop();
    }
    return;
  }

  STATE.capturing = true;
  btn.classList.add('text-danger');

  // Controller for this particular capture
  STATE.captureAbortController = new AbortController();

  try {
    ws.setTime(0)
    // Add cursor over, but outside recorded area
    blocker = document.createElement('div');
    blocker.id = 'capture-blocker';
    blocker.style.cssText = `
      position: absolute;
      inset: 0;
      z-index: 10;
      cursor: none;
    `;
    waveElement.parentElement.append(blocker);

    const waterMark = document.createElement('div');
    const [fg, bg] = spec.wsTextColour();
    waterMark.style.cssText = `
      position: absolute;
      top: 25px;
      left: 65px;
      color: ${fg};
      font-family: Verdana, sans;
      font-style: italic;
      font-size: 0.8rem;
      z-index: 5;
      background: ${utils.hexToRgb(bg, 0.5)};
      border: 1px solid ${utils.hexToRgb(fg)};
      border-radius: 0.5rem;
      padding: 5px 10px;
      opacity: 0;
      transition: opacity 1.5s ease;
    `;
    const scaleEl = document.getElementById('scale');
    const scale = scaleEl.options[scaleEl.selectedIndex].text;
    waterMark.innerHTML = `https://chirpity.net (${scale} spectrogram)`;
    waterMark.id = 'watermark';
    waveElement.prepend(waterMark);

    const playerEl = ws.getMediaElement();
    const [audioTrack] = playerEl.captureStream().getAudioTracks();
    const display = await navigator.mediaDevices.getDisplayMedia();
    const [videoTrack] = display.getVideoTracks();
    // Wait for the the track aspect ratio and screenPixelRatio to settle
    // Prevents a zoom switch in the video
    await videoTrack.restrictTo(
      await RestrictionTarget.fromElement(waveElement)
    );

    stream = new MediaStream([videoTrack, audioTrack]);

    // User may have resized while getDisplayMedia was pending
    if (STATE.captureAbortController.signal.aborted) {
      tearDownCapture(btn);
      return;
    }
    const mimeType = 'video/mp4;codecs="avc1"';
    recorder = new MediaRecorder(stream, { mimeType });
    captureChunks = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size) captureChunks.push(e.data);
    };
    recorder.onerror = (e) => {
      console.error('Recorder error:', e.error);
    }
    recorder.onstop = () => save(btn);

    // Stop recording when playback ends
    ws.once('pause', () => {
      if (
        btn.classList.contains('text-danger') &&
        !STATE.captureAbortController.signal.aborted
      ) {
        if (recorder?.state !== 'inactive') {
          recorder.stop();
        }
      }
    });

    // User cancelled/stopped display capture
    videoTrack.onended = () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    };

    // Handle abort
    STATE.captureAbortController.signal.addEventListener('abort', () => {
      if (recorder?.state !== 'inactive') {
        recorder.stop();
      }
    }, { once: true });
    await waitForStableVideoTrack(videoTrack);
    recorder.start();
    // Fade in watermark
    requestAnimationFrame(() => waterMark.style.opacity = '1');
    await ws.play(null, STATE.windowLength - 0.05);

  } catch (err) {
    console.error(err);
    // Clean up if capture failed before recorder.onstop
    tearDownCapture(btn);
  }
  /**
   * Stop capture tracks and, unless aborted, process the chunks and trigger an MP4 download.
   * Empty captures and worker failures (including the 15-second timeout) produce an error
   * toast; capture state is cleared after processing or an abort.
   *
   * @param {HTMLElement} btn - Capture control whose recording state is cleared.
   * @returns {Promise<void>} Resolves after triggering a download or handling an abort or
   * processing failure; does not wait for the file to be saved.
   * @throws {Error} Rejects if track cleanup, UI cleanup, or download setup throws.
   */
  async function save(btn) {
    const t0 = Date.now();
    const aborted = STATE.captureAbortController?.signal.aborted;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;

    if (aborted) {
      tearDownCapture(btn);
      return;
    }
    const blob = new Blob(captureChunks, { type: 'video/mp4' });
    let result;
    
    try {
      if (blob.size){
        result = await utils.requestFromWorker( worker, 'process-video', { blob } );
      } else {
        throw new Error('No video frames captured')
      }
    } catch (err) {
      console.error('Error processing video:', err.message);
      generateToast({
        message: err.message || err,
        type: 'error'
      });
    } finally {
      tearDownCapture(btn);
    }
    if (!result) return;

    const url = URL.createObjectURL(new Blob([result], { type: 'video/mp4' }));
    const a = Object.assign(document.createElement('a'), {
      href: url,
      download: 'chirpity-recording.mp4'
    });
    console.info(`Saving video took ${Date.now() - t0}ms`);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function cancelVideoCapture() {
  STATE.captureAbortController?.abort();
  if (recorder?.state !== 'inactive') {
    recorder?.stop();
  }
}

/**
 * Reset capture state and controls, remove capture overlays, stop the shared stream's
 * tracks, and discard buffered chunks. Does not call stop() on the recorder.
 * @param {HTMLElement} btn - Capture control to restore after capture or cancellation.
 */
function tearDownCapture(btn) {
  STATE.capturing = false;
  btn.classList.remove('text-danger', 'disabled');
  const blocker = document.getElementById('capture-blocker');
  blocker?.remove();
  const waterMark = document.getElementById('watermark');
  waterMark?.remove();
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  recorder = null;
  captureChunks = [];
  STATE.captureAbortController = null;
}

/**
 * Sample display-track settings on animation frames until 10 consecutive comparisons match the
 * preceding sample's pixel ratios, or 20 samples have been checked. Matches
 * need not be consecutive, and reaching the limit does not reject.
 *
 * @param {MediaStreamTrack} track - Display video track whose settings are sampled.
 * @returns {Promise<void>} Resolves on enough matches or after the final frame wait.
 * @throws {Error} Rejects if reading track settings fails.
 */
async function waitForStableVideoTrack(track) {
  let previous, count = 0;
  for (let i = 0; i < 20; i++) {
    const screenPixelRatio = track.getSettings()?.screenPixelRatio;
    const current = screenPixelRatio || Date.now();

    if (current === previous) {
      if (++count === 10) return;
    } else {count = 0}
    previous = current;
    await new Promise(requestAnimationFrame);
  }
  console.warn('Video track did not stabilise');
}

/**
 * Attach hover and focus popovers showing species images, names, licenses, and photographers.
 * @param {DocumentFragment} fragment - Summary markup; only img[data-by] elements get popovers.
 * @returns {DocumentFragment} The same fragment, ready for insertion into the summary table.
 */
function initialiseImagePopovers(fragment) {
  const images = fragment.querySelectorAll('img[data-by]');
  const i18 = i18n.get(i18n.SpeciesList);
    images.forEach(img => {
        new bootstrap.Popover(img, {
            trigger: 'hover focus',
            placement: 'right',
            container: 'body',
            html: true,
            title: () => img.dataset.cname,
            content: () => {
                // Escape values before inserting them into HTML
                const escapeHTML = utils.escapeHTML;

                return `
                    <div class="text-center" style="min-width: 320px;">
                        <img
                            src="${escapeHTML(img.src)}"
                            alt="${escapeHTML(img.dataset.cname)}"
                            style="max-width: 300px; height: auto;"
                            class="img-fluid rounded mb-2"
                        >
                        <div class="text-start small">
                            <div><strong>${i18.sname}:</strong>
                                <i>${escapeHTML(img.dataset.sname)}</i>
                            </div>
                            <div><strong>${i18.licence}:</strong>
                                ${escapeHTML(img.dataset.license || 'N/A')}
                            </div>
                            <div><strong>${i18.by}:</strong>
                                ${escapeHTML(img.dataset.by)}
                            </div>
                        </div>
                    </div>`;
            }
        });
    });
    return fragment
}