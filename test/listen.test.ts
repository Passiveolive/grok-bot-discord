import { expect, test } from "bun:test";
import type { ListenAllConfig } from "../src/config";
import { isEmojiOnly, matchesListenChannels, shouldListenTo, shouldSkipListen, type ChannelRef } from "../src/listen";

const all: ListenAllConfig = { channels: "all", deny: [], minChars: 0, skipEmojiOnly: false };
const support: ChannelRef = { id: "c-support", name: "support", isThread: false };
const thread: ChannelRef = {
  id: "t1",
  name: "password-reset",
  isThread: true,
  parentId: "c-support",
  parentName: "support",
};

const human = {
  authorIsBot: false,
  isSystem: false,
  isDM: false,
  mentionsBot: false,
  channel: support,
  text: "How do I reset my password?",
  listen: all,
};

test("listen-all forwards a human message in a channel when it is on", () => {
  expect(shouldListenTo(human)).toBe(true);
});

test("listen-all never forwards bots, system messages, DMs, or mentions", () => {
  expect(shouldListenTo({ ...human, authorIsBot: true })).toBe(false);
  expect(shouldListenTo({ ...human, isSystem: true })).toBe(false);
  expect(shouldListenTo({ ...human, isDM: true })).toBe(false);
  expect(shouldListenTo({ ...human, mentionsBot: true })).toBe(false);
  expect(shouldListenTo({ ...human, mentionsBridgeBot: true })).toBe(false);
});

test("the allowlist matches a channel by name or id, and a thread by its parent", () => {
  const listen: ListenAllConfig = { channels: ["support", "c-other"], deny: [], minChars: 0, skipEmojiOnly: false };
  expect(matchesListenChannels(support, listen)).toBe(true);
  expect(matchesListenChannels({ ...support, name: "general", id: "c-other" }, listen)).toBe(true);
  expect(matchesListenChannels(thread, listen)).toBe(true);
  expect(matchesListenChannels({ id: "c9", name: "random", isThread: false }, listen)).toBe(false);
});

test("the denylist skips a channel even when the allowlist includes it, including threads of that channel", () => {
  const listen: ListenAllConfig = { channels: "all", deny: ["support", "c-off"], minChars: 0, skipEmojiOnly: false };
  expect(matchesListenChannels(support, listen)).toBe(false);
  expect(matchesListenChannels(thread, listen)).toBe(false);
  expect(matchesListenChannels({ id: "c-off", name: "offtopic", isThread: false }, listen)).toBe(false);
  expect(matchesListenChannels({ id: "c1", name: "general", isThread: false }, listen)).toBe(true);
});

test("the pre-filter skips empty messages, and can skip short messages and emoji-only messages", () => {
  expect(shouldSkipListen("   ", all)).toBe(true);
  expect(shouldSkipListen("ok", { ...all, minChars: 8 })).toBe(true);
  expect(shouldSkipListen("I cannot log in today", { ...all, minChars: 8 })).toBe(false);
  expect(shouldSkipListen("👍", { ...all, skipEmojiOnly: true })).toBe(true);
  expect(shouldSkipListen("👍", all)).toBe(false);
});

test("emoji-only includes Unicode emoji and Discord custom emoji, with whitespace", () => {
  expect(isEmojiOnly("👍")).toBe(true);
  expect(isEmojiOnly("  🎉🎊  ")).toBe(true);
  expect(isEmojiOnly("<:party:1234567890>")).toBe(true);
  expect(isEmojiOnly("<a:wave:1> <a:wave:2>")).toBe(true);
  expect(isEmojiOnly("1️⃣")).toBe(true);
  expect(isEmojiOnly("thanks 👍")).toBe(false);
  expect(isEmojiOnly("ok")).toBe(false);
  expect(isEmojiOnly("")).toBe(false);
});

test("a ticket id, error code, or number is not emoji-only, so listen-all still forwards it", () => {
  expect(isEmojiOnly("42")).toBe(false);
  expect(isEmojiOnly("500")).toBe(false);
  expect(isEmojiOnly("#1842")).toBe(false);
  expect(isEmojiOnly("error 503")).toBe(false);
  expect(shouldSkipListen("42", { ...all, skipEmojiOnly: true })).toBe(false);
});
