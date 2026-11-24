import type { AttachmentRecord, DeviceSnapshot } from "./inventory";

type ProgressCallback = (completed: number, total: number) => void;

/**
 * Stable device identifier for repeated scans on one machine.
 *
 * The data directory is the most reliable local discriminator: two devices
 * syncing one library normally keep different local paths. The OS is appended
 * so a copied library on the same path on another platform cannot collide.
 */
export function getDeviceId(): string {
  const os = Zotero.isWin ? "win" : Zotero.isMac ? "mac" : "linux";
  return `${Zotero.DataDirectory.dir || ""}|${os}`
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 24);
}

/** Human-readable device label shown next to the inventory counts. */
export function getDeviceName(): string {
  return Zotero.DataDirectory.dir || "本机";
}

/**
 * Short, stable label for this machine (hostname), used in tag names.
 *
 * Tag names must read the same on both devices, otherwise each device writes
 * its own "本机/对方" wording and after sync every item carries both tags.
 */
export function getDeviceLabel(): string {
  try {
    const env = (Zotero as any).getMainWindow?.()?.Services?.env;
    const host = String(env?.get?.("COMPUTERNAME") || "").trim();
    if (host) {
      return host;
    }
  } catch {
    // Fall through to the directory-based label.
  }
  const dir = String(Zotero.DataDirectory.dir || "");
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || "本机";
}

/** Size and modification time of a file on disk, or null when unreadable. */
function statFile(path: string): { size: number; mtime: number } | null {
  try {
    const file = Zotero.File.pathToFile(path);
    if (!file) {
      return null;
    }
    const size = Number(file.fileSize);
    if (!Number.isFinite(size) || size < 0) {
      return null;
    }
    const mtime = Number(file.lastModifiedTime);
    return { size, mtime: Number.isFinite(mtime) ? mtime : 0 };
  } catch {
    return null;
  }
}

/** MD5 of the attachment file, as computed by Zotero itself. */
async function hashAttachment(item: Zotero.Item): Promise<string | null> {
  try {
    return await item.attachmentHash;
  } catch (error) {
    Zotero.debug(`附件管家：无法计算文件指纹 ${item.key} ${error}`);
    return null;
  }
}

function titleOf(item: Zotero.Item): string {
  return item.parentItem
    ? item.parentItem.getDisplayTitle()
    : item.getDisplayTitle();
}

function recordOf(
  item: Zotero.Item,
  fileMode: AttachmentRecord["fileMode"],
  stat: { size: number; mtime: number } | null,
  fingerprint: string | null,
  path: string | null,
): AttachmentRecord {
  return {
    key: item.key,
    parentKey: item.parentItemKey || null,
    title: titleOf(item),
    filename: item.attachmentFilename || "",
    contentType: item.attachmentContentType || "",
    size: stat ? stat.size : null,
    mtime: stat ? stat.mtime : null,
    fingerprint,
    fileMode,
    localPath: path,
  };
}

/**
 * Build the record for one attachment, or null when it holds no local file.
 *
 * An attachment item is not evidence of a local paper body: Zotero can keep
 * the record while the file was never downloaded, was deleted, or lives on an
 * unmounted drive. Only a file that stats successfully counts as present.
 */
export async function localRecordFor(
  item: Zotero.Item,
): Promise<AttachmentRecord | null> {
  if (!item.isAttachment() || item.isNote()) {
    return null;
  }
  if (!item.isStoredFileAttachment() && !item.isFileAttachment()) {
    return null;
  }
  const path = await item.getFilePathAsync();
  if (!path) {
    return null;
  }
  const stat = statFile(String(path));
  if (!stat) {
    return null;
  }
  return recordOf(
    item,
    item.isLinkedFileAttachment() ? "linked" : "stored",
    stat,
    await hashAttachment(item),
    String(path),
  );
}

/** Scan the library for attachments whose files exist on this machine. */
export async function scanLocalAttachments(options: {
  deviceId: string;
  deviceName: string;
  progress?: ProgressCallback;
}): Promise<DeviceSnapshot> {
  const ids = await Zotero.Items.getAll(
    Zotero.Libraries.userLibraryID,
    false,
    false,
    true,
  );
  const items = await Zotero.Items.getAsync(ids);

  // Collect the candidates first. The scan below does real disk I/O (a stat for
  // every attachment, plus the first MD5 of a large PDF can take seconds), so it
  // needs an exact total to report against — and non-attachment items must not
  // leave gaps in the counter.
  const candidates: Zotero.Item[] = [];
  for (const item of items) {
    if (!item || !item.isAttachment() || item.isNote()) {
      continue;
    }
    // Snapshots and URL-only records carry no paper body on disk, so they are
    // not part of the cross-device "does this device have the file" question.
    if (!item.isStoredFileAttachment() && !item.isFileAttachment()) {
      continue;
    }
    candidates.push(item);
  }

  const attachments: AttachmentRecord[] = [];
  options.progress?.(0, candidates.length);

  for (let index = 0; index < candidates.length; index++) {
    const item = candidates[index];
    // Report before the work as well as after: hashing a large file must not
    // leave the window showing the previous item's number.
    options.progress?.(index, candidates.length);

    const record = await localRecordFor(item);
    // Keep a marker for a registered attachment whose file is missing, so it
    // surfaces as "unavailable" instead of silently dropping out of the diff.
    attachments.push(
      record ||
        recordOf(
          item,
          item.isLinkedFileAttachment() ? "linked" : "unavailable",
          null,
          null,
          null,
        ),
    );

    options.progress?.(index + 1, candidates.length);
    if ((index + 1) % 64 === 0) {
      Zotero.debug(
        `附件管家：扫描进度 ${index + 1}/${candidates.length}`,
      );
    }
  }

  attachments.sort((a, b) => a.key.localeCompare(b.key));

  return {
    schema: 1,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
    deviceLabel: getDeviceLabel(),
    capturedAt: new Date().toISOString(),
    attachments,
  };
}

/**
 * Records for the attachments of one regular item, used by the item-pane
 * panel so a single entry can be checked without rescanning the library.
 */
export async function recordsForItem(
  item: Zotero.Item,
): Promise<AttachmentRecord[]> {
  if (!item.isRegularItem()) {
    return [];
  }
  const result: AttachmentRecord[] = [];
  for (const attachmentID of item.getAttachments()) {
    const attachment = (await Zotero.Items.getAsync(attachmentID)) as
      | Zotero.Item
      | false;
    if (!attachment) {
      continue;
    }
    const record = await localRecordFor(attachment);
    if (record) {
      result.push(record);
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}
