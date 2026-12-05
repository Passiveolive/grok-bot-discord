import { Refusal } from "./application/bridge";

/** Discord returns at most 100 archived forum threads in one request. */
export const FORUM_ARCHIVED_PAGE = 100;
/** Stop after this many archived pages, so a huge forum cannot stall the tool. */
export const FORUM_ARCHIVED_MAX_PAGES = 10;
/** Discord accepts at most 5 tags on one forum post. */
export const MAX_FORUM_APPLIED_TAGS = 5;
/** Discord accepts at most 20 tags on a forum. */
export const MAX_FORUM_AVAILABLE_TAGS = 20;
/** Discord accepts at most 20 characters in a forum tag name. */
export const MAX_FORUM_TAG_NAME = 20;

/**
 * Picks one page of forum posts, oldest first among the newest `limit` posts.
 * `before` is a thread id: only older posts (smaller snowflake) are included.
 */
export function selectForumPage<T extends { id: string }>(threads: T[], options: { limit: number; before?: string }): T[] {
  const before = options.before ? BigInt(options.before) : undefined;
  const newestFirst = [...threads]
    .filter((thread) => before === undefined || BigInt(thread.id) < before)
    .sort((a, b) => {
      const left = BigInt(a.id);
      const right = BigInt(b.id);
      return left < right ? 1 : left > right ? -1 : 0;
    });
  return newestFirst.slice(0, options.limit).reverse();
}

/** The IDs of the tags to apply, from IDs and/or names of the forum's available tags. */
export function resolveForumTags(
  available: ReadonlyArray<{ id: string; name: string }>,
  requested: { ids?: string[]; names?: string[] },
): string[] {
  if (requested.ids === undefined && requested.names === undefined) {
    throw new Refusal("Set tag_ids or tag_names. An empty list removes all tags from the post.");
  }
  const resolved: string[] = [];
  for (const id of requested.ids ?? []) {
    const tag = available.find((item) => item.id === id);
    if (!tag) {
      throw new Refusal(`There is no forum tag with the ID "${id}". Use list_forum_tags to see the tags.`);
    }
    resolved.push(tag.id);
  }
  for (const name of requested.names ?? []) {
    const tag = available.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (!tag) {
      throw new Refusal(`There is no forum tag named "${name}". Use list_forum_tags to see the tags.`);
    }
    resolved.push(tag.id);
  }
  const unique = [...new Set(resolved)];
  if (unique.length > MAX_FORUM_APPLIED_TAGS) {
    throw new Refusal(`A forum post can have a maximum of ${MAX_FORUM_APPLIED_TAGS} tags.`);
  }
  return unique;
}

export function requireForumTagName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Refusal("A forum tag name must not be empty.");
  if (trimmed.length > MAX_FORUM_TAG_NAME) {
    throw new Refusal(`A forum tag name can have a maximum of ${MAX_FORUM_TAG_NAME} characters.`);
  }
  return trimmed;
}

/**
 * Discord rejects changing `locked` on a thread that is already archived,
 * unless the same request also unarchives it.
 */
export function lockChangeNeedsUnarchive(currentlyArchived: boolean, stayArchived: boolean, locked?: boolean): boolean {
  return currentlyArchived && stayArchived && locked !== undefined;
}

/**
 * Discord cannot change `locked` on an archived thread in one request.
 * Unarchive and set locked, then archive again. If re-archive fails, the lock
 * has already changed, so throw restoreError instead of the archive error.
 */
export async function changeLockKeepingArchived(
  edit: (body: { archived: boolean; locked?: boolean }) => Promise<unknown>,
  locked: boolean,
  restoreError: string,
): Promise<void> {
  await edit({ archived: false, locked });
  try {
    await edit({ archived: true });
  } catch {
    throw new Refusal(restoreError);
  }
}

/**
 * Unarchives a thread, runs the action, then restores the archived state.
 * Discord rejects some actions on archived threads (delete a message, set tags).
 * If the action succeeds and re-archive fails, throws restoreError so the caller
 * does not report a failed action (the message is already deleted, the tags are set).
 */
export async function withRestoredArchive<T>(
  thread: { archived: boolean | null; setArchived: (archived: boolean) => Promise<unknown> },
  action: () => Promise<T>,
  restoreError: string,
): Promise<T> {
  const wasArchived = Boolean(thread.archived);
  if (wasArchived) await thread.setArchived(false);
  let result: T;
  try {
    result = await action();
  } catch (error) {
    if (wasArchived) {
      try {
        await thread.setArchived(true);
      } catch {
        // Keep the action error. Grok Bot can archive again with set_thread_archived.
      }
    }
    throw error;
  }
  if (wasArchived) {
    try {
      await thread.setArchived(true);
    } catch {
      throw new Refusal(restoreError);
    }
  }
  return result;
}

/** Runs actions for one key one after the other, so they do not overwrite each other. */
export async function withSerialized<T>(locks: Map<string, Promise<unknown>>, key: string, action: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(
    () => current,
    () => current,
  );
  locks.set(key, tail);
  try {
    await previous.then(
      () => undefined,
      () => undefined,
    );
    return await action();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}
