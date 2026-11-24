import type {
  AttachmentComparison,
  AttachmentRecord,
  DeviceSnapshot,
} from "./inventory";
import { aggregateItemState, checkRelease } from "./inventory";
import {
  buildDiff,
  clearRemoteSnapshotStored,
  parseSnapshot,
  readLocalSnapshot,
  readRemoteSnapshotStored,
  remoteSnapshotFileName,
  stampSnapshot,
  writeLocalSnapshot,
  writeRemoteSnapshotStored,
  type DiffBucket,
} from "./archive";
import {
  getDeviceId,
  getDeviceLabel,
  getDeviceName,
  localRecordFor,
  recordsForItem,
  scanLocalAttachments,
} from "./scanner";
import {
  checkShare,
  getShareDir,
  publishSnapshot,
  readPeerSnapshot,
  setShareDir,
} from "./transport";
import {
  attachmentMd5,
  deleteAttachmentFile,
  placeFileIntoAttachment,
} from "./importFile";
import {
  applyStateTags,
  findTaggedItems,
  stateTagFor,
  stripTags,
} from "./tags";
import {
  clearMissing,
  createRequests,
  listMissing,
  listRequests,
  markMissing,
  pruneRequests,
  removeRequest,
} from "./requests";
import {
  enqueue,
  listPending,
  pruneQueue,
  pruneStale,
  queueSummary,
  removeEntry,
} from "./queue";

const PANE_ID = "zotero-attachment-bridge";
const PLUGIN_ID = "zotero-attachment-bridge@cmyhj.local";
const ROW_LIMIT = 400;

type FilterKey = "all" | "present" | DiffBucket;

type SnapshotCache = {
  local: DeviceSnapshot | null;
  remote: DeviceSnapshot | null;
  /** parentKey -> number of attachments whose file is on this device */
  localCounts: Map<string, number>;
  /** parentKey -> number of attachments whose file is on the other device */
  remoteCounts: Map<string, number>;
  loaded: boolean;
};

const cache: SnapshotCache = {
  local: null,
  remote: null,
  localCounts: new Map(),
  remoteCounts: new Map(),
  loaded: false,
};

let activeFilter: FilterKey = "all";

function countByParent(snapshot: DeviceSnapshot | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const attachment of snapshot?.attachments ?? []) {
    if (attachment.fileMode === "unavailable") {
      // A registered-but-missing file is not a local copy.
      continue;
    }
    const parent = attachment.parentKey || `standalone:${attachment.key}`;
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  return counts;
}

/** Load both snapshots once and derive the per-item counts the column needs. */
function ensureCache(): SnapshotCache {
  if (!cache.loaded) {
    cache.local = readLocalSnapshot();
    cache.remote = readRemoteSnapshotStored();
    cache.localCounts = countByParent(cache.local);
    cache.remoteCounts = countByParent(cache.remote);
    cache.loaded = true;
  }
  return cache;
}

function invalidateCache(): void {
  cache.loaded = false;
}

function filterMatches(row: AttachmentComparison, filter: FilterKey): boolean {
  switch (filter) {
    case "all":
      return true;
    case "present":
      return !!row.local && row.local.fileMode !== "unavailable";
    case "local-only":
      return row.distribution === "local-only";
    case "remote-only":
      return row.distribution === "remote-only";
    case "both":
      return row.distribution === "both";
    case "neither":
      return row.distribution === "neither";
    case "unknown":
      return row.distribution === "unknown";
    case "content-mismatch":
      return row.distribution === "both" && row.sameContent === false;
    default:
      return true;
  }
}

function formatSize(bytes: number | null): string {
  if (bytes === null) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
}

const BADGE_TEXT: Record<AttachmentComparison["distribution"], string> = {
  both: "双方都有",
  "local-only": "仅本机",
  "remote-only": "仅对方",
  neither: "双方都无",
  unknown: "状态未知",
};

function docOf(node: Element): Document {
  return node.ownerDocument as Document;
}

/** Header lines: who reported, when, and how many files each side holds. */
function renderStatus(node: HTMLElement): void {
  const { local, remote } = ensureCache();
  const lines: string[] = [];
  if (local) {
    const present = local.attachments.filter(
      (a) => a.fileMode !== "unavailable",
    ).length;
    lines.push(
      `本机：${local.deviceName} · 有文件 ${present} 个 · 扫描 ${formatTime(
        local.capturedAt,
      )}`,
    );
  } else {
    lines.push("本机：尚未同步，请点「同步并更新」");
  }
  if (remote) {
    const present = remote.attachments.filter(
      (a) => a.fileMode !== "unavailable",
    ).length;
    const stamp = remote.updatedAt || remote.capturedAt;
    lines.push(
      `对方：${remote.deviceName} · 有文件 ${present} 个 · 状态更新 ${formatTime(stamp)}${
        remote.writeReason === "shutdown" ? "（关机时写入）" : ""
      }`,
    );
  } else {
    lines.push("对方：尚未读取到状态，请确认共享目录与该设备是否可用");
  }
  const shareDir = getShareDir();
  lines.push(
    shareDir ? `共享目录：${shareDir}` : "共享目录：未设置（可使用下方输入框）",
  );
  node.textContent = "";
  for (const line of lines) {
    const div = docOf(node).createElement("div");
    div.textContent = line;
    div.className = "zab-status-line";
    node.appendChild(div);
  }
}

function renderFilters(node: HTMLElement, rows: AttachmentComparison[]): void {
  const doc = docOf(node);
  const local = ensureCache().local;
  const remote = ensureCache().remote;
  const diff = local ? buildDiff(local, remote) : null;
  const counts: Array<{ key: FilterKey; label: string; count: number }> = [
    { key: "all", label: "全部", count: rows.length },
    { key: "local-only", label: "仅本机", count: diff?.buckets["local-only"] ?? 0 },
    { key: "remote-only", label: "仅对方", count: diff?.buckets["remote-only"] ?? 0 },
    { key: "both", label: "双方都有", count: diff?.buckets.both ?? 0 },
    { key: "neither", label: "双方都无", count: diff?.buckets.neither ?? 0 },
    {
      key: "content-mismatch",
      label: "内容不同",
      count: diff?.buckets["content-mismatch"] ?? 0,
    },
    { key: "unknown", label: "对方未知", count: diff?.buckets.unknown ?? 0 },
  ];
  node.textContent = "";
  for (const item of counts) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = `zab-filter${activeFilter === item.key ? " active" : ""}`;
    button.textContent = `${item.label} ${item.count}`;
    button.addEventListener("click", () => {
      activeFilter = item.key;
      renderPanel(node.closest("#zab-panel") as HTMLElement);
    });
    node.appendChild(button);
  }
}

