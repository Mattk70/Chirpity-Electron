const crypto = require("node:crypto");

const SERVICE = "Chirpity";
const ACCOUNT = "uuid";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validUUID(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function validDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Resolve install identity from the secure store and config.
 * A valid secure-store UUID takes priority; config is used when no secure UUID exists.
 *
 * @param {object} keytarStore - Keytar-compatible credential store.
 * @param {string|Date|number} [date] - Optional install timestamp fallback.
 * @param {{appId?: string, installedAt?: string}} [existingInfo] - Existing config identity.
 * @returns {Promise<{appId: string, installedAt: string}>}
 */
async function getInstallInfo(keytarStore, date, existingInfo = {}) {
  const configAppId = validUUID(existingInfo.appId) ? existingInfo.appId : null;
  const configInstalledAt = validDate(existingInfo.installedAt);

  async function persistInstallInfo(installInfo) {
    await keytarStore.setPassword(SERVICE, ACCOUNT, JSON.stringify(installInfo));
  }

  try {
    const raw = await keytarStore.getPassword(SERVICE, ACCOUNT);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (validUUID(parsed.appId)) {
          const keytarInstalledAt = validDate(parsed.installedAt);
          const installInfo = {
            appId: parsed.appId,
            installedAt: keytarInstalledAt || configInstalledAt || validDate(date) || new Date().toISOString(),
          };
          if (!keytarInstalledAt) {
            try {
              await persistInstallInfo(installInfo);
            } catch (error) {
              console.warn("getInstallInfo: keychain write failed while completing installInfo:", error.message);
            }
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

  try {
    const legacyRaw = await keytarStore.getPassword(SERVICE, "install-info");
    if (legacyRaw) {
      let migratedDate = null;
      let legacyAppId = null;

      try {
        const legacyParsed = JSON.parse(legacyRaw);
        migratedDate = validDate(legacyParsed.installedAt);
        if (validUUID(legacyParsed.appId)) legacyAppId = legacyParsed.appId;
      } catch {
        migratedDate = validDate(legacyRaw);
      }

      if (migratedDate) {
        const installInfo = {
          appId: legacyAppId || configAppId || crypto.randomUUID(),
          installedAt: migratedDate,
        };
        try {
          await persistInstallInfo(installInfo);
          await keytarStore.deletePassword(SERVICE, "install-info").catch(error => {
            console.warn("getInstallInfo: failed to delete legacy install-info key:", error.message);
          });
          console.info("getInstallInfo: migrated legacy install-info to", ACCOUNT);
        } catch (error) {
          console.warn("getInstallInfo: failed to write migrated installInfo to keychain:", error.message);
        }
        return installInfo;
      }
      console.warn("getInstallInfo: legacy install-info found but no usable date; will recreate.");
    }
  } catch (error) {
    console.warn("getInstallInfo: error reading legacy install-info key:", error.message);
  }

  const installInfo = {
    appId: configAppId || crypto.randomUUID(),
    installedAt: configInstalledAt || validDate(date) || new Date().toISOString(),
  };
  try {
    await persistInstallInfo(installInfo);
  } catch (error) {
    console.warn("getInstallInfo: keychain write failed (using in-memory installInfo only):", error.message);
  }
  return installInfo;
}

async function updateInstallUUID(keytarStore, appId, installedAtFallback) {
  if (!validUUID(appId)) {
    throw new Error("Cannot store an invalid install UUID");
  }

  let storedInfo = null;
  let raw = null;
  try {
    raw = await keytarStore.getPassword(SERVICE, ACCOUNT);
  } catch (error) {
    console.warn("updateInstallUUID: keychain read failed; using installedAt fallback:", error.message);
  }
  if (raw) {
    try {
      storedInfo = JSON.parse(raw);
    } catch (error) {
      console.warn("updateInstallUUID: failed to parse current keychain entry:", error.message);
    }
  }

  const installedAt =
    validDate(storedInfo?.installedAt) || validDate(installedAtFallback);
  if (!installedAt) {
    throw new Error("Cannot update install UUID without a valid installedAt value");
  }

  const installInfo = { appId, installedAt };
  await keytarStore.setPassword(SERVICE, ACCOUNT, JSON.stringify(installInfo));
  return installInfo;
}

module.exports = { getInstallInfo, updateInstallUUID };
