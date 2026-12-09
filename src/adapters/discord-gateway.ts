import {
  ChannelType,
  PermissionFlagsBits,
  parseEmoji,
  type Channel,
  type Client,
  type ForumChannel,
  type GuildChannel,
  type MediaChannel,
  type Message,
  type ThreadChannel,
} from "discord.js";
import { Refusal } from "../application/bridge";
import type { ChannelKind, ChannelSummary, DiscordGateway, DiscordMessage, ForumTag } from "../application/ports";
import {
  FORUM_ARCHIVED_MAX_PAGES,
  FORUM_ARCHIVED_PAGE,
  MAX_FORUM_AVAILABLE_TAGS,
  changeLockKeepingArchived,
  lockChangeNeedsUnarchive,
  requireForumTagName,
  resolveForumTags,
  selectForumPage,
  withRestoredArchive,
  withSerialized,
} from "../forum";
import { splitMessage } from "../split";

/** Text from Grok Bot must not mention @everyone, roles, or users. Only the users in mentionUserIds get a ping. */
const allowedMentions = (users: string[] = []) => ({ parse: [] as never[], users, repliedUser: true });

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_USER = 10013;
const UNKNOWN_MESSAGE = 10008;
const OPENING_DMS_TOO_FAST = 40003;
const MISSING_ACCESS = 50001;
const CANNOT_SEND_TO_USER = 50007;
const INVALID_RECIPIENTS = 50033;
const MISSING_PERMISSIONS = 50013;
const INVALID_ON_ARCHIVED_THREAD = 50083;
const CANNOT_SEND_NO_MUTUAL_GUILD = 50278;

export const DM_REFUSED =
  "Discord refused this direct message. The user may have Direct Messages from server members turned off, they may have blocked the bot, or they may not share a server with the bot.";
export const DM_NO_MUTUAL_SERVER =
  "Discord refused this direct message because the user does not share a server with the Bridge user. Add the bot to a server the user is in, then try again.";
export const DM_TOO_FAST =
  "Discord refused to open this direct message because the bot opened DMs too fast. Wait a moment, then try again.";
export const DM_INVALID_RECIPIENT =
  "Discord refused this direct message. The user ID is not a valid recipient.";
export const DM_MISSING_ACCESS =
  "Discord refused this direct message (missing access). The user may have blocked the bot, or the bot cannot open this DM.";
export const DM_TO_SELF = "The Bridge cannot open a direct message with itself.";
export const DM_TO_BOT = "The Bridge cannot open a direct message with a bot.";

const unknownUser = (id: string) =>
  `There is no Discord user with the ID "${id}". Each message from read_messages has author.id. Each channel from list_channels has owner_id (the server owner).`;

/** Maps a Discord API error from a DM action to a Refusal Grok Bot can correct. */
export function refusalFromDiscordDm(error: unknown, userId: string): Refusal | undefined {
  const code = discordErrorCode(error);
  switch (code) {
    case UNKNOWN_USER:
      return new Refusal(unknownUser(userId));
    case CANNOT_SEND_TO_USER:
      return new Refusal(DM_REFUSED);
    case CANNOT_SEND_NO_MUTUAL_GUILD:
      return new Refusal(DM_NO_MUTUAL_SERVER);
    case OPENING_DMS_TOO_FAST:
      return new Refusal(DM_TOO_FAST);
    case INVALID_RECIPIENTS:
      return new Refusal(DM_INVALID_RECIPIENT);
    case MISSING_ACCESS:
      return new Refusal(DM_MISSING_ACCESS);
    default:
      return undefined;
  }
}

const MISSING_MANAGE_MESSAGES =
  "The Bridge user does not have the Manage Messages permission in this channel, so it cannot delete another member's message. Grant Manage Messages to the bot, then try again. The bot can delete its own messages without that permission.";

const MISSING_MANAGE_THREADS =
  "The Bridge user does not have the Manage Threads permission in this channel, so it cannot delete this thread, archive or unarchive it, or change its tags. Grant Manage Threads to the bot, then try again.";

const MISSING_MANAGE_CHANNELS =
  "The Bridge user does not have the Manage Channels permission in this forum, so it cannot create a tag. Grant Manage Channels to the bot, then try again.";

const unknownThread = (id: string) =>
  `There is no thread or forum post with the ID "${id}". Use list_channels or read_messages to find the id.`;