function renderRows(node: HTMLElement, rows: AttachmentComparison[]): void {
  const doc = docOf(node);
  const visible = rows.filter((row) => filterMatches(row, activeFilter));
  node.textContent = "";

  if (!rows.length) {
    const empty = doc.createElement("div");
    empty.className = "zab-empty";
    empty.textContent = "暂无可比较的附件。请先扫描本机并导入对方清单。";
    node.appendChild(empty);
    return;
  }
  if (!visible.length) {
    const empty = doc.createElement("div");
    empty.className = "zab-empty";
    empty.textContent = "当前筛选没有条目。";
    node.appendChild(empty);
    return;
  }

  for (const row of visible.slice(0, ROW_LIMIT)) {
    const record = row.local ?? row.remote;
    const wrapper = doc.createElement("div");
    wrapper.className = "zab-row";

    const badge = doc.createElement("span");
    badge.className = `zab-badge zab-badge-${row.distribution}`;
    badge.textContent = BADGE_TEXT[row.distribution];
    wrapper.appendChild(badge);

    const body = doc.createElement("div");
    body.className = "zab-row-body";

    const title = doc.createElement("div");
    title.className = "zab-row-title";
    title.textContent = record?.title || record?.filename || row.key;
    body.appendChild(title);

    const meta = doc.createElement("div");
    meta.className = "zab-row-meta";
    const parts = [
      record?.filename || "",
      formatSize(row.local?.size ?? row.remote?.size ?? null),
      row.distribution === "both" && row.sameContent === false
        ? "两边文件内容不同"
        : "",
      row.distribution === "neither"
        ? "两台都只有附件记录，文件不在任何一台"
        : "",
      row.distribution === "unknown" ? "还没读到对方状态" : "",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");
    body.appendChild(meta);

    wrapper.appendChild(body);
    node.appendChild(wrapper);
  }

  if (visible.length > ROW_LIMIT) {
    const more = doc.createElement("div");
    more.className = "zab-empty";
    more.textContent = `仅显示前 ${ROW_LIMIT} 条，共 ${visible.length} 条。`;
    node.appendChild(more);
  }
}

function renderPanel(panel: HTMLElement | null): void {
  if (!panel) {
    return;
  }
  const doc = docOf(panel);
  const status = doc.getElementById("zab-status") as HTMLElement | null;
  const filters = doc.getElementById("zab-filters") as HTMLElement | null;
  const list = doc.getElementById("zab-rows") as HTMLElement | null;

  const { local, remote } = ensureCache();
  if (status) {
    renderStatus(status);
  }
  if (!local) {
    if (filters) {
      filters.textContent = "";
    }
    if (list) {
      list.textContent = "";
    }
    return;
  }
  const rows = buildDiff(local, remote).rows;
  if (filters) {
    renderFilters(filters, rows);
  }
  if (list) {
    renderRows(list, rows);
  }
}

/** Read the peer inventory from the shared folder and cache it locally. */
async function pullPeerSnapshot(): Promise<DeviceSnapshot | null> {
  if (!getShareDir()) {
    return null;
  }
  const peer = await readPeerSnapshot();
  if (!peer) {
    return null;
  }
  writeRemoteSnapshotStored(peer.snapshot);
  invalidateCache();
  return peer.snapshot;
}

/**
 * Write this device's state into the share. Called after a scan, after a
 * transfer, and on shutdown, so the other device always reads something fresh.
 */
export async function publishOwnState(
  reason: "operation" | "shutdown" | "scan",
): Promise<void> {
  const stored = readLocalSnapshot();
  if (!stored) {
    return;
  }
  const state = stampSnapshot(stored, reason);
  writeLocalSnapshot(state);
  if (getShareDir()) {
    try {
      await publishSnapshot(state);
    } catch (error) {
      Zotero.debug(`附件管家：写入共享状态失败 ${error}`);
    }
  }
  invalidateCache();
}

/**
 * Scan this device and persist the result. Shared by the panel button and the
 * optional startup refresh so both write exactly the same snapshot shape.
 */
export async function scanAndStore(options?: {
  quiet?: boolean;
  /** Per-item progress for callers that own their own window. */
  onProgress?: (done: number, total: number) => void;
}): Promise<DeviceSnapshot | null> {
  const quiet = options?.quiet === true;
  const progress = quiet
    ? null
    : new ztoolkit.ProgressWindow(addon.data.config.addonName, {
        closeOnClick: false,
      });
  progress
    ?.createLine({ text: "正在扫描本机附件…", type: "default", progress: 0 })
    // show(0): no auto-close. The toolkit default is 5s, which closes the
    // window while a long scan/transfer is still running.
    .show(0);

  try {
    const scanned = await scanLocalAttachments({
      deviceId: getDeviceId(),
      deviceName: getDeviceName(),
      progress: (done, total) => {
        progress?.changeLine({
          text: `扫描本机附件 ${done}/${total}`,
          progress: Math.round((done / Math.max(total, 1)) * 100),
        });
        options?.onProgress?.(done, total);
      },
    });
    const snapshot = stampSnapshot(scanned, "scan");
    writeLocalSnapshot(snapshot);
    invalidateCache();
    if (getShareDir()) {
      // A share that breaks must not fail the scan: the local inventory is the
      // primary result and stays usable without any network path.
      try {
        await publishSnapshot(snapshot);
        await pullPeerSnapshot();
      } catch (error) {
        Zotero.debug(`附件管家：写入共享目录失败 ${error}`);
      }
    }

    // Keep the native tags in step with the fresh inventory.
    await autoWriteTags();
    const present = snapshot.attachments.filter(
      (a) => a.fileMode !== "unavailable",
    ).length;
    if (progress) {
      progress.changeLine({
        text: `扫描完成：本机有文件 ${present} 个，缺失 ${snapshot.attachments.length - present} 个`,
        type: "success",
        progress: 100,
      });
      progress.startCloseTimer(4000);
    } else {
      Zotero.debug(
        `附件管家：自动扫描完成，有文件 ${present} 个 / 共 ${snapshot.attachments.length} 个附件记录`,
      );
    }
    return snapshot;
  } catch (error) {
    Zotero.debug(`附件管家扫描失败: ${error}`);
    progress?.changeLine({
      text: `扫描失败：${String(error)}`,
      type: "error",
      progress: 0,
    });
    progress?.startCloseTimer(8000);
    return null;
  }
}

/** Re-render every open panel; menu actions can run without a selection. */
function renderAllPanels(): void {
  for (const win of Zotero.getMainWindows()) {
    const panel = win.document.getElementById("zab-panel") as HTMLElement | null;
    if (panel) {
      renderPanel(panel);
    }
  }
}

function confirmInMainWindow(message: string): boolean {
  try {
    return Boolean(Zotero.getMainWindow().confirm(message));
  } catch {
    return false;
  }
}

/**
 * On startup, read the other device's latest state so the panel is accurate
 * without waiting for a scan.
 */
export async function refreshPeerOnStartup(): Promise<void> {
  if (!getShareDir()) {
    return;
  }
  try {
    await pullPeerSnapshot();
    await refreshQueueLine();
    renderAllPanels();
  } catch (error) {
    Zotero.debug(`附件管家：启动读取对方状态失败 ${error}`);
  }
}

/**
 * On startup, read the shared queue so the user knows files are waiting even
 * before opening the item panel.
 */
export async function reportQueueOnStartup(): Promise<void> {
  if (!getShareDir()) {
    return;
  }
  // First drop leftovers from a transfer that died mid-copy (older than 30 min,
  // so an in-flight copy from the peer is left alone).
  try {
    const pruned = await pruneStale();
    if (pruned.removedEntries || pruned.removedParts) {
      Zotero.debug(
        `附件管家：清理中断残留 ${pruned.removedEntries} 条 / ${pruned.removedParts} 个临时文件`,
      );
    }
  } catch (error) {
    Zotero.debug(`附件管家：清理残留失败 ${error}`);
  }

  const { count, bytes } = await queueSummary();
  if (!count) {
    return;
  }
  new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  })
    .createLine({
      text: `共享队列里有 ${count} 个待接收文件（${formatSize(bytes)}），正在自动接收`,
      type: "default",
      progress: 100,
    })
    .show()
    .startCloseTimer(10000);
  Zotero.debug(`附件管家：启动时发现 ${count} 个待接收文件`);
}

