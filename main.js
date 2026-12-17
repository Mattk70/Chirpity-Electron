
const fs = require("node:fs");
const path = require("node:path");
const isMac = process.platform === "darwin"; // macOS check
const arch = process.arch;
const {
  app,
  session,
  Menu,
  dialog,
  ipcMain,
  MessageChannelMain,
  BrowserWindow,
  screen,
  powerSaveBlocker,
} = require("electron");
const log = require("electron-log");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("force-high-performance-gpu");
app.commandLine.appendSwitch("xdg-portal-required-version", "4");
app.commandLine.appendSwitch("enable-unsafe-webgpu");

const isX11 = process.platform === 'linux' && !!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
if (isX11) {
  log.info("X11 detected, enabling WebGPU flags for Vulkan support");
  // WebGPU flags needed for X11, see https://github.com/gpuweb/gpuweb/wiki/Implementation-Status
  app.commandLine.appendSwitch("enable-features", "Vulkan,VulkanFromANGLE");
  app.commandLine.appendSwitch("ozone-platform", "x11");
  app.commandLine.appendSwitch("use-angle", "vulkan");
}
process.env["TF_ENABLE_ONEDNN_OPTS"] = "1";

// Set the AppUserModelID (to prevent the two pinned icons bug)
app.setAppUserModelId('com.electron.chirpity');
const version = app.getVersion();
function copyFilesOnly(srcDir, destDir) {
  for (const item of fs.readdirSync(srcDir)) {
    if (['config.json', 
      'archive.sqlite', 
      'archive.sqlite.shm', 
      'archive.sqlite.wal', 
      'XCcache.json', 
      'settings.json'].includes(item)){
      const srcPath = path.join(srcDir, item);
      const destPath = path.join(destDir, item);
      // Copy files
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// Update the userData path for portable app before resolving it below.
if (process.env.PORTABLE_EXECUTABLE_DIR) {
  app.setPath(
    "userData",
    path.join(process.env.PORTABLE_EXECUTABLE_DIR, "chirpity-data")
  );
  ipcMain.handle("getVersion", () => version + " (Portable)");
} else {
  ipcMain.handle("getVersion", () => version);
}

// // When dmg is installed over a pkg installation, the app crashes, so...
const userData = app.getPath("userData");
const CONFIG_FILE = path.join(userData, 'config.json');
    
function checkForMigration() {
  if (isMac && ! fs.existsSync(path.join(userData, 'pkg2dmg')) && fs.existsSync(CONFIG_FILE)){
    console.log(`existing config found`)
    try {
      const data = fs.readFileSync(CONFIG_FILE);
      const semver = require('semver');
      const {VERSION} = JSON.parse(data);
      if (semver.gt(VERSION, '5.6.1')) {
        console.log(`No migrating needed for version ${VERSION}`)
        fs.writeFileSync(path.join(userData, 'pkg2dmg'), "");
        return; // no migration needed
      }
      console.log(`migrating settings from version ${VERSION}`)

      const movedSettings = userData+' old'
      fs.renameSync(userData, movedSettings);
      fs.mkdirSync(userData)
      copyFilesOnly(movedSettings, userData)
      fs.writeFileSync(path.join(userData, 'pkg2dmg'), "");
      console.log('Migration done')
    } catch (err) {
      console.error(err);
    }
  }
}
checkForMigration();

const { autoUpdater } = require("electron-updater");

const crypto = require("node:crypto");

const settings = require("electron-settings");
const keytar = require('keytar');
const SERVICE = 'Chirpity';
const ACCOUNT = 'uuid';
let DEBUG = false;

/**
 * Use keytar as the canonical install identity source.
 * Existing config data is migrated into keytar only if keytar has no usable UUID.
 * A new UUID is generated only when neither source contains a valid UUID.
 *
 * @param {string|Date|number} [date] - Optional install timestamp fallback.
 * @param {{appId?: string, installedAt?: string}} [existingInfo] - Existing config.json identity.
 * @returns {Promise<{appId: string, installedAt: string}>}
 */
async function getInstallInfo(date, existingInfo = {}) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const validUUID = value => typeof value === "string" && uuidPattern.test(value);
  const validDate = value => {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  };
  const configAppId = validUUID(existingInfo.appId) ? existingInfo.appId : null;
  const configInstalledAt = validDate(existingInfo.installedAt);

  async function persistInstallInfo(installInfo) {
    await keytar.setPassword(SERVICE, ACCOUNT, JSON.stringify(installInfo));
  }

  // Keytar is canonical.
  try {
    const raw = await keytar.getPassword(SERVICE, ACCOUNT);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (validUUID(parsed.appId)) {
          const keytarInstalledAt = validDate(parsed.installedAt);
          if (keytarInstalledAt) return parsed;

          const installInfo = {
            appId: parsed.appId,
            installedAt: configInstalledAt || validDate(date) || new Date().toISOString(),
          };
          try {
            await persistInstallInfo(installInfo);
          } catch (error) {
            console.warn("getInstallInfo: keychain write failed while completing installInfo:", error.message);
          }
          return installInfo;
        }
        console.warn("getInstallInfo: keychain entry missing a valid UUID, will attempt migration or recreate");
      } catch (error) {
        console.warn("getInstallInfo: failed to parse current keychain entry, will attempt migration or recreate", error.message);
      }
    }
  } catch (error) {
    console.warn("getInstallInfo: keychain read failed for current key, will attempt migration or recreate:", error.message);
  }

  // Migrate the legacy keytar record next.
  try {
    const legacyRaw = await keytar.getPassword(SERVICE, 'install-info');
    if (legacyRaw) {
      let migratedDateStr = null;
      let legacyAppId = null;

      try {
        const legacyParsed = JSON.parse(legacyRaw);
        migratedDateStr = validDate(legacyParsed.installedAt);
        if (validUUID(legacyParsed.appId)) legacyAppId = legacyParsed.appId;
      } catch {
        migratedDateStr = validDate(legacyRaw);
      }

      if (migratedDateStr) {
        const installInfo = {
          appId: legacyAppId || configAppId || crypto.randomUUID(),
          installedAt: migratedDateStr,
        };
        try {
          await persistInstallInfo(installInfo);
          await keytar.deletePassword(SERVICE, 'install-info').catch(delErr => {
            console.warn('getInstallInfo: failed to delete legacy install-info key:', delErr.message);
          });
          console.info('getInstallInfo: migrated legacy install-info to', ACCOUNT);
        } catch (error) {
          console.warn('getInstallInfo: failed to write migrated installInfo to keychain:', error.message);
        }
        return installInfo;
      }
      console.warn('getInstallInfo: legacy install-info found but no usable date; will recreate.');
    }
  } catch (error) {
    console.warn('getInstallInfo: error reading legacy install-info key:', error.message);
  }

  // Only this point creates a UUID: keytar and config both lack a valid UUID.
  const installInfo = {
    appId: configAppId || crypto.randomUUID(),
    installedAt: configInstalledAt || validDate(date) || new Date().toISOString(),
  };
  console.log('attempt to set new service password, using ', installInfo);

  try {
    await persistInstallInfo(installInfo);
  } catch (error) {
    console.warn("getInstallInfo: keychain write failed (using in-memory installInfo only):", error.message);
  }
  return installInfo;
}


