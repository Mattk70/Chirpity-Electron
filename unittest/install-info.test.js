const assert = require("node:assert/strict");
const { getInstallInfo, updateInstallUUID } = require("../install-info");

const service = "Chirpity";
const account = "uuid";
const configUUID = "a1b2c3d4-e5f6-4789-8abc-def012345678";
const keytarUUID = "12345678-1234-4234-8234-123456789abc";
const installedAt = "2024-01-02T03:04:05.000Z";

function createStore(entries = {}) {
  const passwords = new Map(Object.entries(entries));
  return {
    passwords,
    async getPassword(keyService, keyAccount) {
      return passwords.get(`${keyService}:${keyAccount}`) ?? null;
    },
    async setPassword(keyService, keyAccount, value) {
      passwords.set(`${keyService}:${keyAccount}`, value);
    },
    async deletePassword(keyService, keyAccount) {
      passwords.delete(`${keyService}:${keyAccount}`);
    },
  };
}

async function run() {
  const keytarEntry = JSON.stringify({ appId: keytarUUID, installedAt });
  const reconciledStore = createStore({ [`${service}:${account}`]: keytarEntry });
  const canonical = await getInstallInfo(reconciledStore, undefined, {
    appId: configUUID,
    installedAt: "2025-06-07T08:09:10.000Z",
  });
  assert.equal(canonical.appId, keytarUUID);
  assert.equal(canonical.installedAt, installedAt);
  assert.deepEqual(JSON.parse(reconciledStore.passwords.get(`${service}:${account}`)), canonical);

  const updated = await updateInstallUUID(reconciledStore, configUUID, "2025-06-07T08:09:10.000Z");
  assert.deepEqual(updated, { appId: configUUID, installedAt });
  assert.deepEqual(JSON.parse(reconciledStore.passwords.get(`${service}:${account}`)), updated);

  const unreadableStore = createStore();
  unreadableStore.getPassword = async () => {
    throw new Error("keychain unavailable");
  };
  const recovered = await updateInstallUUID(unreadableStore, configUUID, installedAt);
  assert.deepEqual(recovered, { appId: configUUID, installedAt });
  assert.deepEqual(
    JSON.parse(unreadableStore.passwords.get(`${service}:${account}`)),
    recovered
  );

  const restored = await getInstallInfo(createStore({ [`${service}:${account}`]: keytarEntry }));
  assert.equal(restored.appId, keytarUUID);
  assert.equal(restored.installedAt, installedAt);

  const migratedStore = createStore();
  const migrated = await getInstallInfo(migratedStore, undefined, {
    appId: configUUID,
    installedAt: "2023-02-03T00:00:00.000Z",
  });
  assert.equal(migrated.appId, configUUID);
  assert.equal(migrated.installedAt, "2023-02-03T00:00:00.000Z");
  assert.deepEqual(JSON.parse(migratedStore.passwords.get(`${service}:${account}`)), migrated);

  const freshStore = createStore();
  const fresh = await getInstallInfo(freshStore);
  assert.match(fresh.appId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(Number.isFinite(Date.parse(fresh.installedAt)));
  assert.deepEqual(JSON.parse(freshStore.passwords.get(`${service}:${account}`)), fresh);

  console.log("✓ preserves keytar identity until explicitly updated and restores it when config is absent");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