/** Queue status line: how many files are waiting to be received. */
async function refreshQueueLine(): Promise<void> {
  const { count, bytes } = await queueSummary();
  for (const win of Zotero.getMainWindows()) {
    const node = win.document.getElementById("zab-queue");
    if (!node) {
      continue;
    }
    node.textContent = getShareDir()
      ? count
        ? `队列：待接收 ${count} 个文件（${formatSize(bytes)}）`
        : "队列：空"
      : "队列：未设置共享目录";
  }
}

/**
 * Copy the given records into the shared queue, with one progress window.
 *
 * The window is opened with `show(0)` so it does not auto-close: the toolkit's
 * default 5s timer used to close it after the first file while the rest of a
 * large batch kept copying in the background.
 */
async function stageRecords(
  records: AttachmentRecord[],
  deviceName: string,
): Promise<{ ok: number; failed: string[] }> {
  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: `发送 0/${records.length}`, progress: 0 }).show(0);

  let ok = 0;
  const failed: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    let done = false;
    try {
      done = await enqueue(record, record.fingerprint, deviceName);
    } catch (error) {
      Zotero.debug(`附件管家：入队失败 ${record.key} ${error}`);
    }
    if (done) {
      ok++;
    } else {
      failed.push(record.filename || record.key);
    }
    progress.changeLine({
      text: `发送 ${index + 1}/${records.length}（${ok} 成功${
        failed.length ? `，${failed.length} 失败` : ""
      }）`,
      progress: Math.round(((index + 1) / records.length) * 100),
    });
  }
  progress.changeLine({
    text: `已放入队列 ${ok} 个${failed.length ? `，失败 ${failed.length} 个` : ""}`,
    type: failed.length ? "fail" : "success",
    progress: 100,
  });
  progress.startCloseTimer(5000);

  await refreshQueueLine();
  await publishOwnState("operation");
  renderAllPanels();
  return { ok, failed };
}

/**
 * One button for the whole housekeeping cycle: answer the other device's
 * requests, take whatever is waiting in the queue, then rescan and republish —
 * which also refreshes the native tags.
 */
export async function runSync(): Promise<void> {
  if (!getShareDir()) {
    ztoolkit.getGlobal("alert")("请先设置共享目录。");
    return;
  }

  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: "同步并更新…", progress: 5 }).show(0);

  try {
    // 1. Take whatever the other device put in the queue. Receiving first keeps
    //    our own uploads (step 2) in the queue for the peer to collect.
    progress.changeLine({ text: "接收队列文件…", progress: 20 });
    try {
      await receiveAll({ auto: true });
    } catch (error) {
      Zotero.debug(`附件管家：接收失败 ${error}`);
    }

    // 2. Answer the other device's requests: it may be waiting right now.
    progress.changeLine({ text: "回应对方请求…", progress: 45 });
    let answered = { uploaded: 0, missing: 0 };
    try {
      answered = await processPendingRequests({ quiet: true });
    } catch (error) {
      Zotero.debug(`附件管家：处理请求失败 ${error}`);
    }

    // 3. Rescan, publish this device's state, pull the peer's, refresh tags.
    progress.changeLine({ text: "扫描本机附件…", progress: 70 });
    // The scan is the slowest step, so mirror its per-item counter here instead
    // of showing a single static line.
    const snapshot = await scanAndStore({
      quiet: true,
      onProgress: (done, total) =>
        progress.changeLine({
          text: `扫描本机附件 ${done}/${total}`,
          progress: 70 + Math.round((done / Math.max(total, 1)) * 25),
        }),
    });
    await refreshPeerOnStartup();
    await refreshQueueLine();
    renderAllPanels();

    const { count } = await queueSummary();
    const scanned = snapshot?.attachments.length ?? 0;
    const present =
      snapshot?.attachments.filter((a) => a.fileMode !== "unavailable").length ??
      0;
    const parts = [
      `扫描 ${scanned} 条（有文件 ${present}）`,
      `回应请求 ${answered.uploaded} 个`,
      answered.missing ? `本机也没有 ${answered.missing} 个` : "",
      count ? `队列仍有 ${count} 个` : "队列已空",
    ].filter(Boolean);
    progress.changeLine({
      text: `同步完成：${parts.join(" · ")}`,
      type: answered.missing ? "fail" : "success",
      progress: 100,
    });
    progress.startCloseTimer(6000);
    Zotero.debug(`附件管家：同步完成 ${parts.join(" · ")}`);
  } catch (error) {
    progress.changeLine({
      text: `同步失败：${error}`,
      type: "fail",
      progress: 100,
    });
    progress.startCloseTimer(8000);
  }
}