//require('update-electron-app')();
let files = [];
let unsavedRecords = false;

// List of supported file for opening:
const SUPPORTED_FILES = [
  ".wav",
  ".flac",
  ".opus",
  ".m4a",
  ".mp3",
  ".mpga",
  ".ogg",
  ".aac",
  ".mpeg",
  ".mp4",
  ".mov",
];


//-------------------------------------------------------------------
// Logging

// This logging setup is not required for auto-updates to work,
// but it sure makes debugging easier :)
//-------------------------------------------------------------------

console.log = log.log;
console.warn = log.warn;
console.error = log.error;
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = "info";
const channel = `latest-${arch}`;
log.info('channel:', channel)
autoUpdater.channel = channel;
log.info('App starting...');


// Set membership URL here
process.env.MEMBERSHIP_API_ENDPOINT = 'https://subscriber.mattkirkland.co.uk/check-uuid_v2';

// Define the menu template
const template = [
  ...(isMac
    ? [
        {
          label: "Chirpity",
          submenu: [
            { role: "about" },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        },
      ]
    : []),
  {
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  },
];

const menu = Menu.buildFromTemplate(template);

Menu.setApplicationMenu(menu);
// Updates
// Function to fetch release notes from GitHub API
async function fetchReleaseNotes(version) {
  try {
    const response = await fetch(
      "https://api.github.com/repos/Mattk70/Chirpity-Electron/releases/latest"
    );

    if (response.ok) {
      const data = await response.json();
      if (data && data.body) {
        return data.body;
      }
    } else {
      console.error("Error fetching release notes:", response.statusText);
    }
  } catch (error) {
    console.error("Error fetching release notes:", error);
  }
  return "Release notes not available.";
}


autoUpdater.on("checking-for-update", function () {
  logUpdateStatus("Checking for update...");
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    logUpdateStatus("This is a portable exe");
  }
});

