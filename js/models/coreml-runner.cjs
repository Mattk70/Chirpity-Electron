const { spawn } = require("node:child_process");
const os = require("node:os");

const EMBEDDING_WIDTH = 1280;
const TIMING_ENABLED = process.env.COREML_TIMING === "1";
const IS_LITTLE_ENDIAN = os.endianness() === "LE";

/** Long-lived bridge to the Swift/Core ML process. Create this in Electron's main process. */
class CoreMLRunner {
  constructor(executablePath, modelPath) {
    this.child = spawn(executablePath, [modelPath], { stdio: ["pipe", "pipe", "pipe"] });
    this.buffered = Buffer.alloc(0);
    this.readWaiter = null;
    this.serial = Promise.resolve();
    this.stderr = "";
    this.exitedError = null;

    this.child.stdout.on("data", chunk => {
      this.buffered = Buffer.concat([this.buffered, chunk]);
      this.flushRead();
    });
    this.child.stderr.on("data", chunk => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8192);
      if (TIMING_ENABLED) process.stderr.write(chunk);
    });
    this.child.on("error", error => this.failRead(error));
    this.child.on("close", code => {
      this.exitedError = new Error(`Core ML helper exited (${code}): ${this.stderr.trim()}`);
      this.failRead(this.exitedError);
    });
  }

  // input is a Float32Array flattened from [batch, samples].
  predict(input, batch, samples) {
    const task = this.serial.then(() => this.predictOne(input, batch, samples));
    this.serial = task.catch(() => undefined);
    return task;
  }

  async predictOne(input, batch, samples) {
    if (!Number.isInteger(batch) || batch < 1 || !Number.isInteger(samples) || samples < 1) {
      throw new Error("batch and samples must be positive integers");
    }
    if (!(input instanceof Float32Array) || input.length !== batch * samples) {
      throw new Error(`Expected a Float32Array containing ${batch * samples} values`);
    }
    const headerOut = Buffer.allocUnsafe(8);
    headerOut.writeUInt32LE(batch, 0);
    headerOut.writeUInt32LE(samples, 4);
    // On Apple Silicon Float32Array storage is little-endian. This is a view, not a copy.
    const inputBytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    await writeChunk(this.child.stdin, headerOut);
    await writeChunk(this.child.stdin, inputBytes);
    const header = await this.readExactly(12);
    const actualBatch = header.readUInt32LE(0);
    const embeddingWidth = header.readUInt32LE(4);
    const predictionWidth = header.readUInt32LE(8);
    if (actualBatch !== batch || embeddingWidth !== EMBEDDING_WIDTH || predictionWidth < 1) {
      throw new Error(`Unexpected helper response shape: [${actualBatch}, ${embeddingWidth}, ${predictionWidth}]`);
    }
    const body = await this.readExactly(batch * (embeddingWidth + predictionWidth) * 4);
    const embeddingBytes = body.subarray(0, batch * embeddingWidth * 4);
    const predictionBytes = body.subarray(batch * embeddingWidth * 4);
    const result = {
      batch,
      predictionWidth,
      embeddings: bufferToFloat32View(embeddingBytes),
      predictions: bufferToFloat32View(predictionBytes),
    };
    return result;
  }

  readExactly(size) {
    if (this.exitedError) return Promise.reject(this.exitedError);
    if (this.readWaiter) return Promise.reject(new Error("Only one helper read may be active"));
    return new Promise((resolve, reject) => {
      this.readWaiter = { size, resolve, reject };
      this.flushRead();
    });
  }

  flushRead() {
    if (!this.readWaiter || this.buffered.length < this.readWaiter.size) return;
    const { size, resolve } = this.readWaiter;
    this.readWaiter = null;
    const result = this.buffered.subarray(0, size);
    this.buffered = this.buffered.subarray(size);
    resolve(result);
  }

  failRead(error) {
    if (!this.readWaiter) return;
    const { reject } = this.readWaiter;
    this.readWaiter = null;
    reject(error);
  }

  close() {
    this.child.stdin.end();
  }
}

function bufferToFloat32View(buffer) {
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
}


function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    stream.write(chunk, error => error ? reject(error) : resolve());
  });
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

module.exports = { CoreMLRunner };
