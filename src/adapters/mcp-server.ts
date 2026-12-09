import { timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { Refusal } from "../application/bridge";
import type { Bridges } from "../application/bridges";
import type { Attachment } from "../application/ports";

export interface McpServerOptions {
  bridges: Bridges;
  /** The bearer token that Grok Bot sends in the HTTP headers of the custom connector. */
  token: string;
  port: number;
  hostname?: string;
}

/**
 * Gives the Discord tools to Grok Bot as an MCP server over Streamable HTTP.
 * One connector is sufficient for all bots: Grok Bot names the bot in each tool call.
 */
export function startMcpServer(options: McpServerOptions) {
  const server = Bun.serve({
    port: options.port,
    hostname: options.hostname,
    async fetch(request) {
      if (new URL(request.url).pathname.replace(/\/+$/, "") !== "/mcp") return new Response("Not Found", { status: 404 });
      if (!hasToken(request, options.token)) {
        return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      // Stateless mode: the Bridge makes a new MCP server and transport for each request.
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const mcp = createDiscordTools(options.bridges);
      await mcp.connect(transport);
      return transport.handleRequest(request);
    },
  });

  return {
    url: new URL("/mcp", server.url),
    stop: () => server.stop(true),
  };
}

function hasToken(request: Request, token: string): boolean {
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Runs a tool. The Bridge sends each error to Grok Bot as a tool error. Thus, Grok Bot can correct its call. */
async function run(action: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: await action() }] };
  } catch (error) {
    const text =
      error instanceof Refusal
        ? error.message
        : `Discord did not do the action: ${error instanceof Error ? error.message : String(error)}`;
    return { content: [{ type: "text", text }], isError: true };
  }
}

type FileInput = { name: string; content?: string | undefined; content_base64?: string | undefined };

/** Changes the files from the tool call into attachments. Text files use content, binary files use content_base64. */
function toAttachments(files: FileInput[] | undefined): Attachment[] | undefined {
  return files?.map((file) => {
    if ((file.content === undefined) === (file.content_base64 === undefined)) {
      throw new Refusal(`The file "${file.name}" must have content or content_base64, not both and not none.`);
    }
    const data = file.content !== undefined ? new TextEncoder().encode(file.content) : Buffer.from(file.content_base64!, "base64");
    return { name: file.name, data: new Uint8Array(data) };
  });
}

function sentReport({ messageIds, threadId }: { messageIds: string[]; threadId?: string }): string {
  const sent = `Sent. Message IDs: ${messageIds.join(", ")}`;
  return threadId ? `${sent} Thread ID: ${threadId}` : sent;
}

function sentDmReport({ messageIds, channelId }: { messageIds: string[]; channelId: string }): string {
  return `Sent. DM channel ID: ${channelId} Message IDs: ${messageIds.join(", ")}`;
}

function jsonMessage(m: {
  id: string;
  authorId: string;
  authorName: string;
  text: string;
  sentAt: Date;
  isBot?: boolean;
  replyToId?: string;
  threadId?: string;
  threadName?: string;
}) {
  return {
    id: m.id,
    author: { id: m.authorId, name: m.authorName },
    text: m.text,
    sent_at: m.sentAt.toISOString(),
    ...(m.isBot ? { is_bot: true } : {}),
    ...(m.replyToId ? { reply_to_id: m.replyToId } : {}),
    ...(m.threadId ? { thread_id: m.threadId } : {}),
    ...(m.threadName ? { thread_name: m.threadName } : {}),
  };
}

