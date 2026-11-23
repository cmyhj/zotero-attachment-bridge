import { assert } from "chai";
import { config } from "../package.json";

type Snapshot = {
  schema: 1;
  deviceId: string;
  deviceName: string;
  capturedAt: string;
  updatedAt?: string;
  writeReason?: "scan" | "operation" | "shutdown";
  attachments: Array<Record<string, unknown>>;
};

/**
 * The shared-folder transport is exercised on a real local directory: the same
 * code path a ZeroTier/SMB mount takes, without needing the peer online.
 */
describe("shared folder transport", function () {
  this.timeout(120000);

  const api = () => (Zotero as any)[config.addonInstance].api;
  const originalDir: string = api().getShareDir();

  function tempShare(name: string): string {
    const dir = PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-test-${name}-${Date.now()}`,
    );
    return dir;
  }

  function snapshot(deviceId: string, keys: string[]): Snapshot {
    return {
      schema: 1,
      deviceId,
      deviceName: `test-${deviceId}`,
      capturedAt: new Date().toISOString(),
      attachments: keys.map((key) => ({
        key,
        parentKey: `P${key}`,
        title: `title ${key}`,
        filename: `${key}.pdf`,
        contentType: "application/pdf",
        size: 100,
        mtime: 1,
        fingerprint: null,
        fileMode: "stored",
        localPath: null,
      })),
    };
  }

  afterEach(function () {
    api().setShareDir(originalDir || "");
  });

  it("publishes this device's inventory under its own id", async function () {
    const dir = tempShare("publish");
    api().setShareDir(dir);

    const own = snapshot(api().getDeviceId(), ["AAAA1111"]);
    const ok = await api().publishSnapshot(own);
    assert.isTrue(ok);

    const path = PathUtils.join(dir, "devices", `${own.deviceId}.json`);
    assert.isTrue(await IOUtils.exists(path), `missing ${path}`);
    const text = await IOUtils.readUTF8(path);
    assert.equal(JSON.parse(text).deviceId, own.deviceId);

    // The peer reader must not treat our own file as the remote device.
    assert.isNull(await api().readPeerSnapshot());
  });

  it("reads the newest inventory published by another device", async function () {
    const dir = tempShare("peer");
    api().setShareDir(dir);

    const devices = PathUtils.join(dir, "devices");
    await IOUtils.makeDirectory(devices, { createAncestors: true });
    const older = snapshot("peerold", ["OLD00001"]);
    older.capturedAt = new Date(Date.now() - 60000).toISOString();
    const newer = snapshot("peernew", ["NEW00001", "NEW00002"]);
    await IOUtils.writeUTF8(
      PathUtils.join(devices, "peerold.json"),
      JSON.stringify(older),
    );
    await IOUtils.writeUTF8(
      PathUtils.join(devices, "peernew.json"),
      JSON.stringify(newer),
    );

    const peer = await api().readPeerSnapshot();
    assert.isNotNull(peer);
    assert.equal(peer!.snapshot.deviceId, "peernew");
    assert.equal(peer!.snapshot.attachments.length, 2);
  });

  it("ignores broken json and a missing share", async function () {
    const dir = tempShare("broken");
    api().setShareDir(dir);
    const devices = PathUtils.join(dir, "devices");
    await IOUtils.makeDirectory(devices, { createAncestors: true });
    await IOUtils.writeUTF8(PathUtils.join(devices, "bad.json"), "not json");
    assert.isNull(await api().readPeerSnapshot());

    api().setShareDir("");
    assert.isNull(await api().readPeerSnapshot());
    assert.deepEqual(await api().peerFilesFor("ANYKEY"), []);
  });

  it("lists files the peer offers for an attachment key", async function () {
    const dir = tempShare("files");
    api().setShareDir(dir);
    const files = PathUtils.join(dir, "files", "KEY00001");
    await IOUtils.makeDirectory(files, { createAncestors: true });
    await IOUtils.writeUTF8(PathUtils.join(files, "paper.pdf"), "pdf-bytes");

    const listed = await api().peerFilesFor("KEY00001");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].size, 9);
    assert.deepEqual(await api().peerFilesFor("MISSING1"), []);
  });

  it("publishes after a scan, through the same path the button uses", async function () {
    const dir = tempShare("scanstore");
    api().setShareDir(dir);

    const snapshot = await api().scanAndStore({ quiet: true });
    assert.isNotNull(snapshot);

    const ownId = api().getDeviceId();
    const path = PathUtils.join(dir, "devices", `${ownId}.json`);
    assert.isTrue(await IOUtils.exists(path), `missing ${path}`);
    const stored = JSON.parse(await IOUtils.readUTF8(path));
    assert.equal(stored.deviceId, ownId);
    assert.equal(stored.attachments.length, snapshot.attachments.length);
  });

  it("picks the peer state by updatedAt, not just the scan time", async function () {
    const dir = tempShare("recency");
    api().setShareDir(dir);
    const devices = PathUtils.join(dir, "devices");
    await IOUtils.makeDirectory(devices, { createAncestors: true });

    const fresh = snapshot("fresh001", ["AAAA0001"]);
    fresh.capturedAt = new Date(Date.now() - 3600_000).toISOString();
    fresh.updatedAt = new Date().toISOString();
    fresh.writeReason = "shutdown";
    const stale = snapshot("stale001", ["BBBB0001"]);
    stale.capturedAt = new Date(Date.now() - 60000).toISOString();
    stale.updatedAt = new Date(Date.now() - 1800_000).toISOString();

    await IOUtils.writeUTF8(
      PathUtils.join(devices, "fresh001.json"),
      JSON.stringify(fresh),
    );
    await IOUtils.writeUTF8(
      PathUtils.join(devices, "stale001.json"),
      JSON.stringify(stale),
    );

    const peer = await api().readPeerSnapshot();
    assert.isNotNull(peer);
    assert.equal(peer!.snapshot.deviceId, "fresh001");
    assert.equal(peer!.snapshot.writeReason, "shutdown");
  });

  it("writes this device state on shutdown with a fresh updatedAt", async function () {
    const dir = tempShare("state");
    api().setShareDir(dir);
    await api().scanAndStore({ quiet: true });

    await api().publishOwnState("shutdown");

    const ownId = api().getDeviceId();
    const path = PathUtils.join(dir, "devices", `${ownId}.json`);
    assert.isTrue(await IOUtils.exists(path));
    const state = JSON.parse(await IOUtils.readUTF8(path));
    assert.equal(state.writeReason, "shutdown");
    assert.isString(state.updatedAt);
    assert.isAbove(Date.parse(state.updatedAt), 0);

    const stored = api().readLocalSnapshot();
    assert.equal(stored.writeReason, "shutdown");
  });

  it("accepts a forward-slash share path and normalizes it", async function () {
    const dir = tempShare("slash").replace(/\\/g, "/");
    api().setShareDir(dir);
    const normalized = api().getShareDir();
    if (Zotero.isWin) {
      assert.notInclude(normalized, "/", "expected native separators");
    }

    const ok = await api().publishSnapshot(snapshot("slash001", ["AAAA0001"]));
    assert.isTrue(ok, "publishing must work with a normalized path");
    assert.isTrue(
      await IOUtils.exists(PathUtils.join(normalized, "devices")),
      "devices dir should exist",
    );
  });

  it("reports whether the configured share is usable", async function () {
    api().setShareDir("");
    const empty = await api().checkShare();
    assert.isFalse(empty.ok);

    const dir = tempShare("check");
    api().setShareDir(dir);
    const status = await api().checkShare();
    assert.isTrue(status.ok, status.message);
    assert.isTrue(await IOUtils.exists(dir));
  });
});
