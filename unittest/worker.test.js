/**
 * Standalone test suite for js/worker.js
 * Tests code structure, patterns, and integration points
 * Uses Node.js built-in modules only - no external dependencies required
 *
 * Note: worker.js is an Electron worker script that runs in a worker context.
 * These tests validate its structure and patterns rather than executing it directly.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const os = require('os');
const { EventEmitter } = require('node:events');
const { pipeline } = require('node:stream/promises');
const tar = require('tar');

// Colors for terminal output
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
};

// Test statistics
let passed = 0;
let failed = 0;
const failures = [];
const pendingTests = [];

// Test helper function
function test(description, testFn) {
  const promise = Promise.resolve()
    .then(async () => {
      try {
        const result = testFn();
        if (result && typeof result.then === 'function') {
          await result;
        }
        passed++;
        console.log(`${colors.green}✓${colors.reset} ${description}`);
      } catch (error) {
        failed++;
        failures.push({ description, error: error.message });
        console.log(`${colors.red}✗${colors.reset} ${description}`);
        console.log(`  ${colors.red}${error.message}${colors.reset}`);
      }
    });

  pendingTests.push(promise);
  return promise;
}

const workerPath = path.join(process.cwd(), 'js', 'worker.js');

console.log(`\n${colors.cyan}Running Worker Script Tests...${colors.reset}\n`);

// Test Suite 1: File Existence and Basic Structure
console.log(`${colors.yellow}Test Suite: File Existence and Basic Structure${colors.reset}`);

test('worker.js file exists', () => {
  assert.ok(fs.existsSync(workerPath), 'worker.js should exist in js/ directory');
});

let workerContent = '';

test('file is not empty', () => {
  workerContent = fs.readFileSync(workerPath, 'utf-8').replace(/\r\n/g, '\n');
  assert.ok(workerContent.length > 0, 'worker.js file should not be empty');
});

test('file is a substantial worker script', () => {
  const lines = workerContent.split('\n').length;
  assert.ok(lines > 1000, `Worker should be a complex script (has ${lines} lines)`);
});

test('has JSDoc file header', () => {
  assert.ok(/\/\*\*[\s\S]*?@file/.test(workerContent), 'Should have JSDoc file header with `@file` tag');
});

function getBufferToAudio() {
  const start = workerContent.indexOf('const bufferToAudio = async');
  const end = workerContent.indexOf('async function saveAudio');
  assert.ok(start >= 0 && end > start, 'Worker should define bufferToAudio before saveAudio');
  const source = workerContent.slice(start, end).trim();

  return vm.runInNewContext(`${source}; bufferToAudio;`, {
    console,
    setTimeout,
    clearTimeout,
    Math,
    Date,
    Object,
    Array,
    RegExp,
    Promise,
    Buffer,
  });
}

async function runBufferToAudioScenario({
  sourcePath,
  destinationPath,
  destinationExists = false,
  samePath = false,
  onSetup,
  onCommand,
  folder = '/tmp',
  filename = 'out.wav',
}) {
  const normalizedSource = sourcePath;
  const normalizedDestination = destinationPath || path.join(folder, filename);
  if (samePath && !destinationPath) {
    destinationPath = sourcePath;
  }
  if (!destinationPath) {
    destinationPath = path.join(folder, filename);
  }
  const fsStub = {
    existsSync: (target) => target === destinationPath ? destinationExists : target === sourcePath,
    realpathSync: { native: (target) => target === sourcePath ? normalizedSource : normalizedDestination },
    rmSync: (...args) => {
      if (onCommand) onCommand('rmSync', ...args);
    },
    renameSync: (...args) => {
      if (onCommand) onCommand('renameSync', ...args);
    },
  };

  const pathStub = {
    join: (...parts) => parts.join('/').replace(/\/+/g, '/'),
    resolve: (...parts) => parts.join('/').replace(/\/+/g, '/'),
    extname: (file) => {
      const match = /\.[^./\\]+$/.exec(file);
      return match ? match[0] : '';
    },
    basename: (file) => file.split(/[\\/]/).pop(),
  };

  const recorded = { setupArgs: null, ffprobePath: null, savedPath: null, handlers: {} };
  const command = {
    on(event, handler) {
      recorded.handlers[event] = handler;
      return this;
    },
    save(file) {
      recorded.savedPath = file;
      if (recorded.handlers.end) {
        recorded.handlers.end();
      }
    },
  };

  const context = {
    console,
    DEBUG: false,
    WINDOW_SIZE: 10,
    fs: fsStub,
    p: pathStub,
    STATE: {
      model: 'birdnet',
      locale: 'en',
      audio: {
        format: 'wav',
        padding: false,
        downmix: false,
        fade: false,
        bitrate: 128,
        quality: '0',
      },
    },
    METADATA: {},
    tempPath: '/tmp',
    getWorkingFile: async () => null,
    setMetadata: async () => {},
    setAudioFilters: () => [],
    generateAlert: () => {},
    ffmpeg: {
      ffprobe: (file, cb) => {
        recorded.ffprobePath = file;
        cb(null, { streams: [{ codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '22050' }] });
      },
    },
    setupFfmpegCommand: async (...args) => {
      recorded.setupArgs = args[0];
      if (onSetup) onSetup(args[0]);
      return command;
    },
  };

  const helperStart = workerContent.indexOf('const getAudioCodec = (file) => {');
  const helperEnd = workerContent.indexOf('const bufferToAudio = async');
  const helperSource = helperStart >= 0 && helperEnd > helperStart
    ? workerContent.slice(helperStart, helperEnd).trim()
    : '';
  const fnSource = `${helperSource}\n${workerContent.slice(workerContent.indexOf('const bufferToAudio = async'), workerContent.indexOf('async function saveAudio')).trim()};\nbufferToAudio;`;
  const fn = vm.runInNewContext(fnSource, context);
  const resultReady = fn.call(context, {
    file: sourcePath,
    start: 0,
    end: 5,
    folder: samePath ? path.dirname(sourcePath) : folder,
    filename: samePath ? path.basename(sourcePath) : filename,
    format: 'wav',
  });

  await resultReady.then((value) => {
    if (onCommand) onCommand('result', value);
  });

  return { recorded, fsStub, pathStub, samePath };
}

function getSaveExportFunctions(writeToPath, alerts) {
  const start = workerContent.indexOf('function reportSaveError(');
  const end = workerContent.indexOf('/**\n * Export detection or summary records', start);
  assert.ok(start >= 0 && end > start, 'Worker should define save error and Audacity export functions');
  const source = workerContent.slice(start, end);
  return vm.runInNewContext(`${source}\n({ reportSaveError, exportAudacity });`, {
    require: () => ({ writeToPath }),
    generateAlert: (alert) => alerts.push(alert),
    p: path,
  });
}

test('bufferToAudio resolves input and destination before ffmpeg starts', async () => {
  const calls = [];
  const result = await runBufferToAudioScenario({
    sourcePath: '/real/source.wav',
    destinationPath: '/real/out.wav',
    destinationExists: false,
    onSetup: (args) => calls.push(['setup', args.file]),
    onCommand: (event, ...args) => calls.push([event, ...args]),
  });

  assert.ok(calls.some(([event]) => event === 'setup'), 'ffmpeg setup should start after path resolution');
  assert.ok(result.recorded.ffprobePath === '/real/source.wav' || result.recorded.ffprobePath === 'file:/real/source.wav', 'ffprobe should be called with the real input path');
  assert.ok(result.recorded.savedPath.startsWith('/tmp/'), 'export should render to a temp output before final replacement');
});

test('same-path exports render to a temp file and then replace the destination', async () => {
  const renameCalls = [];
  const result = await runBufferToAudioScenario({
    sourcePath: '/real/source.wav',
    destinationPath: '/real/source.wav',
    destinationExists: true,
    samePath: true,
    folder: '/real',
    filename: 'source.wav',
    onCommand: (event, ...args) => {
      if (event === 'renameSync') renameCalls.push(args);
    },
  });

  assert.ok(renameCalls.length >= 2, 'same-path export should rename the destination to backup and then move temp into place');
  assert.deepStrictEqual(renameCalls[0][0], '/real/source.wav', 'original destination should be backed up before replacement');
  assert.strictEqual(renameCalls[1][0].startsWith('/tmp/.'), true, 'temp export should be placed in the temp directory');
  assert.strictEqual(renameCalls[1][1], '/real/source.wav', 'temp output should be moved into the original destination path');
  assert.ok(result.recorded.savedPath.startsWith('/tmp/.'), 'same-path export should save to a temporary destination before final replacement');
});

test('reports localized save-error reason keys and preserves the actual error', () => {
  const alerts = [];
  const { reportSaveError } = getSaveExportFunctions(() => {}, alerts);
  const errors = [
    { code: 'EBUSY', message: 'file is locked' },
    { code: 'ENOSPC', message: 'no space left on device' },
    { code: 'EIO', message: 'input/output error' },
  ];

  for (const error of errors) {
    reportSaveError('/tmp/labels.txt', error);
  }

  assert.deepStrictEqual(
    alerts.map(({ variables }) => [variables.readableError, variables.errorMessage]),
    [
      ['saveBlockedInUse', 'file is locked'],
      ['saveBlockedDiskFull', 'no space left on device'],
      ['saveBlockedUnknown', 'input/output error'],
    ],
  );
});

test('Audacity label writes are sequential and report one aggregate success', async () => {
  const alerts = [];
  let activeWrites = 0;
  let maxActiveWrites = 0;
  const completedFiles = [];
  const { exportAudacity } = getSaveExportFunctions((filePath) => {
    const stream = new EventEmitter();
    activeWrites++;
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
    setTimeout(() => {
      activeWrites--;
      completedFiles.push(filePath);
      stream.emit('finish');
    }, 5);
    return stream;
  }, alerts);

  await exportAudacity([
    { file: '/audio/one.wav', position: 0, end: 1, cname: 'one', score: 900 },
    { file: '/audio/two.wav', position: 1, end: 2, cname: 'two', score: 800 },
    { file: '/audio/three.wav', position: 2, end: 3, cname: 'three', score: 700 },
  ], '/labels');

  assert.strictEqual(maxActiveWrites, 1, 'Only one output stream should be active at a time');
  assert.strictEqual(completedFiles.length, 3, 'Export should wait for every output stream to finish');
  assert.deepStrictEqual(
    alerts.map(({ message, variables }) => [message, variables.number, variables.path]),
    [['goodAudioExport', 3, '/labels']],
  );
});

test('Audacity export stops after disk-full errors and reports the failed path', async () => {
  const alerts = [];
  const attemptedFiles = [];
  const { exportAudacity } = getSaveExportFunctions((filePath) => {
    attemptedFiles.push(filePath);
    const stream = new EventEmitter();
    setImmediate(() => {
      const error = new Error('no space left on device');
      error.code = 'ENOSPC';
      stream.emit('error', error);
    });
    return stream;
  }, alerts);

  await exportAudacity([
    { file: '/audio/one.wav', position: 0, end: 1, cname: 'one', score: 900 },
    { file: '/audio/two.wav', position: 1, end: 2, cname: 'two', score: 800 },
  ], '/labels');

  assert.deepStrictEqual(attemptedFiles, [path.join('/labels', 'one.txt')], 'Disk-full failure should not trigger further writes');
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(alerts[0].message, 'saveBlocked');
  assert.strictEqual(alerts[0].variables.readableError, 'saveBlockedDiskFull');
  assert.strictEqual(alerts[0].variables.filePath, path.join('/labels', 'one.txt'));
  assert.strictEqual(alerts[0].variables.errorMessage, 'no space left on device');
});

test('all toast locales include required localized messages', () => {
  const i18nContent = fs.readFileSync(path.join(process.cwd(), 'js', 'utils', 'i18n.js'), 'utf-8');
  const toastSource = i18nContent.match(/const Toasts = \{[\s\S]*?\n\};/)?.[0];
  assert.ok(toastSource, 'i18n.js should define the toast translations');
  const toasts = vm.runInNewContext(`(${toastSource.replace(/^const Toasts = /, '').replace(/;\s*$/, '')})`);
  const locales = ['da', 'de', 'en', 'es', 'fr', 'ja', 'nl', 'pt', 'ru', 'sv', 'zh'];

  for (const locale of locales) {
    assert.ok(toasts[locale].modelNotReady, `${locale} should translate the model-not-ready message`);
    assert.ok(toasts[locale].predictionFailed.includes('${error}'), `${locale} should show the prediction error`);
    assert.ok(toasts[locale].saveBlocked.includes('${errorMessage}'), `${locale} should show the write error`);
    for (const key of ['saveBlockedInUse', 'saveBlockedDiskFull', 'saveBlockedUnknown']) {
      assert.ok(toasts[locale][key], `${locale} should translate ${key}`);
    }
  }
});

test('model readiness warning uses its localized toast key', () => {
  const uiContent = fs.readFileSync(path.join(process.cwd(), 'js', 'ui.js'), 'utf-8');
  assert.match(uiContent, /type: "warning",\s*message: "modelNotReady"/);
});

test('prediction failure toast includes the escaped error detail', () => {
  const uiContent = fs.readFileSync(path.join(process.cwd(), 'js', 'ui.js'), 'utf-8');
  assert.match(workerContent, /message: "predictionFailed",[\s\S]*?error: String\(error\.cause\?\.message/);
  assert.match(uiContent, /message === "predictionFailed"[\s\S]*?utils\.escapeHTML\(String\(variables\?\.error/);
});

// Test Suite 2: Required Dependencies
console.log(`\n${colors.yellow}Test Suite: Required Dependencies${colors.reset}`);

test('imports electron ipcRenderer', () => {
  assert.ok(/require\s*\(\s*['"]electron['"]\s*\)/.test(workerContent), 'Should import electron module');
  assert.ok(/ipcRenderer/.test(workerContent), 'Should use ipcRenderer from electron');
});

test('imports Node.js fs module', () => {
  assert.ok(/require\s*\(\s*['"]node:fs['"]\s*\)/.test(workerContent) ||
            /require\s*\(\s*['"]fs['"]\s*\)/.test(workerContent),
            'Should import fs module');
});

test('imports Node.js path module', () => {
  assert.ok(/require\s*\(\s*['"]node:path['"]\s*\)/.test(workerContent) ||
            /require\s*\(\s*['"]path['"]\s*\)/.test(workerContent),
            'Should import path module');
});

test('imports fluent-ffmpeg', () => {
  assert.ok(/require\s*\(\s*['"]fluent-ffmpeg['"]\s*\)/.test(workerContent),
            'Should import fluent-ffmpeg module');
});

test('imports SunCalc for astronomy calculations', () => {
  assert.ok(/require\s*\(\s*['"]suncalc['"]\s*\)/.test(workerContent),
            'Should import suncalc module');
});

test('imports lodash.merge', () => {
  assert.ok(/require\s*\(\s*['"]lodash\.merge['"]\s*\)/.test(workerContent),
            'Should import lodash.merge module');
});

test('imports local database module', () => {
  assert.ok(/require\s*\(\s*['"].*database\.js['"]\s*\)/.test(workerContent) ||
            /from\s+['"].*database\.js['"]/i.test(workerContent),
            'Should import database module');
});

test('imports local state module', () => {
  assert.ok(/from\s+['"].*state\.js['"]/i.test(workerContent),
            'Should import state module');
});

test('imports tracking utilities', () => {
  assert.ok(/from\s+['"].*tracking\.js['"]/i.test(workerContent),
            'Should import tracking utilities');
});

// Test Suite 3: Worker Context Setup
console.log(`\n${colors.yellow}Test Suite: Worker Context Setup${colors.reset}`);

test('implements self.onerror handler', () => {
  assert.ok(/self\.onerror\s*=\s*function/.test(workerContent),
            'Should implement self.onerror for error handling');
});

test('implements unhandledrejection handler', () => {
  assert.ok(/self\.addEventListener\s*\(\s*['"]unhandledrejection['"]/i.test(workerContent),
            'Should handle unhandled promise rejections');
});

test('implements rejectionhandled handler', () => {
  assert.ok(/self\.addEventListener\s*\(\s*['"]rejectionhandled['"]/i.test(workerContent),
            'Should handle rejection handled events');
});

test('error handler tracks errors', () => {
  const errorHandlerMatch = workerContent.match(/self\.onerror[\s\S]{0,500}trackEvent/);
  assert.ok(errorHandlerMatch, 'Error handler should track errors for telemetry');
});

// Test Suite 4: Global State Variables
console.log(`\n${colors.yellow}Test Suite: Global State Variables${colors.reset}`);

test('defines DEBUG flag', () => {
  assert.ok(/let\s+DEBUG\s*;/.test(workerContent) || /var\s+DEBUG\s*;/.test(workerContent),
            'Should define DEBUG flag');
});

test('defines DATASET flag', () => {
  assert.ok(/const\s+DATASET\s*=/.test(workerContent), 'Should define DATASET constant');
});

test('defines STATE object', () => {
  assert.ok(/const\s+STATE\s*=/.test(workerContent), 'Should define STATE object');
});

test('STATE uses WorkerState class', () => {
  assert.ok(/new\s+State\s*\(/.test(workerContent), 'Should instantiate State class');
});

test('defines QUEUE', () => {
  assert.ok(/QUEUE\s*=\s*new\s+FileQueueManager/.test(workerContent), 'Should define QUEUE class');
});

test('defines predictWorkers array', () => {
  assert.ok(/let\s+predictWorkers\s*=/.test(workerContent), 'Should define predictWorkers array');
});

test('defines UI communication channel', () => {
  assert.ok(/let\s+UI\s*;/.test(workerContent), 'Should define UI variable for communication');
});

test('defines database variables', () => {
  assert.ok(/let\s+diskDB/.test(workerContent) && /memoryDB/.test(workerContent),
            'Should define database variables');
});

test('defines METADATA object', () => {
  assert.ok(/let\s+METADATA\s*=/.test(workerContent), 'Should define METADATA object');
});

// Test Suite 5: Constants and Configuration
console.log(`\n${colors.yellow}Test Suite: Constants and Configuration${colors.reset}`);

test('defines EPSILON constant', () => {
  assert.ok(/const\s+EPSILON\s*=/.test(workerContent), 'Should define EPSILON constant');
});

test('defines WINDOW_SIZE', () => {
  assert.ok(/let\s+WINDOW_SIZE\s*=/.test(workerContent), 'Should define WINDOW_SIZE');
});

test('defines SUPPORTED_FILES array', () => {
  assert.ok(/(?:let|const)\s+SUPPORTED_FILES\s*=/.test(workerContent), 'Should define SUPPORTED_FILES array');
});

test('SUPPORTED_FILES includes common audio formats', () => {
  const supportedMatch = workerContent.match(/SUPPORTED_FILES\s*=\s*\[([\s\S]*?)\]/);
  if (supportedMatch) {
    const formats = supportedMatch[1];
    assert.ok(/wav|mp3|flac/i.test(formats), 'Should support common audio formats');
  } else {
    assert.fail('Could not find SUPPORTED_FILES definition');
  }
});

test('configures ffmpeg path for unpacked asar', () => {
  assert.ok(/ffmpegPath/.test(workerContent), 'Should define ffmpegPath');
  assert.ok(/app\.asar\.unpacked/.test(workerContent),
            'Should handle unpacked asar for ffmpeg');
});

test('sets ffmpeg path on fluent-ffmpeg', () => {
  assert.ok(/setFfmpegPath/.test(workerContent), 'Should call setFfmpegPath');
});

// Test Suite 6: Database Integration
console.log(`\n${colors.yellow}Test Suite: Database Integration${colors.reset}`);

test('imports database utilities', () => {
  assert.ok(/sqlite3/.test(workerContent), 'Should reference sqlite3');
  assert.ok(/createDB/.test(workerContent), 'Should import createDB function');
  assert.ok(/closeDatabase/.test(workerContent), 'Should import closeDatabase function');
});

test('imports Mutex for thread safety', () => {
  assert.ok(/Mutex/.test(workerContent), 'Should import Mutex class');
});

test('creates database mutex', () => {
  assert.ok(/new\s+Mutex\s*\(/.test(workerContent), 'Should create dbMutex instance');
});

test('has checkpoint function for database', () => {
  assert.ok(/checkpoint/.test(workerContent), 'Should reference checkpoint function');
});

test('has database upgrade functions', () => {
  assert.ok(/upgrade_to_v4/.test(workerContent) || /upgrade/.test(workerContent),
            'Should have database upgrade logic');
});

test('has model management functions', () => {
  assert.ok(/addNewModel/.test(workerContent), 'Should have addNewModel function');
});

test('has merge database functionality', () => {
  assert.ok(/mergeDbIfNeeded/.test(workerContent), 'Should have mergeDbIfNeeded function');
});

// Test Suite 7: Message Handling
console.log(`\n${colors.yellow}Test Suite: Message Handling${colors.reset}`);

test('sets up UI message handler', () => {
  assert.ok(/UI\.onmessage/.test(workerContent), 'Should set UI.onmessage handler');
});

test('defines handleMessage function', () => {
  assert.ok(/handleMessage/.test(workerContent), 'Should define handleMessage function');
});

test('uses postMessage for UI communication', () => {
  assert.ok(/UI\.postMessage/.test(workerContent),
            'Should use postMessage to communicate with UI');
});

test('sends event-based messages', () => {
  assert.ok(/event\s*:\s*['"]/.test(workerContent),
            'Should send messages with event property');
});

test('handles worker communication line open event', () => {
  const openMatch = workerContent.match(/Worker communication lines open/i);
  assert.ok(openMatch, 'Should confirm communication lines are open');
});

// Test Suite 8: Audio Processing
console.log(`\n${colors.yellow}Test Suite: Audio Processing${colors.reset}`);

test('has ffmpeg setup function', () => {
  assert.ok(/setupFfmpegCommand/.test(workerContent),
            'Should have setupFfmpegCommand function');
});

test('extracts wave metadata', () => {
  assert.ok(/extractWaveMetadata/.test(workerContent),
            'Should use extractWaveMetadata function');
});

test('gets wave duration', () => {
  assert.ok(/getWaveDuration/.test(workerContent),
            'Should use getWaveDuration function');
});

test('handles audio metadata extraction', () => {
  assert.ok(/getAudioMetadata/.test(workerContent),
            'Should have getAudioMetadata capability');
});

test('processes audio files from queue', () => {
  assert.ok(/QUEUE\.transition/.test(workerContent), 'Should process files from queue');
});

test('tracks sample rate', () => {
  assert.ok(/sampleRate/.test(workerContent), 'Should track sample rate');
});

// Test Suite 9: Analysis Functions
console.log(`\n${colors.yellow}Test Suite: Analysis Functions${colors.reset}`);

test('handles file analysis requests', () => {
  assert.ok(/getFiles/.test(workerContent), 'Should have getFiles function');
});

test('manages file queue', () => {
  assert.ok(/QUEUE\.setFiles/.test(workerContent), 'Should populate file queue');
});

test('tracks analysis progress', () => {
  assert.ok(/predictionStart/.test(workerContent), 'Should track analysis timing');
});

test('handles prediction requests', () => {
  assert.ok(/predictionsRequested/.test(workerContent) || /prediction/.test(workerContent),
            'Should handle prediction requests');
});

test('manages prediction workers', () => {
  assert.ok(/predictWorkers/.test(workerContent), 'Should manage prediction worker pool');
});

test('sends analysis complete events', () => {
  assert.ok(/analysis-complete/.test(workerContent),
            'Should send analysis complete notifications');
});

// Test Suite 10: Alert and Progress System
console.log(`\n${colors.yellow}Test Suite: Alert and Progress System${colors.reset}`);

test('defines generateAlert function', () => {
  assert.ok(/const\s+generateAlert\s*=/.test(workerContent) ||
            /function\s+generateAlert/.test(workerContent),
            'Should define generateAlert function');
});

test('generateAlert sends UI messages', () => {
  const alertMatch = workerContent.match(/generateAlert[\s\S]{0,300}UI\.postMessage/);
  assert.ok(alertMatch, 'generateAlert should post messages to UI');
});

test('generateAlert handles different alert types', () => {
  const alertMatch = workerContent.match(/generateAlert[\s\S]{0,300}type/);
  assert.ok(alertMatch, 'generateAlert should support different alert types');
});

test('has progress reporting', () => {
  assert.ok(/progress/.test(workerContent), 'Should have progress reporting');
});

test('sends footer progress updates', () => {
  assert.ok(/footer-progress/.test(workerContent),
            'Should send footer progress events');
});

test('has sendProgress function', () => {
  assert.ok(/sendProgress/.test(workerContent) || /function\s+sendProgress/.test(workerContent),
            'Should have sendProgress function');
});

// Test Suite 11: Chart Integration
console.log(`\n${colors.yellow}Test Suite: Chart Integration${colors.reset}`);

test('imports chart functionality', () => {
  assert.ok(/onChartRequest/.test(workerContent), 'Should import onChartRequest');
});

test('imports location utilities', () => {
  assert.ok(/getIncludedLocations/.test(workerContent),
            'Should import getIncludedLocations');
});

// Test Suite 12: Training and Model Management
console.log(`\n${colors.yellow}Test Suite: Training and Model Management${colors.reset}`);

test('checks for new models', () => {
  assert.ok(/checkNewModel/.test(workerContent), 'Should have checkNewModel function');
});

test('handles model deletion', () => {
  assert.ok(/onDeleteModel/.test(workerContent), 'Should have onDeleteModel function');
});

test('refreshes detected species after successfully deleting files', async () => {
  const deleteFilesCase = workerContent.match(
    /case "delete-files": \{([\s\S]*?)\n    \}\n    case "update-files":/
  )?.[1];
  assert.ok(deleteFilesCase, 'worker should define the delete-files handler');

  let deleteQuery;
  let deletedIDs;
  let speciesRefreshes = 0;
  const alerts = [];
  const context = {
    diskDB: {
      async runAsync(query, ids) {
        deleteQuery = query;
        deletedIDs = ids;
        return { changes: 2 };
      },
    },
    i18nFiles: { en: ['file removed', 'files removed'] },
    STATE: { locale: 'en' },
    getDetectedSpecies: () => speciesRefreshes++,
    generateAlert: alert => alerts.push(alert),
    console: { error() {} },
  };
  const handleDeleteFiles = vm.runInNewContext(
    `(async args => { switch ("delete-files") { case "delete-files": { ${deleteFilesCase} } } })`,
    context
  );

  await handleDeleteFiles({ fileIDs: [5, '6', 'invalid'] });
  assert.match(deleteQuery, /DELETE FROM files/);
  assert.equal(deletedIDs, '[5,6]');
  assert.equal(speciesRefreshes, 1);
  assert.equal(alerts[0].message, 'goodFilePurge');
});

test('tracks model readiness', () => {
  assert.ok(/SEEN_MODEL_READY/.test(workerContent), 'Should track model ready state');
});

test('sends model-related messages', () => {
  assert.ok(/model/.test(workerContent), 'Should handle model-related operations');
});

// Test Suite 13: Error Handling and Tracking
console.log(`\n${colors.yellow}Test Suite: Error Handling and Tracking${colors.reset}`);

test('implements tracking system', () => {
  assert.ok(/trackEvent/.test(workerContent), 'Should implement event tracking');
});

test('has custom URL encoding for tracking', () => {
  assert.ok(/customURLEncode/.test(workerContent),
            'Should use customURLEncode for tracking');
});

test('installs console tracking', () => {
  assert.ok(/installConsoleTracking/.test(workerContent),
            'Should install console tracking');
});

test('tracks UUID in state', () => {
  assert.ok(/STATE\.UUID/.test(workerContent), 'Should track UUID in state');
});

test('disables tracking in test environment', () => {
  assert.ok(/isTestEnv/.test(workerContent) && /TEST_ENV/.test(workerContent),
            'Should check for test environment');
});

test('error handler includes stack traces', () => {
  const errorMatch = workerContent.match(/self\.onerror[\s\S]{0,500}stack/);
  assert.ok(errorMatch, 'Should capture stack traces in error handler');
});

test('handles DLL errors specifically', () => {
  assert.ok(/dynamic link library|noDLL/i.test(workerContent),
            'Should handle DLL-related errors');
});


// Test Suite 15: Initialization and Promises
console.log(`\n${colors.yellow}Test Suite: Initialization and Promises${colors.reset}`);

test('defines INITIALISED promise', () => {
  assert.ok(/let\s+INITIALISED\s*=\s*new\s+Promise/.test(workerContent),
            'Should define INITIALISED promise');
});

test('has initialiseResolve function', () => {
  assert.ok(/initialiseResolve/.test(workerContent),
            'Should define initialiseResolve');
});

test('has initialiseReject function', () => {
  assert.ok(/initialiseReject/.test(workerContent),
            'Should define initialiseReject');
});

test('uses promise for initialization', () => {
  const promiseMatch = workerContent.match(/INITIALISED\s*=\s*new\s+Promise/);
  assert.ok(promiseMatch, 'Should use promise for async initialization');
});

// Test Suite 16: File Management
console.log(`\n${colors.yellow}Test Suite: File Management${colors.reset}`);

test('has getFiles function', () => {
  assert.ok(/const\s+getFiles\s*=\s*async/.test(workerContent) ||
            /async\s+function\s+getFiles/.test(workerContent),
            'Should have async getFiles function');
});

test('has getFilesInDirectory function', () => {
  assert.ok(/const\s+getFilesInDirectory\s*=\s*async/.test(workerContent) ||
            /async\s+function\s+getFilesInDirectory/.test(workerContent),
            'Should have getFilesInDirectory function');
});

test('resolves database file paths', () => {
  assert.ok(/resolveDatabaseFile/.test(workerContent),
            'Should have resolveDatabaseFile function');
});

test('handles file selection ranges', () => {
  assert.ok(/getSelectionRange/.test(workerContent),
            'Should have getSelectionRange function');
});

// Test Suite 17: Filter and Label Management
console.log(`\n${colors.yellow}Test Suite: Filter and Label Management${colors.reset}`);

test('manages labels', () => {
  assert.ok(/STATE\.allLabels/.test(workerContent) ||
            /STATE\.filteredLabels/.test(workerContent),
            'Should manage label state');
});

test('sends label events', () => {
  assert.ok(/event\s*:\s*['"]labels['"]/.test(workerContent),
            'Should send label events');
});

test('has split character function', () => {
  assert.ok(/getSplitChar/.test(workerContent),
            'Should have getSplitChar function');
});


// Test Suite 18: SQL Query Management
console.log(`\n${colors.yellow}Test Suite: SQL Query Management${colors.reset}`);

test('builds SQL queries', () => {
  assert.ok(/getFileSQLAndParams/.test(workerContent),
            'Should have SQL query building function');
});

test('manages query intervals', () => {
  assert.ok(/setGetSummaryQueryInterval/.test(workerContent),
            'Should manage query intervals');
});

test('uses async database operations', () => {
  assert.ok(/\.runAsync|\.getAsync/.test(workerContent),
            'Should use async database methods');
});

test('uses transactions for data integrity', () => {
  assert.ok(/BEGIN/.test(workerContent) && /COMMIT/.test(workerContent),
            'Should use database transactions');
});

test('handles rollback on errors', () => {
  assert.ok(/ROLLBACK/.test(workerContent), 'Should handle transaction rollback');
});

// Test Suite 19: Code Quality and Best Practices
console.log(`\n${colors.yellow}Test Suite: Code Quality and Best Practices${colors.reset}`);

test('uses const for constants', () => {
  const constCount = (workerContent.match(/const\s+/g) || []).length;
  assert.ok(constCount > 10, 'Should use const for multiple constants');
});

test('uses let for mutable variables', () => {
  const letCount = (workerContent.match(/let\s+/g) || []).length;
  assert.ok(letCount > 5, 'Should use let for mutable variables');
});

test('uses async/await pattern', () => {
  assert.ok(/async/.test(workerContent) && /await/.test(workerContent),
            'Should use async/await pattern');
});

test('has JSDoc comments', () => {
  const jsdocCount = (workerContent.match(/\/\*\*/g) || []).length;
  assert.ok(jsdocCount > 10, 'Should have multiple JSDoc comments');
});

