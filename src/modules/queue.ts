import type { AttachmentRecord } from "./inventory";
import { getShareDir } from "./transport";

/**
 * Transfer queue kept in the shared folder.
 *
 * The folder is deliberately transient: it holds only files waiting to move to
 * the other device, plus a small `meta.json` per attachment describing them.
 * The receiving side deletes an entry only after the file is written into
 * Zotero and verified.
 *
 * Layout:
 *   <share>/queue/<attachmentKey>/meta.json
 *   <share>/queue/<attachmentKey>/<filename>
 */

const QUEUE_DIR = "queue";
const META = "meta.json";
/** Suffix for an in-flight copy: a `.part` file is never treated as complete. */
const PART_SUFFIX = ".zab-part";
const META_TMP = "meta.json.tmp";

export type QueueEntry = {
  key: string;
  parentKey: string | null;
  filename: string;
  size: number;
  md5: string | null;
  from: string;
  sentAt: string;
  /** Absolute path of the staged file as seen from this device. */
  filePath: string;
};

type MetaFile = Omit<QueueEntry, "filePath">;

export function queueRoot(): string {
  return PathUtils.join(getShareDir().replace(/[\\/]+$/, ""), QUEUE_DIR);
}

function entryDir(key: string): string {
  return PathUtils.join(queueRoot(), key);
}

function join(...parts: string[]): string {
  return PathUtils.join(...parts.map((part) => part.replace(/[\\/]+$/, "")));
}

async function readMeta(path: string): Promise<MetaFile | null> {
  try {
    const raw = await IOUtils.readUTF8(path);
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.key !== "string" ||
      typeof parsed.filename !== "string" ||
      typeof parsed.size !== "number"
    ) {
      return null;
    }
    return parsed as MetaFile;
  } catch {
    return null;
  }
}

/** Write meta through a temp file so a reader never sees half a document. */
async function writeMeta(dir: string, meta: MetaFile): Promise<void> {
  const temp = join(dir, META_TMP);
  await IOUtils.writeUTF8(temp, JSON.stringify(meta, null, 2));
  await IOUtils.move(temp, join(dir, META), { noOverwrite: false });
}

/** Everything currently waiting in the queue, newest first. */
export async function listPending(): Promise<QueueEntry[]> {
  if (!getShareDir()) {
    return [];
  }
  const root = queueRoot();
  let children: string[];
  try {
    children = await IOUtils.getChildren(root, { ignoreAbsent: true });
  } catch {
    return [];
  }

  const entries: QueueEntry[] = [];
  for (const child of children) {
    const dir = child;
    let meta: MetaFile | null = null;
    try {
      const stat = await IOUtils.stat(dir);
      if (stat.type !== "directory") {
        continue;
      }
      meta = await readMeta(join(dir, META));
    } catch {
      continue;
    }
    if (!meta) {
      continue;
    }
    const filePath = join(dir, meta.filename);
    try {
      const stat = await IOUtils.stat(filePath);
      if (stat.type !== "regular") {
        // A half-written entry (meta landed, file missing) is not transferable.
        continue;
      }
      if (Number(stat.size) !== Number(meta.size)) {
        // Interrupted copy: the bytes on disk disagree with the manifest.
        continue;
      }
    } catch {
      continue;
    }
    entries.push({ ...meta, filePath });
  }

  return entries.sort((a, b) => (a.sentAt < b.sentAt ? 1 : -1));
}

