const MODEL_DEFAULTS = {
  list: "birds",
  webgpu: { threads: 1, batchSize: 8 },
  tensorflow: { threads: null, batchSize: 8 },
};

/**
 * Merge each model entry with default model settings, normalizing nested runtime configs.
 *
 * For every key in `models` this mutates the object in place so each entry becomes a merged
 * object containing top-level defaults plus any provided model overrides, and with `webgpu`
 * and `tensorflow` properties merged separately with their respective defaults.
 *
 * @param {Object<string, Object>} models - Map of model names to model config objects; mutated in place.
 * @param {Object<string, Object>} defaultModels - Map of model names to default model config objects.
 * @returns {Object<string, Object>} - The normalized model configurations.
 */

function normaliseModels(models = {}, defaultModels = {}) {
  const normalised = {};
  const names = new Set([
    ...Object.keys(defaultModels),
    ...Object.keys(models),
  ]);

  for (const name of names) {
    const defaults = defaultModels[name] ?? MODEL_DEFAULTS;
    const model = models[name] ?? {};

    normalised[name] = {
      ...defaults,
      ...model,
      webgpu: {
        ...MODEL_DEFAULTS.webgpu,
        ...(defaults.webgpu || {}),
        ...(model.webgpu || {}),
      },
      tensorflow: {
        ...MODEL_DEFAULTS.tensorflow,
        ...(defaults.tensorflow || {}),
        ...(model.tensorflow || {}),
      },
    };
  }

  return normalised;
}

/**
 * Aligns a configuration object to the shape and keys of a default configuration,
 * migrating legacy BirdNET3 selections and model settings to BirdNET+.
 *
 * Mutates `config` in place by removing keys not present in `defaultConfig` and ensuring
 * every key in `defaultConfig` exists in `config`. Arrays are merged with the default
 * values first and duplicates removed. When both values for a key are objects,
 * the function recurses to synchronize nested keys except for the `"keyAssignment"` key,
 * which is left unchanged. The `"models"` key is handled by calling `normaliseModels` to
 * merge per-model defaults instead of performing a recursive merge.
 *
 * @param {Object} config - The configuration object to update (modified in place).
 * @param {Object} defaultConfig - Reference configuration whose structure and keys should be enforced.
 */
function syncConfig(config, defaultConfig) {
  if (config.selectedModel === "birdnet3") {
    config.selectedModel = "birdnet+";
  }
  if (config.models?.birdnet3) {
    const legacyModel = config.models.birdnet3;
    const currentModel = config.models["birdnet+"] ?? {};
    config.models["birdnet+"] = {
      ...currentModel,
      ...legacyModel,
      ...(defaultConfig.models?.["birdnet+"]?.displayName
        ? { displayName: defaultConfig.models["birdnet+"].displayName }
        : {}),
      webgpu: { ...currentModel.webgpu, ...legacyModel.webgpu },
      tensorflow: { ...currentModel.tensorflow, ...legacyModel.tensorflow },
    };
    delete config.models.birdnet3;
  }

  // First, remove keys from config that are not in defaultConfig
  Object.keys(config).forEach((key) => {
    if (!(key in defaultConfig)) {
      delete config[key];
    }
  });

  // Then, fill in missing keys from defaultConfig
  Object.keys(defaultConfig).forEach((key) => {
    if (!(key in config)) {
      config[key] = defaultConfig[key];
    } else if (
      Array.isArray(config[key]) &&
      Array.isArray(defaultConfig[key])
    ) {
      // detect.classes is a replaceable setting; other arrays are additive.
      config[key] = key === "classes"
        ? [...config[key]]
        : [...new Set([...defaultConfig[key], ...config[key]])];
    } else if (
      typeof config[key] === "object" &&
      typeof defaultConfig[key] === "object" &&
      config[key] !== null &&
      defaultConfig[key] !== null &&
      key !== 'models'
    ) {
      // Recursively sync nested objects (but allow key assignment to be empty)
      key === "keyAssignment" || syncConfig(config[key], defaultConfig[key]);
    } else if (key === 'models') {
      config[key] = normaliseModels(config[key], defaultConfig[key]);
    }
  });
}

/**
 * 
 * @param {*} str 
 * @returns {string} An escaped string suitable for insertion in HTML attributes
 */
const escapeHTML = str => str
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

