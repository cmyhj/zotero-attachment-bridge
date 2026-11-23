import { assert } from "chai";
import { config } from "../package.json";

/**
 * The risky part of a migration is putting a file back into an attachment that
 * already exists (so the attachment key — and therefore the cross-device
 * identity — does not change). These tests use real Zotero items in the test
 * library and a real temporary folder for the queue.
 */
describe("transfer queue", function () {
  this.timeout(300000);

  const api = () => (Zotero as any)[config.addonInstance].api;
  const originalShare: string = api().getShareDir();

  function tempShare(name: string): string {
    return PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-q-${name}-${Date.now()}`,
    );
  }

  async function makeSourceFile(name: string, bytes: number): Promise<string> {
    const dir = PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-src-${Date.now()}`,
    );
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    const path = PathUtils.join(dir, name);
    const content = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) {
      content[i] = 65 + (i % 26);
    }
    await IOUtils.write(path, content);
    return path;
  }

  async function makeItemWithAttachment(
    sourcePath: string,
  ): Promise<Zotero.Item> {
    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", `ZAB test ${Date.now()}`);
    await parent.saveTx();
    const attachment = await Zotero.Attachments.importFromFile({
      file: sourcePath,
      parentItemID: parent.id,
      libraryID: Zotero.Libraries.userLibraryID,
    });
    return attachment as Zotero.Item;
  }

  afterEach(function () {
    api().setShareDir(originalShare || "");
  });

  it("writes a file into an existing attachment and keeps its key", async function () {
    const source = await makeSourceFile("paper.pdf", 2048);
    const attachment = await makeItemWithAttachment(source);
    const key = attachment.key;
    const filename = attachment.attachmentFilename;

    const filePath = await attachment.getFilePathAsync();
    assert.isString(filePath);
    const originalMd5 = await api().attachmentMd5(attachment);
    assert.isString(originalMd5);

    // Simulate "this device has the record but not the file".
    await IOUtils.remove(String(filePath));
    await attachment.reload(["primaryData"]);
    assert.isFalse(await attachment.getFilePathAsync(), "file should be gone");

    const result = await api().placeFileIntoAttachment(
      attachment,
      source,
      filename,
    );
    assert.isTrue(result.ok, result.error);
    assert.equal(result.size, 2048);

    const restored = await attachment.getFilePathAsync();
    assert.isString(restored);
    assert.isTrue(await IOUtils.exists(String(restored)));
    assert.equal(attachment.key, key, "attachment key must not change");
    assert.equal(
      await api().attachmentMd5(attachment),
      originalMd5,
      "content must survive the round trip",
    );
  });

  it("queues a local file, then imports and clears it", async function () {
    const share = tempShare("roundtrip");
    api().setShareDir(share);

    const source = await makeSourceFile("queued.pdf", 4096);
    const attachment = await makeItemWithAttachment(source);
    const record = await api().localRecordFor(attachment);
    assert.isNotNull(record);

    // Sender side: stage the file.
    const queued = await api().enqueue(
      record,
      await api().attachmentMd5(attachment),
      "sender-device",
    );
    assert.isTrue(queued);

    const pending = await api().listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].key, attachment.key);
    assert.equal(pending[0].size, 4096);
    assert.equal(await api().queueSummary().then((s: any) => s.count), 1);

    // Receiver side: pretend the local file is gone, then take from the queue.
    const localPath = (await attachment.getFilePathAsync()) as string;
    await IOUtils.remove(localPath);
    await attachment.reload(["primaryData"]);
    assert.isFalse(await attachment.getFilePathAsync());

    const entry = pending[0];
    const placed = await api().placeFileIntoAttachment(
      attachment,
      entry.filePath,
      entry.filename,
    );
    assert.isTrue(placed.ok, placed.error);
    assert.isTrue(await IOUtils.exists(String(await attachment.getFilePathAsync())));

    // Only after a verified import may the queue entry be removed.
    assert.isTrue(await api().removeEntry(entry.key));
    assert.equal((await api().listPending()).length, 0);
    await api().pruneQueue();
    assert.isFalse(await IOUtils.exists(api().queueRoot()));
  });

  it("ignores a half-written queue entry", async function () {
    const share = tempShare("partial");
    api().setShareDir(share);
    const dir = PathUtils.join(api().queueRoot(), "HALFKEY1");
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    await IOUtils.writeUTF8(
      PathUtils.join(dir, "meta.json"),
      JSON.stringify({
        key: "HALFKEY1",
        parentKey: null,
        filename: "missing.pdf",
        size: 10,
        md5: null,
        from: "x",
        sentAt: new Date().toISOString(),
      }),
    );
    // File itself never written -> not transferable.
    assert.equal((await api().listPending()).length, 0);
  });


  it("deletes the local file but keeps the attachment record", async function () {
    const source = await makeSourceFile("release.pdf", 2048);
    const attachment = await makeItemWithAttachment(source);
    const key = attachment.key;
    const itemID = attachment.id;
    const path = (await attachment.getFilePathAsync()) as string;
    assert.isTrue(await IOUtils.exists(path));

    const result = await api().deleteAttachmentFile(attachment, path);
    assert.isTrue(result.ok, result.error);
    assert.isFalse(await IOUtils.exists(path), "file must be gone");

    const stillThere = Zotero.Items.get(itemID);
    assert.isOk(stillThere, "the attachment item must survive");
    assert.equal(stillThere!.key, key);
    assert.isFalse(await stillThere!.getFilePathAsync(), "Zotero sees it as missing");
  });

  it("refuses to move into a linked-file attachment", async function () {
    const source = await makeSourceFile("linked.pdf", 100);
    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", `ZAB link ${Date.now()}`);
    await parent.saveTx();
    const linked = await Zotero.Attachments.linkFromFile({
      file: source,
      parentItemID: parent.id,
    });
    const result = await api().deleteAttachmentFile(linked as Zotero.Item);
    assert.isFalse(result.ok);
    assert.include(result.error, "链接型");
    assert.isTrue(await IOUtils.exists(source), "linked file must not be touched");
  });

  it("re-sends the same key without duplicating the entry", async function () {
    const share = tempShare("resend");
    api().setShareDir(share);

    const source = await makeSourceFile("again.pdf", 3072);
    const attachment = await makeItemWithAttachment(source);
    const record = await api().localRecordFor(attachment);
    const md5 = await api().attachmentMd5(attachment);

    assert.isTrue(await api().enqueue(record, md5, "dev-a"));
    const first = (await api().listPending())[0];

    // Same selection sent again (the context menu can be used repeatedly).
    assert.isTrue(await api().enqueue(record, md5, "dev-a"));
    const pending = await api().listPending();

    assert.equal(pending.length, 1, "one entry, not two");
    assert.equal(pending[0].key, first.key);
    assert.isAtLeast(Date.parse(pending[0].sentAt), Date.parse(first.sentAt));

    const files = await IOUtils.getChildren(PathUtils.join(api().queueRoot(), record.key));
    const names = files.map((f: string) => PathUtils.filename(f));
    assert.equal(
      names.filter((n: string) => !n.endsWith(".part")).length,
      2,
      "only meta.json + the file",
    );
  });

  it("never exposes a partially copied file to the receiver", async function () {
    const share = tempShare("interrupted");
    api().setShareDir(share);

    const source = await makeSourceFile("big.pdf", 8192);
    const attachment = await makeItemWithAttachment(source);
    const record = await api().localRecordFor(attachment);
    assert.isTrue(await api().enqueue(record, "abcdef", "dev-a"));

    // Simulate a crash between copy and commit: the bytes on disk are shorter
    // than the manifest and a .part file is left behind.
    const dir = PathUtils.join(api().queueRoot(), record.key);
    const file = PathUtils.join(dir, record.filename);
    await IOUtils.write(file, new Uint8Array(10));
    await IOUtils.write(
      PathUtils.join(dir, `${record.filename}.zab-part`),
      new Uint8Array(10),
    );

    assert.equal(
      (await api().listPending()).length,
      0,
      "size mismatch must be treated as incomplete",
    );

    // Startup cleanup removes the stale entry once it is old enough.
    const pruned = await api().pruneStale(0);
    assert.equal(pruned.removedEntries, 1);
    assert.equal((await api().listPending()).length, 0);
  });

  it("leaves a fresh in-flight entry alone when pruning", async function () {
    const share = tempShare("inflight");
    api().setShareDir(share);

    const source = await makeSourceFile("fresh.pdf", 1024);
    const attachment = await makeItemWithAttachment(source);
    const record = await api().localRecordFor(attachment);
    assert.isTrue(await api().enqueue(record, null, "dev-a"));

    // 30 minutes is the default: a just-written entry belongs to the peer's
    // ongoing copy and must not be deleted.
    const pruned = await api().pruneStale();
    assert.equal(pruned.removedEntries, 0);
    assert.equal((await api().listPending()).length, 1);
  });
});