const unknownMessage = (id: string) => `There is no message with the ID "${id}" in this channel.`;
const unknownForum = (id: string) => `There is no forum with the ID "${id}". Use list_channels to find a forum.`;
const unknownChannel = (id: string) => `There is no channel with the ID "${id}". Use list_channels to find the id.`;

const MESSAGE_ARCHIVE_RESTORE_FAILED =
  "The message was deleted, but the Bridge user could not archive the thread again. Use set_thread_archived. This needs the Manage Threads permission.";
const TAGS_ARCHIVE_RESTORE_FAILED =
  "The tags were set, but the Bridge user could not archive the thread again. Use set_thread_archived. This needs the Manage Threads permission.";
const LOCK_ARCHIVE_RESTORE_FAILED =
  "The lock was updated, but the Bridge user could not archive the thread again. Use set_thread_archived. This needs the Manage Threads permission.";

/** Does the actions of the Discord tools with discord.js, as the Bridge user. */
export function createDiscordGateway(client: Client<true>): DiscordGateway {
  const forumTagLocks = new Map<string, Promise<unknown>>();

  async function fetchChannel(channelId: string) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel) throw new Refusal(unknownChannel(channelId));
      return channel;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (discordErrorCode(error) === UNKNOWN_CHANNEL) throw new Refusal(unknownChannel(channelId));
      throw error;
    }
  }

  async function textChannel(channelId: string) {
    const channel = await fetchChannel(channelId);
    if (!channel.isTextBased() || !channel.isSendable()) {
      throw new Error(`The channel ${channelId} is not a text channel that the Bridge user can use.`);
    }
    return channel;
  }

  async function fetchThread(threadId: string): Promise<ThreadChannel> {
    try {
      const channel = await client.channels.fetch(threadId);
      if (!channel) throw new Refusal(unknownThread(threadId));
      if (!channel.isThread()) throw new Refusal(`The channel ${threadId} is not a thread or forum post. Use a thread id.`);
      return channel;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (discordErrorCode(error) === UNKNOWN_CHANNEL) throw new Refusal(unknownThread(threadId));
      throw error;
    }
  }

  async function fetchForum(channelId: string): Promise<ForumChannel | MediaChannel> {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel) throw new Refusal(unknownForum(channelId));
      if (!channel.isThreadOnly()) throw new Refusal(`The channel ${channelId} is not a forum. Use list_channels to find a forum.`);
      return channel;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (discordErrorCode(error) === UNKNOWN_CHANNEL) throw new Refusal(unknownForum(channelId));
      throw error;
    }
  }

  function requirePermission(channel: GuildChannel | ThreadChannel, bit: bigint, message: string) {
    const me = channel.guild.members.me;
    const perms = me ? channel.permissionsFor(me) : null;
    if (!perms?.has(bit)) throw new Refusal(message);
  }

  async function runOnThread<T>(thread: ThreadChannel, action: () => Promise<T>, restoreError: string): Promise<T> {
    const restore = (archived: boolean | null) =>
      withRestoredArchive(
        { archived, setArchived: (value) => thread.setArchived(value) },
        action,
        restoreError,
      );
    try {
      if (thread.archived) {
        requirePermission(thread, PermissionFlagsBits.ManageThreads, MISSING_MANAGE_THREADS);
        return await restore(true);
      }
      return await action();
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (discordErrorCode(error) === INVALID_ON_ARCHIVED_THREAD) {
        requirePermission(thread, PermissionFlagsBits.ManageThreads, MISSING_MANAGE_THREADS);
        return restore(true);
      }
      if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_THREADS);
      throw error;
    }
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
      const recipientId = channel.isDMBased() && "recipientId" in channel ? channel.recipientId : undefined;

      try {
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
      } catch (error) {
        if (error instanceof Refusal) throw error;
        if (recipientId) {
          const refusal = refusalFromDiscordDm(error, recipientId);
          if (refusal) throw refusal;
        }
        throw error;
      }
    },

    async createDm(userId) {
      if (userId === client.user.id) throw new Refusal(DM_TO_SELF);
      try {
        const user = await client.users.fetch(userId);
        if (user.bot) throw new Refusal(DM_TO_BOT);
        const channel = await user.createDM();
        return { channelId: channel.id };
      } catch (error) {
        if (error instanceof Refusal) throw error;
        const refusal = refusalFromDiscordDm(error, userId);
        if (refusal) throw refusal;
        throw error;
      }
    },

    async readMessages(channelId, { limit, before }) {
      const channel = await fetchChannel(channelId);
      if (channel.isThreadOnly()) {
        return readForumPosts(channel, { limit, before });
      }
      if (!channel.isTextBased() || !("messages" in channel)) {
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
      const message = await fetchMessage(channel, messageId);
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
      const remove = async () => {
        try {
          await message.delete();
        } catch (error) {
          if (discordErrorCode(error) === UNKNOWN_MESSAGE) throw new Refusal(unknownMessage(messageId));
          if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_MESSAGES);
          throw error;
        }
      };
      try {
        if (channel.isThread()) await runOnThread(channel, remove, MESSAGE_ARCHIVE_RESTORE_FAILED);
        else await remove();
      } catch (error) {
        if (error instanceof Refusal) throw error;
        if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_MESSAGES);
        throw error;
      }
    },

    async deleteThread(threadId) {
      const thread = await fetchThread(threadId);
      requirePermission(thread, PermissionFlagsBits.ManageThreads, MISSING_MANAGE_THREADS);
      try {
        await thread.delete();
      } catch (error) {
        if (discordErrorCode(error) === INVALID_ON_ARCHIVED_THREAD) {
          await thread.setArchived(false);
          await thread.delete();
          return;
        }
        if (discordErrorCode(error) === UNKNOWN_CHANNEL) throw new Refusal(unknownThread(threadId));
        if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_THREADS);
        throw error;
      }
    },

    async setThreadArchived(threadId, archived, locked) {
      const thread = await fetchThread(threadId);
      requirePermission(thread, PermissionFlagsBits.ManageThreads, MISSING_MANAGE_THREADS);
      const edit = async (body: { archived: boolean; locked?: boolean }) => {
        try {
          await thread.edit(body);
        } catch (error) {
          if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_THREADS);
          throw error;
        }
      };
      const body = { archived, ...(locked !== undefined ? { locked } : {}) };
      if (locked !== undefined && lockChangeNeedsUnarchive(Boolean(thread.archived), archived, locked)) {
        await changeLockKeepingArchived(edit, locked, LOCK_ARCHIVE_RESTORE_FAILED);
        return;
      }
      try {
        await edit(body);
      } catch (error) {
        if (discordErrorCode(error) === INVALID_ON_ARCHIVED_THREAD && locked !== undefined && archived) {
          await changeLockKeepingArchived(edit, locked, LOCK_ARCHIVE_RESTORE_FAILED);
          return;
        }
        throw error;
      }
    },

    async listForumTags(channelId) {
      const forum = await fetchForum(channelId);
      return forum.availableTags.map(toForumTag);
    },

    async setThreadTags(threadId, tags) {
      const thread = await fetchThread(threadId);
      const parent = thread.parent;
      if (!parent?.isThreadOnly()) {
        throw new Refusal("This thread is not a forum post, so it has no tags.");
      }
      requirePermission(thread, PermissionFlagsBits.ManageThreads, MISSING_MANAGE_THREADS);
      const ids = resolveForumTags(parent.availableTags, tags);
      const apply = async () => {
        try {
          await thread.setAppliedTags(ids);
        } catch (error) {
          if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_THREADS);
          throw error;
        }
      };
      await runOnThread(thread, apply, TAGS_ARCHIVE_RESTORE_FAILED);
      return ids.map((id) => toForumTag(parent.availableTags.find((tag) => tag.id === id)!));
    },

    async createForumTag(channelId, name, emoji) {
      const tagName = requireForumTagName(name);
      const emojiData = emoji?.trim() ? forumTagEmoji(emoji.trim()) : undefined;
      return withSerialized(forumTagLocks, channelId, async () => {
        const forum = await fetchForum(channelId);
        requirePermission(forum, PermissionFlagsBits.ManageChannels, MISSING_MANAGE_CHANNELS);
        if (forum.availableTags.some((tag) => tag.name.toLowerCase() === tagName.toLowerCase())) {
          throw new Refusal(`The forum already has a tag named "${tagName}".`);
        }
        if (forum.availableTags.length >= MAX_FORUM_AVAILABLE_TAGS) {
          throw new Refusal(`A forum can have a maximum of ${MAX_FORUM_AVAILABLE_TAGS} tags.`);
        }
        let updated;
        try {
          updated = await forum.setAvailableTags([
            ...forum.availableTags.map((tag) => ({
              id: tag.id,
              name: tag.name,
              moderated: tag.moderated,
              emoji: tag.emoji,
            })),
            { name: tagName, ...(emojiData ? { emoji: emojiData } : {}) },
          ]);
        } catch (error) {
          if (isMissingPermissions(error)) throw new Refusal(MISSING_MANAGE_CHANNELS);
          throw error;
        }
        const created = updated.availableTags.find((tag) => tag.name === tagName);
        if (!created) throw new Error("Discord did not return the new forum tag.");
        return toForumTag(created);
      });
    },

    async listChannels() {
      const channels: ChannelSummary[] = [];
      const seen = new Set<string>();
      for (const guild of client.guilds.cache.values()) {
        const me = guild.members.me;
        try {
          await guild.channels.fetchActiveThreads();
        } catch {
          // The bot cannot see the threads of this server.
        }
        for (const channel of [...guild.channels.cache.values()]) {
          if (channel.isThreadOnly()) {
            try {
              await addArchivedThreads(channel, new Map());
            } catch {
              // The bot cannot list archived posts of this forum.
            }
          }
        }
        for (const channel of guild.channels.cache.values()) {
          const type = channelKind(channel);
          if (!type || !me || seen.has(channel.id)) continue;
          if (!("permissionsFor" in channel)) continue;
          const perms = channel.permissionsFor(me);
          if (!perms?.has(PermissionFlagsBits.ViewChannel)) continue;
          seen.add(channel.id);
          channels.push({
            id: channel.id,
            name: channel.name,
            guildName: guild.name,
            guildId: guild.id,
            ownerId: guild.ownerId,
            type,
            ...(channel.isThread() && channel.parentId
              ? { parentId: channel.parentId, ...(channel.parent?.name ? { parentName: channel.parent.name } : {}) }
              : {}),
            ...(channel.isThread() && channel.archived ? { archived: true } : {}),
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

async function fetchMessage(channel: { messages: { fetch: (id: string) => Promise<Message> } }, messageId: string) {
  try {
    return await channel.messages.fetch(messageId);
  } catch (error) {
    if (discordErrorCode(error) === UNKNOWN_MESSAGE) throw new Refusal(unknownMessage(messageId));
    throw error;
  }
}

/** Forum and media channels have posts (threads), not a linear message list. */
async function readForumPosts(
  forum: ForumChannel | MediaChannel,
  { limit, before }: { limit: number; before?: string },
): Promise<DiscordMessage[]> {
  const seen = new Map<string, ThreadChannel>();
  const active = await forum.threads.fetchActive();
  for (const thread of active.threads.values()) seen.set(thread.id, thread);
  await addArchivedThreads(forum, seen);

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

/** Discord pages archived threads by archive time, not by thread id. */
async function addArchivedThreads(forum: ForumChannel | MediaChannel, seen: Map<string, ThreadChannel>): Promise<void> {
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
}

function toForumTag(tag: { id: string; name: string; moderated: boolean; emoji: { id: string | null; name: string | null } | null }): ForumTag {
  const emoji = tag.emoji?.id
    ? `<:${tag.emoji.name ?? "tag"}:${tag.emoji.id}>`
    : (tag.emoji?.name ?? undefined);
  return { id: tag.id, name: tag.name, moderated: tag.moderated, ...(emoji ? { emoji } : {}) };
}

function forumTagEmoji(emoji: string): { id: string | null; name: string | null } {
  const parsed = parseEmoji(emoji);
  if (!parsed?.name) throw new Refusal(`"${emoji}" is not a Discord emoji. Use a Unicode emoji or a custom emoji of the form <:name:id>.`);
  return { id: parsed.id ?? null, name: parsed.name };
}

function discordErrorCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code: unknown }).code === "number") {
    return (error as { code: number }).code;
  }
}

/** Discord HTTP 50013: the bot role is missing a permission. */
function isMissingPermissions(error: unknown): boolean {
  return discordErrorCode(error) === MISSING_PERMISSIONS;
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

export { MISSING_MANAGE_CHANNELS, MISSING_MANAGE_MESSAGES, MISSING_MANAGE_THREADS, unknownMessage, unknownThread, unknownUser };