autoUpdater.on("update-available", async function (info) {
  if (!process.env.PORTABLE_EXECUTABLE_DIR) {
    autoUpdater.downloadUpdate();
  } else {
    // Fetch release notes from GitHub API
    const releaseNotes = await fetchReleaseNotes(info.version);
    dialog.showMessageBox({
      type: "info",
      title: "Update Available",
      message: `A new version (${info.version}) is available.\n\nRelease Notes:\n${releaseNotes}`,
      buttons: ["OK"],
      defaultId: 1,
      noLink: true,
    });
  }
});

autoUpdater.on("update-not-available", function (_info) {
  logUpdateStatus("Update not available.");
});

autoUpdater.on("error", function (err) {
  logUpdateStatus("Error in auto-updater:" + err);
});

autoUpdater.on("download-progress", function (progressObj) {
  try{
    mainWindow.webContents.send("download-progress", progressObj);
  } catch {
    logUpdateStatus('mainwindow progress update failed')
  }
});

autoUpdater.on("update-downloaded", async function (info) {
  // Fetch release notes from GitHub API
  const releaseNotes = await fetchReleaseNotes(info.version);
  log.info(JSON.stringify(info));
  // Display dialog to the user with release notes
    dialog
      .showMessageBox({
        type: "info",
        title: "Update Available",
        message: `A new version (${info.version}) is available.\n\nRelease Notes:\n${releaseNotes}\n\nDo you want to install it now?`,
        buttons: ["Quit and Install", "Install after Exit"],
        defaultId: 1,
        noLink: true,
      })
      .then((result) => {
        if (result.response === 0) {
          // User clicked 'Yes', start the installation
          autoUpdater.quitAndInstall(true, true);
        }
      })
});

function logUpdateStatus(message) {
  console.log(message);
}

process.stdin.resume(); //so the program will not close instantly

function getFileFromArgs(args) {
    return args.find(arg => SUPPORTED_FILES.some(ext => arg.toLowerCase().endsWith(ext)));
}
async function exitHandler(options, exitCode) {
  if (options.cleanup) {
    // clean up settings.json litter
    const conf = userData;
    fs.readdir(conf, (err, files) => {
      if (err) {
        console.error("Error reading folder:", err);
        return;
      }
      files.forEach((file) => {
        if (file.startsWith("settings.json.")) {
          fs.unlink(path.join(conf, file), (err) => {
            if (err) {
              console.error("Error deleting file:", err);
            } else {
              DEBUG && console.log("Deleted file:", file);
            }
          });
        }
      });
    });

    // Disable debug mode here?
  } else {
    DEBUG && console.log("no clean");
  }
  if (exitCode || exitCode === 0) {
    DEBUG && console.log(`App closed with code: ${exitCode}`);
  }
}