/**
 * Convert a #RGB or #RRGGBB color to RGB components or a CSS rgba() string.
 *
 * @param {string} hex - Hex color including the leading #; input is not validated.
 * @param {number} [alpha] - Opacity, normally 0–1, without clamping. Zero is treated as omitted.
 * @returns {number[]|string} #RGB always produces rgba(), defaulting to opacity 1.
 * #RRGGBB produces rgba() only for a truthy alpha; otherwise it returns [r, g, b] in 0–255 units.
 */
function hexToRgb(hex, alpha) {
  let r, g, b;

  if (hex.length === 4) {
    // Format #000
    r = parseInt(hex[1] + hex[1], 16);
    g = parseInt(hex[2] + hex[2], 16);
    b = parseInt(hex[3] + hex[3], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha || 1})`;
  } else {
    // format #000000 (colormaps)
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
    return alpha ? `rgba(${r}, ${g}, ${b}, ${alpha})` : [r, g, b]; 
  }
}

function interpolate(template, variables) {
  return template.replace(/\$\{(.*?)\}/g, (match, key) => {
    const value = variables[key.trim()];
    if (value == null) return match;
    else return value;
  });
}


function extractFileNameAndFolder(path) {
  const regex = /[\\/]?([^\\/]+)[\\/]?([^\\/]+)$/; // Regular expression to match the parent folder and file name

  const match = path.match(regex);

  if (match) {
    const parentFolder = match[1];
    const fileName = match[2];
    return { parentFolder, fileName };
  } else {
    // Return a default value or handle the case where the path doesn't match the pattern
    return { parentFolder: "", fileName: "" };
  }
}

/**
 * Converts a Date object or timestamp into a string formatted for HTML datetime-local input fields.
 *
 * @param {Date|number} date - The date value to convert, as a Date object or timestamp.
 * @returns {string} A string in the format "YYYY-MM-DDTHH:mm:ss" suitable for use in datetime-local inputs.
 */
function getDatetimeLocalFromEpoch(epoch) {
  const date = new Date(epoch);

  // Adjust for local timezone offset
  const tzOffset = date.getTimezoneOffset() * 60000;
  const localISOTime = new Date(epoch - tzOffset)
    .toISOString()
    .slice(0, 19);

  return localISOTime;
}


/**
 * Enables DOM elements by removing the "disabled" CSS class from each element with an ID in the provided list.
 *
 * @param {string[]} id_list - List of DOM element IDs to enable.
 *
 * @remark Logs a warning for any ID that does not correspond to an existing DOM element.
 */
function enableMenuItem(id_list) {
  id_list.forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.classList.remove("disabled");
    } else {
      console.warn(`Element with ID '${id}' not found for enableMenuItem`);
    }
  });
}

function disableMenuItem(id_list) {
  id_list.forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.classList.add("disabled");
    } else {
      console.warn(`Element with ID '${id}' not found for disableMenuItem`);
    }
  });
}

function _setHeight(el, val) {
  if (typeof val === "function") val = val();
  if (typeof val === "string") el.style.height = val;
  else el.style.height = val + "px";
}

function showElement(id_list, makeFlex = true, empty = false) {
  id_list.forEach((id) => {
    const thisElement = document.getElementById(id);
    if (!thisElement) {
      console.warn(`Element with ID '${id}' not found for showElement`);
      return;
    }
    thisElement.classList.remove("d-none");
    if (makeFlex) thisElement.classList.add("d-flex");
    if (empty) {
      _setHeight(thisElement, 0);
      thisElement.replaceChildren(); // empty
    }
  });
}

function hideElement(id_list) {
  id_list.forEach((id) => {
    const thisElement = document.getElementById(id);
    if (!thisElement) {
      console.warn(`Element with ID '${id}' not found for hideElement`);
      return;
    }
    // Don't use replace as d-flex may be absent
    thisElement.classList.remove("d-flex");
    thisElement.classList.add("d-none");
  });
}
/**
 * Hides key UI components related to audio analysis.
 *
 * This function hides the primary display elements, including the waveform/timeline (exploreWrapper),
 * spectrogram (spectrogramWrapper), results table (resultTableContainer), and records sections (recordsContainer,
 * resultsHead), by delegating to the hideElement utility.
 */
function hideAll() {
  //  Waveform, timeline and spec, controls and result table
  hideElement([
    "exploreWrapper",
    "spectrogramWrapper",
    "resultTableContainer",
    "recordsContainer",
    "resultsHead",
  ]);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

const waitForFinalEvent = (function () {
  let timers = {};
  return function (callback, ms, uniqueId) {
    if (!uniqueId) {
      uniqueId = "Don't call this twice without a uniqueId";
    }
    if (timers[uniqueId]) {
      clearTimeout(timers[uniqueId]);
    }
    timers[uniqueId] = setTimeout(callback, ms);
  };
})();

/**
 * Formats a duration given in seconds as a human-readable string with hours, minutes, and seconds (including fractional seconds).
 *
 * @param {number} seconds - The total duration in seconds, which may include fractional values.
 * @returns {string} The formatted duration string (e.g., "1 hours 2 minutes 3.50 seconds").
 */
function formatDuration(seconds) {
  let duration = "";
  const hours = Math.floor(seconds / 3600); // 1 hour = 3600 seconds
  if (hours) duration += `${hours} hours `;
  const minutes = Math.floor((seconds % 3600) / 60); // 1 minute = 60 seconds
  if (hours || minutes) duration += `${minutes} minutes `;
  const remainingSeconds = seconds % 60; // Remaining seconds
  duration += `${remainingSeconds.toFixed(2)} seconds`;
  return duration;
}

/**
 * Parses a duration string with optional hours, minutes, and seconds, returning the total duration in seconds as a number.
 *
 * @param {string} durationString - A string such as "2 hours 5 minutes 10.25 seconds".
 * @returns {number} The total duration in seconds, including fractional seconds, or 0 if parsing fails.
 */

function parseDuration(durationString) {
  const regex = /(?:(\d+)\s*hours?)?\s*(?:(\d+)\s*minutes?)?\s*(?:([\d.]+)\s*seconds?)?/i;
  const match = durationString.match(regex);

  if (!match) return 0;

  const hours = parseInt(match[1], 10) || 0;
  const minutes = parseInt(match[2], 10) || 0;
  const seconds = parseFloat(match[3], 10) || 0;

  return hours * 3600 + minutes * 60 + seconds;
}


function requestFromWorker(worker, action, payload = {}, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    const messageId = crypto.randomUUID(); //  unique string 
    let timeoutId;
    function handleMessage(event) {
      const { id, data, error } = event.data;
      if (id !== messageId) return;

      worker.removeEventListener("message", handleMessage);
      clearTimeout(timeoutId); // Clear the timeout if we got a response
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve(data);
      }
    }
    // Set timeout to clean up listener and reject promise
   timeoutId = setTimeout(() => {
      worker.removeEventListener("message", handleMessage);
      reject(new Error(`Request timed out for action: ${action} after ${timeout/1000}s`));
    }, timeout); // Default 15 second timeout

    worker.addEventListener("message", handleMessage);
    worker.postMessage({ id: messageId, action, ...payload });
  });
}

/**
 * Returns a Promise that resolves when the provided check function returns a truthy value or after a maximum number of retries.
 *
 * The check function is evaluated every 10 milliseconds, up to 250 times.
 *
 * @param {Function} checkFn - A function that is repeatedly called until it returns a truthy value.
 * @param {number} [maxRetries=250] - The maximum number of times to call checkFn before resolving the Promise.
 * @returns {Promise<void>} Resolves when {@link checkFn} returns a truthy value or after the maximum retries.
 */
function waitFor(checkFn, maxRetries = 250) {
  let retryCount = 0;
  return new Promise((resolve) => {
    let interval = setInterval(() => {
      if (checkFn() || retryCount >= maxRetries) {
        clearInterval(interval); // Stop further retries
        resolve(); // Resolve the promise
      } else {
        ++retryCount;
      }
    }, 10);
  });
}

// Fisher-Yates shuffle - used for xc call selection
function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

export {
  escapeHTML,
  syncConfig,
  hexToRgb,
  interpolate,
  extractFileNameAndFolder,
  getDatetimeLocalFromEpoch,
  enableMenuItem,
  disableMenuItem,
  showElement,
  hideElement,
  hideAll,
  clamp,
  waitForFinalEvent,
  formatDuration,
  parseDuration,
  requestFromWorker,
  waitFor,
  shuffle,
};
