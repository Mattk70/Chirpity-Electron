const fs = require("node:fs/promises");
const path = require("node:path");
const { Arch } = require("builder-util");

function shouldIncludeCoreMLRunner(platform, arch) {
  return platform === "darwin" && arch === Arch.arm64;
}

function getRunnerPath(appOutDir, platform) {
  const resourcesDirectory = platform === "darwin"
    ? path.join(appOutDir, "Contents", "Resources")
    : path.join(appOutDir, "resources");
  return path.join(resourcesDirectory, "app.asar.unpacked", "js", "models", "coreml-runner");
}

async function afterPack(context) {
  const runnerPath = getRunnerPath(context.appOutDir, context.electronPlatformName);
  if (!shouldIncludeCoreMLRunner(context.electronPlatformName, context.arch)) {
    await fs.rm(runnerPath, { force: true });
    return;
  }

  try {
    const runner = await fs.stat(runnerPath);
    if (!runner.isFile() || runner.size === 0) {
      throw new Error("the file is empty or not a regular file");
    }
    await fs.access(runnerPath, fs.constants.X_OK);
  } catch (error) {
    throw new Error(
      `The darwin/arm64 package requires an executable js/models/coreml-runner: ${error.message}`,
      { cause: error }
    );
  }
}

module.exports = afterPack;
module.exports.shouldIncludeCoreMLRunner = shouldIncludeCoreMLRunner;
