import { test, expect, stubDialogs } from './fixtures';
import { changeSettings, importModel, runExampleAnalysis, openExampleFile } from './helpers';
import { click } from './click';
import fs from 'node:fs';
import path from 'node:path';

// No describe.configure({mode:'parallel'}) needed: every test has its own app + profile,
// so tests are independent and safe to run in parallel (or not).

const secondResult = (page: import('playwright').Page) =>
  page.locator('#result2 span.confidence-row > span').first();

test('Page title is correct', async ({ page }) => {
  console.log('Page title test');
  await expect(page).toHaveTitle('Chirpity');
});

test('BirdNET analyse works and second result is 34%', async ({ page }) => {
  console.log('BirdNET analyse test');
  await runExampleAnalysis(page, 'birdnet');
  await expect(page.locator('#speciesFilter').getByText('Redwing').first()).toBeVisible();
  await expect(secondResult(page)).toHaveText('34%');
});

test('BirdNET finds a Chaffinch @ 78% | 76%', async ({ page, electronApp }) => {
  console.log('BirdNET Chaffinch test');
  const chaffinch = process.env.CHAFFINCH_MP3_PATH;
  test.skip(!chaffinch, 'CHAFFINCH_MP3_PATH not set');

  // Scoped to this test's own app, so it can't leak into other tests.
  await stubDialogs(electronApp, chaffinch!);
  await runExampleAnalysis(page, 'birdnet');

  await expect(page.locator('#speciesFilter').getByText('Eurasian Chaffinch').first()).toBeVisible();
  await expect(page.locator('#result1 span.confidence-row > span').first()).toHaveText(/^(78|76)%$/);
});

test('Nocmig analyse works and second result is 61%', async ({ page }) => {
  console.log('Nocmig analyse test');
  await runExampleAnalysis(page, 'chirpity');
  await expect(page.locator('#speciesFilter').getByText('Redwing (call)').first()).toBeVisible();
  await expect(secondResult(page)).toHaveText('61%');
});

test('BirdNET+ analyse works and its versioned model cache is ready', async ({ page, electronApp }) => {
  test.setTimeout(180_000); // BirdNET+ is slow to load the model, so give it a long timeout
  console.log('BirdNET+ analyse test');
  await runExampleAnalysis(page, 'birdnet+');
  await expect(page.locator('#speciesFilter').getByText('Redwing').first()).toBeVisible();
  await expect(secondResult(page)).toHaveText(/^8(2|3)%$/);

  const userDataPath = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  const modelRoot = path.join(userDataPath, 'models', 'birdnet-plus');
  const { tag } = JSON.parse(fs.readFileSync(path.join(modelRoot, 'latest.json'), 'utf8'));
  expect(tag).toMatch(/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/);

  const modelDirectory = path.join(modelRoot, tag);
  expect(fs.statSync(path.join(modelDirectory, 'BirdNET+_V3.0_Global_12K_Labels.csv')).size).toBeGreaterThan(0);
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    expect(fs.existsSync(path.join(modelDirectory, 'coreml-runner'))).toBe(false);
    expect(fs.readdirSync(path.join(modelDirectory, 'model_fp16.mlmodelc')).length).toBeGreaterThan(0);
    const appPath = await electronApp.evaluate(({ app }) => app.getAppPath());
    const appDirectory = appPath.replace(/app\.asar$/, 'app.asar.unpacked');
    expect(
      fs.statSync(path.join(appDirectory, 'js', 'models', 'coreml-runner')).mode & 0o111
    ).toBeGreaterThan(0);
  } else {
    expect(fs.statSync(path.join(modelDirectory, 'model_fp16_gpu.onnx')).size).toBeGreaterThan(0);
  }
});

test('Escape cancels the initial BirdNET+ model download', async ({ page }) => {
  const birdnetPlusOption = page.locator('#model-to-use option[value="birdnet+"]');
  test.skip(await birdnetPlusOption.isDisabled(), 'BirdNET+ is unavailable in this test account');
  const previousModel = await page.locator('#model-to-use').inputValue();
  test.skip(previousModel === 'birdnet+', 'BirdNET+ was already selected at app startup');

  await changeSettings(page, 'select', '#detections-heading', '#model-to-use', 'birdnet+');
  await expect(page.locator('#update-progress')).toContainText(
    'Downloading the latest BirdNET+ model',
    { timeout: 60_000 }
  );
  await page.keyboard.press('Escape');

  await expect(page.locator('#model-to-use')).toHaveValue(previousModel, { timeout: 60_000 });
  await expect(page.locator('#update-progress')).toBeHidden();
});

test('Perch works and second result is 35%', async ({ page }) => {
  console.log('Perch analyse test');
  const modelPath = process.env.PERCH_MODEL_PATH;
  test.skip(!modelPath, 'PERCH_MODEL_PATH not set');

  await importModel(page, modelPath!, 'Perch v2');
  await runExampleAnalysis(page, 'perch v2');

  await expect(page.locator('#speciesFilter').getByText('Redwing').first()).toBeVisible();
  await expect(secondResult(page)).toHaveText('35%');
});

test('Amend file start dialog contains date', async ({ page }) => {
  console.log('Amend file start test');
  await runExampleAnalysis(page, 'chirpity');
  await click(page, '#dropdownMenuButton', { button: 'right' });
  await click(page, '#setFileStart');
  await expect(page.locator('#fileStart')).toHaveValue(
    new RegExp(`${new Date().getFullYear()}|2024`)
  );
});

test('Select inverted greyscale colourmap', async ({ page }) => {
  console.log('Select inverted greyscale colourmap test');
  await openExampleFile(page);
  await changeSettings(page, 'select', '#spectrogram-heading', '#colourmap', 'gray');
  await expect(page.locator('#colourmap')).toHaveValue('gray');
});

test('Export wav stereo audio with high pass filter', async ({ page, electronApp }) => {
  console.log('Export wav audio with high pass filter test');
  await stubDialogs(electronApp, './test/example.wav');
  await runExampleAnalysis(page, 'chirpity');
  await changeSettings(page, 'input', '#audio-heading', '#highPassFrequency', '325');
  await changeSettings(page, 'select', '#audio-heading', '#format', 'wav');
  await expect(page.locator('#highPassFrequency')).toHaveValue('325');
  await click(page, '#result1');
  await click(page, '#navBarFile');
const exportComplete = page.evaluate(() => {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            window.removeEventListener('audio-file-to-save', onComplete);
            reject(new Error('Audio export timed out'));
        }, 15000);

        function onComplete(event: any) {
            clearTimeout(timeout);
            resolve(event.detail);
        }

        window.addEventListener('audio-file-to-save', onComplete);
    });
});

  await expect(page.locator('#export-audio')).toBeEnabled();
  await click(page, '#export-audio');
  await exportComplete; //Give chance for an ffmpeg error

});

// The `test.describe.fixme('click fest…')` block from the original can be pasted back
// here unchanged; it only needs `{ page }` in the test signature.
