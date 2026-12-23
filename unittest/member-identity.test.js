const assert = require("node:assert/strict");

async function loadMembershipHelpers() {
  const source = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "js", "utils", "member.js"),
    "utf8"
  );
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  return import(moduleUrl);
}

async function run() {
  const { checkMembershipWithFallback } = await loadMembershipHelpers();
  const primaryUUID = "12345678-1234-4234-8234-123456789abc";
  const configUUID = "a1b2c3d4-e5f6-4789-8abc-def012345678";
  const previousFetch = global.fetch;

  try {
    const checkedUUIDs = [];
    global.fetch = async (_url, options) => {
      const { uuid } = JSON.parse(options.body);
      checkedUUIDs.push(uuid);
      return {
        ok: true,
        json: async () => ({
          result: uuid === primaryUUID,
          level: "silver",
          ExpiresIn: 30,
        }),
      };
    };
    const primaryMember = await checkMembershipWithFallback(
      primaryUUID,
      configUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID]);
    assert.equal(primaryMember.uuid, primaryUUID);
    assert.equal(primaryMember.usedFallback, false);
    assert.equal(primaryMember.membership[0], true);

    checkedUUIDs.length = 0;
    global.fetch = async (_url, options) => {
      const { uuid } = JSON.parse(options.body);
      checkedUUIDs.push(uuid);
      return {
        ok: true,
        json: async () => ({
          result: uuid === configUUID,
          level: "gold",
          ExpiresIn: 60,
        }),
      };
    };
    const configMember = await checkMembershipWithFallback(
      primaryUUID,
      configUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID, configUUID]);
    assert.equal(configMember.uuid, configUUID);
    assert.equal(configMember.usedFallback, true);
    assert.equal(configMember.membership[0], true);

    checkedUUIDs.length = 0;
    global.fetch = async (_url, options) => {
      const { uuid } = JSON.parse(options.body);
      checkedUUIDs.push(uuid);
      return {
        ok: true,
        json: async () => ({ result: false }),
      };
    };
    const neitherMember = await checkMembershipWithFallback(
      primaryUUID,
      configUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID, configUUID]);
    assert.equal(neitherMember.uuid, primaryUUID);
    assert.equal(neitherMember.usedFallback, false);
    assert.equal(neitherMember.membership[0], false);

    checkedUUIDs.length = 0;
    global.fetch = async (_url, options) => {
      const { uuid } = JSON.parse(options.body);
      checkedUUIDs.push(uuid);
      return { ok: true, json: async () => (uuid === primaryUUID ? {} : { result: true }) };
    };
    const unknownPrimary = await checkMembershipWithFallback(
      primaryUUID,
      configUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID]);
    assert.equal(unknownPrimary.usedFallback, false);

    checkedUUIDs.length = 0;
    global.fetch = async (_url, options) => {
      const { uuid } = JSON.parse(options.body);
      checkedUUIDs.push(uuid);
      if (uuid === configUUID) throw new Error("config lookup failed");
      return {
        ok: true,
        json: async () => ({ result: false, level: null, ExpiresIn: null }),
      };
    };
    const fallbackFailure = await checkMembershipWithFallback(
      primaryUUID,
      configUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID, configUUID]);
    assert.equal(fallbackFailure.uuid, primaryUUID);
    assert.equal(fallbackFailure.usedFallback, false);
    assert.equal(fallbackFailure.membership[0], false);

    checkedUUIDs.length = 0;
    const sameUUID = await checkMembershipWithFallback(
      primaryUUID,
      primaryUUID,
      "https://membership.invalid"
    );
    assert.deepEqual(checkedUUIDs, [primaryUUID]);
    assert.equal(sameUUID.uuid, primaryUUID);

    console.log("✓ checks config membership only after a negative keytar lookup");
  } finally {
    global.fetch = previousFetch;
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