//do something when app is closing
process.on("exit", exitHandler.bind(undefined, { cleanup: true }));
process.on("SIGINT", () => {
  exitHandler({ cleanup: true });
  app.quit(); // Triggers before-quit handler
});
process.on("SIGUSR1", () => app.quit());
process.on("SIGUSR2", () => app.quit());
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  app.quit();
});

ipcMain.handle('getPath', () => userData);
ipcMain.handle('getAppPath', () => app.getAppPath());
ipcMain.handle('trialPeriod', () => 14*24*3600*1000); // 14 days
ipcMain.handle('getLocale', () => app.getLocale());
ipcMain.handle('getTemp', () => app.getPath('temp'));
ipcMain.handle('isMac', () => isMac);
ipcMain.handle('getAudio', () => path.join(__dirname.replace('app.asar', ''), 'Help', 'example.mp3'));
ipcMain.handle('exitApplication', () => app.quit()); 
ipcMain.handle('getInstallInfo', (_e, date, existingInfo) => getInstallInfo(date, existingInfo));

let mainWindow;
let workerWindow;

function getVisibleWindowBounds(bounds) {
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height)
  ) {
    return bounds;
  }

  const windowCenter = {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
  const isOnConnectedDisplay = screen.getAllDisplays().some(({ bounds: displayBounds }) =>
    windowCenter.x >= displayBounds.x &&
    windowCenter.x < displayBounds.x + displayBounds.width &&
    windowCenter.y >= displayBounds.y &&
    windowCenter.y < displayBounds.y + displayBounds.height
  );
  if (isOnConnectedDisplay) {
    return bounds;
  }

  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  return {
    ...bounds,
    width,
    height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
  };
}

function moveWindowToConnectedDisplay(win) {
  log.info("moveWindowToConnectedDisplay called");
  if (!win || win.isDestroyed()) {
    return;
  }

  const bounds = win.getBounds();
  const visibleBounds = getVisibleWindowBounds(bounds);
  if (
    visibleBounds.x === bounds.x &&
    visibleBounds.y === bounds.y &&
    visibleBounds.width === bounds.width &&
    visibleBounds.height === bounds.height
  ) {
    return;
  }

  if (win.isFullScreen()) {
    win.once("leave-full-screen", () => {
      if (!win.isDestroyed()) {
        win.setBounds(visibleBounds);
        win.setFullScreen(true);
      }
    });
    win.setFullScreen(false);
  } else if (win.isMaximized()) {
    win.once("unmaximize", () => {
      if (!win.isDestroyed()) {
        win.setBounds(visibleBounds);
        win.maximize();
      }
    });
    win.unmaximize();
  } else {
    win.setBounds(visibleBounds);
  }
}

async function windowStateKeeper(windowName) {
  let window, windowState;
  async function setBounds() {
    // Restore from settings
    if (await settings.has(`windowState.${windowName}`)) {
      windowState = await settings.get(`windowState.${windowName}`);
    } else {
      // Default
      windowState = {
        x: undefined,
        y: undefined,
        width: 1280,
        height: 768,
      };
    }
    windowState = getVisibleWindowBounds(windowState);
  }
  async function saveState() {
    if (!windowState.isMaximized) {
      windowState = window.getBounds();
    }
    windowState.isMaximized = window.isMaximized();
    windowState.isFullScreen = window.isFullScreen();
    try {
      await settings.set(`windowState.${windowName}`, windowState);
    } catch {} // do nothing
  }
  function track(win) {
    window = win;
    [
      "resize",
      "move",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
    ].forEach((event) => {
      win.on(event, saveState);
    });
  }
  await setBounds();
  return { ...windowState, track };
}