/** Stage every "only on this device" file into the shared queue. */
async function runSend(): Promise<void> {
  if (!getShareDir()) {
    ztoolkit.getGlobal("alert")("请先设置共享目录。");
    return;
  }
  const { local, remote } = ensureCache();
  if (!local) {
    ztoolkit.getGlobal("alert")("请先点「同步并更新」扫描本机附件。");
    return;
  }
  const rows = buildDiff(local, remote).rows.filter(
    (row) =>
      row.distribution === "local-only" &&
      row.local &&
      row.local.fileMode !== "unavailable",
  );
  if (!rows.length) {
    ztoolkit.getGlobal("alert")("没有「仅本机」的文件需要发送。");
    return;
  }
  const bytes = rows.reduce((sum, row) => sum + (row.local?.size || 0), 0);
  if (
    !confirmInMainWindow(
      `将把 ${rows.length} 个文件（${formatSize(bytes)}）放进共享目录的队列，由另一台设备接收。\n\n继续？`,
    )
  ) {
    return;
  }

  const { failed } = await stageRecords(
    rows.map((row) => row.local!),
    local.deviceName,
  );
  if (failed.length) {
    ztoolkit.getGlobal("alert")(
      `失败 ${failed.length} 个：\n${failed.slice(0, 5).join("\n")}`,
    );
  }
}

/**
 * Send only the items selected in the library list (multi-select supported).
 * Unlike the bulk button this ignores the 仅本机 classification, so one paper
 * can be pushed deliberately even when the peer has an older copy.
 */
export async function sendSelectedToPeer(): Promise<void> {
  if (!getShareDir()) {
    ztoolkit.getGlobal("alert")("请先设置共享目录。");
    return;
  }
  const pane = Zotero.getActiveZoteroPane();
  const items = (pane?.getSelectedItems() ?? []) as Zotero.Item[];
  if (!items.length) {
    ztoolkit.getGlobal("alert")("请先在文献列表里选中条目。");
    return;
  }

  const collected = new Map<string, AttachmentRecord>();
  const skipped: string[] = [];
  for (const item of items) {
    if (item.isAttachment()) {
      const record = await localRecordFor(item);
      if (record) {
        collected.set(record.key, record);
      } else {
        skipped.push(`${item.attachmentFilename || item.key}：本机没有文件`);
      }
      continue;
    }
    if (!item.isRegularItem()) {
      continue;
    }
    const records = await recordsForItem(item);
    if (!records.length) {
      skipped.push(`${item.getField("title") || item.key}：没有可发送的文件`);
    }
    for (const record of records) {
      collected.set(record.key, record);
    }
  }

  const records = [...collected.values()];
  if (!records.length) {
    ztoolkit.getGlobal("alert")(
      `选中的条目里没有可发送的文件。\n${skipped.slice(0, 6).join("\n")}`,
    );
    return;
  }

  const bytes = records.reduce((sum, record) => sum + (record.size || 0), 0);
  if (
    !confirmInMainWindow(
      `将把选中的 ${records.length} 个文件（${formatSize(bytes)}）放进共享目录的队列，由另一台设备接收。${
        skipped.length ? `\n\n另有 ${skipped.length} 项跳过（本机没有文件）。` : ""
      }\n\n继续？`,
    )
  ) {
    return;
  }

  const deviceName = ensureCache().local?.deviceName || getDeviceName();
  const { failed } = await stageRecords(records, deviceName);
  if (failed.length) {
    ztoolkit.getGlobal("alert")(
      `失败 ${failed.length} 个：\n${failed.slice(0, 5).join("\n")}`,
    );
  }
}

/** Turn a pair of snapshots into one tag assignment per item. */
function computeTagAssignments(
  local: DeviceSnapshot,
  remote: DeviceSnapshot,
): { assignments: Map<number, string>; counts: Record<string, number>; missing: number } {
  const localLabel = local.deviceLabel || getDeviceLabel();
  const remoteLabel = remote.deviceLabel || "另一台";

  // One state per paper, decided by the paper bodies (PDF/EPUB/CAJ/DJVU), so an
  // HTML snapshot present on both sides cannot mask a PDF that is only on one.
  const groups = new Map<string, AttachmentComparison[]>();
  for (const row of buildDiff(local, remote).rows) {
    const key = row.local?.parentKey || row.remote?.parentKey || row.key;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(row);
    } else {
      groups.set(key, [row]);
    }
  }

  const libraryID = Zotero.Libraries.userLibraryID;
  const assignments = new Map<number, string>();
  const counts: Record<string, number> = {};
  let missing = 0;

  for (const [key, rows] of groups) {
    const distribution = aggregateItemState(rows);
    const tag = stateTagFor(distribution, localLabel, remoteLabel);
    if (!tag) {
      continue;
    }
    const item = Zotero.Items.getByLibraryAndKey(libraryID, key) as
      | Zotero.Item
      | false;
    if (!item) {
      missing++;
      continue;
    }
    assignments.set(item.id, tag);
    counts[tag] = (counts[tag] || 0) + 1;
  }
  return { assignments, counts, missing };
}

/** Apply the tags silently; used after every scan when the pref is on. */
async function autoWriteTags(): Promise<void> {
  const prefKey = `${addon.data.config.prefsPrefix}.autoTagAfterScan`;
  if (!Zotero.Prefs.get(prefKey, true)) {
    return;
  }
  const { local, remote } = ensureCache();
  // Without the other device's state every item would be "unknown": writing
  // tags then would wipe correct labels with guesses.
  if (!local || !remote) {
    return;
  }
  try {
    const { assignments } = computeTagAssignments(local, remote);
    if (!assignments.size) {
      return;
    }
    const { changed } = await applyStateTags(assignments);
    if (changed) {
      Zotero.debug(`附件管家：扫描后自动更新状态标签 ${changed} 条`);
    }
  } catch (error) {
    Zotero.debug(`附件管家：自动写标签失败 ${error}`);
  }
}

