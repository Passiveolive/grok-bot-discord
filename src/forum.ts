/** Discord returns at most 100 archived forum threads in one request. */
export const FORUM_ARCHIVED_PAGE = 100;
/** Stop after this many archived pages, so a huge forum cannot stall the tool. */
export const FORUM_ARCHIVED_MAX_PAGES = 10;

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

