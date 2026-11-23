import { initLocale } from "./utils/locale";
import { createZToolkit } from "./utils/ztoolkit";
import {
  autoReceiveOnStartup,
  publishOwnState,
  refreshPeerOnStartup,
  processPendingRequests,
  registerItemContextMenu,
  registerItemListColumn,
  reportMissingAnswers,
  registerItemPaneSection,
  reportQueueOnStartup,
  scanAndStore,
  unregisterItemContextMenu,
} from "./modules/ui";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  registerItemPaneSection();
  registerItemListColumn();

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  // Mark initialized as true to confirm plugin loading status
  // outside of the plugin (e.g. scaffold testing process)
  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  // Create ztoolkit for every window
  addon.data.ztoolkit = createZToolkit();

  win.MozXULElement.insertFTLIfNeeded(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );

  const doc = win.document;
  if (!doc.getElementById(`${addon.data.config.addonRef}-style`)) {
    const link = doc.createElement("link");
    link.id = `${addon.data.config.addonRef}-style`;
    link.setAttribute("rel", "stylesheet");
    link.setAttribute(
      "href",
      `chrome://${addon.data.config.addonRef}/content/zoteroPane.css`,
    );
    doc.documentElement?.appendChild(link);
  }

  ztoolkit.log("附件管家已加载");

  const autoScanPref = `${addon.data.config.prefsPrefix}.autoScanOnStartup`;
  if (Zotero.Prefs.get(autoScanPref, true)) {
    // Keeps a shared device inventory fresh without the user clicking scan.
    void scanAndStore({ quiet: true });
  }

  // Read the transfer queue even when auto-scan is off: pending files are the
  // thing the user most needs to know about at startup.
  void reportQueueOnStartup();

  // Then take them automatically. Conflicts are skipped, never overwritten.
  const autoReceivePref = `${addon.data.config.prefsPrefix}.autoReceiveOnStartup`;
  if (Zotero.Prefs.get(autoReceivePref, true)) {
    void autoReceiveOnStartup();
  }

  // Answer anything the other device asked for before we publish our own state.
  void processPendingRequests({ quiet: true }).then(() =>
    reportMissingAnswers(),
  );

  // Finally refresh what the other device reported, so the panel is current.
  void refreshPeerOnStartup();

  // 「只发送选中的条目」 lives in the item right-click menu.
  registerItemContextMenu();
}

async function onMainWindowUnload(win: Window): Promise<void> {
  win.document.getElementById("zab-send-selected")?.remove();
  win.document.getElementById("zab-release-selected")?.remove();
  ztoolkit.unregisterAll();
}

function onShutdown(): void {
  // Last chance to tell the other device where this one stood. The write is a
  // single small file; fire it without blocking plugin teardown.
  void publishOwnState("shutdown");
  unregisterItemContextMenu();
  ztoolkit.unregisterAll();
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
};
