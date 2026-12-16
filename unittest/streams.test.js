const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

let source = fs.readFileSync("js/utils/streams.js", "utf8");
source = source.replace(/export\s*\{[\s\S]*?\};\s*$/, "");
const sandbox = { require, module: { exports: {} }, console };
vm.runInNewContext(
  `${source}\nmodule.exports = { PredictionWritable, createMultiWorkerQueue };`,
  sandbox
);
const { PredictionWritable, createMultiWorkerQueue } = sandbox.module.exports;
const chunks = [0, 1, 2].map((chunkStart) => ({
  channelData: new Float32Array(2),
  chunkStart,
  file: "test",
  endTime: 3,
}));

async function runTests() {
  let sendCount = 0;
  const failingStream = new PredictionWritable(
    () => {
      sendCount++;
      return Promise.reject(new Error("model worker failed"));
    },
    { batchSize: 1, concurrency: 1 }
  );

  await assert.rejects(
    pipeline(Readable.from(chunks), failingStream),
    (error) =>
      error.code === "PREDICTION_SEND_FAILED" &&
      error.message === "model worker failed"
  );
  assert.equal(sendCount, 1, "failed prediction should stop queued batches");

  const synchronousFailure = new PredictionWritable(
    () => {
      throw new Error("synchronous model failure");
    },
    { batchSize: 1, concurrency: 1 }
  );
  await assert.rejects(
    pipeline(Readable.from(chunks), synchronousFailure),
    (error) =>
      error.code === "PREDICTION_SEND_FAILED" &&
      error.message === "synchronous model failure"
  );

  const successfulStream = new PredictionWritable(
    async () => {},
    { batchSize: 1, concurrency: 1 }
  );
  await pipeline(Readable.from(chunks), successfulStream);

  const worker = {
    messages: [],
    postMessage(message) {
      this.messages.push(message);
    },
  };
  const firstQueue = createMultiWorkerQueue([worker], () => {});
  const abandonedRequest = firstQueue.send({ file: "first-run" });
  const firstId = worker.messages.at(-1).id;
  firstQueue.cancelAll("retry");
  await assert.rejects(abandonedRequest, /retry/);

  const retryQueue = createMultiWorkerQueue([worker], () => {});
  const retryRequest = retryQueue.send({ file: "retry-run" });
  const retryId = worker.messages.at(-1).id;
  assert.notEqual(retryId, firstId, "request IDs must be unique across queues");
  worker.onmessage({ data: { message: "prediction", id: firstId, result: "stale" } });
  worker.onmessage({ data: { message: "prediction", id: retryId, result: "retry" } });
  assert.equal(await retryRequest, "retry");

  console.log("PredictionWritable send failure and success tests passed");
}

runTests().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