async function createWindow() {
  // Create the browser window.
  // Get window state
  const mainWindowStateKeeper = await windowStateKeeper("main");

  mainWindow = new BrowserWindow({
    show: false,
    title: "Chirpity Nocmig",
    x: mainWindowStateKeeper.x,
    y: mainWindowStateKeeper.y,
    width: mainWindowStateKeeper.width,
    height: mainWindowStateKeeper.height,

    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.setFullScreen(mainWindowStateKeeper.isFullScreen);
  mainWindowStateKeeper.isMaximized &&  mainWindow.maximize();

  // Track window state
  mainWindowStateKeeper.track(mainWindow);

  // Set icon
  mainWindow.setIcon(__dirname + "/img/icon/icon.png");

  // Hide nav bar except in ci mode

  mainWindow.setMenuBarVisibility(!!process.env.CI);

  // and load the index.html of the app.
  mainWindow.loadFile(path.join(__dirname, "index.html"));

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    DEBUG && mainWindow.webContents.openDevTools({ mode: "detach" });
  });
  DEBUG && console.log("main window created");
  // Emitted when the window is closed.
  mainWindow.on("closed", () => {
    app.quit();
  });


  if (!isMac) {
    mainWindow.on("close", (e) => {
      if (unsavedRecords && !process.env.CI) {
        const choice = dialog.showMessageBoxSync(mainWindow, {
          type: "warning",
          buttons: ["Yes", "No"],
          title: "Unsaved Records",
          message: "There are unsaved records, are you sure you want to exit?",
        });

        if (choice === 1) {
          e.preventDefault(); // Prevent the app from closing
        }
      }
    })
  }
}

async function createWorker() {
  // hidden worker
  // Get window state
  const mainWindowStateKeeper = await windowStateKeeper("worker");
  workerWindow = new BrowserWindow({
    show: false,
    x: mainWindowStateKeeper.x,
    y: mainWindowStateKeeper.y,
    width: mainWindowStateKeeper.width,
    height: mainWindowStateKeeper.height,
    webPreferences: {
      nodeIntegration: true,
      nodeIntegrationInWorker: true,
      contextIsolation: false,
      backgroundThrottling: false,
    },
  });
  // Track window state
  mainWindowStateKeeper.track(workerWindow);
  workerWindow.setIcon(__dirname + "/img/icon/icon.png");
  await workerWindow.loadFile(path.join(__dirname, "worker.html"));

  workerWindow.on("closed", () => {
    workerWindow = undefined;
  });

  workerWindow.once("ready-to-show", () => {
    if (DEBUG) {
      workerWindow.show();
      workerWindow.webContents.openDevTools();
    }
  });
  DEBUG && console.log("worker created");
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', (e, commandLine) => {
    // This event is emitted when a second instance is launched
    // Focus the primary instance's window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      const filePath = getFileFromArgs(commandLine)
      if (filePath) {
          mainWindow.webContents.send('open-file', filePath);
      }
    }
  });
}