/** Stage one local attachment for transfer. Returns false when unusable. */
export async function enqueue(
  record: AttachmentRecord,
  md5: string | null,
  deviceName: string,
): Promise<boolean> {
  if (!getShareDir() || !record.localPath || record.fileMode === "unavailable") {
    return false;
  }
  const dir = entryDir(record.key);
  try {
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    const filename = record.filename || `${record.key}.pdf`;
    const target = join(dir, filename);

    // Sending the same key again (e.g. repeated use of the context menu) must
    // refresh the entry, not stack a second copy next to it.
    const existing = await readMeta(join(dir, META));
    if (existing && existing.filename === filename) {
      try {
        const stat = await IOUtils.stat(target);
        const sameBytes =
          !md5 || !existing.md5
            ? Number(stat.size) === Number(existing.size)
            : existing.md5 === md5;
        if (stat.type === "regular" && sameBytes) {
          await writeMeta(dir, {
            ...existing,
            size: Number(stat.size),
            md5: md5 ?? existing.md5,
            from: deviceName,
            sentAt: new Date().toISOString(),
          });
          return true;
        }
      } catch {
        // Fall through: copy again.
      }
    }

    // Copy through a `.part` file: an interrupted copy leaves only a part file,
    // which listPending() ignores, so a half file is never handed to the peer.
    const partPath = join(dir, `${filename}${PART_SUFFIX}`);
    await IOUtils.copy(record.localPath, partPath);
    const partStat = await IOUtils.stat(partPath);
    const sourceSize = record.size ?? Number(partStat.size);
    if (
      partStat.type !== "regular" ||
      Number(partStat.size) <= 0 ||
      Number(partStat.size) !== Number(sourceSize)
    ) {
      await IOUtils.remove(partPath, { ignoreAbsent: true });
      return false;
    }
    await IOUtils.move(partPath, target, { noOverwrite: false });

    const meta: MetaFile = {
      key: record.key,
      parentKey: record.parentKey,
      filename,
      size: Number(partStat.size),
      md5,
      from: deviceName,
      sentAt: new Date().toISOString(),
    };
    // Meta is written last: its presence means "this entry is complete".
    await writeMeta(dir, meta);
    return true;
  } catch (error) {
    Zotero.debug(`附件管家：加入队列失败 ${record.key} ${error}`);
    return false;
  }
}

/** Remove one entry after a verified import; safe to retry. */
export async function removeEntry(key: string): Promise<boolean> {
  if (!getShareDir()) {
    return false;
  }
  try {
    await IOUtils.remove(entryDir(key), { recursive: true, ignoreAbsent: true });
    return true;
  } catch (error) {
    Zotero.debug(`附件管家：清理队列条目失败 ${key} ${error}`);
    return false;
  }
}

/** Remove the queue folder when nothing is pending, so the share stays clean. */
export async function pruneQueue(): Promise<void> {
  if (!getShareDir()) {
    return;
  }
  const pending = await listPending();
  if (pending.length) {
    return;
  }
  try {
    await IOUtils.remove(queueRoot(), { recursive: true, ignoreAbsent: true });
  } catch {
    // Not fatal: an empty queue folder is harmless.
  }
}

/**
 * Delete leftovers from interrupted transfers.
 *
 * Only entries older than `maxAgeMs` are touched: the other device may be
 * writing _right now_, and deleting its half-written file mid-copy would turn a
 * slow transfer into a permanent failure.
 */
export async function pruneStale(
  maxAgeMs = 30 * 60 * 1000,
): Promise<{ removedEntries: number; removedParts: number }> {
  const result = { removedEntries: 0, removedParts: 0 };
  if (!getShareDir()) {
    return result;
  }
  const root = queueRoot();
  let children: string[];
  try {
    children = await IOUtils.getChildren(root, { ignoreAbsent: true });
  } catch {
    return result;
  }

  const cutoff = Date.now() - maxAgeMs;
  for (const dir of children) {
    try {
      const dirStat = await IOUtils.stat(dir);
      if (dirStat.type !== "directory") {
        continue;
      }
      const files = await IOUtils.getChildren(dir, { ignoreAbsent: true });
      const meta = await readMeta(join(dir, META));
      let complete = false;
      let newest = Number(dirStat.lastModified ?? 0);
      let hasPart = false;

      for (const file of files) {
        const name = PathUtils.filename(file);
        const stat = await IOUtils.stat(file);
        newest = Math.max(newest, Number(stat.lastModified ?? 0));
        if (name.endsWith(PART_SUFFIX) || name === META_TMP) {
          hasPart = true;
        }
        if (meta && name === meta.filename) {
          complete =
            stat.type === "regular" && Number(stat.size) === Number(meta.size);
        }
      }

      if (newest > cutoff) {
        continue; // Possibly an in-flight transfer from the peer.
      }

      if (!complete) {
        await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
        result.removedEntries++;
      } else if (hasPart) {
        for (const file of files) {
          const name = PathUtils.filename(file);
          if (name.endsWith(PART_SUFFIX) || name === META_TMP) {
            await IOUtils.remove(file, { ignoreAbsent: true });
            result.removedParts++;
          }
        }
      }
    } catch {
      // A busy/locked entry is skipped; it will be retried on the next start.
    }
  }
  return result;
}

/** Count and total size of what is waiting, for the panel status line. */
export async function queueSummary(): Promise<{ count: number; bytes: number }> {
  const entries = await listPending();
  return {
    count: entries.length,
    bytes: entries.reduce((sum, entry) => sum + (entry.size || 0), 0),
  };
}
