/**
 * Mirror the cross-device state into ordinary Zotero tags.
 *
 * Native advanced-search conditions cannot be extended by plugins (Zotero's
 * SearchConditions list is closed), so tags are the only way to get the state
 * into Zotero's own filter UI: the tag selector, 高级搜索 and saved searches.
 *
 * Tag names are absolute — they name the machine that holds the file — because
 * tags synchronise: a device-relative "本机/对方" tag would be written twice,
 * once per device, and every item would end up carrying both labels.
 */

export const TAG_PREFIX = "ZAB/";
/** Both machines really have the file. */
export const TAG_BOTH = "ZAB/两台都有";
/** Neither machine has the file; only the attachment record exists. */
export const TAG_NONE = "ZAB/两台都无";

/** `ZAB/仅在<label>` — exactly one machine holds the file. */
export function tagOnlyOn(label: string): string {
  return `${TAG_PREFIX}仅在${label}`;
}

export function stateTagFor(
  distribution: string,
  localLabel: string,
  remoteLabel: string,
): string | null {
  switch (distribution) {
    case "both":
      return TAG_BOTH;
    case "neither":
      return TAG_NONE;
    case "local-only":
      return tagOnlyOn(localLabel);
    case "remote-only":
      return tagOnlyOn(remoteLabel);
    default:
      return null;
  }
}

/** Every item that currently carries one of our tags, whatever its wording. */
export async function findTaggedItems(): Promise<number[]> {
  const ids = new Set<number>();
  let names: string[] = [];
  try {
    const all = await Zotero.Tags.getAll(Zotero.Libraries.userLibraryID);
    names = (all || [])
      .map((entry) => entry.tag)
      .filter(
        (name) => typeof name === "string" && name.startsWith(TAG_PREFIX),
      );
  } catch (error) {
    Zotero.debug(`附件管家：读取标签失败 ${error}`);
  }

  for (const name of names) {
    try {
      const search = new (Zotero as any).Search();
      search.libraryID = Zotero.Libraries.userLibraryID;
      search.addCondition("tag", "is", name);
      const found: number[] = await search.search();
      for (const id of found) {
        ids.add(id);
      }
    } catch (error) {
      Zotero.debug(`附件管家：查找标签失败 ${name} ${error}`);
    }
  }
  return [...ids];
}

/** Remove every `ZAB/*` tag from the given items, in one transaction. */
export async function stripTags(itemIDs: number[]): Promise<number> {
  if (!itemIDs.length) {
    return 0;
  }
  let changed = 0;
  await Zotero.DB.executeTransaction(async () => {
    for (const id of itemIDs) {
      const item = Zotero.Items.get(id);
      if (!item) {
        continue;
      }
      const ours = item
        .getTags()
        .filter((tag: { tag: string }) => tag.tag.startsWith(TAG_PREFIX));
      if (!ours.length) {
        continue;
      }
      for (const tag of ours) {
        item.removeTag(tag.tag);
      }
      await item.save({ skipNotifier: true });
      changed++;
    }
  });
  return changed;
}

/**
 * Apply one state tag per item. Items are grouped first so a paper with several
 * attachments gets a single tag, and tags are replaced rather than accumulated.
 */
export async function applyStateTags(
  assignments: Map<number, string>,
): Promise<{ changed: number; skipped: number }> {
  let changed = 0;
  let skipped = 0;
  const entries = [...assignments.entries()];
  await Zotero.DB.executeTransaction(async () => {
    for (const [id, tag] of entries) {
      const item = Zotero.Items.get(id);
      if (!item) {
        skipped++;
        continue;
      }
      const current = item
        .getTags()
        .map((entry: { tag: string }) => entry.tag)
        .filter((name: string) => name.startsWith(TAG_PREFIX));
      if (current.length === 1 && current[0] === tag) {
        continue; // Already correct: no write, no sync traffic.
      }
      for (const name of current) {
        item.removeTag(name);
      }
      item.addTag(tag, 0);
      await item.save({ skipNotifier: true });
      changed++;
    }
  });
  return { changed, skipped };
}
