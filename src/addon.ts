import { config } from "../package.json";
import { ColumnOptions, DialogHelper } from "zotero-plugin-toolkit";
import hooks from "./hooks";
import { createZToolkit } from "./utils/ztoolkit";
import {
  buildDiff,
  parseSnapshot,
  readLocalSnapshot,
  readRemoteSnapshotStored,
  writeLocalSnapshot,
} from "./modules/archive";
import {
  getDeviceId,
  getDeviceName,
  localRecordFor,
  scanLocalAttachments,
} from "./modules/scanner";
import {
  aggregateItemState,
  checkRelease,
  compareSnapshots,
  isPaperBody,
  validateSnapshot,
} from "./modules/inventory";
import {
  checkShare,
  getShareDir,
  peerFilesFor,
  publishFile,
  publishSnapshot,
  readPeerSnapshot,
  setShareDir,
} from "./modules/transport";
import {
  processPendingRequests,
  publishOwnState,
  registerItemContextMenu,
  requestFromPeer,
  releaseSelectedAttachments,
  runSync,
  scanAndStore,
  sendSelectedToPeer,
  unregisterItemContextMenu,
} from "./modules/ui";
import {
  attachmentMd5,
  deleteAttachmentFile,
  placeFileIntoAttachment,
} from "./modules/importFile";
import {
  enqueue,
  listPending,
  pruneQueue,
  pruneStale,
  queueRoot,
  queueSummary,
  removeEntry,
} from "./modules/queue";
import {
  clearMissing,
  createRequests,
  listMissing,
  listRequests,
  markMissing,
  removeRequest,
} from "./modules/requests";
import {
  applyStateTags,
  findTaggedItems,
  stateTagFor,
  stripTags,
  tagOnlyOn,
} from "./modules/tags";

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    // Env type, see build.js
    env: "development" | "production";
    initialized?: boolean;
    ztoolkit: ZToolkit;
    locale?: {
      current: any;
    };
    prefs?: {
      window: Window;
      columns: Array<ColumnOptions>;
      rows: Array<{ [dataKey: string]: string }>;
    };
    dialog?: DialogHelper;
  };
  // Lifecycle hooks
  public hooks: typeof hooks;
  // APIs
  public api: object;

  constructor() {
    this.data = {
      alive: true,
      config,
      env: __env__,
      initialized: false,
      ztoolkit: createZToolkit(),
    };
    this.hooks = hooks;
    this.api = {
      // Exposed so tests and the developer console can drive the same code the
      // panel uses, instead of re-implementing the scan.
      scan: () =>
        scanLocalAttachments({
          deviceId: getDeviceId(),
          deviceName: getDeviceName(),
        }),
      scanAndStore,
      publishOwnState,
      sendSelectedToPeer,
      releaseSelectedAttachments,
      requestFromPeer,
      processPendingRequests,
      runSync,
      registerItemContextMenu,
      unregisterItemContextMenu,
      readLocalSnapshot,
      readRemoteSnapshotStored,
      writeLocalSnapshot,
      parseSnapshot,
      validateSnapshot,
      compareSnapshots,
      aggregateItemState,
      checkRelease,
      isPaperBody,
      buildDiff,
      localRecordFor,
      getDeviceId,
      getDeviceName,
      // Shared-folder transport
      getShareDir,
      setShareDir,
      publishSnapshot,
      readPeerSnapshot,
      peerFilesFor,
      publishFile,
      checkShare,
      // Transfer queue + writing into an existing attachment
      placeFileIntoAttachment,
      attachmentMd5,
      deleteAttachmentFile,
      enqueue,
      listPending,
      removeEntry,
      pruneQueue,
      pruneStale,
      queueRoot,
      queueSummary,
      // Native tags mirroring the cross-device state
      // Pull requests
      createRequests,
      listRequests,
      removeRequest,
      markMissing,
      listMissing,
      clearMissing,
      applyStateTags,
      stripTags,
      findTaggedItems,
      stateTagFor,
      tagOnlyOn,
    };
  }
}

export default Addon;