/**
 * Write the distribution into native tags (`ZAB/*`), which is the only way the
 * state can be used by Zotero's own tag selector, 高级搜索 and saved searches.
 *
 * Tags name the machine holding the file (`ZAB/仅在<hostname>`), never "本机" or
 * "对方": tags sync, so device-relative wording would produce contradictory
 * labels on the same item after the two devices each wrote their own view.
 */
async function runWriteTags(): Promise<void> {
  const { local, remote } = ensureCache();
  if (!local) {
    ztoolkit.getGlobal("alert")("请先点「同步并更新」扫描本机附件。");
    return;
  }
  if (!remote) {
    ztoolkit.getGlobal("alert")("还没读到对方状态，先点「保存并同步」刷新。");
    return;
  }

  const { assignments, counts, missing } = computeTagAssignments(local, remote);
  if (!assignments.size) {
    ztoolkit.getGlobal("alert")(
      `没有可标记的条目${missing ? `（${missing} 个附件找不到对应条目）` : ""}。`,
    );
    return;
  }

  const summary = Object.entries(counts)
    .map(([tag, n]) => `${tag} ${n} 条`)
    .join("\n");
  if (
    !confirmInMainWindow(
      `将给 ${assignments.size} 条文献写入状态标签（只看论文本体，忽略网页快照）：\n${summary}\n\n` +
        `标签会同步到 zotero.org，之后可用原生标签筛选器/高级搜索使用；` +
        `随时可用「清除状态标签」删除。\n\n继续？`,
    )
  ) {
    return;
  }

  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: "写入状态标签…", progress: 30 }).show(0);
  const { changed, skipped } = await applyStateTags(assignments);
  progress.changeLine({
    text: `已写标签 ${changed} 条${skipped ? `，跳过 ${skipped} 条` : ""}`,
    type: "success",
    progress: 100,
  });
  progress.startCloseTimer(4000);
  invalidateCache();
  renderAllPanels();
}

async function runClearTags(): Promise<void> {
  const ids = await findTaggedItems();
  if (!ids.length) {
    ztoolkit.getGlobal("alert")("没有找到本插件写入的状态标签。");
    return;
  }
  if (
    !confirmInMainWindow(
      `将从 ${ids.length} 条文献上删除 ZAB/* 状态标签？\n（只删这些标签，不动其它标签和文件）`,
    )
  ) {
    return;
  }
  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: "清除状态标签…", progress: 30 }).show(0);
  const changed = await stripTags(ids);
  progress.changeLine({
    text: `已清除 ${changed} 条`,
    type: "success",
    progress: 100,
  });
  progress.startCloseTimer(4000);
  invalidateCache();
  renderAllPanels();
}

/** Fetch queued files into their existing attachments, then clear the queue. */
async function receiveAll(options?: { auto?: boolean }): Promise<void> {
  const auto = options?.auto === true;
  if (!getShareDir()) {
    if (!auto) {
      ztoolkit.getGlobal("alert")("请先设置共享目录。");
    }
    return;
  }
  const entries = await listPending();
  if (!entries.length) {
    if (!auto) {
      ztoolkit.getGlobal("alert")("队列里没有待接收的文件。");
    }
    return;
  }
  const bytes = entries.reduce((sum, entry) => sum + (entry.size || 0), 0);
  const preview = entries
    .slice(0, 8)
    .map((entry) => `· ${entry.filename}`)
    .join("\n");
  if (
    !auto &&
    !confirmInMainWindow(
      `队列中有 ${entries.length} 个文件（${formatSize(bytes)}）：\n${preview}${
        entries.length > 8 ? "\n…" : ""
      }\n\n接收并写入本机 Zotero？`,
    )
  ) {
    return;
  }

  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: `接收 0/${entries.length}`, progress: 0 }).show(0);

  let imported = 0;
  let already = 0;
  let ownUploads = 0;
  const problems: string[] = [];
  // An entry this device staged is waiting for the peer, not for us: taking it
  // back would empty the queue and leave the other side with nothing.
  const selfName = ensureCache().local?.deviceName || getDeviceName();

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.from && entry.from === selfName) {
      ownUploads++;
      continue;
    }
    const item = (await Zotero.Items.getByLibraryAndKeyAsync(
      Zotero.Libraries.userLibraryID,
      entry.key,
    )) as Zotero.Item | false;

    if (!item || !item.isAttachment()) {
      problems.push(`${entry.filename}：本机没有对应的附件记录`);
      continue;
    }

    // Presence must mean a real file on disk: a stored attachment whose file
    // is missing still resolves to a path in the database.
    const existingRecord = await localRecordFor(item);
    if (existingRecord?.localPath) {
      const md5 = await attachmentMd5(item);
      if (!entry.md5 || (md5 && md5 === entry.md5)) {
        // Already identical here; the queue copy is redundant.
        await removeEntry(entry.key);
        already++;
      } else {
        problems.push(`${entry.filename}：本机已有不同内容的文件，未覆盖`);
      }
      continue;
    }

    const placed = await placeFileIntoAttachment(
      item,
      entry.filePath,
      entry.filename,
    );
    if (!placed.ok) {
      problems.push(`${entry.filename}：${placed.error}`);
      continue;
    }
    const md5 = await attachmentMd5(item);
    if (entry.md5 && md5 && md5 !== entry.md5) {
      problems.push(`${entry.filename}：MD5 校验不一致，队列文件已保留`);
      continue;
    }
    await removeEntry(entry.key);
    imported++;

    if (index % 2 === 0 || index === entries.length - 1) {
      progress.changeLine({
        text: `接收 ${index + 1}/${entries.length}`,
        progress: Math.round(((index + 1) / entries.length) * 100),
      });
    }
  }

  await pruneQueue();
  progress.changeLine({
    text: `已接收 ${imported} 个${already ? `，已存在 ${already} 个` : ""}${
      ownUploads ? `，另有 ${ownUploads} 个等对方接收` : ""
    }${problems.length ? `，问题 ${problems.length} 个` : ""}`,
    type: problems.length ? "fail" : "success",
    progress: 100,
  });
  progress.startCloseTimer(6000);

  // Local presence changed, so refresh the inventory without a progress window.
  await scanAndStore({ quiet: true });
  await publishOwnState("operation");
  await refreshQueueLine();
  if (problems.length) {
    // Auto mode is silent except for a log line; the panel shows the details on
    // the next render, and a modal at startup would be hostile.
    if (auto) {
      Zotero.debug(
        `附件管家：自动接收完成，${problems.length} 个未处理：${problems
          .slice(0, 3)
          .join("；")}`,
      );
    } else {
      ztoolkit.getGlobal("alert")(
        `有 ${problems.length} 个未处理：\n${problems.slice(0, 6).join("\n")}`,
      );
    }
  }
  renderAllPanels();
}

