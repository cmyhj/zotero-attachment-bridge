/** Cross-device attachment inventory primitives.
 * This module intentionally never mutates Zotero items or files.
 */
export type AttachmentRecord = {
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

export type DeviceSnapshot = {
  schema: 1;
  deviceId: string;
  deviceName: string;
  /** Short human label (hostname), used to name state tags identically on both devices. */
  deviceLabel?: string;
  capturedAt: string;
  /** Last time this device wrote its state (scan, operation, or shutdown). */
  updatedAt?: string;
  /** Why the state was written last; handy when reading the peer's file. */
  writeReason?: "scan" | "operation" | "shutdown";
  attachments: AttachmentRecord[];
};

export type Distribution =
  | "both"
  | "local-only"
  | "remote-only"
  | "neither"
  | "unknown";

export type AttachmentComparison = {
  key: string;
  local: AttachmentRecord | null;
  remote: AttachmentRecord | null;
  distribution: Distribution;
  sameContent: boolean | null;
};

/**
 * True only when the file itself is on that device.
 * A synced attachment *record* with no file is not "present" — that mismatch is
 * exactly what makes both machines claim 双方都有 while the PDF is nowhere.
 */
export function hasFile(
  record: AttachmentRecord | null | undefined,
): record is AttachmentRecord {
  return !!record && record.fileMode !== "unavailable";
}

export function compareAttachment(
  key: string,
  local: AttachmentRecord | undefined,
  remote: AttachmentRecord | undefined,
  remoteKnown: boolean,
): AttachmentComparison {
  if (!remoteKnown) {
    return {
      key,
      local: local ?? null,
      remote: remote ?? null,
      distribution: "unknown",
      sameContent: null,
    };
  }

  const localHas = hasFile(local);
  const remoteHas = hasFile(remote);

  const distribution: Distribution = localHas
    ? remoteHas
      ? "both"
      : "local-only"
    : remoteHas
      ? "remote-only"
      : "neither";

  let sameContent: boolean | null = null;
  if (localHas && remoteHas && local && remote) {
    if (local.fingerprint && remote.fingerprint) {
      sameContent = local.fingerprint === remote.fingerprint;
    } else if (local.size !== null && remote.size !== null) {
      sameContent = local.size === remote.size;
    }
  }

  return {
    key,
    local: local ?? null,
    remote: remote ?? null,
    distribution,
    sameContent,
  };
}

export function compareSnapshots(
  local: DeviceSnapshot,
  remote: DeviceSnapshot | null,
): AttachmentComparison[] {
  const localByKey = new Map(local.attachments.map((a) => [a.key, a]));
  const remoteByKey = new Map((remote?.attachments ?? []).map((a) => [a.key, a]));
  const keys = new Set([...localByKey.keys(), ...remoteByKey.keys()]);
  return [...keys]
    .sort((a, b) => a.localeCompare(b))
    .map((key) =>
      compareAttachment(
        key,
        localByKey.get(key),
        remoteByKey.get(key),
        remote !== null,
      ),
    );
}

export function validateSnapshot(value: unknown): value is DeviceSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<DeviceSnapshot>;
  if (
    snapshot.schema !== 1 ||
    typeof snapshot.deviceId !== "string" ||
    typeof snapshot.deviceName !== "string" ||
    typeof snapshot.capturedAt !== "string" ||
    !Array.isArray(snapshot.attachments)
  ) {
    return false;
  }
  return snapshot.attachments.every(
    (a) =>
      !!a &&
      typeof a.key === "string" &&
      (a.parentKey === null || typeof a.parentKey === "string") &&
      typeof a.title === "string" &&
      typeof a.filename === "string" &&
      typeof a.contentType === "string" &&
      (a.size === null || typeof a.size === "number") &&
      (a.mtime === null || typeof a.mtime === "number") &&
      (a.fingerprint === null || typeof a.fingerprint === "string") &&
      (a.fileMode === "stored" ||
        a.fileMode === "linked" ||
        a.fileMode === "unavailable") &&
      (a.localPath === null || typeof a.localPath === "string"),
  );
}

/**
 * True for the paper body itself (PDF/EPUB/CAJ/DJVU).
 *
 * Zotero also stores an HTML snapshot of many web pages; counting those as
 * "the paper" is what made a paper whose PDF lives on the other machine look
 * like it was on both.
 */
export function isPaperBody(
  record: AttachmentRecord | null | undefined,
): boolean {
  if (!record) {
    return false;
  }
  const contentType = (record.contentType || "").toLowerCase();
  const filename = (record.filename || "").toLowerCase();
  return (
    contentType.includes("pdf") ||
    contentType.includes("epub") ||
    /\.(pdf|caj|djvu|epub)$/.test(filename)
  );
}

/**
 * Can this device's copy be deleted because the peer holds the same file?
 *
 * Deleting a file is irreversible for this machine, so the answer must be "yes"
 * only when the other device demonstrably has the same bytes: same attachment
 * key, file present there, and matching fingerprint (size at the very least).
 */
export type ReleaseCheck =
  | { ok: true; verified: boolean; note: string }
  | { ok: false; reason: string };

export function checkRelease(
  local: AttachmentRecord | null | undefined,
  peer: AttachmentRecord | null | undefined,
  peerKnown: boolean,
): ReleaseCheck {
  if (!peerKnown) {
    return { ok: false, reason: "还没读到对方状态，无法确认对方有这份文件" };
  }
  if (!hasFile(local)) {
    return { ok: false, reason: "本机本来就没有这个文件" };
  }
  if (!hasFile(peer)) {
    return { ok: false, reason: "对方没有这个文件，删了就没有副本了" };
  }
  if (local!.fingerprint && peer!.fingerprint) {
    if (local!.fingerprint !== peer!.fingerprint) {
      return { ok: false, reason: "两边内容不同（MD5 不一致），不删" };
    }
    return { ok: true, verified: true, note: "MD5 一致" };
  }
  if (
    local!.size !== null &&
    peer!.size !== null &&
    local!.size === peer!.size
  ) {
    return { ok: true, verified: false, note: "仅大小一致，未校验 MD5" };
  }
  return { ok: false, reason: "无法确认对方文件与本机一致" };
}

/**
 * Fold one item's attachments into a single distribution.
 *
 * Paper bodies decide when the item has any; snapshot/HTML attachments are only
 * consulted for items that have nothing but web snapshots.
 */
export function aggregateItemState(
  rows: AttachmentComparison[],
): Distribution {
  const paperRows = rows.filter((row) => isPaperBody(row.local ?? row.remote));
  const use = paperRows.length ? paperRows : rows;
  const selfHas = use.some((row) => hasFile(row.local));
  const peerHas = use.some((row) => hasFile(row.remote));
  if (selfHas) {
    return peerHas ? "both" : "local-only";
  }
  return peerHas ? "remote-only" : "neither";
}