// This method will be called when Electron has finished loading
app.whenReady().then(async () => {
  // Clear the HTTP cache
  await session.defaultSession.clearCache();
  // Allow screen recording
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    // Capture the requesting frame itself (the "this tab" equivalent)
    if (request.frame && request.frame === request.frame.top) {
      callback({ video: request.frame })
    } else {
      callback(null)
    }
  });
  // Set referer for openstreetmap
  const filter = {
    urls: ['https://tile.openstreetmap.org/*','https://*.tile.openstreetmap.org/*']
  };

  session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    // Set a custom referer
    details.requestHeaders['Referer'] = 'https://chirpity.app/map';

    callback({ requestHeaders: details.requestHeaders });
  });
    
    // Debug mode
    try {
        // Specify the file path
        const filePath = path.join(userData, 'config.json');
        // Read the contents of the file synchronously
        const fileContent = fs.readFileSync(filePath, 'utf8');
        const config = JSON.parse(fileContent);
        DEBUG =   process.env.CI === 'e2e' ? false : config.debug;
    } catch (error) {
      console.warn('CONFIG: Error reading file:', error.message);
    }
    
    DEBUG && console.log('CI mode' , process.env.CI)

    screen.on("display-removed", () => {
      moveWindowToConnectedDisplay(mainWindow);
      moveWindowToConnectedDisplay(workerWindow);
    });

    await createWorker();
    await createWindow();

    if (isMac) {
        //const appIcon = new Tray('./img/icon/icon.png')
        app.dock.setIcon(__dirname + '/img/icon/icon.png');
        app.dock.bounce();
    } else {
        // Quit when all windows are closed.
        app.on('window-all-closed', () => {
            app.quit()
        })
        const filePath = getFileFromArgs(process.argv);
        if (filePath) {
            mainWindow.webContents.once('did-finish-load', () => {
                mainWindow.webContents.send('open-file', filePath);
            });
        }
    }
    
    app.on("activate", async () => {
        const windowsOpen = BrowserWindow.getAllWindows().length
        if (!windowsOpen) {
            await createWorker();
            await createWindow();
        } else if (windowsOpen === 1) {
            await createWindow();
        }
    });

    
    app.on('open-file', (event, path) => {
        files.push(path);
        DEBUG && console.log('file passed to open:', path)
    });
    
    ipcMain.handle('openFiles', async (_event, _method, config) => {
        const {type, fileOrFolder, multi, buttonLabel, title, defaultPath} = config;
        let options = {defaultPath};
        if (type === 'audio') {
            options = {
                ...options,
                properties: [fileOrFolder, multi].filter(Boolean),
                buttonLabel: buttonLabel,
                title: title
            }
            if (fileOrFolder === 'openFile' ){
                options.filters = [{ name: 'Audio Files', extensions: ['mp3', 'wav', 'ogg', 'aac', 'flac', 'm4a', 'mpga', 'mpeg', 'mp4', 'opus', 'mov'] } ]
            }
        } else {
          const ext = type === 'Text' ? ['txt', 'csv'] : ['csv'];
          console.log('selecting ', type, ext )
          options = {
              ...options,
              filters: [
                  { name: `${type} Files`, extensions: ext }
              ],
              properties: ['openFile']
          }
        }
        // Show file dialog 
        return await dialog.showOpenDialog(mainWindow, options);
    })
        
    /**
   * Retrieves the first file path from the given arguments that matches a supported file extension.
   *
   * This function iterates over an array of arguments and returns the first element that ends with any
   * of the file extensions defined in the global `SUPPORTED_FILES` array. The check is performed in a
   * case-insensitive manner.
   *
   * @param {string[]} args - An array of command line arguments potentially containing file paths.
   * @returns {string|undefined} The first matching file path with a supported extension, or `undefined` if none is found.
   */
    
    ipcMain.handle('selectDirectory', async (_e, path) => {
        // Show file dialog to select a directory
        return await dialog.showOpenDialog(mainWindow, {
            // From docs:
            // Note: On Windows and Linux an open dialog can not be both a file selector and a directory selector,
            // so if you set properties to ['openFile', 'openDirectory'] on these platforms,
            // a directory selector will be shown.
            defaultPath: path,
            properties: ['openDirectory']
        });
    })


    
    mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
        require('electron').shell.openExternal(url);
        return {
            action: 'deny',
        }
    });
    
    workerWindow.webContents.once('render-process-gone', (e, details) => {
        console.log(details);
        const dialogOpts = {
            type: 'warning',
            title: 'Crash report',
            detail: 'Oh no! Chirpity has crashed. It is most likely that it has run out of memory.\nTry lowering the batch size and / or number of threads\nYou will find those options in the Expert tab of Settings'
        };
        
        dialog.showMessageBox(dialogOpts).then((returnValue) => {
            if (returnValue.response === 0) {
                //app.relaunch();
                app.quit();
            }
        })
    });
    //Update handling
    if (process.env.CI) {
        console.log("Auto-updater disabled in CI environment");
    } else {
        autoUpdater.autoDownload = false;
        autoUpdater.checkForUpdates().catch(error => console.warn('Error checking for updates', error))
    }
});


