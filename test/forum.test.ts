import { expect, test } from "bun:test";
import { selectForumPage } from "../src/forum";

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