/**
 * Startup entry point: pick up anything the other device queued, without asking.
 * Content conflicts are still skipped, never overwritten.
 */
export async function autoReceiveOnStartup(): Promise<void> {
  try {
    await receiveAll({ auto: true });
  } catch (error) {
    Zotero.debug(`附件管家：自动接收失败 ${error}`);
  }
}

async function runShareSave(doc: Document): Promise<void> {
  const input = doc.getElementById("zab-share-dir") as HTMLInputElement | null;
  const value = (input?.value || "").trim();
  setShareDir(value);
  if (!value) {
    ztoolkit.getGlobal("alert")("已清除共享目录设置。");
    renderAllPanels();
    return;
  }
  const status = await checkShare();
  if (!status.ok) {
    ztoolkit.getGlobal("alert")(`${status.message}\n\n请确认目录存在且两台设备都能访问。`);
    renderAllPanels();
    return;
  }
  const peer = await pullPeerSnapshot();
  ztoolkit.getGlobal("alert")(
    peer
      ? `共享目录可用，已读取对方清单：${peer.deviceName}（${peer.attachments.length} 条记录）`
      : "共享目录可用，但还没有对方的清单。请在那台设备上扫描并保存同一个目录。",
  );
  renderAllPanels();
}

function wireButton(
  doc: Document,
  id: string,
  handler: () => Promise<void>,
): void {
  const button = doc.getElementById(id);
  if (!button) {
    return;
  }
  button.addEventListener("click", () => {
    void handler();
  });
}

export function registerItemPaneSection(): void {
  // Registering twice (reload) would duplicate the panel; the manager keeps
  // the first registration, so guard explicitly.
  Zotero.ItemPaneManager.registerSection({
    paneID: PANE_ID,
    pluginID: PLUGIN_ID,
    header: {
      l10nID: "zoteroattachmentbridge-item-section-head-text",
      icon: `chrome://${addon.data.config.addonRef}/content/icons/icon-16.png`,
    },
    sidenav: {
      l10nID: "zoteroattachmentbridge-item-section-sidenav-tooltip",
      icon: `chrome://${addon.data.config.addonRef}/content/icons/icon-32.png`,
    },
    bodyXHTML: `
      <div xmlns="http://www.w3.org/1999/xhtml" id="zab-panel" class="zab-panel">
        <div id="zab-status" class="zab-status"></div>
        <div id="zab-queue" class="zab-status-line"></div>
        <div class="zab-actions">
          <button type="button" id="zab-sync">同步并更新</button>
          <button type="button" id="zab-send">发送仅本机文件</button>
        </div>
        <div class="zab-actions zab-actions-secondary">
          <button type="button" id="zab-tags-write">写入状态标签</button>
          <button type="button" id="zab-tags-clear">清除状态标签</button>
        </div>
        <div class="zab-share">
          <input type="text" id="zab-share-dir" placeholder="共享目录，例如 \\\\192.168.1.10\\ZoteroShare" />
          <button type="button" id="zab-share-save">保存并同步</button>
        </div>
        <div id="zab-filters" class="zab-filters"></div>
        <div id="zab-rows" class="zab-rows"></div>
      </div>
    `,
    onInit: ({ body }) => {
      const doc = body.ownerDocument as Document;
      wireButton(doc, "zab-sync", runSync);
      const shareButton = doc.getElementById("zab-share-save");
      shareButton?.addEventListener("click", () => {
        void runShareSave(doc);
      });
      wireButton(doc, "zab-send", runSend);
      wireButton(doc, "zab-tags-write", runWriteTags);
      wireButton(doc, "zab-tags-clear", runClearTags);
    },
    onRender: ({ body }) => {
      const doc = body.ownerDocument as Document;
      const input = doc.getElementById("zab-share-dir") as HTMLInputElement | null;
      if (input && doc.activeElement !== input) {
        input.value = getShareDir();
      }
      renderPanel(body as unknown as HTMLElement);
      void refreshQueueLine();
      return true;
    },
    onAsyncRender: ({ body }) => {
      renderPanel(body as unknown as HTMLElement);
    },
  });
}

export function registerItemListColumn(): void {
  Zotero.ItemTreeManager.registerColumns({
    pluginID: PLUGIN_ID,
    dataKey: "zab-files",
    label: "附件分布",
    // Only the main item tree; `defaultIn` is deprecated in newer Zotero.
    enabledTreeIDs: ["main"],
    dataProvider: (item: Zotero.Item) => {
      if (!item || !item.isRegularItem()) {
        return "";
      }
      const { local, remote, localCounts, remoteCounts, loaded } = ensureCache();
      if (!loaded || !local) {
        return "";
      }
      const mine = localCounts.get(item.key) ?? 0;
      const theirs = remoteCounts.get(item.key) ?? 0;
      if (!mine && !theirs) {
        return "";
      }
      if (mine === theirs) {
        return "双方";
      }
      return mine > theirs ? `本机 +${mine - theirs}` : `对方 +${theirs - mine}`;
    },
  });
}

/** Exposed for the preferences pane / debugging. */
export async function recordForSingleItem(
  item: Zotero.Item,
): Promise<string> {
  const record = await localRecordFor(item);
  return record
    ? `${record.title} · ${record.filename} · ${formatSize(record.size)}`
    : "本机没有这个附件的文件";
}

