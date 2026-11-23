import { assert } from "chai";
import { config } from "../package.json";

/**
 * Tags are how the cross-device state reaches Zotero's own filter UI, so they
 * must be reversible: written, replaced (never accumulated), and removable.
 */
describe("state tags", function () {
  this.timeout(120000);

  const api = () => (Zotero as any)[config.addonInstance].api;
  const created: number[] = [];

  async function makeItem(): Promise<Zotero.Item> {
    const item = new Zotero.Item("journalArticle");
    item.setField("title", `ZAB tag test ${Date.now()}`);
    await item.saveTx();
    created.push(item.id);
    return item;
  }

  afterEach(async function () {
    if (created.length) {
      await api().stripTags(created);
      for (const id of created) {
        const item = Zotero.Items.get(id);
        if (item) {
          await item.eraseTx();
        }
      }
      created.length = 0;
    }
  });

  it("names tags absolutely, so both devices agree after sync", function () {
    const local = "HOST-A";
    const remote = "HOST-B";
    assert.equal(api().stateTagFor("both", local, remote), "ZAB/两台都有");
    assert.equal(api().stateTagFor("neither", local, remote), "ZAB/两台都无");
    assert.equal(api().stateTagFor("local-only", local, remote), "ZAB/仅在HOST-A");
    // The same one-sided item must read the same from the other device.
    assert.equal(api().stateTagFor("remote-only", local, remote), "ZAB/仅在HOST-B");
    assert.equal(
      api().stateTagFor("remote-only", remote, local),
      api().stateTagFor("local-only", local, remote),
    );
    assert.isNull(api().stateTagFor("unknown", local, remote));
  });


  it("writes tags automatically after a scan when the pref is on", async function () {
    const api = () => (Zotero as any)[config.addonInstance].api;
    const share = PathUtils.join(
      Zotero.getTempDirectory().path,
      `zab-auto-${Date.now()}`,
    );
    const originalShare = api().getShareDir();
    const prefKey = `${config.prefsPrefix}.autoTagAfterScan`;
    const originalPref = Zotero.Prefs.get(prefKey, true);

    try {
      api().setShareDir(share);
      Zotero.Prefs.set(prefKey, true, true);

      // A real attachment so this device provably has the file.
      const srcDir = PathUtils.join(
        Zotero.getTempDirectory().path,
        `zab-auto-src-${Date.now()}`,
      );
      await IOUtils.makeDirectory(srcDir, { createAncestors: true });
      const source = PathUtils.join(srcDir, "auto.pdf");
      await IOUtils.write(source, new Uint8Array(256).fill(67));

      const parent = new Zotero.Item("journalArticle");
      parent.setField("title", `ZAB auto tag ${Date.now()}`);
      await parent.saveTx();
      await Zotero.Attachments.importFromFile({
        file: source,
        parentItemID: parent.id,
        libraryID: Zotero.Libraries.userLibraryID,
      });
      created.push(parent.id);

      // The peer published an empty inventory: it has nothing.
      await api().publishSnapshot({
        schema: 1,
        deviceId: "peer-device",
        deviceName: "peer",
        deviceLabel: "HOST-PEER",
        capturedAt: new Date().toISOString(),
        attachments: [],
      });

      await api().scanAndStore({ quiet: true });

      const local = api().readLocalSnapshot();
      const label = local.deviceLabel || "本机";
      const tags = (Zotero.Items.get(parent.id)!.getTags() as Array<{
        tag: string;
      }>).map((entry) => entry.tag);

      assert.include(
        tags,
        `ZAB/仅在${label}`,
        "the paper exists only here, so the tag must say so",
      );
    } finally {
      api().setShareDir(originalShare || "");
      if (typeof originalPref === "boolean") {
        Zotero.Prefs.set(prefKey, originalPref, true);
      }
    }
  });

  it("writes one tag per item and replaces the old state", async function () {
    const item = await makeItem();
    const assignments = new Map<number, string>();
    assignments.set(item.id, "ZAB/仅在HOST-A");

    const first = await api().applyStateTags(assignments);
    assert.equal(first.changed, 1);
    assert.isTrue(
      (item.getTags() as Array<{ tag: string }>).some(
        (t) => t.tag === "ZAB/仅在HOST-A",
      ),
    );

    // Same state again: no write, no sync noise.
    const again = await api().applyStateTags(assignments);
    assert.equal(again.changed, 0);

    // A new state replaces the previous tag instead of stacking.
    assignments.set(item.id, "ZAB/两台都有");
    const second = await api().applyStateTags(assignments);
    assert.equal(second.changed, 1);
    const tags = (item.getTags() as Array<{ tag: string }>)
      .map((t) => t.tag)
      .filter((name) => name.startsWith("ZAB/"));
    assert.deepEqual(tags, ["ZAB/两台都有"]);
  });

  it("finds and strips its own tags without touching user tags", async function () {
    const item = await makeItem();
    item.addTag("my-own-tag", 0);
    await item.saveTx();

    const assignments = new Map<number, string>();
    assignments.set(item.id, "ZAB/仅在HOST-B");
    await api().applyStateTags(assignments);

    const tagged = await api().findTaggedItems();
    assert.include(tagged, item.id);

    const removed = await api().stripTags([item.id]);
    assert.equal(removed, 1);

    const names = (Zotero.Items.get(item.id)!.getTags() as Array<{ tag: string }>).map(
      (t) => t.tag,
    );
    assert.deepEqual(names, ["my-own-tag"], "user tag must survive");
  });
});
