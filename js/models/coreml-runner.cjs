const { spawn } = require("node:child_process");

const EMBEDDING_WIDTH = 1280;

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

    const request = Buffer.allocUnsafe(8 + input.length * 4);
    request.writeUInt32LE(batch, 0);
    request.writeUInt32LE(samples, 4);
    for (let i = 0; i < input.length; i++) request.writeFloatLE(input[i], 8 + i * 4);
    this.child.stdin.write(request);

    const header = await this.readExactly(12);
    const actualBatch = header.readUInt32LE(0);
    const embeddingWidth = header.readUInt32LE(4);
    const predictionWidth = header.readUInt32LE(8);
    if (actualBatch !== batch || embeddingWidth !== EMBEDDING_WIDTH || predictionWidth < 1) {
      throw new Error(`Unexpected helper response shape: [${actualBatch}, ${embeddingWidth}, ${predictionWidth}]`);
    }

    const body = await this.readExactly(batch * (embeddingWidth + predictionWidth) * 4);
    return {
      batch,
      predictionWidth,
      embeddings: bufferToFloat32(body.subarray(0, batch * embeddingWidth * 4)),
      predictions: bufferToFloat32(body.subarray(batch * embeddingWidth * 4)),
    };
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

function bufferToFloat32(buffer) {
  const values = new Float32Array(buffer.length / 4);
  for (let i = 0; i < values.length; i++) values[i] = buffer.readFloatLE(i * 4);
  return values;
}

module.exports = { CoreMLRunner };