/**
 * Delete the local file of the selected items' attachments, keeping the
 * attachment records, but only where the other device provably holds the same
 * file. This is the "release the local copy" step: the record survives, so the
 * PDF can be pulled back with 「只发送选中的条目」 from the other machine.
 */
export async function releaseSelectedAttachments(): Promise<void> {
  if (!getShareDir()) {
    ztoolkit.getGlobal("alert")("请先设置共享目录：验证对方有副本必须读它的状态。");
    return;
  }
  const { local, remote } = ensureCache();
  if (!local) {
    ztoolkit.getGlobal("alert")("请先点「同步并更新」扫描本机附件。");
    return;
  }
  if (!remote) {
    ztoolkit.getGlobal("alert")("还没读到对方状态，不敢删。先点「保存并同步」。");
    return;
  }

  const pane = Zotero.getActiveZoteroPane();
  const items = (pane?.getSelectedItems() ?? []) as Zotero.Item[];
  if (!items.length) {
    ztoolkit.getGlobal("alert")("请先在文献列表里选中条目。");
    return;
  }

  // Same selection semantics as sending: regular items expand to their
  // attachments, attachment items stand for themselves.
  const records = new Map<string, AttachmentRecord>();
  for (const item of items) {
    if (item.isAttachment()) {
      const record = await localRecordFor(item);
      if (record) {
        records.set(record.key, record);
      }
      continue;
    }
    if (!item.isRegularItem()) {
      continue;
    }
    for (const record of await recordsForItem(item)) {
      records.set(record.key, record);
    }
  }

  if (!records.size) {
    ztoolkit.getGlobal("alert")("选中的条目在本机没有文件，没什么可删的。");
    return;
  }

  const peerByKey = new Map(remote.attachments.map((a) => [a.key, a]));
  const ok: Array<{ record: AttachmentRecord; note: string }> = [];
  const blocked: string[] = [];
  for (const record of records.values()) {
    const check = checkRelease(record, peerByKey.get(record.key), true);
    if (check.ok) {
      ok.push({ record, note: check.note });
    } else {
      blocked.push(`${record.filename || record.key}：${check.reason}`);
    }
  }

  if (!ok.length) {
    ztoolkit.getGlobal("alert")(
      `没有可以删除的文件（对方没有同内容副本）。\n\n${blocked.slice(0, 8).join("\n")}`,
    );
    return;
  }

  const bytes = ok.reduce((sum, entry) => sum + (entry.record.size || 0), 0);
  const unverified = ok.filter((entry) => entry.note !== "MD5 一致").length;
  const preview = ok
    .slice(0, 5)
    .map((entry) => `· ${entry.record.filename}（${entry.note}）`)
    .join("\n");
  if (
    !confirmInMainWindow(
      `将从本机删除 ${ok.length} 个文件（${formatSize(bytes)}），**附件记录保留**。\n` +
        `这些文件在对方 <${remote.deviceLabel || remote.deviceName}> 上都有副本。\n\n` +
        `${preview}${ok.length > 5 ? "\n…" : ""}\n` +
        `${unverified ? `\n注意：其中 ${unverified} 个只校验了大小，没有 MD5。\n` : ""}` +
        `${
          blocked.length ? `\n另有 ${blocked.length} 个跳过（对方没有同内容副本）。\n` : ""
        }` +
        `\n提示：如果这个附件曾经上传到 zotero.org，之后 Zotero 同步时可能重新下载它。\n\n继续删除？`,
    )
  ) {
    return;
  }

  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  progress.createLine({ text: `删除 0/${ok.length}`, progress: 0 }).show(0);

  let deleted = 0;
  const failed: string[] = [];
  for (let index = 0; index < ok.length; index++) {
    const { record } = ok[index];
    try {
      const item = Zotero.Items.getByLibraryAndKey(
        Zotero.Libraries.userLibraryID,
        record.key,
      ) as Zotero.Item | false;
      if (!item) {
        failed.push(`${record.filename}：找不到附件条目`);
      } else {
        const result = await deleteAttachmentFile(item, record.localPath);
        if (result.ok) {
          deleted++;
        } else {
          failed.push(`${record.filename}：${result.error}`);
        }
      }
    } catch (error) {
      failed.push(`${record.filename}：${error}`);
    }
    progress.changeLine({
      text: `删除 ${index + 1}/${ok.length}（${deleted} 成功${
        failed.length ? `，${failed.length} 失败` : ""
      }）`,
      progress: Math.round(((index + 1) / ok.length) * 100),
    });
  }

  progress.changeLine({
    text: `已删除 ${deleted} 个文件${failed.length ? `，失败 ${failed.length}` : ""}`,
    type: failed.length ? "fail" : "success",
    progress: 100,
  });
  progress.startCloseTimer(5000);

  // The local inventory changed: refresh it so the panel and the peer's next
  // read reflect reality instead of the pre-delete state.
  await scanAndStore({ quiet: true });
  await publishOwnState("operation");
  renderAllPanels();

  if (failed.length || blocked.length) {
    ztoolkit.getGlobal("alert")(
      `完成：删除 ${deleted} 个。\n` +
        (failed.length ? `失败 ${failed.length}：\n${failed.slice(0, 5).join("\n")}\n` : "") +
        (blocked.length ? `跳过 ${blocked.length}：\n${blocked.slice(0, 5).join("\n")}` : ""),
    );
  }
}

/**
 * Ask the other device for the selected files.
 *
 * This device cannot copy a file it does not have, so it leaves a request in the
 * share; the device that holds the file answers it when it next opens Zotero
 * (or when the user presses 「处理对方请求」), and the normal auto-receive pulls
 * the result in.
 */
