import type { AttachmentComparison, DeviceSnapshot } from "./inventory";
import { compareSnapshots, validateSnapshot } from "./inventory";

const LOCAL_SNAPSHOT_PREF =
  "extensions.zotero.zoteroattachmentbridge.localSnapshot";
const REMOTE_SNAPSHOT_PREF =
  "extensions.zotero.zoteroattachmentbridge.remoteSnapshot";

/** Read the last completed local scan from preferences, or null when absent. */
export function readLocalSnapshot(): DeviceSnapshot | null {
  try {
    const raw = Zotero.Prefs.get(LOCAL_SNAPSHOT_PREF, true);
    if (!raw) {
      return null;
    }
    return parseSnapshot(String(raw));
  } catch (error) {
    Zotero.debug(`附件管家读取本机清单失败: ${error}`);
    return null;
  }
}

/** Persist a completed local scan. Never throws into the scan callback. */
export function writeLocalSnapshot(snapshot: DeviceSnapshot): void {
  try {
    Zotero.Prefs.set(LOCAL_SNAPSHOT_PREF, JSON.stringify(snapshot), true);
  } catch (error) {
    Zotero.debug(`附件管家保存本机清单失败: ${error}`);
  }
}

/** The imported snapshot of the other device, kept so the panel survives a restart. */
export function readRemoteSnapshotStored(): DeviceSnapshot | null {
  try {
    const raw = Zotero.Prefs.get(REMOTE_SNAPSHOT_PREF, true);
    return raw ? parseSnapshot(String(raw)) : null;
  } catch (error) {
    Zotero.debug(`附件管家读取已导入清单失败: ${error}`);
    return null;
  }
}

export function writeRemoteSnapshotStored(snapshot: DeviceSnapshot): void {
  try {
    Zotero.Prefs.set(REMOTE_SNAPSHOT_PREF, JSON.stringify(snapshot), true);
  } catch (error) {
    Zotero.debug(`附件管家保存已导入清单失败: ${error}`);
  }
}

export function clearRemoteSnapshotStored(): void {
  try {
    Zotero.Prefs.clear(REMOTE_SNAPSHOT_PREF, true);
  } catch (error) {
    Zotero.debug(`附件管家清除已导入清单失败: ${error}`);
  }
}

/** Parse arbitrary text as a device snapshot; invalid input yields null. */
export function parseSnapshot(raw: string): DeviceSnapshot | null {
  try {
    const parsed = JSON.parse(raw);
    return validateSnapshot(parsed) ? parsed : null;
  } catch (error) {
    Zotero.debug(`附件管家解析清单失败: ${error}`);
    return null;
  }
}

/** A stable filename keeps two devices' exported copies easy to find. */
export function remoteSnapshotFileName(): string {
  return `zotero-attachment-bridge-device-snapshot.json`;
}

/**
 * Mark a snapshot as just written. `updatedAt` is what the other device uses to
 * decide which copy is freshest, so it must change on every write, not only on
 * scans.
 */
export function stampSnapshot(
  snapshot: DeviceSnapshot,
  reason: "scan" | "operation" | "shutdown",
  when: Date = new Date(),
): DeviceSnapshot {
  return {
    ...snapshot,
    updatedAt: when.toISOString(),
    writeReason: reason,
  };
}

export type DiffBucket =
  | "local-only"
  | "remote-only"
  | "both"
  | "neither"
  | "unknown"
  | "content-mismatch";

export type DiffSummary = {
  rows: AttachmentComparison[];
  buckets: Record<DiffBucket, number>;
};

/** Group the comparison into the buckets the panel filters by. */
export function buildDiff(
  local: DeviceSnapshot,
  remote: DeviceSnapshot | null,
): DiffSummary {
  const rows = compareSnapshots(local, remote);
  const buckets: Record<DiffBucket, number> = {
    "local-only": 0,
    "remote-only": 0,
    both: 0,
    neither: 0,
    unknown: 0,
    "content-mismatch": 0,
  };
  for (const row of rows) {
    if (row.distribution === "unknown") {
      buckets.unknown++;
    } else if (row.distribution === "local-only") {
      buckets["local-only"]++;
    } else if (row.distribution === "remote-only") {
      buckets["remote-only"]++;
    } else if (row.distribution === "neither") {
      buckets.neither++;
    } else if (row.distribution === "both") {
      buckets.both++;
      if (row.sameContent === false) {
        buckets["content-mismatch"]++;
      }
    }
  }
  return { rows, buckets };
}

export { compareSnapshots };