function createDiscordTools(bridges: Bridges): McpServer {
  const mcp = new McpServer({ name: "discord-bridge", version: "0.4.0" });
  const several = bridges.names.length > 1;
  const bot = z
    .string()
    .optional()
    .describe(
      several
        ? `The name of the Discord bot that does the action: ${bridges.names.join(", ")}. Use the bot of your routine.`
        : `The name of the Discord bot: ${bridges.names[0]}. You can omit it.`,
    );
  const files = z
    .array(
      z.object({
        name: z.string().describe('The file name with its extension, for example "napoli-sign-A6.svg".'),
        content: z.string().optional().describe("The content of a text file, for example SVG, Markdown, CSV, or code."),
        content_base64: z.string().optional().describe("The content of a binary file in base64, for example PDF or PNG."),
      }),
    )
    .optional()
    .describe(
      "Files to attach, a maximum of 10 and 10 MB together. Put long work in a file, for example a design, a document, or code, and write one short line about it in the text.",
    );
  const mention = z
    .array(z.string())
    .optional()
    .describe(
      several
        ? `The names of different bots to mention: ${bridges.names.join(", ")}. You can also write "@name" in the text, for example "@${bridges.names[0]}". A mentioned bot receives your message as a task. A reply to a message of a bot also gives that bot a task. To end a conversation with a bot, do not answer, or add a reaction. Bots can give each other a maximum of ${bridges.maxBotSteps} tasks in one conversation. A message that is not a reply starts a new conversation. You cannot mention persons or roles.`
        : "Not used. There is only one bot.",
    );
  const startThread = z
    .string()
    .optional()
    .describe(
      "If set, create a public thread with this name. If reply_to is set, the thread starts from that message and this text is posted in the thread. If not, the thread starts from the new message. You cannot start a thread inside a thread.",
    );
  mcp.registerTool(
    "answer_task",
    {
      description:
        "Post your Answer to a Discord task. The Requester sees it as a reply to their message. Use the task_id from the task that the routine received. The Bridge divides long text into more than one message. Set start_thread to answer in a new public thread from the origin message.",
      inputSchema: {
        task_id: z.string().describe("The task_id from the task."),
        text: z.string().describe("The Answer. You can use Discord Markdown. It can be empty if you attach files."),
        mention,
        files,
        start_thread: startThread,
      },
    },
    ({ task_id, text, mention: names, files: input, start_thread }) =>
      run(async () => sentReport(await bridges.answerTask(task_id, text, names, toAttachments(input), start_thread))),
  );
  mcp.registerTool(
    "send_message",
    {
      description:
        "Send a message to a Discord channel or thread. To answer a task, use answer_task. Set reply_to to make the message a reply to a different message. Set start_thread to create a public thread. A thread id works as channel_id.",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the channel or thread. Use list_channels to find it."),
        text: z.string().describe("The message. You can use Discord Markdown."),
        reply_to: z.string().optional().describe("The ID of a message to reply to."),
        mention,
        files,
        start_thread: startThread,
      },
    },
    ({ bot: name, channel_id, text, reply_to, mention: names, files: input, start_thread }) =>
      run(async () => {
        const attachments = toAttachments(input);
        return sentReport(
          await bridges.sendMessage(name, channel_id, text, {
            ...(reply_to ? { replyTo: reply_to } : {}),
            ...(names ? { mention: names } : {}),
            ...(attachments ? { files: attachments } : {}),
            ...(start_thread ? { startThread: start_thread } : {}),
          }),
        );
      }),
  );
  mcp.registerTool(
    "send_dm",
    {
      description:
        "Send a direct message to a Discord user by user id. Only user IDs on DM_ALLOWED_USER_IDS work; other members cannot be DMed. Use list_channels (owner_id) or read_messages (author.id) to find a user id. Returns the DM channel id (for read_messages or read_dm) and the new message ids. You can use Discord Markdown and attach files, as with send_message.",
      inputSchema: {
        bot,
        user_id: z
          .string()
          .describe(
            "The Discord user ID to DM. Use list_channels (owner_id) or read_messages (author.id). Not a username.",
          ),
        text: z.string().describe("The message. You can use Discord Markdown."),
        files,
      },
    },
    ({ bot: name, user_id, text, files: input }) =>
      run(async () => sentDmReport(await bridges.sendDm(name, user_id, text, toAttachments(input)))),
  );
  mcp.registerTool(
    "read_messages",
    {
      description:
        "Read recent messages of a Discord channel or thread, oldest first. Discord returns a maximum of 100 messages per call. If you receive as many messages as the limit, call again with before set to the id of the oldest message to read the next older page. On a forum channel, this returns recent posts (threads), including archived posts: each item's id is the thread id. Use that id as channel_id to read the discussion in the post, or as before to read older posts. A DM channel id from send_dm or read_dm also works. Each message includes author.id.",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the channel, thread, forum, or DM channel from send_dm or read_dm."),
        limit: z.number().int().optional().describe("The number of messages, from 1 to 100. The default is 20."),
        before: z
          .string()
          .optional()
          .describe("Read only the messages (or forum posts) older than this ID. Use the oldest id from the previous page."),
      },
    },
    ({ bot: name, channel_id, limit, before }) =>
      run(async () => {
        const messages = await bridges.bot(name).readMessages(channel_id, { limit: limit ?? 20, ...(before ? { before } : {}) });
        return JSON.stringify(messages.map(jsonMessage));
      }),
  );
  mcp.registerTool(
    "read_dm",
    {
      description:
        "Read recent messages in the bot's direct-message channel with a user, oldest first. Only user IDs on DM_ALLOWED_USER_IDS work. Opens the DM channel if needed, and returns dm_channel_id (you can also pass that id to read_messages) and the messages. Use this to see replies after send_dm.",
      inputSchema: {
        bot,
        user_id: z
          .string()
          .describe("The Discord user ID. Must be on DM_ALLOWED_USER_IDS. Use list_channels (owner_id) or read_messages (author.id)."),
        limit: z.number().int().optional().describe("The number of messages, from 1 to 100. The default is 20."),
        before: z
          .string()
          .optional()
          .describe("Read only the messages older than this ID. Use the oldest id from the previous page."),
      },
    },
    ({ bot: name, user_id, limit, before }) =>
      run(async () => {
        const { channelId, messages } = await bridges.readDm(name, user_id, {
          limit: limit ?? 20,
          ...(before ? { before } : {}),
        });
        return JSON.stringify({ dm_channel_id: channelId, messages: messages.map(jsonMessage) });
      }),
  );
  mcp.registerTool(
    "add_reaction",
    {
      description: "Add an emoji reaction to a Discord message, for example to show progress.",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the channel."),
        message_id: z.string().describe("The ID of the message."),
        emoji: z.string().describe('A Unicode emoji, for example "✅".'),
      },
    },
    ({ bot: name, channel_id, message_id, emoji }) =>
      run(async () => {
        await bridges.bot(name).addReaction(channel_id, message_id, emoji);
        return "Added.";
      }),
  );
  mcp.registerTool(
    "delete_message",
    {
      description:
        "Delete a Discord message. Deleting another member's message needs the Manage Messages permission. The bot can delete its own messages without that permission. If the message is in an archived thread, the Bridge unarchives the thread, deletes the message, then archives the thread again.",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the channel or thread that has the message."),
        message_id: z.string().describe("The ID of the message to delete."),
      },
    },
    ({ bot: name, channel_id, message_id }) =>
      run(async () => {
        await bridges.deleteMessage(name, channel_id, message_id);
        return "Deleted.";
      }),
  );
  mcp.registerTool(
    "delete_thread",
    {
      description:
        "Delete a Discord thread or forum post, including when it is archived. This needs the Manage Threads permission. The id is the thread id (the same id that read_messages returns for a forum post).",
      inputSchema: {
        bot,
        thread_id: z.string().describe("The ID of the thread or forum post to delete."),
      },
    },
    ({ bot: name, thread_id }) =>
      run(async () => {
        await bridges.deleteThread(name, thread_id);
        return "Deleted.";
      }),
  );
  mcp.registerTool(
    "set_thread_archived",
    {
      description:
        "Archive or unarchive a Discord thread or forum post. Optionally lock it so only members with Manage Threads can unarchive it. This needs the Manage Threads permission.",
      inputSchema: {
        bot,
        thread_id: z.string().describe("The ID of the thread or forum post."),
        archived: z.boolean().describe("True to archive (close) the thread, false to unarchive it."),
        locked: z
          .boolean()
          .optional()
          .describe("If true, only members with Manage Threads can unarchive the thread. If false, unlock it."),
      },
    },
    ({ bot: name, thread_id, archived, locked }) =>
      run(async () => {
        await bridges.setThreadArchived(name, thread_id, archived, locked);
        if (archived && locked) return "Archived and locked.";
        if (!archived && locked) return "Unarchived and locked.";
        if (!archived && locked === false) return "Unarchived and unlocked.";
        return archived ? "Archived." : "Unarchived.";
      }),
  );
  mcp.registerTool(
    "list_forum_tags",
    {
      description: "List the tags that a Discord forum offers (id, name, emoji, moderated).",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the forum channel. Use list_channels to find it."),
      },
    },
    ({ bot: name, channel_id }) =>
      run(async () =>
        JSON.stringify(
          (await bridges.listForumTags(name, channel_id)).map((tag) => ({
            id: tag.id,
            name: tag.name,
            moderated: tag.moderated,
            ...(tag.emoji ? { emoji: tag.emoji } : {}),
          })),
        ),
      ),
  );
  mcp.registerTool(
    "set_thread_tags",
    {
      description:
        "Replace the tags on a Discord forum post. Set tag_ids and/or tag_names from list_forum_tags. An empty list removes all tags. A post can have a maximum of 5 tags. This needs the Manage Threads permission.",
      inputSchema: {
        bot,
        thread_id: z.string().describe("The ID of the forum post (thread)."),
        tag_ids: z.array(z.string()).optional().describe("The IDs of the tags to apply. This replaces the current tags."),
        tag_names: z
          .array(z.string())
          .optional()
          .describe("The names of the tags to apply, instead of or together with tag_ids."),
      },
    },
    ({ bot: name, thread_id, tag_ids, tag_names }) =>
      run(async () =>
        JSON.stringify(
          (
            await bridges.setThreadTags(name, thread_id, {
              ...(tag_ids ? { ids: tag_ids } : {}),
              ...(tag_names ? { names: tag_names } : {}),
            })
          ).map((tag) => ({
            id: tag.id,
            name: tag.name,
            moderated: tag.moderated,
            ...(tag.emoji ? { emoji: tag.emoji } : {}),
          })),
        ),
      ),
  );
  mcp.registerTool(
    "create_forum_tag",
    {
      description:
        "Create a tag on a Discord forum. This needs the Manage Channels permission. A forum can have a maximum of 20 tags. The name can have a maximum of 20 characters.",
      inputSchema: {
        bot,
        channel_id: z.string().describe("The ID of the forum channel."),
        name: z.string().describe("The name of the new tag."),
        emoji: z.string().optional().describe("A Unicode emoji, or a custom emoji of the form <:name:id>."),
      },
    },
    ({ bot: name, channel_id, name: tagName, emoji }) =>
      run(async () => {
        const tag = await bridges.createForumTag(name, channel_id, tagName, emoji);
        return JSON.stringify({
          id: tag.id,
          name: tag.name,
          moderated: tag.moderated,
          ...(tag.emoji ? { emoji: tag.emoji } : {}),
        });
      }),
  );
  mcp.registerTool(
    "list_channels",
    {
      description:
        "List the Discord text channels, announcement channels, forums, active threads, and archived forum posts where you can read and send messages, and the bots that can see each channel. Each channel includes server_id and owner_id (the server owner's Discord user ID). Archived threads have archived: true. To read older forum posts, use read_messages on the forum channel_id.",
    },
    () =>
      run(async () =>
        JSON.stringify(
          (await bridges.listChannels()).map((c) => ({
            id: c.id,
            name: c.name,
            server: c.guildName,
            bots: c.bots,
            ...(c.guildId ? { server_id: c.guildId } : {}),
            ...(c.ownerId ? { owner_id: c.ownerId } : {}),
            ...(c.type ? { type: c.type } : {}),
            ...(c.parentId ? { parent_id: c.parentId } : {}),
            ...(c.parentName ? { parent_name: c.parentName } : {}),
            ...(c.archived ? { archived: true } : {}),
          })),
        ),
      ),
  );
  return mcp;
}