export async function requestFromPeer(): Promise<void> {
  if (!getShareDir()) {
    ztoolkit.getGlobal("alert")("请先设置共享目录。");
    return;
  }
  const pane = Zotero.getActiveZoteroPane();
  const items = (pane?.getSelectedItems() ?? []) as Zotero.Item[];
  if (!items.length) {
    ztoolkit.getGlobal("alert")("请先在文献列表里选中条目。");
    return;
  }

  const wanted: Array<{ key: string; filename?: string }> = [];
  const seen = new Set<string>();
  let haveLocally = 0;

  const consider = async (attachment: Zotero.Item) => {
    if (!attachment.isAttachment() || attachment.isNote()) {
      return;
    }
    if (seen.has(attachment.key)) {
      return;
    }
    seen.add(attachment.key);
    const local = await localRecordFor(attachment);
    if (local) {
      haveLocally++;
      return;
    }
    wanted.push({
      key: attachment.key,
      filename: attachment.attachmentFilename || undefined,
    });
  };

  for (const item of items) {
    if (item.isAttachment()) {
      await consider(item);
      continue;
    }
    if (!item.isRegularItem()) {
      continue;
    }
    for (const attachmentID of item.getAttachments()) {
      const attachment = Zotero.Items.get(attachmentID);
      if (attachment) {
        await consider(attachment);
      }
    }
  }

  if (!wanted.length) {
    ztoolkit.getGlobal("alert")(
      `选中的条目本机都有文件，不需要请求。${
        haveLocally ? `（本机已有 ${haveLocally} 个）` : ""
      }`,
    );
    return;
  }

  const preview = wanted
    .slice(0, 5)
    .map((entry) => `· ${entry.filename || entry.key}`)
    .join("\n");
  if (
    !confirmInMainWindow(
      `将向另一台申请 ${wanted.length} 个文件：\n${preview}${
        wanted.length > 5 ? "\n…" : ""
      }\n\n另一台下次打开 Zotero（或点「处理对方请求」）就会上传到共享目录，本机随后自动接收。`,
    )
  ) {
    return;
  }

  const written = await createRequests(wanted, getDeviceId(), getDeviceLabel());
  await publishOwnState("operation");
  ztoolkit.getGlobal("alert")(
    `已提交 ${written} 个请求。\n等到另一台打开 Zotero 后，文件会自动出现在本机。`,
  );
  renderAllPanels();
}

/**
 * Answer the requests left by the other device: upload what we have, and say so
 * when we do not have it, so the asking side is not left waiting forever.
 */
export async function processPendingRequests(options?: {
  quiet?: boolean;
}): Promise<{ uploaded: number; missing: number }> {
  const quiet = options?.quiet === true;
  const result = { uploaded: 0, missing: 0 };
  if (!getShareDir()) {
    return result;
  }

  let requests;
  try {
    await pruneRequests();
    requests = await listRequests();
  } catch (error) {
    Zotero.debug(`附件管家：读取请求失败 ${error}`);
    return result;
  }
  if (!requests.length) {
    return result;
  }

  const progress = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: false,
  });
  if (!quiet) {
    progress
      .createLine({ text: `处理请求 0/${requests.length}`, progress: 0 })
      .show(0);
  }

  const deviceName = ensureCache().local?.deviceName || getDeviceName();
  for (let index = 0; index < requests.length; index++) {
    const request = requests[index];
    const item = Zotero.Items.getByLibraryAndKey(
      Zotero.Libraries.userLibraryID,
      request.key,
    ) as Zotero.Item | false;
    const record = item ? await localRecordFor(item) : null;
    if (record) {
      const queued = await enqueue(record, record.fingerprint, deviceName);
      if (queued) {
        result.uploaded++;
        await removeRequest(request.key);
      }
    } else {
      await markMissing(request.key, deviceName, "这台没有这个文件");
      await removeRequest(request.key);
      result.missing++;
    }
    if (!quiet) {
      progress.changeLine({
        text: `处理请求 ${index + 1}/${requests.length}`,
        progress: Math.round(((index + 1) / requests.length) * 100),
      });
    }
  }

  if (!quiet) {
    progress.changeLine({
      text: `已上传 ${result.uploaded} 个${
        result.missing ? `，${result.missing} 个本机也没有` : ""
      }`,
      type: result.missing ? "fail" : "success",
      progress: 100,
    });
    progress.startCloseTimer(5000);
  }

  if (result.uploaded) {
    await refreshQueueLine();
    await publishOwnState("operation");
    renderAllPanels();
  }
  Zotero.debug(
    `附件管家：处理请求 上传 ${result.uploaded} / 缺失 ${result.missing}`,
  );
  return result;
}

/** Tell the user when the other device answered "I don't have that one". */
export async function reportMissingAnswers(): Promise<void> {
  if (!getShareDir()) {
    return;
  }
  const answers = await listMissing();
  if (!answers.length) {
    return;
  }
  const names = answers.slice(0, 8).map((entry) => `· ${entry.key}`);
  ztoolkit.getGlobal("alert")(
    `对方回复：有 ${answers.length} 个请求的文件它也没有。\n${names.join("\n")}${
      answers.length > 8 ? "\n…" : ""
    }`,
  );
  await clearMissing(answers.map((entry) => entry.key));
}

const MENU_ID = "zab-send-selected";
const MENU_RELEASE_ID = "zab-release-selected";
const MENU_REQUEST_ID = "zab-request-selected";

/** Add 「只发送选中的条目」 to the item context menu of every main window. */
export function registerItemContextMenu(): void {
  for (const win of Zotero.getMainWindows()) {
    const doc = win.document;
    const popup = doc.getElementById("zotero-itemmenu");
    if (!popup || doc.getElementById(MENU_ID)) {
      continue;
    }
    const menuitem = (doc as any).createXULElement("menuitem");
    menuitem.id = MENU_ID;
    menuitem.setAttribute("label", "只发送选中的条目到另一台");
    menuitem.addEventListener("command", () => {
      void sendSelectedToPeer();
    });
    popup.appendChild(menuitem);

    if (!doc.getElementById(MENU_RELEASE_ID)) {
      const release = (doc as any).createXULElement("menuitem");
      release.id = MENU_RELEASE_ID;
      release.setAttribute("label", "删除选中条目的本机附件（保留记录）");
      release.addEventListener("command", () => {
        void releaseSelectedAttachments();
      });
      popup.appendChild(release);
    }

    if (!doc.getElementById(MENU_REQUEST_ID)) {
      const request = (doc as any).createXULElement("menuitem");
      request.id = MENU_REQUEST_ID;
      request.setAttribute("label", "从另一台取回选中文件（请求上传）");
      request.addEventListener("command", () => {
        void requestFromPeer();
      });
      popup.appendChild(request);
    }
  }
}

export function unregisterItemContextMenu(): void {
  for (const win of Zotero.getMainWindows()) {
    win.document.getElementById(MENU_ID)?.remove();
    win.document.getElementById(MENU_RELEASE_ID)?.remove();
    win.document.getElementById(MENU_REQUEST_ID)?.remove();
  }
}
