import type {
  ChannelSummary,
  DiscordGateway,
  DiscordMessage,
  ForumTag,
  SendOptions,
  ThreadTagInput,
} from "../../src/application/ports";
import type { HandoffContext, Routine, Router, UnaddressedMessage } from "../../src/application/ports";
import type { Task } from "../../src/domain/task";
import { resolveForumTags, requireForumTagName } from "../../src/forum";

/** A fake Discord at the system boundary. It records what the Bridge does in Discord. */
export class FakeDiscord implements DiscordGateway {
  sent: Array<{
    channelId: string;
    text: string;
    replyTo?: string;
    mentions?: string[];
    files?: Array<{ name: string; text: string }>;
    startThread?: string;
  }> = [];
  reactions: Array<{ channelId: string; messageId: string; emoji: string }> = [];
  deleted: Array<{ channelId: string; messageId: string }> = [];
  deletedThreads: string[] = [];
  threadArchives: Array<{ threadId: string; archived: boolean; locked?: boolean }> = [];
  tagUpdates: Array<{ threadId: string; ids?: string[]; names?: string[] }> = [];
  createdTags: Array<{ channelId: string; name: string; emoji?: string }> = [];
  /** Available tags of a forum, keyed by channel id. */
  forumTags = new Map<string, ForumTag[]>();
  /** Forum channel of a thread, keyed by thread id. Used by setThreadTags. */
  threadForum = new Map<string, string>();
  history = new Map<string, DiscordMessage[]>();
  channels: ChannelSummary[] = [];
  createdDms: string[] = [];
  /** The messages that each message replies to, oldest first. */
  replyChains = new Map<string, DiscordMessage[]>();
  replyChainRequests: Array<{ channelId: string; messageId: string; limit: number }> = [];
  #nextId = 1000;

  async createDm(userId: string) {
    this.createdDms.push(userId);
    return { channelId: `dm-${userId}` };
  }

  async sendMessage(channelId: string, text: string, options?: SendOptions) {
    this.sent.push({
      channelId,
      text,
      ...(options?.replyTo ? { replyTo: options.replyTo } : {}),
      ...(options?.mentionUserIds?.length ? { mentions: options.mentionUserIds } : {}),
      ...(options?.files?.length ? { files: options.files.map((f) => ({ name: f.name, text: new TextDecoder().decode(f.data) })) } : {}),
      ...(options?.startThread ? { startThread: options.startThread } : {}),
    });
    const messageIds = [String(this.#nextId++)];
    const threadId = options?.startThread ? String(this.#nextId++) : undefined;
    return { messageIds, ...(threadId ? { threadId } : {}) };
  }

  async readMessages(channelId: string, options: { limit: number; before?: string }) {
    const all = this.history.get(channelId) ?? [];
    const end = options.before ? all.findIndex((m) => m.id === options.before) : all.length;
    return all.slice(Math.max(0, (end === -1 ? all.length : end) - options.limit), end === -1 ? all.length : end);
  }

  async readReplyChain(channelId: string, messageId: string, limit: number) {
    this.replyChainRequests.push({ channelId, messageId, limit });
    return (this.replyChains.get(messageId) ?? []).slice(-limit);
  }

  async addReaction(channelId: string, messageId: string, emoji: string) {
    this.reactions.push({ channelId, messageId, emoji });
  }

  async deleteMessage(channelId: string, messageId: string) {
    this.deleted.push({ channelId, messageId });
  }

  async deleteThread(threadId: string) {
    this.deletedThreads.push(threadId);
  }

  async setThreadArchived(threadId: string, archived: boolean, locked?: boolean) {
    this.threadArchives.push({ threadId, archived, ...(locked !== undefined ? { locked } : {}) });
  }

  async listForumTags(channelId: string) {
    return [...(this.forumTags.get(channelId) ?? [])];
  }

  async setThreadTags(threadId: string, tags: ThreadTagInput) {
    this.tagUpdates.push({ threadId, ...tags });
    const forumId = this.threadForum.get(threadId) ?? threadId;
    const available = this.forumTags.get(forumId) ?? [];
    const ids = resolveForumTags(available, tags);
    return ids.map((id) => available.find((tag) => tag.id === id)!);
  }

  async createForumTag(channelId: string, name: string, emoji?: string) {
    const tagName = requireForumTagName(name);
    this.createdTags.push({ channelId, name: tagName, ...(emoji ? { emoji } : {}) });
    const tag: ForumTag = { id: String(this.#nextId++), name: tagName, moderated: false, ...(emoji ? { emoji } : {}) };
    const list = this.forumTags.get(channelId) ?? [];
    list.push(tag);
    this.forumTags.set(channelId, list);
    return tag;
  }

  async listChannels() {
    return this.channels;
  }
}

/** A fake Grok Bot routine at the system boundary. */
export class FakeRoutine implements Routine {
  handoffs: Task[] = [];
  contexts: HandoffContext[] = [];
  failWith: Error | null = null;

  async handOff(task: Task, context: HandoffContext) {
    if (this.failWith) throw this.failWith;
    this.handoffs.push(task);
    this.contexts.push(context);
  }
}

/** A fake router at the system boundary. It selects the bots in "selects". */
export class FakeRouter implements Router {
  selects: string[] = [];
  failWith: Error | null = null;
  calls: Array<{ message: UnaddressedMessage; team: Array<{ bot: string; role?: string }> }> = [];

  async route(message: UnaddressedMessage, team: Array<{ bot: string; role?: string }>) {
    this.calls.push({ message, team });
    if (this.failWith) throw this.failWith;
    return this.selects;
  }
}
