import type { AttachmentRecord, DeviceSnapshot } from "./inventory";
import { parseSnapshot } from "./archive";
import { getDeviceId } from "./scanner";

/**
 * A shared folder (SMB / NAS / sync drive — including one reachable over a
 * ZeroTier virtual LAN) is the transport. Each device publishes under its own
 * name, so the two sides never write the same path.
 *
 * Layout:
 *   <share>/devices/<deviceId>.json        this device's inventory
 *   <share>/files/<attachmentKey>/<name>   files this device offers
 */

const SHARE_DIR_PREF = "extensions.zotero.zoteroattachmentbridge.shareDir";

export type PeerSnapshot = {
  snapshot: DeviceSnapshot;
  /** When the local copy of that JSON was last written (the share may lag). */
  fileMtime: number;
};

/** Normalize to native separators: PathUtils rejects `D:/x` on Windows. */
function nativePath(path: string): string {
  return Zotero.isWin ? path.replace(/\//g, "\\") : path;
}

export function getShareDir(): string {
  try {
    return nativePath(String(Zotero.Prefs.get(SHARE_DIR_PREF, true) || ""));
  } catch {
    return "";
  }
}

export function setShareDir(dir: string): void {
  Zotero.Prefs.set(SHARE_DIR_PREF, nativePath(dir.trim()), true);
}

function join(...parts: string[]): string {
  // PathUtils handles separators per platform; manual joining produced
  // `D:/x\y`, which IOUtils rejects with NS_ERROR_FILE_UNRECOGNIZED_PATH.
  return PathUtils.join(...parts.map((part) => part.replace(/[\\/]+$/, "")));
}

export function devicesDir(shareDir: string): string {
  return join(shareDir, "devices");
}

export function filesDir(shareDir: string, attachmentKey: string): string {
  return join(shareDir, "files", attachmentKey);
}

/** Directory listing; an unreachable share (peer offline, VPN down) is normal. */
async function listEntries(path: string): Promise<string[]> {
  try {
    const names = await IOUtils.getChildren(path, { ignoreAbsent: true });
    return names.map((name) => name.split(/[\\/]/).pop() || name);
  } catch {
    return [];
  }
}

async function ensureDir(path: string): Promise<boolean> {
  try {
    await IOUtils.makeDirectory(path, { createAncestors: true });
    return true;
  } catch (error) {
    Zotero.debug(`附件管家：无法创建目录 ${path} ${error}`);
    return false;
  }
}

/** Publish this device's inventory; false when the share is unusable. */
export async function publishSnapshot(
  snapshot: DeviceSnapshot,
): Promise<boolean> {
  const shareDir = getShareDir();
  if (!shareDir) {
    return false;
  }
  const dir = devicesDir(shareDir);
  if (!(await ensureDir(dir))) {
    return false;
  }
  try {
    // Write a temp file first so a reader never sees half a JSON document.
    const target = join(dir, `${snapshot.deviceId}.json`);
    const temp = `${target}.tmp`;
    await IOUtils.writeUTF8(temp, JSON.stringify(snapshot));
    await IOUtils.move(temp, target, { noOverwrite: false });
    return true;
  } catch (error) {
    Zotero.debug(`附件管家：写共享清单失败 ${error}`);
    return false;
  }
}

/** Newest valid inventory published by another device, or null. */
export async function readPeerSnapshot(): Promise<PeerSnapshot | null> {
  const shareDir = getShareDir();
  if (!shareDir) {
    return null;
  }
  const dir = devicesDir(shareDir);
  const ownId = getDeviceId();

  const candidates = (await listEntries(dir)).filter(
    (name) => name.toLowerCase().endsWith(".json") && name !== `${ownId}.json`,
  );

  let best: PeerSnapshot | null = null;
  for (const name of candidates) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = await IOUtils.readUTF8(path);
    } catch {
      continue;
    }
    const snapshot = parseSnapshot(raw);
    if (!snapshot || snapshot.deviceId === ownId) {
      continue;
    }
    let mtime = 0;
    try {
      mtime = Number((await IOUtils.stat(path)).lastModified);
    } catch {
      mtime = 0;
    }
    const recency = (snapshot: DeviceSnapshot) =>
      Date.parse(snapshot.updatedAt || snapshot.capturedAt) || 0;
    if (!best || recency(snapshot) > recency(best.snapshot)) {
      best = { snapshot, fileMtime: mtime };
    }
  }
  return best;
}

/** Files the peer offers for one attachment key. */
export async function peerFilesFor(
  attachmentKey: string,
): Promise<Array<{ path: string; size: number }>> {
  const shareDir = getShareDir();
  if (!shareDir) {
    return [];
  }
  const dir = filesDir(shareDir, attachmentKey);
  const result: Array<{ path: string; size: number }> = [];
  for (const name of await listEntries(dir)) {
    const path = join(dir, name);
    try {
      const stat = await IOUtils.stat(path);
      if (stat.type === "regular") {
        result.push({ path, size: Number(stat.size) });
      }
    } catch {
      continue;
    }
  }
  return result;
}

/** Copy one local attachment into the share so the peer can fetch it. */
export async function publishFile(record: AttachmentRecord): Promise<boolean> {
  const shareDir = getShareDir();
  if (!shareDir || !record.localPath || record.fileMode === "unavailable") {
    return false;
  }
  const dir = filesDir(shareDir, record.key);
  if (!(await ensureDir(dir))) {
    return false;
  }
  const name = record.filename || `${record.key}.pdf`;
  const target = join(dir, name);
  try {
    const existing = await IOUtils.stat(target).catch(() => null);
    if (existing && Number(existing.size) === record.size) {
      return true; // already published with the same size
    }
    await IOUtils.copy(record.localPath, target);
    return true;
  } catch (error) {
    Zotero.debug(`附件管家：复制文件到共享目录失败 ${record.key} ${error}`);
    return false;
  }
}

/** Whether the configured share directory is currently usable. */
export async function checkShare(): Promise<{ ok: boolean; message: string }> {
  const dir = getShareDir();
  if (!dir) {
    return { ok: false, message: "尚未设置共享目录" };
  }
  // A hand-edited prefs.js can lose its backslashes; say so instead of failing
  // with an opaque "not found".
  if (/^[A-Za-z]:[^\\/]/.test(dir)) {
    return {
      ok: false,
      message: `路径缺少分隔符：${dir}。请重新输入，例如 D:\\ZoteroShare`,
    };
  }
  try {
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    const stat = await IOUtils.stat(dir);
    if (stat.type !== "directory") {
      return { ok: false, message: "共享目录不可访问" };
    }
    return { ok: true, message: "共享目录可用" };
  } catch (error) {
    return { ok: false, message: `共享目录不可访问：${String(error)}` };
  }
}