test('uses arrow functions', () => {
  assert.ok(/=>\s*{/.test(workerContent), 'Should use arrow functions');
});

test('uses template literals', () => {
  assert.ok(/`[^`]*\${/.test(workerContent), 'Should use template literals');
});

test('uses destructuring', () => {
  assert.ok(/const\s*{[^}]+}\s*=/.test(workerContent),
            'Should use destructuring assignments');
});

// Test Suite 20: Security and Robustness
console.log(`\n${colors.yellow}Test Suite: Security and Robustness${colors.reset}`);

test('validates file paths', () => {
  assert.ok(/path\.join|p\.join/.test(workerContent),
            'Should use path.join for safe path construction');
});

test('uses mutex for thread safety', () => {
  assert.ok(/dbMutex\.lock/.test(workerContent) && /dbMutex\.unlock/.test(workerContent),
            'Should use mutex for database operations');
});

test('handles foreign keys properly', () => {
  assert.ok(/PRAGMA foreign_keys/.test(workerContent),
            'Should handle foreign key constraints');
});

test('uses prepared statements pattern', () => {
  assert.ok(/\?/.test(workerContent),
            'Should use parameterized queries (prepared statements)');
});

test('handles aborted operations', () => {
  assert.ok(/aborted/.test(workerContent), 'Should handle operation abortion');
});

