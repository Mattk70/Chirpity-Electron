const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function loadSyncConfig() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "js", "utils", "utils.js"),
    "utf8"
  );
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  return (await import(moduleUrl)).syncConfig;
}

async function run() {
  const syncConfig = await loadSyncConfig();
  const config = {
    selectedModel: "birdnet3",
    models: {
      birdnet: { list: "birds" },
      birdnet3: {
        displayName: "BirdNET+ (preview 3.1)",
        list: "custom",
        customListFile: "/models/custom.txt",
        webgpu: { threads: 4, batchSize: 12 },
        tensorflow: { threads: 3, batchSize: 6 },
      },
    },
  };
  const defaults = {
    selectedModel: "birdnet",
    models: {
      birdnet: { list: "birds" },
      "birdnet+": {
        displayName: "BirdNET+",
        list: "birds",
        webgpu: { threads: 1, batchSize: 8 },
        tensorflow: { threads: 2, batchSize: 8 },
      },
    },
  };

  syncConfig(config, defaults);

  assert.equal(config.selectedModel, "birdnet+");
  assert.equal(Object.hasOwn(config.models, "birdnet3"), false);
  assert.equal(config.models["birdnet+"].displayName, "BirdNET+");
  assert.equal(config.models["birdnet+"].list, "custom");
  assert.equal(config.models["birdnet+"].customListFile, "/models/custom.txt");
  assert.deepEqual(config.models["birdnet+"].webgpu, { threads: 4, batchSize: 12 });
  assert.deepEqual(config.models["birdnet+"].tensorflow, { threads: 3, batchSize: 6 });

  const birdnetConfig = {
    selectedModel: "birdnet",
    models: { birdnet: {}, birdnet3: { list: "nocturnal" } },
  };
  syncConfig(birdnetConfig, defaults);
  assert.equal(birdnetConfig.selectedModel, "birdnet");
  assert.equal(birdnetConfig.models["birdnet+"].list, "nocturnal");
  console.log("✓ migrates BirdNET3 config while preserving BirdNET selection");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
