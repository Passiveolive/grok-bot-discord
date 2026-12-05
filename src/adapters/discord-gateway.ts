import {
  ChannelType,
  PermissionFlagsBits,
  type Channel,
  type Client,
  type ForumChannel,
  type MediaChannel,
  type Message,
  type ThreadChannel,
} from "discord.js";
import { Refusal } from "../application/bridge";
import type { ChannelKind, ChannelSummary, DiscordGateway, DiscordMessage } from "../application/ports";
import { FORUM_ARCHIVED_MAX_PAGES, FORUM_ARCHIVED_PAGE, selectForumPage } from "../forum";
import { splitMessage } from "../split";

/** Text from Grok Bot must not mention @everyone, roles, or users. Only the users in mentionUserIds get a ping. */
const allowedMentions = (users: string[] = []) => ({ parse: [] as never[], users, repliedUser: true });

const MISSING_MANAGE_MESSAGES =
  "The Bridge user does not have the Manage Messages permission in this channel, so it cannot delete another member's message. Grant Manage Messages to the bot, then try again. The bot can delete its own messages without that permission.";

/** Does the actions of the Discord tools with discord.js, as the Bridge user. */
export function createDiscordGateway(client: Client<true>): DiscordGateway {
  async function textChannel(channelId: string) {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased() || !channel.isSendable()) {
      throw new Error(`The channel ${channelId} is not a text channel that the Bridge user can use.`);
    }
    return channel;
  }

  return {
    async sendMessage(channelId, text, options) {
      const channel = await textChannel(channelId);
      if (options?.startThread && (channel.isThread() || channel.isDMBased())) {
        throw new Refusal(
          channel.isThread()
            ? "Cannot start a thread inside a thread. Send the message in this thread, or start a thread from a message in the parent channel."
            : "The Bridge user can start a thread only in a server channel.",
        );
      }

      const files = (options?.files ?? []).map((f) => ({ attachment: Buffer.from(f.data), name: f.name }));
      const parts = text.trim() ? splitMessage(text) : [""];

      if (options?.startThread && options.replyTo) {
        if (!channel.isTextBased() || !("messages" in channel) || !("threads" in channel)) {
          throw new Refusal("The Bridge user can start a thread only from a message in a text channel.");
        }
        const starter = await channel.messages.fetch(options.replyTo);
        const thread = await starter.startThread({ name: options.startThread });
        const messageIds = await sendParts(thread, parts, files, undefined, options?.mentionUserIds);
        return { messageIds, threadId: thread.id };
      }

      if (!options?.startThread) {
        return { messageIds: await sendParts(channel, parts, files, options?.replyTo, options?.mentionUserIds) };
      }

      // Start the thread from the first part in the parent channel. Later parts and files go in the thread.
      const [firstPart, ...rest] = parts;
      const parentFiles = rest.length === 0 ? files : [];
      const parentIds = await sendParts(channel, [firstPart ?? ""], parentFiles, options?.replyTo, options?.mentionUserIds);
      const first = await channel.messages.fetch(parentIds[0]!);
      const thread = await first.startThread({ name: options.startThread });
      if (rest.length === 0) return { messageIds: parentIds, threadId: thread.id };
      const threadIds = await sendParts(thread, rest, files, undefined, options?.mentionUserIds);
      return { messageIds: [...parentIds, ...threadIds], threadId: thread.id };
    },

    async readMessages(channelId, { limit, before }) {
      const channel = await client.channels.fetch(channelId);
      if (channel?.type === ChannelType.GuildForum || channel?.type === ChannelType.GuildMedia) {
        return readForumPosts(channel, { limit, before });
      }
      if (!channel?.isTextBased() || !("messages" in channel)) {
        throw new Error(`The channel ${channelId} is not a text channel that the Bridge user can use.`);
      }
      const messages = await channel.messages.fetch({ limit, ...(before ? { before } : {}) });
      // Discord gives the newest message first.
      return [...messages.values()].reverse().map(toDiscordMessage);
    },

    async readReplyChain(channelId, messageId, limit) {
      const channel = await textChannel(channelId);
      const chain: Message[] = [];
      let current = await channel.messages.fetch(messageId);
      while (chain.length < limit && current.reference?.messageId) {
        try {
          current = await current.fetchReference();
        } catch {
          break; // Somebody deleted the earlier message.
        }
        chain.push(current);
      }
      return chain.reverse().map(toDiscordMessage);
    },

    async addReaction(channelId, messageId, emoji) {
      const channel = await textChannel(channelId);
      const message = await channel.messages.fetch(messageId);
      await message.react(emoji);
    },

    async deleteMessage(channelId, messageId) {
      const channel = await textChannel(channelId);
      const message = await channel.messages.fetch(messageId);
      if (message.author.id !== client.user.id) {
        const guild = "guild" in channel ? channel.guild : null;
        if (!guild) {
          throw new Refusal("The Bridge user can delete only its own messages in a direct message.");
        }
        const me = guild.members.me;
        const perms = me && "permissionsFor" in channel ? channel.permissionsFor(me) : null;
        if (!perms?.has(PermissionFlagsBits.ManageMessages)) {
          throw new Refusal(MISSING_MANAGE_MESSAGES);
        }
      }
      try {
        await message.delete();
      } catch (error) {
        if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_MESSAGES);
        throw error;
      }
    },

    async listChannels() {
      const channels: ChannelSummary[] = [];
      for (const guild of client.guilds.cache.values()) {
        const me = guild.members.me;
        try {
          await guild.channels.fetchActiveThreads();
        } catch {
          // The bot cannot see the threads of this server.
        }
        for (const channel of guild.channels.cache.values()) {
          const type = channelKind(channel);
          if (!type || !me) continue;
          if (!("permissionsFor" in channel)) continue;
          const perms = channel.permissionsFor(me);
          if (!perms?.has(PermissionFlagsBits.ViewChannel)) continue;
          channels.push({
            id: channel.id,
            name: channel.name,
            guildName: guild.name,
            type,
            ...(channel.isThread() && channel.parentId
              ? { parentId: channel.parentId, ...(channel.parent?.name ? { parentName: channel.parent.name } : {}) }
              : {}),
          });
        }
      }
      return channels;
    },
  };
}

