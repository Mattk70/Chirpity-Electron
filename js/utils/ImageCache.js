const fs = require('node:fs/promises');
const path = require('node:path');
const { NEW_TO_OLD_TAXONOMY } = require("./new_to_old_taxonomy.js");
const OLD_TO_NEW_TAXONOMY = Object.fromEntries(
  Object.entries(NEW_TO_OLD_TAXONOMY).map(([newName, oldName]) => [oldName, newName])
);
const imageJsonPath = path.resolve(__dirname, '..', '..', 'BirdNET3', 'imageData', 'avicommons-2025-filtered.json');
let imageJSON = null;

function getThumbnailDirectory(userDataPath) {
    if (typeof userDataPath !== 'string' || !userDataPath) {
        throw new TypeError('A user data path is required to access the thumbnail cache');
    }
    return path.join(userDataPath, 'thumbnails', 'cached');
}

/**
 * Read the bundled lookup of image metadata by scientific name.
 * @returns {Promise<Object>} Parsed metadata, or an empty object if reading or parsing fails.
 */
async function parseImageJSON() {
    let imageJSON;
    try {
        const json = await fs.readFile(imageJsonPath, 'utf8');
        imageJSON = JSON.parse(json);
    } catch (error) {
        console.error('Failed to load image sources:', error);
        imageJSON = {};
    }
    return imageJSON
}

/**
 * Download an AviCommons thumbnail and overwrite its file in the user thumbnail cache.
 *
 * @param {string} sciName - Exact scientific-name key in the bundled image metadata.
 * @param {string} thumbnailDir - Thumbnail cache directory under the app's user data path.
 * @returns {Promise<Array>} Local JPEG path, license, and photographer, in that order.
 * @throws {Error} Rejects if source metadata is missing or the HTTP response is unsuccessful,
 * or if creating the cache directory, reading the response body, or writing the file fails.
 * @throws {TypeError} Rejects on a network failure after the original fetch error is caught.
 */
async function getAviCommonsImage(sciName, thumbnailDir) {
    imageJSON ??= await parseImageJSON();

    const candidates = [
        sciName,
        OLD_TO_NEW_TAXONOMY[sciName],
        NEW_TO_OLD_TAXONOMY[sciName]
    ].filter((candidate, index, all) => candidate && all.indexOf(candidate) === index);

    let lastError;

    for (const candidate of candidates) {
        const source = imageJSON?.[candidate];

        if (!source?.code || !source?.key) {
            lastError = new Error(`No Avicommons image source found for ${candidate}`);
            continue;
        }

        const {code, key, by, license} = source;
        const url = `https://static.avicommons.org/${code}-${key}-320.jpg`;
        const filePath = path.join(thumbnailDir, `${candidate}.jpg`);

        try {
            await fs.mkdir(thumbnailDir, { recursive: true });

            const response = await fetch(url);

            if (!response.ok) {
                throw new Error(`Failed to fetch image for ${candidate}: HTTP ${response.status}`);
            }

            const buffer = Buffer.from(await response.arrayBuffer());
            await fs.writeFile(filePath, buffer);

            return [filePath, license, by];
        } catch (error) {
            lastError = error;
        }
    }

    throw lastError || new Error(`No Avicommons image source found for ${sciName}`);
}

/**
 * Return a cached thumbnail and its attribution, downloading it when cache access or
 * metadata lookup fails. An existing file is downloaded again if metadata is not yet loaded.
 *
 * @param {string} sciName - Exact scientific-name key in the bundled image metadata.
 * @param {string} userDataPath - App user data directory supplied by the main process.
 * @returns {Promise<Array>} Local JPEG path, license, and photographer, in that order.
 * @throws {Error} Rejects with download or cache-write errors from {@link getAviCommonsImage}.
 */
async function retrieveThumbnail(sciName, userDataPath) {
    sciName ??= OLD_TO_NEW_TAXONOMY[sciName] || NEW_TO_OLD_TAXONOMY[sciName] || sciName;
    imageJSON ??= await parseImageJSON();
    const thumbnailDir = getThumbnailDirectory(userDataPath);
    const filePath = path.join(thumbnailDir, `${sciName}.jpg`);

    try {
        await fs.access(filePath);
        const {license, by} = imageJSON[sciName];
        return [filePath, license, by];
    } catch {
        return await getAviCommonsImage(sciName, thumbnailDir);
    }
}

module.exports = { retrieveThumbnail };