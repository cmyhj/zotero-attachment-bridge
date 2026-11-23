/**
 * Pull requests kept in the shared folder.
 *
 * A device that lacks a file cannot copy it by itself — only the machine holding
 * the file can put it into the queue. So the asking device leaves one small
 * request file per attachment key, and the other device answers them when it
 * opens Zotero (or when the user presses 「处理对方请求」).
 *
 * Layout:
 *   <share>/requests/<key>.req.json      waiting to be answered
 *   <share>/requests/<key>.missing.json  answered: "I don't have that file"
 *
 * One file per key keeps writers from overwriting each other, and a `.missing`
 * answer lets the requester report the truth instead of waiting forever.
 */

import { getShareDir } from "./transport";

const REQ_DIR = "requests";
const REQ_SUFFIX = ".req.json";
const MISSING_SUFFIX = ".missing.json";

export type TransferRequest = {
  key: string;
  from: string;
  fromLabel: string;
  at: string;
  filename?: string;
};

export type MissingAnswer = {
  key: string;
  from: string;
  at: string;
  reason: string;
};

function join(...parts: string[]): string {
  return PathUtils.join(...parts.map((part) => part.replace(/[\\/]+$/, "")));
}

export function requestsDir(): string {
  return join(getShareDir(), REQ_DIR);
}

async function writeJson(path: string, data: unknown): Promise<void> {
  const temp = `${path}.tmp`;
  await IOUtils.writeUTF8(temp, JSON.stringify(data, null, 2));
  await IOUtils.move(temp, path, { noOverwrite: false });
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await IOUtils.readUTF8(path)) as T;
  } catch {
    return null;
  }
}

async function listDir(withSuffix?: string): Promise<string[]> {
  if (!getShareDir()) {
    return [];
  }
  let children: string[];
  try {
    children = await IOUtils.getChildren(requestsDir(), {
      ignoreAbsent: true,
    });
  } catch {
    return [];
  }
  return children.filter((path) =>
    withSuffix ? path.endsWith(withSuffix) : true,
  );
}

/** Ask the other device for these attachments. Idempotent per key. */
export async function createRequests(
  entries: Array<{ key: string; filename?: string }>,
  from: string,
  fromLabel: string,
): Promise<number> {
  if (!getShareDir() || !entries.length) {
    return 0;
  }
  try {
    await IOUtils.makeDirectory(requestsDir(), { createAncestors: true });
  } catch (error) {
    Zotero.debug(`附件管家：无法创建请求目录 ${error}`);
    return 0;
  }

  let written = 0;
  for (const entry of entries) {
    const path = join(requestsDir(), `${entry.key}${REQ_SUFFIX}`);
    const existing = await readJson<TransferRequest>(path);
    const payload: TransferRequest = {
      key: entry.key,
      from,
      fromLabel,
      at: new Date().toISOString(),
      filename: entry.filename || existing?.filename,
    };
    try {
      await writeJson(path, payload);
      written++;
    } catch (error) {
      Zotero.debug(`附件管家：写请求失败 ${entry.key} ${error}`);
    }
  }
  return written;
}

export async function listRequests(): Promise<TransferRequest[]> {
  const out: TransferRequest[] = [];
  for (const path of await listDir(REQ_SUFFIX)) {
    const parsed = await readJson<TransferRequest>(path);
    if (parsed && typeof parsed.key === "string") {
      out.push(parsed);
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export async function removeRequest(key: string): Promise<void> {
  try {
    await IOUtils.remove(join(requestsDir(), `${key}${REQ_SUFFIX}`), {
      ignoreAbsent: true,
    });
  } catch {
    // A request that cannot be removed will simply be answered again.
  }
}

/** Answer "I do not have this file", so the asking side can stop waiting. */
export async function markMissing(
  key: string,
  from: string,
  reason: string,
): Promise<void> {
  try {
    await IOUtils.makeDirectory(requestsDir(), { createAncestors: true });
    await writeJson(join(requestsDir(), `${key}${MISSING_SUFFIX}`), {
      key,
      from,
      at: new Date().toISOString(),
      reason,
    } satisfies MissingAnswer);
  } catch (error) {
    Zotero.debug(`附件管家：写缺失答复失败 ${key} ${error}`);
  }
}

export async function listMissing(): Promise<MissingAnswer[]> {
  const out: MissingAnswer[] = [];
  for (const path of await listDir(MISSING_SUFFIX)) {
    const parsed = await readJson<MissingAnswer>(path);
    if (parsed && typeof parsed.key === "string") {
      out.push(parsed);
    }
  }
  return out;
}

export async function clearMissing(keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await IOUtils.remove(join(requestsDir(), `${key}${MISSING_SUFFIX}`), {
        ignoreAbsent: true,
      });
    } catch {
      // Leftover answer files are harmless.
    }
  }
}

/** Drop requests/answers nobody collected, so the share does not grow. */
export async function pruneRequests(
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
): Promise<number> {
  let removed = 0;
  const cutoff = Date.now() - maxAgeMs;
  for (const path of await listDir()) {
    try {
      const stat = await IOUtils.stat(path);
      if (Number(stat.lastModified ?? 0) < cutoff) {
        await IOUtils.remove(path, { ignoreAbsent: true });
        removed++;
      }
    } catch {
      // Skip busy files.
    }
  }
  return removed;
}
