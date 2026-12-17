const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { retrieveThumbnail } = require('../js/utils/ImageCache');

async function testUsesProvidedUserDataDirectory() {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'chirpity-thumbnail-test-'));
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => Buffer.from('thumbnail'),
  });

  try {
    const [filePath, license, photographer] = await retrieveThumbnail(
      'Struthio camelus',
      userDataPath
    );
    const expectedFilePath = path.join(
      userDataPath,
      'thumbnails',
      'cached',
      'Struthio camelus.jpg'
    );

    assert.equal(filePath, expectedFilePath);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'thumbnail');
    assert.equal(license, 'cc-by-nc');
    assert.equal(photographer, 'Hannah Comstock');
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
}

testUsesProvidedUserDataDirectory().then(
  () => console.log('✓ uses the provided userData directory'),
  error => {
    console.error(error);
    process.exitCode = 1;
  }
);