type Sendable = {
  send: (options: {
    content?: string;
    allowedMentions: ReturnType<typeof allowedMentions>;
    reply?: { messageReference: string; failIfNotExists: boolean };
    files?: Array<{ attachment: Buffer; name: string }>;
  }) => Promise<{ id: string }>;
};

async function sendParts(
  channel: Sendable,
  parts: string[],
  files: Array<{ attachment: Buffer; name: string }>,
  replyTo: string | undefined,
  mentionUserIds: string[] | undefined,
): Promise<string[]> {
  const messageIds: string[] = [];
  for (const [index, part] of parts.entries()) {
    const reply = index === 0 && replyTo ? { messageReference: replyTo, failIfNotExists: false } : undefined;
    const last = index === parts.length - 1;
    const sent = await channel.send({
      ...(part ? { content: part } : {}),
      allowedMentions: allowedMentions(mentionUserIds),
      ...(reply ? { reply } : {}),
      ...(last && files.length > 0 ? { files } : {}),
    });
    messageIds.push(sent.id);
  }
  return messageIds;
}

/** Forum and media channels have posts (threads), not a linear message list. */
async function readForumPosts(
  forum: ForumChannel | MediaChannel,
  { limit, before }: { limit: number; before?: string },
): Promise<DiscordMessage[]> {
  const seen = new Map<string, ThreadChannel>();
  const active = await forum.threads.fetchActive();
  for (const thread of active.threads.values()) seen.set(thread.id, thread);

  // Discord pages archived threads by archive time, not by thread id. Walk pages until
  // this tool page is complete, or until Discord has no more archived threads.
  let archiveBefore: Date | undefined;
  for (let page = 0; page < FORUM_ARCHIVED_MAX_PAGES; page++) {
    const archived = await forum.threads.fetchArchived({
      type: "public",
      limit: FORUM_ARCHIVED_PAGE,
      ...(archiveBefore ? { before: archiveBefore } : {}),
    });
    const batch = [...archived.threads.values()];
    for (const thread of batch) seen.set(thread.id, thread);
    if (batch.length === 0 || archived.hasMore === false) break;
    if (archived.hasMore !== true && batch.length < FORUM_ARCHIVED_PAGE) break;
    const oldestArchive = batch.reduce<Date | undefined>((min, thread) => {
      const at = thread.archivedAt;
      if (!at) return min;
      return min === undefined || at < min ? at : min;
    }, undefined);
    if (!oldestArchive) break;
    if (archiveBefore && oldestArchive.getTime() >= archiveBefore.getTime()) break;
    archiveBefore = oldestArchive;
  }

  const threads = selectForumPage([...seen.values()], { limit, ...(before ? { before } : {}) });
  const posts: DiscordMessage[] = [];
  for (const thread of threads) {
    const starter = await thread.fetchStarterMessage().catch(() => null);
    const body = starter ? messageText(starter) : "";
    posts.push({
      id: thread.id,
      authorId: starter?.author.id ?? thread.ownerId ?? "",
      authorName: starter?.member?.displayName ?? starter?.author.displayName ?? "unknown",
      text: body ? `${thread.name}\n${body}` : thread.name,
      sentAt: thread.createdAt ?? starter?.createdAt ?? new Date(0),
      threadId: thread.id,
      threadName: thread.name,
    });
  }
  return posts;
}

/** Discord HTTP 50013: the bot role is missing a permission. */
function isMissingPermissions(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === 50013;
}

function channelKind(channel: Channel): ChannelKind | undefined {
  switch (channel.type) {
    case ChannelType.GuildText:
      return "text";
    case ChannelType.GuildAnnouncement:
      return "announcement";
    case ChannelType.GuildForum:
      return "forum";
    case ChannelType.GuildMedia:
      return "media";
    case ChannelType.PublicThread:
    case ChannelType.PrivateThread:
    case ChannelType.AnnouncementThread:
      return "thread";
    default:
      return undefined;
  }
}

function toDiscordMessage(message: Message): DiscordMessage {
  const thread = message.channel.isThread() ? message.channel : undefined;
  return {
    id: message.id,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.displayName,
    text: messageText(message),
    sentAt: message.createdAt,
    ...(message.author.bot ? { isBot: true } : {}),
    ...(message.reference?.messageId ? { replyToId: message.reference.messageId } : {}),
    ...(thread ? { threadId: thread.id, threadName: thread.name } : {}),
  };
}

/** The text of a message, with attachments and stickers, for Grok Bot. */
export function messageText(message: Message): string {
  const attachments = [...message.attachments.values()].map((a) => `[attachment: ${a.name}] ${a.url}`);
  const stickers = [...message.stickers.values()].map((s) => `[sticker: ${s.name}]`);
  return [message.content, ...attachments, ...stickers].filter(Boolean).join("\n");
}

export { MISSING_MANAGE_MESSAGES };
