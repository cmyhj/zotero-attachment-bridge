/**
 * Put a file into an existing stored attachment, keeping its attachment key.
 *
 * Zotero identifies stored files by `storage/<item key>/<filename>` and an
 * `attachmentPath` of `storage:<filename>`. Creating a brand-new attachment
 * instead (`Zotero.Attachments.importFromFile`) would give it a new key and
 * break cross-device identity, so this writes into the existing slot and then
 * asks Zotero to re-check the file.
 */

export type PlaceResult =
  | { ok: true; path: string; size: number }
  | { ok: false; error: string };

export async function placeFileIntoAttachment(
  item: Zotero.Item,
  sourcePath: string,
  filename: string,
): Promise<PlaceResult> {
  if (!item || !item.isAttachment()) {
    return { ok: false, error: "目标不是附件条目" };
  }
  if (item.isLinkedFileAttachment()) {
    // Linked files live outside the data directory; relinking is a separate,
    // riskier operation. Refuse instead of silently copying into storage.
    return { ok: false, error: "这是链接型附件，不能写入存储目录" };
  }
  if (!item.isStoredFileAttachment()) {
    return { ok: false, error: "这是快照或网页附件，没有可写入的文件槽位" };
  }

  const safeName = filename || item.attachmentFilename;
  if (!safeName) {
    return { ok: false, error: "附件没有文件名，无法定位目标" };
  }

  try {
    const dir = Zotero.Attachments.getStorageDirectory(item).path;
    await IOUtils.makeDirectory(dir, { createAncestors: true });
    const target = PathUtils.join(dir, safeName);
    // Copy to a part file first: if the copy is interrupted, Zotero must not
    // find a truncated PDF sitting at the real path.
    const part = PathUtils.join(dir, `.${safeName}.zab-part`);
    try {
      await IOUtils.copy(sourcePath, part);
      const partStat = await IOUtils.stat(part);
      if (partStat.type !== "regular" || Number(partStat.size) <= 0) {
        await IOUtils.remove(part, { ignoreAbsent: true });
        return { ok: false, error: "复制后文件为空或不可读" };
      }
      await IOUtils.move(part, target, { noOverwrite: false });
    } catch (error) {
      await IOUtils.remove(part, { ignoreAbsent: true }).catch(() => {});
      throw error;
    }
    const stat = await IOUtils.stat(target);
    if (stat.type !== "regular" || Number(stat.size) <= 0) {
      return { ok: false, error: "复制后文件为空或不可读" };
    }

    // The DB must agree with the file on disk, otherwise Zotero keeps treating
    // the attachment as missing.
    let dirty = false;
    if (item.attachmentFilename !== safeName) {
      item.attachmentFilename = safeName;
      dirty = true;
    }
    const expectedPath = `storage:${safeName}`;
    if (item.attachmentPath !== expectedPath) {
      item.attachmentPath = expectedPath;
      dirty = true;
    }
    if (dirty) {
      await item.saveTx();
    }
    await item.reload(["primaryData"], false);

    const readable = await item.getFilePathAsync();
    if (!readable) {
      return { ok: false, error: "写入后 Zotero 仍认为文件不存在" };
    }
    item._updateAttachmentStates(true);
    return { ok: true, path: String(readable), size: Number(stat.size) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** MD5 Zotero reports for this attachment's file, or null when unreadable. */
export async function attachmentMd5(item: Zotero.Item): Promise<string | null> {
  try {
    return await item.attachmentHash;
  } catch {
    return null;
  }
}

/**
 * Delete one attachment's file from this machine while keeping the item.
 *
 * Used by 「删除选中条目的本机附件」: the record must survive so the file can be
 * pulled back from the other device later. Returns the path that was removed.
 */
export async function deleteAttachmentFile(
  item: Zotero.Item,
  knownPath?: string | null,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (!item || !item.isAttachment()) {
    return { ok: false, error: "不是附件条目" };
  }
  if (item.isLinkedFileAttachment()) {
    return { ok: false, error: "链接型附件不由本插件删除" };
  }
  try {
    const path = knownPath || (await item.getFilePathAsync());
    if (!path) {
      return { ok: false, error: "本机没有这个文件" };
    }
    await IOUtils.remove(String(path), { ignoreAbsent: true });
    if (await IOUtils.exists(String(path))) {
      return { ok: false, error: "文件仍然存在，可能被占用" };
    }
    await item.reload(["primaryData"], false);
    item._updateAttachmentStates(false);
    return { ok: true, path: String(path) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}
