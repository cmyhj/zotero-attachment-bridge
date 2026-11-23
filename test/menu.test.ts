import { assert } from "chai";
import { config } from "../package.json";

const MENU_ID = "zab-send-selected";
const LABEL = "只发送选中的条目到另一台";

/**
 * The right-click entry is plain DOM work, so it can be asserted without any
 * real transfer: add it, read it back, remove it.
 */
describe("item context menu", function () {
  this.timeout(30000);

  const api = () => (Zotero as any)[config.addonInstance].api;
  const doc = () => Zotero.getMainWindows()[0].document;

  it("registers 只发送选中的条目 on the item menu", function () {
    const popup = doc().getElementById("zotero-itemmenu");
    if (!popup) {
      this.skip();
      return;
    }
    api().registerItemContextMenu();

    const menuitem = doc().getElementById(MENU_ID);
    assert.isNotNull(menuitem, "menuitem should be appended");
    assert.equal(menuitem!.getAttribute("label"), LABEL);
    assert.equal(menuitem!.parentNode, popup, "must live on the item menu");
  });

  it("does not add a duplicate on a second call", function () {
    if (!doc().getElementById("zotero-itemmenu")) {
      this.skip();
      return;
    }
    api().registerItemContextMenu();
    api().registerItemContextMenu();

    const all = doc().querySelectorAll(`#${MENU_ID}`);
    assert.equal(all.length, 1, "exactly one entry expected");
  });

  it("registers 删除选中条目的本机附件 as well", function () {
    if (!doc().getElementById("zotero-itemmenu")) {
      this.skip();
      return;
    }
    api().registerItemContextMenu();
    const item = doc().getElementById("zab-release-selected");
    assert.isNotNull(item, "release menuitem should exist");
    assert.include(item!.getAttribute("label") || "", "删除选中条目的本机附件");
  });

  it("removes both entries on unregister", function () {
    if (!doc().getElementById("zotero-itemmenu")) {
      this.skip();
      return;
    }
    api().unregisterItemContextMenu();
    assert.isNull(doc().getElementById(MENU_ID));
    assert.isNull(doc().getElementById("zab-release-selected"));
  });

  it("exposes the send-selected entry point", function () {
    assert.isFunction(api().sendSelectedToPeer);
  });
});
