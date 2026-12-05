import type { ListenAllConfig } from "./config";

/** A Discord channel or thread, enough to match a listen allowlist or denylist. */
export interface ChannelRef {
  id: string;
  name: string;
  isThread: boolean;
  parentId?: string;
  parentName?: string;
}

/**
 * True when listen-all must send this message to Grok Bot.
 * Mentions, DMs, bots, and system messages never go through listen-all.
 */
export function shouldListenTo(input: {
  authorIsBot: boolean;
  isSystem?: boolean;
  isDM: boolean;
  mentionsBot: boolean;
  channel: ChannelRef;
  text: string;
  listen: ListenAllConfig;
}): boolean {
  if (input.authorIsBot || input.isSystem || input.isDM || input.mentionsBot) return false;
  if (!matchesListenChannels(input.channel, input.listen)) return false;
  if (shouldSkipListen(input.text, input.listen)) return false;
  return true;
}

/** True when the channel (or its parent, for a thread) is in the allowlist and not in the denylist. */
export function matchesListenChannels(channel: ChannelRef, listen: ListenAllConfig): boolean {
  const labels = [channel.id, channel.name, channel.parentId, channel.parentName].filter((value): value is string => Boolean(value));
  if (listen.deny.some((name) => labels.includes(name))) return false;
  if (listen.channels === "all") return true;
  return listen.channels.some((name) => labels.includes(name));
}

/** True when the cheap pre-filter must drop the message, so it does not start a routine run. */
export function shouldSkipListen(text: string, listen: ListenAllConfig): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (listen.minChars > 0 && codePointLength(trimmed) < listen.minChars) return true;
  if (listen.skipEmojiOnly && isEmojiOnly(trimmed)) return true;
  return false;
}

const CUSTOM_EMOJI = /<a?:[A-Za-z0-9_]+:\d+>/g;
const UNICODE_EMOJI =
  /\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?)*/gu;
const EMOJI_LEFTOVERS = /[\p{Emoji_Component}\uFE0F\uFE0E\u200D]/gu;

/** True when the text is only emoji (Unicode or Discord custom emoji) and whitespace. */
export function isEmojiOnly(text: string): boolean {
  const without = text
    .replace(CUSTOM_EMOJI, "")
    .replace(UNICODE_EMOJI, "")
    .replace(EMOJI_LEFTOVERS, "")
    .replace(/\s+/g, "");
  return without.length === 0 && text.trim().length > 0;
}

function codePointLength(text: string): number {
  return [...text].length;
}