// Test Suite 21: Additional Functionality Tests
console.log(`\n${colors.yellow}Test Suite: Additional Functionality Tests${colors.reset}`);

test('handles file conversion', () => {
  assert.ok(/conversion/.test(workerContent), 'Should handle file conversion');
});

test('manages file timestamps', () => {
  assert.ok(/utimes/.test(workerContent) || /mtime/.test(workerContent),
            'Should manage file timestamps');
});

test('handles archive operations', () => {
  assert.ok(/archiveName/.test(workerContent) || /archive/.test(workerContent),
            'Should handle archive operations');
});

test('tracks file progress', () => {
  assert.ok(/fileProgressMap/.test(workerContent) || /progress\.percent/.test(workerContent),
            'Should track file processing progress');
});

test('handles pagination', () => {
  assert.ok(/pagination/.test(workerContent) || /limit|offset/.test(workerContent),
            'Should handle pagination');
});

// Test Suite 22: Integration Points
console.log(`\n${colors.yellow}Test Suite: Integration Points${colors.reset}`);

test('integrates with training module', () => {
  assert.ok(/training\.js/.test(workerContent), 'Should integrate with training module');
});

test('integrates with charts component', () => {
  assert.ok(/charts\.js/.test(workerContent), 'Should integrate with charts component');
});

