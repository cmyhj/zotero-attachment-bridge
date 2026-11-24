import { assert } from "chai";
import { config } from "../package.json";

type Record = {
  key: string;
  parentKey: string | null;
  title: string;
  filename: string;
  contentType: string;
  size: number | null;
  mtime: number | null;
  fingerprint: string | null;
  fileMode: "stored" | "linked" | "unavailable";
  localPath: string | null;
};

type Snapshot = {
  schema: number;
  deviceId: string;
  deviceName: string;
  capturedAt: string;
  attachments: Record[];
};

/**
 * The scaffold runs these against its own (empty) test library, so they assert
 * invariants that must hold for any library rather than a fixed file count.
 * Real-library behaviour was verified separately against a copy of the live
 * data directory, which reported 695 attachment records and 101 present files.
 */
describe("attachment inventory", function () {
  this.timeout(300000);

  const api = () => (Zotero as any)[config.addonInstance].api;

  it("scans the library and only marks files that exist", async function () {
    const snapshot: Snapshot = await api().scan();

    assert.equal(snapshot.schema, 1);
    assert.isString(snapshot.deviceId);
    assert.isNotEmpty(snapshot.deviceId);
    assert.isNumber(Date.parse(snapshot.capturedAt));
    // The label is what tag names use, so it must exist and be short.
    assert.isString((snapshot as any).deviceLabel);
    assert.isNotEmpty((snapshot as any).deviceLabel);
    assert.isBelow((snapshot as any).deviceLabel.length, 40);

    for (const record of snapshot.attachments) {
      if (record.fileMode === "unavailable") {
        // A registered attachment without a readable file must not look local.
        assert.isNull(record.localPath);
        assert.isNull(record.size);
      } else {
        assert.isString(record.localPath);
        assert.isNotEmpty(record.localPath as string);
        assert.isAbove(record.size as number, 0, `${record.key} size`);
      }
    }

    const keys = snapshot.attachments.map((a) => a.key);
    assert.deepEqual(keys, [...keys].sort((a, b) => a.localeCompare(b)));
    assert.equal(new Set(keys).size, keys.length, "duplicate attachment keys");
  });

  it("round-trips a snapshot through preferences", async function () {
    const snapshot: Snapshot = await api().scanAndStore();
    const stored = api().readLocalSnapshot() as Snapshot | null;

    assert.isNotNull(stored);
    assert.equal(stored!.deviceId, snapshot.deviceId);
    assert.equal(stored!.attachments.length, snapshot.attachments.length);
    assert.equal(stored!.capturedAt, snapshot.capturedAt);
  });

  it("compares a snapshot with itself as present on both sides", async function () {
    const snapshot: Snapshot = await api().scan();
    const diff = api().buildDiff(snapshot, snapshot);

    assert.equal(diff.buckets["local-only"], 0);
    assert.equal(diff.buckets["remote-only"], 0);
    assert.equal(diff.buckets.unknown, 0);

    const present = snapshot.attachments.filter(
      (a) => a.fileMode !== "unavailable",
    ).length;
    assert.equal(diff.buckets.both, present);

    for (const row of diff.rows) {
      if (row.distribution === "both") {
        assert.isTrue(row.sameContent !== false, `${row.key} content mismatch`);
      }
    }
  });

  it("reports unknown distribution when no remote inventory is imported", async function () {
    const snapshot: Snapshot = await api().scan();
    const diff = api().buildDiff(snapshot, null);

    assert.equal(diff.buckets.both, 0);
    assert.equal(diff.buckets["local-only"], 0);
    assert.equal(diff.buckets["remote-only"], 0);
    assert.equal(diff.buckets.unknown, diff.rows.length);
  });

  it("classifies a remote-only attachment", async function () {
    const snapshot: Snapshot = await api().scan();
    const mine = snapshot.attachments[0];

    const remote: Snapshot = {
      schema: 1,
      deviceId: "other",
      deviceName: "other",
      capturedAt: new Date().toISOString(),
      attachments: [
        {
          key: "ZZZZZZZZ",
          parentKey: "PARENT0001",
          title: "remote only",
          filename: "remote.pdf",
          contentType: "application/pdf",
          size: 10,
          mtime: 1,
          fingerprint: "deadbeef",
          fileMode: "stored",
          localPath: "C:/remote.pdf",
        },
      ],
    };

    const diff = api().buildDiff(snapshot, remote);
    const byKey = new Map(diff.rows.map((row: any) => [row.key, row]));

    assert.equal(byKey.get("ZZZZZZZZ").distribution, "remote-only");
    if (mine) {
      assert.equal(
        byKey.get(mine.key).distribution,
        mine.fileMode === "unavailable" ? "neither" : "local-only",
      );
    }
  });

  it("treats a synced record without a file as absent on that side", async function () {
    const rec = (
      key: string,
      fileMode: "stored" | "unavailable",
      size: number,
    ): Record => ({
      key,
      parentKey: "PARENT0001",
      title: key,
      filename: `${key}.pdf`,
      contentType: "application/pdf",
      size: fileMode === "unavailable" ? null : size,
      mtime: fileMode === "unavailable" ? null : 1,
      fingerprint: fileMode === "unavailable" ? null : "aa11",
      fileMode,
      localPath: fileMode === "unavailable" ? null : `C:/x/${key}.pdf`,
    });

    const local: Snapshot = {
      schema: 1,
      deviceId: "a",
      deviceName: "a",
      capturedAt: new Date().toISOString(),
      attachments: [rec("AAAA0001", "stored", 10), rec("BBBB0001", "unavailable", 10)],
    };
    const remote: Snapshot = {
      schema: 1,
      deviceId: "b",
      deviceName: "b",
      capturedAt: new Date().toISOString(),
      attachments: [rec("AAAA0001", "unavailable", 10), rec("BBBB0001", "unavailable", 10)],
    };

    const diff = api().buildDiff(local, remote);
    const byKey = new Map(diff.rows.map((row: any) => [row.key, row]));

    // Both sides have the record, only one side has the file.
    assert.equal(byKey.get("AAAA0001").distribution, "local-only");
    // Both sides have the record, neither side has the file — the case where
    // both machines used to claim 双方都有 while the PDF was missing everywhere.
    assert.equal(byKey.get("BBBB0001").distribution, "neither");
    assert.equal(diff.buckets.both, 0);
    assert.equal(diff.buckets.neither, 1);
    assert.equal(diff.buckets["local-only"], 1);
  });


  it("lets the paper body decide, not the HTML snapshot", function () {
    const rec = (
      key: string,
      filename: string,
      contentType: string,
      fileMode: "stored" | "unavailable",
    ): Record => ({
      key,
      parentKey: "PARENT0002",
      title: key,
      filename,
      contentType,
      size: fileMode === "unavailable" ? null : 100,
      mtime: fileMode === "unavailable" ? null : 1,
      fingerprint: fileMode === "unavailable" ? null : "ff00",
      fileMode,
      localPath: fileMode === "unavailable" ? null : `C:/x/${filename}`,
    });

    // Case from a real library: the PDF is only on the other machine, but
    // Zotero's HTML snapshot of the same page exists on both.
    const pdfLocal = rec("PDF00001", "paper.pdf", "application/pdf", "stored");
    const pdfRemote = rec("PDF00001", "paper.pdf", "application/pdf", "unavailable");
    const snapLocal = rec("SNP00001", "12345.html", "text/html", "stored");
    const snapRemote = rec("SNP00001", "12345.html", "text/html", "stored");
    const rows = api().compareSnapshots(
      { schema: 1, deviceId: "a", deviceName: "a", capturedAt: new Date().toISOString(), attachments: [pdfLocal, snapLocal] },
      { schema: 1, deviceId: "b", deviceName: "b", capturedAt: new Date().toISOString(), attachments: [pdfRemote, snapRemote] },
    );
    assert.equal(api().aggregateItemState(rows), "local-only", "PDF is only here");

    // Snapshot-only items still report what they have.
    const snapOnly = rows.filter((r: any) => r.key === "SNP00001");
    assert.equal(api().aggregateItemState(snapOnly), "both");
  });

  it("recognises paper bodies by type and extension", function () {
    assert.isTrue(
      api().isPaperBody({ key: "A", parentKey: null, title: "", filename: "x.pdf", contentType: "", size: 1, mtime: 1, fingerprint: null, fileMode: "stored", localPath: "C:/x.pdf" }),
    );
    assert.isTrue(
      api().isPaperBody({ key: "B", parentKey: null, title: "", filename: "y", contentType: "application/epub+zip", size: 1, mtime: 1, fingerprint: null, fileMode: "stored", localPath: "C:/y" }),
    );
    assert.isFalse(
      api().isPaperBody({ key: "C", parentKey: null, title: "", filename: "page.html", contentType: "text/html", size: 1, mtime: 1, fingerprint: null, fileMode: "stored", localPath: "C:/page.html" }),
    );
  });


  it("only allows deleting a copy the other device provably has", function () {
    const rec = (
      fileMode: "stored" | "unavailable",
      fingerprint: string | null,
      size: number | null,
    ): Record => ({
      key: "REL00001",
      parentKey: "PARENT0003",
      title: "t",
      filename: "rel.pdf",
      contentType: "application/pdf",
      size,
      mtime: 1,
      fingerprint,
      fileMode,
      localPath: fileMode === "unavailable" ? null : "C:/x/rel.pdf",
    });

    const mine = rec("stored", "aa11", 100);
    assert.isFalse(api().checkRelease(mine, null, false).ok, "unknown peer");
    assert.isFalse(
      api().checkRelease(mine, rec("unavailable", null, null), true).ok,
      "peer lacks the file",
    );
    assert.isFalse(
      api().checkRelease(mine, rec("stored", "bb22", 100), true).ok,
      "different content must not be deleted",
    );

    const same = api().checkRelease(mine, rec("stored", "aa11", 100), true);
    assert.isTrue(same.ok);
    assert.isTrue(same.ok && same.verified, "MD5 match counts as verified");

    const sizeOnly = api().checkRelease(
      rec("stored", null, 100),
      rec("stored", null, 100),
      true,
    );
    assert.isTrue(sizeOnly.ok);
    assert.isFalse(sizeOnly.ok && sizeOnly.verified, "size-only is unverified");

    assert.isFalse(
      api().checkRelease(
        rec("unavailable", null, null),
        rec("stored", "aa11", 100),
        true,
      ).ok,
      "nothing local to delete",
    );
  });


  it("reports scan progress to callers that own their own window", async function () {
    const calls: Array<[number, number]> = [];
    await api().scanAndStore({
      quiet: true,
      onProgress: (done: number, total: number) => calls.push([done, total]),
    });

    assert.isAtLeast(calls.length, 1, "the hook must fire at least once");
    const [done, total] = calls[calls.length - 1];
    assert.equal(done, total, "the last tick covers every attachment");
  });


  it("counts only attachments and reports every one of them", async function () {
    const api = () => (Zotero as any)[config.addonInstance].api;
    const dir = PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-count-${Date.now()}`,
    );
    await IOUtils.makeDirectory(dir, { createAncestors: true });

    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", `ZAB progress ${Date.now()}`);
    await parent.saveTx();

    const made: number[] = [];
    for (let i = 0; i < 5; i++) {
      const file = PathUtils.join(dir, `p${i}.pdf`);
      await IOUtils.write(file, new Uint8Array(64 + i).fill(65 + i));
      const attachment = (await Zotero.Attachments.importFromFile({
        file,
        parentItemID: parent.id,
        libraryID: Zotero.Libraries.userLibraryID,
      })) as Zotero.Item;
      made.push(attachment.id);
    }

    const ticks: Array<[number, number]> = [];
    const snapshot = await api().scanAndStore({
      quiet: true,
      onProgress: (done: number, total: number) => ticks.push([done, total]),
    });

    // The denominator must be the number of attachments, not every item in the
    // library (parents and notes used to inflate it and leave gaps).
    const totals = new Set(ticks.map(([, total]) => total));
    assert.equal(totals.size, 1, "one stable total for the whole scan");
    const total = [...totals][0];
    assert.equal(total, snapshot.attachments.length);

    // Every step must be reported, ending on the last item.
    const doneValues = ticks.map(([done]) => done);
    for (let expected = 0; expected <= total; expected++) {
      assert.include(doneValues, expected, `missing tick for ${expected}`);
    }
  });

  it("rejects a malformed remote snapshot", async function () {
    assert.isNull(api().parseSnapshot("not json"));
    assert.isNull(api().parseSnapshot(JSON.stringify({ schema: 1 })));
    assert.isNull(
      api().parseSnapshot(
        JSON.stringify({
          schema: 1,
          deviceId: "x",
          deviceName: "y",
          capturedAt: "now",
          attachments: [{ key: "A" }],
        }),
      ),
    );
  });
});
