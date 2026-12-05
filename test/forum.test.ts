import { expect, test } from "bun:test";
import { Refusal } from "../src/application/bridge";
import {
  MAX_FORUM_APPLIED_TAGS,
  changeLockKeepingArchived,
  lockChangeNeedsUnarchive,
  requireForumTagName,
  resolveForumTags,
  selectForumPage,
  withRestoredArchive,
  withSerialized,
} from "../src/forum";

const threads = ["10", "20", "30", "40", "50"].map((id) => ({ id }));

test("selects the newest posts, then returns them oldest first", () => {
  expect(selectForumPage(threads, { limit: 3 }).map((t) => t.id)).toEqual(["30", "40", "50"]);
});

test("before is a thread id: the next page is the older posts, so paging does not skip", () => {
  expect(selectForumPage(threads, { limit: 2, before: "30" }).map((t) => t.id)).toEqual(["10", "20"]);
});

test("compares snowflakes as integers, so a longer id is not sorted as text", () => {
  const mixed = [{ id: "9" }, { id: "10" }, { id: "8" }];
  expect(selectForumPage(mixed, { limit: 2 }).map((t) => t.id)).toEqual(["9", "10"]);
});

const tags = [
  { id: "1", name: "bug" },
  { id: "2", name: "feature" },
  { id: "3", name: "duplicate" },
  { id: "4", name: "docs" },
  { id: "5", name: "urgent" },
  { id: "6", name: "wontfix" },
];

test("resolves forum tags by id and by name, case-insensitive, and drops duplicates", () => {
  expect(resolveForumTags(tags, { ids: ["1"], names: ["Feature", "bug"] })).toEqual(["1", "2"]);
});

test("an empty list of tags clears the post", () => {
  expect(resolveForumTags(tags, { ids: [] })).toEqual([]);
});

test("refuses more than five tags on a forum post", () => {
  expect(() => resolveForumTags(tags, { ids: ["1", "2", "3", "4", "5", "6"] })).toThrow(Refusal);
  expect(() => resolveForumTags(tags, { ids: ["1", "2", "3", "4", "5", "6"] })).toThrow(
    `A forum post can have a maximum of ${MAX_FORUM_APPLIED_TAGS} tags.`,
  );
});

test("refuses an unknown tag id or name with a message Grok Bot can correct", () => {
  expect(() => resolveForumTags(tags, { ids: ["nope"] })).toThrow('There is no forum tag with the ID "nope"');
  expect(() => resolveForumTags(tags, { names: ["secret"] })).toThrow('There is no forum tag named "secret"');
});

test("refuses a tag update that sets neither ids nor names", () => {
  expect(() => resolveForumTags(tags, {})).toThrow("Set tag_ids or tag_names");
});

test("refuses an empty or too-long forum tag name", () => {
  expect(() => requireForumTagName("  ")).toThrow("A forum tag name must not be empty.");
  expect(() => requireForumTagName("a".repeat(21))).toThrow("A forum tag name can have a maximum of 20 characters.");
  expect(requireForumTagName("  bug  ")).toBe("bug");
});

test("unarchives a thread, does the action, then archives it again", async () => {
  const events: string[] = [];
  const thread = {
    archived: true,
    async setArchived(archived: boolean) {
      events.push(archived ? "archive" : "unarchive");
    },
  };

  const result = await withRestoredArchive(thread, async () => {
    events.push("action");
    return 42;
  }, "restore failed");

  expect(result).toBe(42);
  expect(events).toEqual(["unarchive", "action", "archive"]);
});

test("archives the thread again when the action fails", async () => {
  const events: string[] = [];
  const thread = {
    archived: true,
    async setArchived(archived: boolean) {
      events.push(archived ? "archive" : "unarchive");
    },
  };

  await expect(
    withRestoredArchive(
      thread,
      async () => {
        events.push("action");
        throw new Error("nope");
      },
      "restore failed",
    ),
  ).rejects.toThrow("nope");
  expect(events).toEqual(["unarchive", "action", "archive"]);
});

test("does not change archive when the thread is active", async () => {
  const thread = {
    archived: false,
    async setArchived() {
      throw new Error("should not run");
    },
  };

  await expect(withRestoredArchive(thread, async () => "ok", "restore failed")).resolves.toBe("ok");
});

test("if the action succeeds and re-archive fails, reports the restore error, not a failed action", async () => {
  const thread = {
    archived: true,
    async setArchived(archived: boolean) {
      if (archived) throw new Error("no permission");
    },
  };

  await expect(withRestoredArchive(thread, async () => 1, "restore failed")).rejects.toThrow(Refusal);
  await expect(withRestoredArchive(thread, async () => 1, "restore failed")).rejects.toThrow("restore failed");
});

test("if the action fails and re-archive fails, keeps the action error", async () => {
  const thread = {
    archived: true,
    async setArchived(archived: boolean) {
      if (archived) throw new Error("no permission");
    },
  };

  await expect(
    withRestoredArchive(
      thread,
      async () => {
        throw new Error("delete failed");
      },
      "restore failed",
    ),
  ).rejects.toThrow("delete failed");
});

test("if re-archive fails after changing locked, reports the restore error", async () => {
  const events: Array<{ archived: boolean; locked?: boolean }> = [];
  const edit = async (body: { archived: boolean; locked?: boolean }) => {
    events.push(body);
    if (body.archived) throw new Error("archive failed");
  };

  await expect(changeLockKeepingArchived(edit, true, "restore failed")).rejects.toThrow("restore failed");
  expect(events).toEqual([{ archived: false, locked: true }, { archived: true }]);
});

test("if unarchive-and-lock fails, does not try to archive and keeps that error", async () => {
  const edit = async (body: { archived: boolean; locked?: boolean }) => {
    if (!body.archived) throw new Error("unarchive failed");
    throw new Error("should not archive");
  };

  await expect(changeLockKeepingArchived(edit, false, "restore failed")).rejects.toThrow("unarchive failed");
});

test("changing locked on an archived thread that stays archived needs an unarchive first", () => {
  expect(lockChangeNeedsUnarchive(true, true, true)).toBe(true);
  expect(lockChangeNeedsUnarchive(true, true, false)).toBe(true);
  expect(lockChangeNeedsUnarchive(true, false, true)).toBe(false);
  expect(lockChangeNeedsUnarchive(false, true, true)).toBe(false);
  expect(lockChangeNeedsUnarchive(true, true)).toBe(false);
});

test("serialized actions for one key run one after the other", async () => {
  const locks = new Map<string, Promise<unknown>>();
  let concurrent = 0;
  let max = 0;
  await Promise.all(
    [1, 2, 3].map(() =>
      withSerialized(locks, "forum", async () => {
        concurrent += 1;
        max = Math.max(max, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 15));
        concurrent -= 1;
      }),
    ),
  );
  expect(max).toBe(1);
  expect(locks.size).toBe(0);
});