test('integrates with metadata utilities', () => {
  assert.ok(/metadata\.js/.test(workerContent), 'Should integrate with metadata utilities');
});

test('uses state management', () => {
  assert.ok(/WorkerState|State/.test(workerContent),
            'Should use state management system');
});

// Test Suite 23: Regression and Edge Cases
console.log(`\n${colors.yellow}Test Suite: Regression and Edge Cases${colors.reset}`);

test('handles empty results gracefully', () => {
  // Should have null checks and empty array handling
  assert.ok(/\.length\s*>|\.length\s*===/.test(workerContent),
            'Should check lengths before processing');
});

test('validates parameters', () => {
  // Should have conditional checks
  assert.ok(/if\s*\(/.test(workerContent), 'Should have parameter validation');
});

test('logs debug information conditionally', () => {
  assert.ok(/DEBUG\s*&&/.test(workerContent),
            'Should conditionally log debug information');
});

test('file is valid JavaScript', () => {
  // Basic syntax validation - checks for matching braces
  const openBraces = (workerContent.match(/{/g) || []).length;
  const closeBraces = (workerContent.match(/}/g) || []).length;
  const difference = Math.abs(openBraces - closeBraces);
  assert.ok(difference < 5,
    `Braces should be approximately balanced (open: ${openBraces}, close: ${closeBraces})`);
});

test('has initial imports at the top of file', () => {
  const lines = workerContent.split('\n');
  let firstImportLine = -1;

  for (let i = 0; i < Math.min(100, lines.length); i++) {
    if (/require\s*\(|from\s+['"]/.test(lines[i])) {
      firstImportLine = i;
      break;
    }
  }

  // Should have initial imports within first 100 lines (allows for lazy loading later)
  assert.ok(firstImportLine >= 0 && firstImportLine < 100,
    'Should have initial imports near the top of the file');
});

test('downloads BirdNET+ assets before adding its species to the database', () => {
  const launchStart = workerContent.indexOf('async function onLaunch');
  const launchEnd = workerContent.indexOf('function checkNewModel', launchStart);
  const launchSource = workerContent.slice(launchStart, launchEnd);
  const spawnIndex = launchSource.indexOf('spawnPredictWorkers(model, batchSize, threads)');
  const assetsReadyIndex = launchSource.indexOf('modelPath = await modelAssetsReady');
  const databaseIndex = launchSource.indexOf('loadDB(modelPath)');
  const runtimeReadyIndex = launchSource.lastIndexOf('await modelRuntimeReady');

  assert.ok(launchStart >= 0 && launchEnd > launchStart, 'onLaunch should be defined');
  assert.ok(spawnIndex >= 0, 'BirdNET+ prediction worker should start the asset download');
  assert.ok(assetsReadyIndex > spawnIndex, 'onLaunch should wait for downloaded assets');
  assert.ok(databaseIndex > assetsReadyIndex, 'database species setup should follow the download');
  assert.ok(runtimeReadyIndex > databaseIndex, 'onLaunch should wait for workers to finish loading');

  const assetReadyStart = workerContent.indexOf('case "model-assets-ready":');
  const assetReadyEnd = workerContent.indexOf('case "model-download-cancelled":', assetReadyStart);
  const assetReadyCase = workerContent.slice(assetReadyStart, assetReadyEnd);
  assert.doesNotMatch(assetReadyCase, /settleModelRuntime/, 'asset delivery must not imply model readiness');
  assert.match(workerContent, /case "model-ready":[\s\S]*?settleModelRuntime\(\)/);
  assert.match(workerContent, /case "model-error":[\s\S]*?settleModelRuntime\(error\)/);
});

test('posts model-error when Nighthawk labels cannot be read', () => {
  const nighthawkSource = fs.readFileSync(
    path.join(process.cwd(), 'js', 'models', 'nighthawk.js'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const labelLoader = nighthawkSource.match(
    /try \{\n          const labelFile = path\.join\(appPath, 'labels\.txt'\);[\s\S]*?\n        \} catch \(error\) \{[\s\S]*?\n        \}/
  )?.[0];
  assert.ok(labelLoader, 'Nighthawk should handle label loading errors');

  const messages = [];
  const context = {
    fs: {
      readFileSync() {
        if (context.failRead) throw new Error('labels missing');
        return 'label one\nlabel two';
      },
    },
    path: { join: (...parts) => parts.join('/') },
    console: { error() {} },
    postMessage: message => messages.push(message),
    worker: 4,
    failRead: true,
  };
  const readLabels = vm.runInNewContext(
    `(appPath) => { let labels; switch (true) { case true: { ${labelLoader} } } return labels; }`,
    context
  );

  assert.equal(readLabels('/models/nighthawk'), undefined);
  assert.equal(messages[0].message, 'model-error');
  assert.equal(messages[0].error.message, 'labels missing');
  assert.equal(messages[0].worker, 4);

  context.failRead = false;
  assert.deepEqual(Array.from(readLabels('/models/nighthawk')), ['label one', 'label two']);
  assert.equal(messages.length, 1, 'successful label loading should not emit an error');
});

test('preserves tag IDs and assigns new tags a shared non-positional ID', async () => {
  class TagsDatabase {
    constructor() {
      this.tags = new Map([
        [0, 'Nocmig'],
        [1, 'Local'],
        [2, 'Existing'],
        [3, 'Keep after removal'],
      ]);
    }

    async getAsync(query, value) {
      if (query.includes('WHERE name = ?')) {
        const row = [...this.tags].find(([, name]) => name === value);
        return row ? { id: row[0] } : undefined;
      }
      if (query.includes('MAX(id)')) {
        return { id: Math.max(-1, ...this.tags.keys()) };
      }
      throw new Error(`Unexpected tag query: ${query}`);
    }

    async runAsync(query, ...values) {
      if (query.startsWith('UPDATE tags SET name')) {
        const [name, id] = values;
        this.tags.set(id, name);
        return;
      }
      if (query.startsWith('INSERT OR IGNORE INTO tags')) {
        const [id, name] = values;
        if (![...this.tags.values()].includes(name) && !this.tags.has(id)) {
          this.tags.set(id, name);
        }
        return;
      }
      throw new Error(`Unexpected tag write: ${query}`);
    }
  }

  const memoryDB = new TagsDatabase();
  const diskDB = new TagsDatabase();
  const helperSource = workerContent.match(
    /async function upsertTag\(tag\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(helperSource, 'worker should define upsertTag');
  const upsertTag = vm.runInNewContext(
    `${helperSource}; upsertTag;`,
    {
      memoryDB,
      diskDB,
      dbMutex: { async lock() {}, unlock() {} },
    }
  );

  await upsertTag({ id: 3, name: 'New tag' });
  assert.equal(memoryDB.tags.get(3), 'Keep after removal');
  assert.equal(diskDB.tags.get(3), 'Keep after removal');
  assert.equal(memoryDB.tags.get(4), 'New tag');
  assert.equal(diskDB.tags.get(4), 'New tag');

  await upsertTag({ id: 1, oldName: 'Keep after removal', name: 'Renamed tag' });
  assert.equal(memoryDB.tags.get(3), 'Renamed tag');
  assert.equal(diskDB.tags.get(3), 'Renamed tag');

  const uiContent = fs.readFileSync(path.join(process.cwd(), 'js', 'ui.js'), 'utf8');
  assert.match(uiContent, /alteredOrNew\.oldName = previousTag\.name/);
});

test('disables database-only models while keeping them available for removal', () => {
  const uiPath = path.join(process.cwd(), 'js', 'ui.js');
  const uiContent = fs.readFileSync(uiPath, 'utf8');
  const optionsFunction = uiContent.match(
    /async function updateModelOptions\(customOnly\)\s*\{([\s\S]*?)\n\}/
  )?.[1];
  assert.ok(optionsFunction, 'updateModelOptions should exist');
  const disabledExpression = optionsFunction.match(/option\.disabled\s*=\s*([\s\S]*?);/)?.[1];
  assert.ok(disabledExpression, 'model options should define their disabled state');

  const isDisabled = (model, customOnly, models, isMember) => vm.runInNewContext(
    disabledExpression,
    {
      customOnly,
      config: { models },
      model,
      freeModels: ['nocmig', 'chirpity', 'birdnet'],
      STATE: { isMember },
    }
  );
  assert.equal(isDisabled('custom-model', false, {}, true), true);
  assert.equal(isDisabled('custom-model', false, { 'custom-model': {} }, true), false);
  assert.equal(isDisabled('custom-model', true, {}, false), false);
});

test('renders BirdNET+ and legacy BirdNET3 model icons with their intended titles', () => {
  const uiPath = path.join(process.cwd(), 'js', 'ui.js');
  const uiContent = fs.readFileSync(uiPath, 'utf8');
  const iconSource = uiContent.match(
    /const updateModelIcon = \(model\) => \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(iconSource, 'updateModelIcon should exist');

  const createImage = () => ({
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
  });
  const context = {
    document: {
      createElement: tag => tag === 'img' ? createImage() : {},
    },
    DOM: {
      modelIcon: {
        children: [],
        replaceChildren(...children) {
          this.children = children;
        },
        appendChild(child) {
          this.children.push(child);
        },
      },
    },
    i18n: { get: () => ({ custom: 'Custom' }) },
  };
  const updateModelIcon = vm.runInNewContext(
    `${iconSource}; updateModelIcon;`,
    context
  );

  updateModelIcon('birdnet+');
  assert.equal(context.DOM.modelIcon.children[0].attributes.src, 'img/icon/birdnet_logo.png');
  assert.equal(context.DOM.modelIcon.children[0].attributes.title, 'BirdNET+');
  assert.equal(context.DOM.modelIcon.children[1].textContent, '+');

  updateModelIcon('birdnet3');
  assert.equal(context.DOM.modelIcon.children[0].attributes.title, 'BirdNET3 (preview 3.1)');
});

test('reserves one analysis request until the model is ready or the request is cancelled', async () => {
  const uiContent = fs.readFileSync(path.join(process.cwd(), 'js', 'ui.js'), 'utf8');
  const postSource = uiContent.match(
    /function postAnalyseMessage\(args\) \{[\s\S]*?\n\}/
  )?.[0];
  const cancelSource = uiContent.match(
    /function cancelPendingAnalysisRequest\(\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(postSource && cancelSource, 'UI should define analysis request reservation handlers');

  const waits = [];
  const posted = [];
  const toasts = [];
  const context = {
    PREDICTING: false,
    pendingAnalysisRequest: null,
    modelReady: false,
    utils: {
      waitFor: predicate => new Promise((resolve, reject) => {
        waits.push({ predicate, resolve, reject });
      }),
      disableMenuItem() {},
    },
    generateToast: toast => toasts.push(toast),
    console: { error() {} },
    powerSave() {},
    disableSettingsDuringAnalysis() {},
    STATE: { summary: [] },
    analyseReset() {},
    refreshResultsView() {},
    resetResults() {},
    DOM: { resultHeader: { classList: { replace() {} } } },
    worker: {
      postMessage: message => {
        if (context.failPost) throw new Error('post failed');
        posted.push(message);
      },
    },
    failPost: false,
  };
  const { postAnalyseMessage, cancelPendingAnalysisRequest } = vm.runInNewContext(
    `${postSource}\n${cancelSource}; ({ postAnalyseMessage, cancelPendingAnalysisRequest });`,
    context
  );
  const args = { start: 0 };

  const firstRequest = postAnalyseMessage(args);
  postAnalyseMessage(args);
  assert.equal(waits.length, 1);
  assert.equal(toasts.length, 1, 'a second click should be rejected while a request waits');

  context.modelReady = true;
  waits[0].resolve();
  await firstRequest;
  assert.equal(posted.length, 1);
  assert.equal(context.pendingAnalysisRequest, null);

  context.PREDICTING = false;
  context.modelReady = false;
  const cancelledRequest = postAnalyseMessage(args);
  cancelPendingAnalysisRequest();
  waits[1].resolve();
  await cancelledRequest;
  assert.equal(posted.length, 1, 'a cancelled request must not be posted');
  assert.equal(context.pendingAnalysisRequest, null);

  const unreadyRequest = postAnalyseMessage(args);
  waits[2].resolve();
  await unreadyRequest;
  assert.equal(posted.length, 1, 'a request must recheck modelReady before posting');
  assert.equal(context.pendingAnalysisRequest, null);

  context.modelReady = true;
  context.disableSettingsDuringAnalysis = enabled => {
    if (enabled) context.modelReady = false;
  };
  const readinessRace = postAnalyseMessage(args);
  waits[3].resolve();
  await readinessRace;
  assert.equal(posted.length, 1, 'model readiness should be checked immediately before posting');
  assert.equal(context.pendingAnalysisRequest, null);
  context.disableSettingsDuringAnalysis = () => {};

  const failedWait = postAnalyseMessage(args);
  waits[4].reject(new Error('wait failed'));
  await failedWait;
  assert.equal(context.pendingAnalysisRequest, null, 'failed waits should release the reservation');

  context.modelReady = true;
  context.failPost = true;
  const failedPost = postAnalyseMessage(args);
  waits[5].resolve();
  await failedPost;
  assert.equal(context.pendingAnalysisRequest, null, 'failed posts should release the reservation');
  assert.equal(context.PREDICTING, false, 'failed posts should restore prediction state');
});

test('passes the downloaded BirdNET+ labels path to species setup', () => {
  assert.ok(
    /p\.join\(modelPath,\s*"BirdNET\+_V3\.0_Global_12K_Labels\.csv"\)/.test(workerContent),
    'Database species setup should use the downloaded BirdNET+ labels'
  );
});

test('loads BirdNET+ geomodel list labels lazily from the downloaded cache', () => {
  const geomodelPath = path.join(process.cwd(), 'js', 'models', 'geomodel.js');
  const geomodelContent = fs.readFileSync(geomodelPath, 'utf-8');
  assert.ok(
    /path\.join\(__dirname,\s*"BirdNET3",\s*"BirdNET\+_V3\.0_Global_12K_Labels\.csv"\)/.test(geomodelContent),
    'Geomodel should resolve BirdNET+ labels from the BirdNET3 model directory'
  );
  assert.ok(
    !/const BIRDNETPLUS_LABELS\s*=\s*getLabels/.test(geomodelContent),
    'Geomodel should not load BirdNET+ labels during worker startup'
  );
});

test('resolves BirdNET+ updates from the independent latest model release', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8');
  const cachePath = path.join(process.cwd(), 'js', 'models', 'model_cache.js');
  const cacheContent = fs.readFileSync(cachePath, 'utf-8');
  assert.ok(
    modelContent.includes('const MODEL_REPOSITORY = "Mattk70/Chirpity-models";') &&
      modelContent.includes('https://api.github.com/repos/${MODEL_REPOSITORY}/releases/latest'),
    'BirdNET+ should query the dedicated model repository latest release'
  );
  assert.ok(
    /path\.join\(modelRoot,\s*release\.tag\)/.test(cacheContent),
    'Each model release should have a distinct cache directory'
  );
  assert.ok(
    /latest\.json/.test(cacheContent) && /using cached release/.test(cacheContent),
    'Previously cached model files should remain usable when GitHub is unavailable'
  );
});

test('sizes BirdNET+ audio batches and ONNX tensors from chunkLength', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const bufferStart = modelContent.indexOf('function ensureBuffers(force)');
  const bufferEnd = modelContent.indexOf('\n\nasync function installModelArchive', bufferStart);
  const batchStart = modelContent.indexOf('const createAudioTensorBatch = (');
  const batchEnd = modelContent.indexOf('\n\n/**\n * Run inference for a batch', batchStart);
  assert.ok(bufferStart >= 0 && bufferEnd > bufferStart, 'BirdNET+ should define ensureBuffers');
  assert.ok(batchStart >= 0 && batchEnd > batchStart, 'BirdNET+ should define audio tensor batching');
  const audioBatching = vm.runInNewContext(
    `${modelContent.slice(bufferStart, bufferEnd)}\n${modelContent.slice(batchStart, batchEnd)}; ({ ensureBuffers, createAudioTensorBatch });`,
    {
      chunkLength: 5,
      batchSize: 2,
      inputTensor: null,
      inputData: null,
    }
  );
  audioBatching.ensureBuffers(true);
  assert.equal(audioBatching.createAudioTensorBatch([
    Float32Array.of(1, 2, 3),
    Float32Array.of(4, 5, 6, 7, 8),
  ]).length, 10);
  assert.deepEqual(
    Array.from(audioBatching.createAudioTensorBatch([
      Float32Array.of(1, 2, 3),
      Float32Array.of(4, 5, 6, 7, 8),
    ])),
    [1, 2, 3, 0, 0, 4, 5, 6, 7, 8]
  );
  assert.throws(
    () => audioBatching.createAudioTensorBatch([new Float32Array(6)]),
    /Audio input exceeds the 5-sample model window/
  );

  const predictStart = modelContent.indexOf('async function predictBatch(');
  const predictEnd = modelContent.indexOf('\n}\n/**\n * Select the five highest values', predictStart);
  assert.ok(predictStart >= 0 && predictEnd > predictStart, 'BirdNET+ should define predictBatch');
  let onnxInput;
  const predictBatch = vm.runInNewContext(
    `${modelContent.slice(predictStart, predictEnd + 2)}; predictBatch;`,
    {
      chunkLength: 5,
      batchSize: 2,
      l2Normalize() {},
      numClasses: 5,
      ort: {
        Tensor: class {
          constructor(type, data, dimensions) {
            this.type = type;
            this.data = data;
            this.dims = dimensions;
          }
        },
      },
      runner: null,
      sampleRate: 1,
      session: {
        async run({ input }) {
          onnxInput = input;
          return {
            embeddings: { data: new Float32Array(4) },
            predictions: { data: new Float32Array(10) },
          };
        },
      },
      topKProbs: () => ({ idx: [0], probs: [1] }),
      Float16Array: Float32Array,
    }
  );
  await predictBatch(new Float32Array(10), [0, 5], false, false);
  assert.deepEqual(onnxInput.dims, [2, 5]);
  assert.equal(onnxInput.data.length, 10);
});

test('resizes BirdNET+ audio buffers when the ONNX window changes', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const start = modelContent.indexOf('onmessage = async (e) => {');
  const end = modelContent.indexOf('\n};\n\n\n/**\n * Pack model-sized audio chunks', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should define its message handler');
  const bufferSizes = [];
  const context = {
    chunkLength: 96_000,
    sampleRate: 32_000,
    runner: null,
    ensureBuffers: force => bufferSizes.push(force),
    modelPath: undefined,
  };
  const onmessage = vm.runInNewContext(
    `${modelContent.slice(start, end + 3)}; onmessage;`,
    context
  );
  await onmessage({ data: { message: 'change-window-size', windowSize: 5 } });
  assert.equal(context.chunkLength, 160_000);
  assert.deepEqual(bufferSizes, [true]);
});

test('retains the fixed three-second Core ML window', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8');
  assert.match(modelContent, /chunkLength = \(usesCoreML \? 3 : data\.windowSize\) \* sampleRate/);
  assert.match(modelContent, /runner \? 3 : data\.windowSize/);
});

test('allows root license text files but rejects unexpected archive paths', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const start = modelContent.indexOf('function isAllowedModelArchiveEntry(');
  const end = modelContent.indexOf('\n\n/**\n * Get the verified BirdNET+ model directory', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should define its archive entry allowlist');
  const context = {
    path,
    IS_APPLE_SILICON: false,
    LABELS_FILENAME: 'BirdNET+_V3.0_Global_12K_Labels.csv',
    ONNX_FILENAME: 'model_fp16_gpu.onnx',
  };
  const isAllowed = vm.runInNewContext(
    `${modelContent.slice(start, end)}; isAllowedModelArchiveEntry;`,
    context
  );
  assert.equal(isAllowed('MODEL_LICENSE.txt'), true);
  assert.equal(isAllowed('ACCEPTIBLE_USE.TXT'), true);
  assert.equal(isAllowed('model_fp16_gpu.onnx'), true);
  assert.equal(isAllowed('nested/LICENSE.txt'), false);
  assert.equal(isAllowed('../LICENSE.txt'), false);
  assert.equal(isAllowed('..\\LICENSE.txt'), false);
  assert.equal(isAllowed('LICENSE.txt/'), false);
  assert.equal(isAllowed('unexpected.bin'), false);
  assert.equal(isAllowed('coreml-runner', true), false);
  assert.equal(isAllowed('model_fp16.mlmodelc', true), true);
  assert.equal(isAllowed('model_fp16.mlmodelc/Info.plist', true), true);
});

test('extracts and validates BirdNET+ archives with the Node tar library', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const installStart = modelContent.indexOf('async function installModelArchive(');
  const allowStart = modelContent.indexOf('function isAllowedModelArchiveEntry(');
  const allowEnd = modelContent.indexOf('\n\n/**\n * Get the verified BirdNET+ model directory', allowStart);
  assert.ok(
    installStart >= 0 && allowStart > installStart && allowEnd > allowStart,
    'BirdNET+ should define archive extraction and validation'
  );
  const source = [
    modelContent.slice(installStart, allowStart),
    modelContent.slice(allowStart, allowEnd),
    'installModelArchive;',
  ].join('\n');
  const installModelArchive = vm.runInNewContext(source, {
    fs,
    path,
    pipeline,
    tar,
    IS_APPLE_SILICON: false,
    LABELS_FILENAME: 'BirdNET+_V3.0_Global_12K_Labels.csv',
    ONNX_FILENAME: 'model_fp16_gpu.onnx',
  });
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'birdnet-tar-test-'));
  const sourceDirectory = path.join(tempDirectory, 'source');
  const extractedDirectory = path.join(tempDirectory, 'extracted');
  fs.mkdirSync(sourceDirectory);
  fs.mkdirSync(extractedDirectory);
  const archivePath = path.join(tempDirectory, 'model.tar.gz');
  const requiredFiles = [
    'model_fp16_gpu.onnx',
    'BirdNET+_V3.0_Global_12K_Labels.csv',
    'LICENSE.txt',
  ];

  try {
    for (const file of requiredFiles) {
      fs.writeFileSync(path.join(sourceDirectory, file), `${file} contents`);
    }
    await tar.create({ gzip: true, file: archivePath, cwd: sourceDirectory }, requiredFiles);
    await installModelArchive({}, archivePath, extractedDirectory);
    assert.equal(
      fs.readFileSync(path.join(extractedDirectory, 'model_fp16_gpu.onnx'), 'utf8'),
      'model_fp16_gpu.onnx contents'
    );
    assert.equal(
      fs.readFileSync(path.join(extractedDirectory, 'LICENSE.txt'), 'utf8'),
      'LICENSE.txt contents'
    );

    fs.rmSync(extractedDirectory, { recursive: true, force: true });
    fs.mkdirSync(extractedDirectory);
    const unsafeFile = 'unexpected.bin';
    fs.writeFileSync(path.join(sourceDirectory, unsafeFile), 'should not be extracted');
    await tar.create(
      { gzip: true, file: archivePath, cwd: sourceDirectory },
      [...requiredFiles, unsafeFile]
    );
    await assert.rejects(
      installModelArchive({}, archivePath, extractedDirectory),
      /archive contains unexpected files/
    );
    assert.equal(fs.existsSync(path.join(extractedDirectory, unsafeFile)), false);
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});

test('skips AppleDouble sidecars while extracting Core ML model archives', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const installStart = modelContent.indexOf('async function installModelArchive(');
  const allowStart = modelContent.indexOf('function isAllowedModelArchiveEntry(');
  const allowEnd = modelContent.indexOf('\n\n/**\n * Get the verified BirdNET+ model directory', allowStart);
  assert.ok(installStart >= 0 && allowStart > installStart && allowEnd > allowStart);
  const installModelArchive = vm.runInNewContext([
    modelContent.slice(installStart, allowStart),
    modelContent.slice(allowStart, allowEnd),
    'installModelArchive;',
  ].join('\n'), {
    fs,
    path,
    pipeline,
    tar,
    IS_APPLE_SILICON: true,
    LABELS_FILENAME: 'BirdNET+_V3.0_Global_12K_Labels.csv',
    ONNX_FILENAME: 'model_fp16_gpu.onnx',
  });
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'birdnet-coreml-tar-test-'));
  const sourceDirectory = path.join(tempDirectory, 'source');
  const modelDirectory = path.join(sourceDirectory, 'model_fp16.mlmodelc');
  const extractedDirectory = path.join(tempDirectory, 'extracted');
  fs.mkdirSync(modelDirectory, { recursive: true });
  fs.mkdirSync(extractedDirectory);
  const archivePath = path.join(tempDirectory, 'model.tar.gz');
  const labelsFile = 'BirdNET+_V3.0_Global_12K_Labels.csv';
  const licenseFiles = ['MODEL_LICENSE.txt', 'ACCEPTABLE_USE.txt'];

  try {
    fs.writeFileSync(path.join(sourceDirectory, labelsFile), 'labels');
    fs.writeFileSync(path.join(sourceDirectory, `._${labelsFile}`), 'AppleDouble metadata');
    fs.writeFileSync(path.join(sourceDirectory, '._model_fp16.mlmodelc'), 'AppleDouble metadata');
    fs.writeFileSync(path.join(modelDirectory, 'weights'), 'model weights');
    fs.writeFileSync(path.join(modelDirectory, '._weights'), 'AppleDouble metadata');
    for (const file of licenseFiles) {
      fs.writeFileSync(path.join(sourceDirectory, file), 'license');
      fs.writeFileSync(path.join(sourceDirectory, `._${file}`), 'AppleDouble metadata');
    }

    await tar.create({
      gzip: true,
      file: archivePath,
      cwd: sourceDirectory,
    }, [
      labelsFile,
      `._${labelsFile}`,
      '._model_fp16.mlmodelc',
      ...licenseFiles.flatMap(file => [file, `._${file}`]),
      'model_fp16.mlmodelc',
    ]);
    await installModelArchive({}, archivePath, extractedDirectory);

    assert.equal(fs.readFileSync(path.join(extractedDirectory, labelsFile), 'utf8'), 'labels');
    assert.equal(
      fs.readFileSync(path.join(extractedDirectory, 'model_fp16.mlmodelc', 'weights'), 'utf8'),
      'model weights'
    );
    assert.equal(fs.existsSync(path.join(extractedDirectory, `._${labelsFile}`)), false);
    assert.equal(fs.existsSync(path.join(extractedDirectory, '._model_fp16.mlmodelc')), false);
    assert.equal(
      fs.existsSync(path.join(extractedDirectory, 'model_fp16.mlmodelc', '._weights')),
      false
    );
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});

test('uses the Node tar package as a direct runtime dependency', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  assert.ok(packageJson.dependencies.tar, 'tar should be declared as a runtime dependency');
});

test('localizes insufficient model disk space in every supported toast locale', () => {
  const i18nPath = path.join(process.cwd(), 'js', 'utils', 'i18n.js');
  const i18nContent = fs.readFileSync(i18nPath, 'utf8');
  const end = i18nContent.indexOf('\nconst Files =');
  assert.ok(end > 0, 'i18n should define its toast translations');
  const Toasts = vm.runInNewContext(`${i18nContent.slice(0, end)}; Toasts;`);
  const locales = ['en', 'da', 'de', 'es', 'fr', 'ja', 'nl', 'pt', 'ru', 'sv', 'zh'];
  for (const locale of locales) {
    assert.ok(
      Toasts[locale]?.modelDownloadInsufficientSpace,
      `${locale} should define the insufficient model disk-space toast`
    );
  }
});

test('routes model disk-space errors to one localized toast', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf8');
  assert.match(
    modelContent,
    /error:\s*\{\s*message:\s*error\.message,\s*code:\s*error\.code/
  );
  assert.match(
    workerContent,
    /error\.code === "INSUFFICIENT_MODEL_DISK_SPACE"\s*\?\s*"modelDownloadInsufficientSpace"/
  );
  assert.match(workerContent, /e\.code !== "INSUFFICIENT_MODEL_DISK_SPACE"/);
});

test('authenticates GitHub release metadata requests when GH_TOKEN is available', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const start = modelContent.indexOf('function getReleaseApiHeaders()');
  const end = modelContent.indexOf('\n\n/**\n * Fetch the latest stable BirdNET+ release', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should build release API headers');
  const source = `${modelContent.slice(start, end)}; getReleaseApiHeaders;`;
  const getHeadersWithToken = vm.runInNewContext(source, {
    process: { env: { GH_TOKEN: 'ci-test-token' } },
  });
  assert.equal(getHeadersWithToken().Authorization, 'Bearer ci-test-token');

  const getHeadersWithoutToken = vm.runInNewContext(source, { process: { env: {} } });
  assert.equal(getHeadersWithoutToken().Authorization, undefined);

  assert.match(
    modelContent,
    /error\.statusCode !== 401 \|\| !headers\.Authorization/,
    'a rejected token should trigger an anonymous release metadata retry'
  );
  assert.match(modelContent, /delete anonymousHeaders\.Authorization/);
});

test('custom-list confidence overrides can admit detections below five percent', () => {
  const source = workerContent.replace(/\r\n/g, '\n');
  const updateStart = source.indexOf('function updateDetectionState({');
  const updateEnd = source.indexOf('\n\n// This because we need detection processing', updateStart);
  assert.ok(updateStart >= 0 && updateEnd > updateStart, 'Worker should define detection updates');
  const detectionContext = { STATE: { detectionState: {} } };
  const updateDetectionState = vm.runInNewContext(
    `${source.slice(updateStart, updateEnd)}; updateDetectionState;`,
    detectionContext
  );
  const allowedStart = source.indexOf('function allowedByList(result)');
  const allowedEnd = source.indexOf('\n\nconst sendResult', allowedStart);
  const frameStart = source.indexOf('function isCustomListFrameAllowed(');
  const frameEnd = source.indexOf('\n\nconst sendResult', frameStart);
  assert.ok(allowedStart >= 0 && allowedEnd > allowedStart, 'Worker should define custom-list filtering');
  assert.ok(frameStart >= 0 && frameEnd > frameStart, 'Worker should filter custom-list frames');
  const customListState = {
    detect: { confidence: 450 },
    customLabelsMap: {
      'House Sparrow': [{ confidence: 20 }],
    },
    modelLabels: [null, 'Passer domesticus,House Sparrow'],
    model: 'birdnet',
  };
  const isCustomListFrameAllowed = vm.runInNewContext(
    `${source.slice(allowedStart, allowedEnd)}\n${source.slice(frameStart, frameEnd)}; isCustomListFrameAllowed;`,
    {
      STATE: customListState,
      getSplitChar: () => /[,._]/,
    }
  );
  const customDetection = {
    file: 'custom-list',
    keysArray: [0],
    speciesIDBatch: [[1]],
    confidenceBatch: [[0.03]],
    threshold: 450,
    predictionLength: 3,
    dropSingles: false,
    isCustomList: true,
    selection: false,
    merge: false,
    isDetectionAllowed: (species, start, score) =>
      isCustomListFrameAllowed(species, start, score, 0, 1),
  };
  const detections = updateDetectionState(customDetection);
  assert.equal(detections.length, 1);
  assert.equal(detections[0].confidence, 30);
  assert.equal(updateDetectionState({ ...customDetection, isCustomList: false }).length, 0);
  assert.equal(
    updateDetectionState({ ...customDetection, selection: true, threshold: 50 }).length,
    0
  );
  updateDetectionState({ ...customDetection, file: 'merged-custom-list', merge: true });
  updateDetectionState({
    ...customDetection,
    file: 'merged-custom-list',
    keysArray: [1],
    merge: true,
  });
  assert.equal(detectionContext.STATE.detectionState['merged-custom-list'].get(1).end, 4);
  const completedMerge = updateDetectionState({
    ...customDetection,
    file: 'merged-custom-list',
    keysArray: [5],
    speciesIDBatch: [[]],
    confidenceBatch: [[]],
    merge: true,
  });
  assert.equal(completedMerge.length, 1);
  assert.equal(completedMerge[0].confidence, 30);

  const globalOnlyState = {
    detect: { confidence: 450 },
    customLabelsMap: { 'House Sparrow': [{}] },
    modelLabels: [null, 'Passer domesticus,House Sparrow'],
    model: 'birdnet',
    detectionState: {},
  };
  const globalOnlyAllowed = vm.runInNewContext(
    `${source.slice(allowedStart, allowedEnd)}\n${source.slice(frameStart, frameEnd)}; isCustomListFrameAllowed;`,
    {
      STATE: globalOnlyState,
      getSplitChar: () => /[,._]/,
    }
  );
  const globalOnlyFilter = (species, start, score) =>
    globalOnlyAllowed(species, start, score, 0, 1);
  const globalOnly = { ...customDetection, isDetectionAllowed: globalOnlyFilter };
  detectionContext.STATE = globalOnlyState;
  updateDetectionState({
    ...globalOnly,
    file: 'global-only',
    merge: true,
  });
  assert.equal(globalOnlyState.detectionState['global-only'].size, 0);

  updateDetectionState({
    ...globalOnly,
    file: 'global-only-extension',
    confidenceBatch: [[0.6]],
    merge: true,
  });
  updateDetectionState({
    ...globalOnly,
    file: 'global-only-extension',
    keysArray: [1],
    merge: true,
  });
  assert.equal(
    globalOnlyState.detectionState['global-only-extension'].get(1).end,
    3
  );
});

test('resolves the Core ML runner beside the packaged BirdNET+ module', () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const posixPath = path.posix;
  const start = modelContent.indexOf('function getBundledCoreMLRunnerPath()');
  const end = modelContent.indexOf('\n\nfunction assertBundledCoreMLRunner()', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should resolve its bundled Core ML runner');
  const getRunnerPath = vm.runInNewContext(
    `${modelContent.slice(start, end)}; getBundledCoreMLRunnerPath;`,
    {
      __dirname: '/Applications/Chirpity.app/Contents/Resources/app.asar/js/models',
      path: posixPath,
    }
  );
  assert.equal(
    getRunnerPath(),
    posixPath.join(
      '/',
      'Applications',
      'Chirpity.app',
      'Contents',
      'Resources',
      'app.asar.unpacked',
      'js',
      'models',
      'coreml-runner'
    )
  );
  const developmentRunnerPath = vm.runInNewContext(
    `${modelContent.slice(start, end)}; getBundledCoreMLRunnerPath;`,
    { __dirname: '/workspace/js/models', path: posixPath }
  );
  assert.equal(developmentRunnerPath(), posixPath.join('/', 'workspace', 'js', 'models', 'coreml-runner'));
});

test('rejects Core ML predictions on stdin errors without changing write callback errors', async () => {
  const { EventEmitter } = require('node:events');
  const runnerPath = path.join(process.cwd(), 'js', 'models', 'coreml-runner.cjs');
  const runnerSource = fs.readFileSync(runnerPath, 'utf8');
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = (_chunk, callback) => callback();
  child.stdin.end = () => {};
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const runnerModule = { exports: {} };

  vm.runInNewContext(runnerSource, {
    Buffer,
    Float32Array,
    module: runnerModule,
    process: { env: {} },
    require: name => {
      assert.equal(name, 'node:child_process');
      return { spawn: () => child };
    },
  });
  const { CoreMLRunner } = runnerModule.exports;
  const runner = new CoreMLRunner('/coreml-runner', '/model');
  const stdinError = new Error('stdin failed');
  const pendingRead = runner.readExactly(12);
  const rejectedRead = assert.rejects(pendingRead, error => error === stdinError);
  child.stdin.emit('error', stdinError);
  await rejectedRead;

  const writeError = new Error('write callback failed');
  child.stdin.write = (_chunk, callback) => callback(writeError);
  const writeRunner = new CoreMLRunner('/coreml-runner', '/model');
  await assert.rejects(
    writeRunner.predict(new Float32Array(1), 1, 1),
    error => error === writeError
  );
});

test('waits for Core ML warm-up and rejects failed helper startup', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const start = modelContent.indexOf('async function loadModel(');
  const end = modelContent.indexOf('\n}\n\n/**\n * Handle model lifecycle', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should define loadModel');

  let resolveWarmup;
  const warmup = new Promise(resolve => {
    resolveWarmup = resolve;
  });
  let notifyWarmupStarted;
  const warmupStarted = new Promise(resolve => {
    notifyWarmupStarted = resolve;
  });
  let runnerInstance;
  let warmupArgs;
  const context = {
    CoreMLRunner: class {
      constructor() {
        runnerInstance = this;
      }

      predict(...args) {
        warmupArgs = args;
        notifyWarmupStarted();
        return warmup;
      }

      close() {
        this.closed = true;
      }
    },
    IS_APPLE_SILICON: true,
    chunkLength: 3,
    batchSize: 2,
    cancelled: false,
    ensureModelFiles: async () => '/cached-model',
    getBundledCoreMLRunnerPath: () => '/coreml-runner',
    inputData: new Float32Array(6),
    modelLoadAbortController: null,
    onModelAssetsReady() {},
    path,
    runner: null,
    session: null,
  };
  const loadModel = vm.runInNewContext(
    `${modelContent.slice(start, end + 2)}; loadModel;`,
    context
  );
  let loadResolved = false;
  const loading = loadModel('birdnet+', 'webgpu', 2, '/cache', () => {}, () => {}, null)
    .then(() => { loadResolved = true; });
  await warmupStarted;
  assert.equal(loadResolved, false, 'loadModel should wait for helper warm-up');
  assert.ok(runnerInstance, 'Core ML helper should be created before warm-up');
  assert.equal(warmupArgs[0].length, 6);
  assert.equal(warmupArgs[2], 3);
  resolveWarmup();
  await loading;
  assert.equal(loadResolved, true);

  const startupError = new Error('helper startup failed');
  const failedContext = {
    ...context,
    CoreMLRunner: class {
      constructor() {
        runnerInstance = this;
      }

      predict() {
        return Promise.reject(startupError);
      }

      close() {
        this.closed = true;
      }
    },
    runner: null,
  };
  const failedLoadModel = vm.runInNewContext(
    `${modelContent.slice(start, end + 2)}; loadModel;`,
    failedContext
  );
  await assert.rejects(
    failedLoadModel('birdnet+', 'webgpu', 2, '/cache', () => {}, () => {}, null),
    startupError
  );
  assert.equal(failedContext.runner, null, 'failed helper should not remain available');
  assert.equal(runnerInstance.closed, true, 'failed helper should be closed');
});

test('returns prediction failures with the original request id', async () => {
  const modelPath = path.join(process.cwd(), 'js', 'models', 'birdnet_plus.js');
  const modelContent = fs.readFileSync(modelPath, 'utf-8').replace(/\r\n/g, '\n');
  const start = modelContent.indexOf('onmessage = async (e) => {');
  const end = modelContent.indexOf('\n};\n\n\n/**\n * Pack model-sized audio chunks', start);
  assert.ok(start >= 0 && end > start, 'BirdNET+ should define its message handler');

  const responses = [];
  const onmessage = vm.runInNewContext(
    `${modelContent.slice(start, end + 3)}; onmessage;`,
    {
      cancelled: false,
      currentGeneration: 1,
      console: { error() {} },
      modelPath: undefined,
      postMessage: response => responses.push(response),
      predictChunk: async () => {
        throw new Error('inference failed');
      },
    }
  );
  await onmessage({
    data: {
      message: 'predict',
      id: 27,
      worker: 2,
      chunks: [],
      start: [],
      file: 'recording.wav',
      fileStart: 0,
      resetResults: false,
      queryMode: false,
      batchIndex: 4,
    },
  });

  assert.deepEqual(responses, [{
    message: 'prediction',
    id: 27,
    error: 'inference failed',
    worker: 2,
  }]);
});

test('packages the Core ML runner only for darwin/arm64', async () => {
  const { Arch } = require('builder-util');
  const afterPack = require(path.join(process.cwd(), 'build', 'afterPack.js'));
  const packageBuild = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).build;
  assert.ok(packageBuild.asarUnpack.includes('js/models/coreml-runner'));
  assert.equal(packageBuild.afterPack, './build/afterPack.js');
  assert.equal(afterPack.shouldIncludeCoreMLRunner('darwin', Arch.arm64), true);
  assert.equal(afterPack.shouldIncludeCoreMLRunner('darwin', Arch.x64), false);
  assert.equal(afterPack.shouldIncludeCoreMLRunner('linux', Arch.arm64), false);
  assert.equal(afterPack.shouldIncludeCoreMLRunner('win32', Arch.x64), false);

  const temporaryDirectory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chirpity-after-pack-'));
  const intelMacRunner = path.join(
    temporaryDirectory,
    'mac-x64',
    'Chirpity.app',
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'js',
    'models',
    'coreml-runner'
  );
  const windowsRunner = path.join(
    temporaryDirectory,
    'win32',
    'resources',
    'app.asar.unpacked',
    'js',
    'models',
    'coreml-runner'
  );
  const nonAppleSiliconRunner = path.join(
    temporaryDirectory,
    'linux',
    'resources',
    'app.asar.unpacked',
    'js',
    'models',
    'coreml-runner'
  );
  const appleSiliconRunner = path.join(
    temporaryDirectory,
    'mac-arm64',
    'Chirpity.app',
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'js',
    'models',
    'coreml-runner'
  );
  try {
    fs.mkdirSync(path.dirname(intelMacRunner), { recursive: true });
    fs.writeFileSync(intelMacRunner, 'runner', { mode: 0o755 });
    await afterPack({
      appOutDir: path.join(temporaryDirectory, 'mac-x64'),
      electronPlatformName: 'darwin',
      arch: Arch.x64,
      packager: { appInfo: { productFilename: 'Chirpity' } },
    });
    assert.equal(fs.existsSync(intelMacRunner), false);

    fs.mkdirSync(path.dirname(nonAppleSiliconRunner), { recursive: true });
    fs.writeFileSync(nonAppleSiliconRunner, 'runner', { mode: 0o755 });
    await afterPack({
      appOutDir: path.join(temporaryDirectory, 'linux'),
      electronPlatformName: 'linux',
      arch: Arch.x64,
      packager: { appInfo: { productFilename: 'Chirpity' } },
    });
    assert.equal(fs.existsSync(nonAppleSiliconRunner), false);

    fs.mkdirSync(path.dirname(windowsRunner), { recursive: true });
    fs.writeFileSync(windowsRunner, 'runner', { mode: 0o755 });
    await afterPack({
      appOutDir: path.join(temporaryDirectory, 'win32'),
      electronPlatformName: 'win32',
      arch: Arch.x64,
      packager: { appInfo: { productFilename: 'Chirpity' } },
    });
    assert.equal(fs.existsSync(windowsRunner), false);

    fs.mkdirSync(path.dirname(appleSiliconRunner), { recursive: true });
    fs.writeFileSync(appleSiliconRunner, 'runner', { mode: 0o755 });
    await afterPack({
      appOutDir: path.join(temporaryDirectory, 'mac-arm64'),
      electronPlatformName: 'darwin',
      arch: Arch.arm64,
      packager: { appInfo: { productFilename: 'Chirpity' } },
    });
    assert.equal(fs.existsSync(appleSiliconRunner), true);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('cancelling startup restores the bundled model instead of retrying BirdNET+', () => {
  const start = workerContent.indexOf('function getModelRestoreOptions(requestedOptions)');
  const end = workerContent.indexOf('\nipcRenderer.on("new-client"', start);
  assert.ok(start >= 0 && end > start, 'Worker should define model-load recovery options');
  const source = workerContent.slice(start, end);
  const context = {
    STATE: {
      model: 'birdnet+',
      detect: { backend: 'webgpu' },
      modelPath: undefined,
    },
    predictWorkers: [],
    BATCH_SIZE: 16,
    NUM_WORKERS: 1,
    WINDOW_SIZE: 3,
  };
  const getRestoreOptions = vm.runInNewContext(
    `${source}; getModelRestoreOptions;`,
    context
  );
  assert.equal(getRestoreOptions({ model: 'birdnet+' }).model, 'birdnet');
});

test('model-load failures restore the prior model without rejecting the initialization gate', async () => {
  const helperSource = workerContent.match(
    /async function recoverModelLoad\(error, restoreOptions, requestedModel\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(helperSource, 'worker should define model-load recovery');
  assert.match(
    workerContent,
    /INITIALISED = onLaunch\(args\)\.catch\(error =>\s*recoverModelLoad\(error, restoreOptions, args\.model\)/
  );
  const alerts = [];
  const events = [];
  const launches = [];
  const recoverModelLoad = vm.runInNewContext(
    `${helperSource}; recoverModelLoad;`,
    {
      UI: { postMessage: event => events.push(event) },
      console: { error() {}, warn() {} },
      generateAlert: alert => alerts.push(alert),
      onLaunch: async options => launches.push(options.model),
      terminateWorkers: async () => {},
    }
  );

  await assert.doesNotReject(
    recoverModelLoad(new Error('requested model failed'), { model: 'birdnet' }, 'custom')
  );
  assert.deepEqual(launches, ['birdnet']);
  assert.equal(events.at(-1).event, 'model-load-failed');
  assert.equal(events.at(-1).restoredModel, 'birdnet');
  assert.equal(alerts.length, 1);

  await assert.doesNotReject(
    recoverModelLoad(Object.assign(new Error('cancelled'), { name: 'AbortError' }), { model: 'birdnet' }, 'birdnet+')
  );
  assert.equal(events.at(-1).event, 'model-download-cancelled');

  const failedRestore = vm.runInNewContext(
    `${helperSource}; recoverModelLoad;`,
    {
      UI: { postMessage: event => events.push(event) },
      console: { error() {}, warn() {} },
      generateAlert: alert => alerts.push(alert),
      onLaunch: async () => { throw new Error('restore failed'); },
      terminateWorkers: async () => {},
    }
  );
  await assert.doesNotReject(
    failedRestore(new Error('requested model failed'), { model: 'birdnet' }, 'custom')
  );
  assert.equal(events.at(-1).event, 'model-load-failed');
  assert.ok(alerts.some(alert => alert.message.includes('restore failed')));
});

async function printSummary() {
  await Promise.allSettled(pendingTests);

  console.log(`\n${colors.cyan}${'='.repeat(60)}${colors.reset}`);
  console.log(`${colors.cyan}Test Results Summary${colors.reset}`);
  console.log(`${colors.cyan}${'='.repeat(60)}${colors.reset}`);
  console.log(`${colors.green}Passed: ${passed}${colors.reset}`);
  console.log(`${colors.red}Failed: ${failed}${colors.reset}`);
  console.log(`Total: ${passed + failed}`);

  if (failed > 0) {
    console.log(`\n${colors.red}Failed Tests:${colors.reset}`);
    failures.forEach(({ description, error }) => {
      console.log(`  - ${description}`);
      console.log(`    ${error}`);
    });
    process.exit(1);
  } else {
    console.log(`\n${colors.green}All tests passed!${colors.reset}\n`);
  }
}

Promise.allSettled(pendingTests).then(() => printSummary()).catch((error) => {
  console.error(`Runner failed: ${error.message}`);
  process.exit(1);
});