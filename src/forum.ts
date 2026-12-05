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
 * Unarchives a thread, runs the action, then restores the archived state.
 * Discord rejects some actions on archived threads (delete a message, set tags).
 */
export async function withRestoredArchive<T>(
  thread: { archived: boolean | null; setArchived: (archived: boolean) => Promise<unknown> },
  action: () => Promise<T>,
): Promise<T> {
  const wasArchived = Boolean(thread.archived);
  if (wasArchived) await thread.setArchived(false);
  try {
    return await action();
  } finally {
    if (wasArchived) await thread.setArchived(true);
  }
}
