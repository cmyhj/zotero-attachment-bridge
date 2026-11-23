import { assert } from "chai";
import { config } from "../package.json";

/**
 * Pull requests: the asking device writes one file per attachment key, the
 * device that owns the file answers by staging it into the transfer queue, and
 * says "not here" when it cannot help.
 */
describe("pull requests", function () {
  this.timeout(300000);

  const api = () => (Zotero as any)[config.addonInstance].api;
  const originalShare: string = api().getShareDir();

  function tempShare(name: string): string {
    return PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-rq-${name}-${Date.now()}`,
    );
  }

  async function makeSourceFile(name: string, bytes: number): Promise<string> {
    const dir = PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-rq-src-${Date.now()}`,
    );
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    const path = PathUtils.join(dir, name);
    const content = new Uint8Array(bytes).fill(66);
    await IOUtils.write(path, content);
    return path;
  }

  async function makeAttachment(source: string): Promise<Zotero.Item> {
    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", `ZAB request ${Date.now()}`);
    await parent.saveTx();
    return (await Zotero.Attachments.importFromFile({
      file: source,
      parentItemID: parent.id,
      libraryID: Zotero.Libraries.userLibraryID,
    })) as Zotero.Item;
  }

  afterEach(function () {
    api().setShareDir(originalShare || "");
  });

  it("writes one request per key and re-asks without duplicating", async function () {
    const share = tempShare("write");
    api().setShareDir(share);

    const first = await api().createRequests(
      [{ key: "AAAA0001", filename: "a.pdf" }],
      "dev-x",
      "HOST-X",
    );
    assert.equal(first, 1);

    const before = await api().listRequests();
    assert.equal(before.length, 1);
    assert.equal(before[0].key, "AAAA0001");
    assert.equal(before[0].fromLabel, "HOST-X");

    // Asking again for the same key must refresh, not stack.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await api().createRequests([{ key: "AAAA0001" }], "dev-x", "HOST-X");
    const after = await api().listRequests();
    assert.equal(after.length, 1);
    assert.isAtLeast(Date.parse(after[0].at), Date.parse(before[0].at));

    await api().removeRequest("AAAA0001");
    assert.equal((await api().listRequests()).length, 0);
  });

  it("answers a request by staging the file, and clears the request", async function () {
    const share = tempShare("answer");
    api().setShareDir(share);

    const source = await makeSourceFile("wanted.pdf", 4096);
    const attachment = await makeAttachment(source);

    await api().createRequests(
      [{ key: attachment.key, filename: attachment.attachmentFilename }],
      "dev-asker",
      "HOST-ASKER",
    );
    assert.equal((await api().listRequests()).length, 1);

    const result = await api().processPendingRequests({ quiet: true });
    assert.equal(result.uploaded, 1);
    assert.equal(result.missing, 0);

    // The request is answered and a queue entry exists for the asker to pull.
    assert.equal((await api().listRequests()).length, 0);
    const pending = await api().listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].key, attachment.key);

    // And the receive side can still write it back into the attachment.
    const path = (await attachment.getFilePathAsync()) as string;
    await IOUtils.remove(path);
    await attachment.reload(["primaryData"]);
    assert.isFalse(await attachment.getFilePathAsync());

    const placed = await api().placeFileIntoAttachment(
      attachment,
      pending[0].filePath,
      pending[0].filename,
    );
    assert.isTrue(placed.ok, placed.error);
  });


  it("does the whole cycle from one button: answer, receive, rescan", async function () {
    const share = tempShare("sync");
    api().setShareDir(share);

    const source = await makeSourceFile("sync.pdf", 2048);
    const attachment = await makeAttachment(source);

    // The other device asks for this file.
    await api().createRequests(
      [{ key: attachment.key, filename: attachment.attachmentFilename }],
      "dev-asker",
      "HOST-ASKER",
    );

    await api().runSync();

    // The request was answered and the file staged...
    assert.equal((await api().listRequests()).length, 0);
    const pending = await api().listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].key, attachment.key);

    // ...and the scan part really ran, so the inventory is current.
    const snapshot = api().readLocalSnapshot();
    assert.isNotNull(snapshot);
    const record = (snapshot as any).attachments.find(
      (entry: any) => entry.key === attachment.key,
    );
    assert.isOk(record, "the scan must include this attachment");
    assert.equal(record.fileMode, "stored");

    await api().removeEntry(attachment.key);
  });

  it("reports 'not here' instead of leaving the asker waiting", async function () {
    const share = tempShare("missing");
    api().setShareDir(share);

    await api().createRequests(
      [{ key: "ZZZZ9999", filename: "ghost.pdf" }],
      "dev-asker",
      "HOST-ASKER",
    );

    const result = await api().processPendingRequests({ quiet: true });
    assert.equal(result.uploaded, 0);
    assert.equal(result.missing, 1);

    const answers = await api().listMissing();
    assert.equal(answers.length, 1);
    assert.equal(answers[0].key, "ZZZZ9999");
    assert.include(answers[0].reason, "没有");

    await api().clearMissing(answers.map((entry: any) => entry.key));
    assert.equal((await api().listMissing()).length, 0);
  });
});