let DB_CLOSED = false;
let DB_CLOSE_REQUESTED = false;
app.on('before-quit', async (event) => {
  if (DB_CLOSED) return;
  // Always block quit while DB is still open
  event.preventDefault();
  if (DB_CLOSE_REQUESTED) return;
  DB_CLOSE_REQUESTED = true;
  try{
    workerWindow.webContents.postMessage("close-database", null);
  } catch {
    console.log('workerWindow closed before DB close call')
  }
  // Add timeout to force quit after 5 seconds
  setTimeout(() => {
    if (!DB_CLOSED) {
      console.warn('Database closure timed out after 5 seconds, forcing quit...');
      DB_CLOSED = true;
      app.quit();
    }
  }, 5000);
});
  
ipcMain.on('database-closed', () =>{
  DB_CLOSED = true;
  app.quit()
 })
ipcMain.handle("request-worker-channel", (_event) => {
  // Create a new channel ...
  const { port1, port2 } = new MessageChannelMain();
  // ... send one end to the worker ...
  workerWindow.webContents.postMessage("new-client", undefined, [port1]);
  // ... and the other end to the UI window.
  mainWindow.webContents.postMessage("provide-worker-channel", undefined, [
    port2,
  ]);
  // Now the main window and the worker can communicate with each other
  // without going through the main process!
});

ipcMain.on("unsaved-records", (_event, data) => {
  unsavedRecords = data.newValue; // Update the variable with the new value
});

ipcMain.handle("exportData", async (event, arg) => {
  const {defaultPath} = arg;
  return await dialog
    .showSaveDialog(mainWindow, {
      filters: [{ name: "Text Files", extensions: ["txt", "csv"] }],
      defaultPath
    })
    .then((file) => file.filePath)
})


ipcMain.handle("saveFile", async (event, arg) => {
  // Show file dialog to select audio file
    const { file, filename, extension } = arg;
    dialog
      .showSaveDialog(mainWindow, {
        title: "Save File",
        filters: [{ name: "Audio files", extensions: [extension] }],
        defaultPath: filename,
      })
      .then((saveObj) => {
        // Check if the user cancelled the operation
        const { canceled, filePath } = saveObj;
        if (canceled) {
          fs.rmSync(file);
          DEBUG && console.log("User cancelled the save operation. '" + file + "' was removed");
          return;
        }
        try {
          // Copy file to the destination
          fs.copyFileSync(file, filePath);

          // Remove the original file
          fs.unlinkSync(file);
          DEBUG && console.log(`File moved from ${file} to ${filePath}`);
        } catch (error) {
          console.error(`Error moving file: ${error}`);
        }
      });
});

let powerSaveID = null;
ipcMain.on("powerSaveControl", (e, on) => {
  if (on) {
    powerSaveID = powerSaveBlocker.start("prevent-app-suspension");
    //DEBUG && console.log(powerSaveBlocker.isStarted(powerSaveID), powerSaveID)
  } else {
    if (powerSaveID !== null) powerSaveBlocker.stop(powerSaveID);
    //DEBUG && console.log(powerSaveBlocker.isStarted(powerSaveID), powerSaveID)
  }
});

ipcMain.on("debug-mode", (e, on) => {
  DEBUG = !!on;
  if (on) {
    mainWindow?.webContents.openDevTools({ mode: "detach" });
    workerWindow?.show();
    workerWindow?.webContents.openDevTools();
  } else {
    mainWindow?.webContents.closeDevTools();
    workerWindow?.webContents.closeDevTools();
    workerWindow?.hide();
  }
});