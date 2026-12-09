import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createBridge, Refusal } from "../src/application/bridge";
import { createBridges } from "../src/application/bridges";
import { openTaskStore } from "../src/adapters/sqlite-task-store";
import { startMcpServer } from "../src/adapters/mcp-server";
import {
  DM_REFUSED,
  MISSING_MANAGE_MESSAGES,
  MISSING_MANAGE_THREADS,
  unknownMessage,
  unknownThread,
} from "../src/adapters/discord-gateway";
import { FakeDiscord, FakeRoutine } from "./support/fakes";

const TOKEN = "connector-token";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup() {
  const discord = new FakeDiscord();
  const bridge = createBridge({
    discord,
    routine: new FakeRoutine(),
    tasks: openTaskStore(":memory:"),
    clock: () => new Date("2026-11-14T12:00:00Z"),
    newTaskId: () => "task-1",
    log: () => {},
  });
  const server = startMcpServer({ bridges: createBridges({ default: bridge }), token: TOKEN, port: 0 });
  cleanups.push(() => server.stop());
  return { bridge, discord, url: server.url };
}

/** Connects a real MCP client, as Grok Bot does when it uses the custom connector. */
async function connect(url: URL, token = TOKEN) {
  const client = new Client({ name: "test-grok-bot", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  cleanups.push(() => client.close());
  return client;
}

describe("connector access", () => {
  test("the MCP server refuses a request without the connector token", async () => {
    const { url } = setup();

    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });

    expect(response.status).toBe(401);
  });
});

describe("Discord tools", () => {
  test("Grok Bot sees the Discord tools", async () => {
    const { url } = setup();
    const client = await connect(url);

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_reaction",
      "answer_task",
      "create_forum_tag",
      "delete_message",
      "delete_thread",
      "list_channels",
      "list_forum_tags",
      "read_dm",
      "read_messages",
      "send_dm",
      "send_message",
      "set_thread_archived",
      "set_thread_tags",
    ]);
  });
});

const mention = {
  messageId: "m1",
  channelId: "c1",
  channelName: "general",
  guildId: "g1",
  requester: { id: "u1", name: "Ada" },
  text: "Find the bug",
};

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");
}

describe("answer_task", () => {
  test("posts the Answer as a reply to the origin message", async () => {
    const { bridge, discord, url } = setup();
    await bridge.giveTask(mention);
    const client = await connect(url);

    const result = await client.callTool({ name: "answer_task", arguments: { task_id: "task-1", text: "Fixed." } });

    expect(result.isError).toBeFalsy();
    expect(discord.sent).toEqual([{ channelId: "c1", replyTo: "m1", text: "Fixed." }]);
  });

  test("tells Grok Bot what is wrong when the Task does not exist", async () => {
    const { url } = setup();
    const client = await connect(url);

    const result = await client.callTool({ name: "answer_task", arguments: { task_id: "nope", text: "Fixed." } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('There is no task with the ID "nope".');
  });
});

describe("files", () => {
  test("answer_task attaches text files and binary files, so that long work goes in a file", async () => {
    const { bridge, discord, url } = setup();
    await bridge.giveTask(mention);
    const client = await connect(url);

    const result = await client.callTool({
      name: "answer_task",
      arguments: {
        task_id: "task-1",
        text: "Sign ready.",
        files: [
          { name: "sign.svg", content: "<svg/>" },
          { name: "note.txt", content_base64: Buffer.from("hej").toString("base64") },
        ],
      },
    });

    expect(result.isError).toBeFalsy();
    expect(discord.sent).toEqual([
      {
        channelId: "c1",
        replyTo: "m1",
        text: "Sign ready.",
        files: [
          { name: "sign.svg", text: "<svg/>" },
          { name: "note.txt", text: "hej" },
        ],
      },
    ]);
  });

  test("tells Grok Bot what is wrong when a file has no content or two contents", async () => {
    const { url } = setup();
    const client = await connect(url);

    const none = await client.callTool({ name: "send_message", arguments: { channel_id: "c1", text: "x", files: [{ name: "a.svg" }] } });
    const two = await client.callTool({
      name: "send_message",
      arguments: { channel_id: "c1", text: "x", files: [{ name: "a.svg", content: "<svg/>", content_base64: "PHN2Zy8+" }] },
    });

    expect(textOf(none)).toBe('The file "a.svg" must have content or content_base64, not both and not none.');
    expect(textOf(two)).toBe('The file "a.svg" must have content or content_base64, not both and not none.');
  });
});

const BEN = "123456789012345678";
const TENANT = "987654321098765432";

function setupDm(allowed: string[] = [BEN]) {
  const discord = new FakeDiscord();
  const bridge = createBridge({
    discord,
    routine: new FakeRoutine(),
    tasks: openTaskStore(":memory:"),
    clock: () => new Date("2026-11-14T12:00:00Z"),
    newTaskId: () => "task-1",
    log: () => {},
  });
  const server = startMcpServer({
    bridges: createBridges({ default: bridge }, { dmAllowedUserIds: allowed }),
    token: TOKEN,
    port: 0,
  });
  cleanups.push(() => server.stop());
  return { discord, url: server.url };
}

describe("send_dm", () => {
  test("DMs an allowlisted user, opens the channel, and returns the DM channel id and message ids", async () => {
    const { discord, url } = setupDm();
    const client = await connect(url);

    const result = await client.callTool({
      name: "send_dm",
      arguments: { user_id: BEN, text: "Your 8am brief." },
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(`Sent. DM channel ID: dm-${BEN} Message IDs: 1000`);
    expect(discord.createdDms).toEqual([BEN]);
    expect(discord.sent).toEqual([{ channelId: `dm-${BEN}`, text: "Your 8am brief." }]);
  });

  test("attaches files, as send_message does", async () => {
    const { discord, url } = setupDm();
    const client = await connect(url);

    const result = await client.callTool({
      name: "send_dm",
      arguments: {
        user_id: BEN,
        text: "Brief attached.",
        files: [{ name: "brief.md", content: "# Wednesday" }],
      },
    });

    expect(result.isError).toBeFalsy();
    expect(discord.sent).toEqual([
      { channelId: `dm-${BEN}`, text: "Brief attached.", files: [{ name: "brief.md", text: "# Wednesday" }] },
    ]);
  });

  test("refuses when DM_ALLOWED_USER_IDS is not set, so the bot cannot DM tenants", async () => {
    const { url } = setup();
    const client = await connect(url);

    const result = await client.callTool({ name: "send_dm", arguments: { user_id: BEN, text: "Hi" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("DM_ALLOWED_USER_IDS");
  });

  test("refuses a user ID that is not on the allowlist", async () => {
    const { discord, url } = setupDm([BEN]);
    const client = await connect(url);

    const result = await client.callTool({ name: "send_dm", arguments: { user_id: TENANT, text: "Hi tenant" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(TENANT);
    expect(textOf(result)).toContain(BEN);
    expect(discord.sent).toEqual([]);
  });

  test("refuses a name instead of a user ID", async () => {
    const { discord, url } = setupDm();
    const client = await connect(url);

    const result = await client.callTool({ name: "send_dm", arguments: { user_id: "Ben", text: "Hi" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("user_id must be a Discord user ID");
    expect(discord.sent).toEqual([]);
  });

  test("sends a clear error when Discord refuses the DM", async () => {
    const { discord, url } = setupDm();
    discord.createDm = async () => {
      throw new Refusal(DM_REFUSED);
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "send_dm", arguments: { user_id: BEN, text: "Hi" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(DM_REFUSED);
  });
});

describe("read_dm", () => {
  test("reads the DM channel with an allowlisted user and returns the channel id", async () => {
    const { discord, url } = setupDm();
    discord.history.set(`dm-${BEN}`, [
      { id: "m1", authorId: BEN, authorName: "Ben", text: "got it", sentAt: new Date("2026-12-09T08:01:00Z") },
    ]);
    const client = await connect(url);

    const result = await client.callTool({ name: "read_dm", arguments: { user_id: BEN, limit: 10 } });

    expect(JSON.parse(textOf(result))).toEqual({
      dm_channel_id: `dm-${BEN}`,
      messages: [{ id: "m1", author: { id: BEN, name: "Ben" }, text: "got it", sent_at: "2026-12-09T08:01:00.000Z" }],
    });
  });

  test("refuses a user ID that is not on the allowlist", async () => {
    const { url } = setupDm([BEN]);
    const client = await connect(url);

    const result = await client.callTool({ name: "read_dm", arguments: { user_id: TENANT } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(TENANT);
  });
});

describe("send_message", () => {
  test("sends a message to any channel, also as a reply, and returns the new message IDs", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const plain = await client.callTool({ name: "send_message", arguments: { channel_id: "c9", text: "Report ready." } });
    await client.callTool({ name: "send_message", arguments: { channel_id: "c9", text: "Done.", reply_to: "m7" } });

    expect(discord.sent).toEqual([
      { channelId: "c9", text: "Report ready." },
      { channelId: "c9", text: "Done.", replyTo: "m7" },
    ]);
    expect(textOf(plain)).toBe("Sent. Message IDs: 1000");
  });
});

describe("read_messages", () => {
  test("returns the messages of a channel as JSON, oldest first", async () => {
    const { discord, url } = setup();
    discord.history.set("c1", [
      { id: "m1", authorId: "u1", authorName: "Ada", text: "Is the build green?", sentAt: new Date("2026-11-14T09:00:00Z") },
      { id: "m2", authorId: "u2", authorName: "Bob", text: "No, test 3 fails.", sentAt: new Date("2026-11-14T09:01:00Z") },
    ]);
    const client = await connect(url);

    const result = await client.callTool({ name: "read_messages", arguments: { channel_id: "c1", limit: 10 } });

    expect(JSON.parse(textOf(result))).toEqual([
      { id: "m1", author: { id: "u1", name: "Ada" }, text: "Is the build green?", sent_at: "2026-11-14T09:00:00.000Z" },
      { id: "m2", author: { id: "u2", name: "Bob" }, text: "No, test 3 fails.", sent_at: "2026-11-14T09:01:00.000Z" },
    ]);
  });

  test("reads the page before a message id, so Grok Bot can page through history", async () => {
    const { discord, url } = setup();
    discord.history.set("c1", [
      { id: "m1", authorId: "u1", authorName: "Ada", text: "old", sentAt: new Date("2026-11-14T09:00:00Z") },
      { id: "m2", authorId: "u2", authorName: "Bob", text: "mid", sentAt: new Date("2026-11-14T09:01:00Z") },
      { id: "m3", authorId: "u1", authorName: "Ada", text: "new", sentAt: new Date("2026-11-14T09:02:00Z") },
    ]);
    const client = await connect(url);

    const result = await client.callTool({ name: "read_messages", arguments: { channel_id: "c1", limit: 2, before: "m3" } });

    expect(JSON.parse(textOf(result))).toEqual([
      { id: "m1", author: { id: "u1", name: "Ada" }, text: "old", sent_at: "2026-11-14T09:00:00.000Z" },
      { id: "m2", author: { id: "u2", name: "Bob" }, text: "mid", sent_at: "2026-11-14T09:01:00.000Z" },
    ]);
  });

  test("includes reply and thread fields when they are set, so Grok Bot can review a forum or a thread", async () => {
    const { discord, url } = setup();
    discord.history.set("t1", [
      {
        id: "m1",
        authorId: "u1",
        authorName: "Ada",
        text: "Please add dark mode",
        sentAt: new Date("2026-11-14T09:00:00Z"),
        replyToId: "m0",
        threadId: "t1",
        threadName: "Dark mode",
      },
    ]);
    const client = await connect(url);

    const result = await client.callTool({ name: "read_messages", arguments: { channel_id: "t1" } });

    expect(JSON.parse(textOf(result))).toEqual([
      {
        id: "m1",
        author: { id: "u1", name: "Ada" },
        text: "Please add dark mode",
        sent_at: "2026-11-14T09:00:00.000Z",
        reply_to_id: "m0",
        thread_id: "t1",
        thread_name: "Dark mode",
      },
    ]);
  });
});

describe("delete_message", () => {
  test("deletes a message", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_message", arguments: { channel_id: "c1", message_id: "m9" } });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("Deleted.");
    expect(discord.deleted).toEqual([{ channelId: "c1", messageId: "m9" }]);
  });

  test("sends a clear error when the message id is unknown", async () => {
    const { discord, url } = setup();
    discord.deleteMessage = async () => {
      throw new Refusal(unknownMessage("m9"));
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_message", arguments: { channel_id: "c1", message_id: "m9" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('There is no message with the ID "m9"');
  });

  test("sends a clear error when the Bridge user cannot manage messages", async () => {
    const { discord, url } = setup();
    discord.deleteMessage = async () => {
      throw new Refusal(MISSING_MANAGE_MESSAGES);
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_message", arguments: { channel_id: "c1", message_id: "m9" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(MISSING_MANAGE_MESSAGES);
  });
});

describe("forum moderation", () => {
  test("delete_thread deletes a thread or forum post", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_thread", arguments: { thread_id: "t9" } });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("Deleted.");
    expect(discord.deletedThreads).toEqual(["t9"]);
  });

  test("delete_thread sends a clear error when the Bridge user cannot manage threads", async () => {
    const { discord, url } = setup();
    discord.deleteThread = async () => {
      throw new Refusal(MISSING_MANAGE_THREADS);
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_thread", arguments: { thread_id: "t9" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(MISSING_MANAGE_THREADS);
  });

  test("delete_thread sends a clear error when the thread id is unknown", async () => {
    const { discord, url } = setup();
    discord.deleteThread = async () => {
      throw new Refusal(unknownThread("nope"));
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "delete_thread", arguments: { thread_id: "nope" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('There is no thread or forum post with the ID "nope"');
  });

  test("set_thread_archived archives, unarchives, and can lock a thread", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const archived = await client.callTool({
      name: "set_thread_archived",
      arguments: { thread_id: "t9", archived: true, locked: true },
    });
    const opened = await client.callTool({ name: "set_thread_archived", arguments: { thread_id: "t9", archived: false } });

    expect(textOf(archived)).toBe("Archived and locked.");
    expect(textOf(opened)).toBe("Unarchived.");
    expect(discord.threadArchives).toEqual([
      { threadId: "t9", archived: true, locked: true },
      { threadId: "t9", archived: false },
    ]);
  });

  test("list_forum_tags returns the tags of a forum", async () => {
    const { discord, url } = setup();
    discord.forumTags.set("f1", [{ id: "1", name: "bug", moderated: true, emoji: "🐛" }]);
    const client = await connect(url);

    const result = await client.callTool({ name: "list_forum_tags", arguments: { channel_id: "f1" } });

    expect(JSON.parse(textOf(result))).toEqual([{ id: "1", name: "bug", moderated: true, emoji: "🐛" }]);
  });

  test("set_thread_tags replaces tags by id or name, and refuses more than five", async () => {
    const { discord, url } = setup();
    discord.forumTags.set("f1", [
      { id: "1", name: "bug", moderated: false },
      { id: "2", name: "feature", moderated: false },
      { id: "3", name: "docs", moderated: false },
      { id: "4", name: "urgent", moderated: false },
      { id: "5", name: "dup", moderated: false },
      { id: "6", name: "extra", moderated: false },
    ]);
    discord.threadForum.set("t9", "f1");
    const client = await connect(url);

    const ok = await client.callTool({
      name: "set_thread_tags",
      arguments: { thread_id: "t9", tag_ids: ["1"], tag_names: ["feature"] },
    });
    const tooMany = await client.callTool({
      name: "set_thread_tags",
      arguments: { thread_id: "t9", tag_ids: ["1", "2", "3", "4", "5", "6"] },
    });

    expect(JSON.parse(textOf(ok))).toEqual([
      { id: "1", name: "bug", moderated: false },
      { id: "2", name: "feature", moderated: false },
    ]);
    expect(textOf(tooMany)).toBe("A forum post can have a maximum of 5 tags.");
    expect(discord.tagUpdates[0]).toEqual({ threadId: "t9", ids: ["1"], names: ["feature"] });
  });

  test("create_forum_tag creates a tag on a forum", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const result = await client.callTool({
      name: "create_forum_tag",
      arguments: { channel_id: "f1", name: "bug", emoji: "🐛" },
    });

    expect(JSON.parse(textOf(result))).toEqual({ id: "1000", name: "bug", moderated: false, emoji: "🐛" });
    expect(discord.createdTags).toEqual([{ channelId: "f1", name: "bug", emoji: "🐛" }]);
  });

  test("list_channels includes archived forum posts", async () => {
    const { discord, url } = setup();
    discord.channels = [
      { id: "f1", name: "feature-requests", guildName: "Team", type: "forum" },
      {
        id: "t9",
        name: "Dark mode",
        guildName: "Team",
        type: "thread",
        parentId: "f1",
        parentName: "feature-requests",
        archived: true,
      },
    ];
    const client = await connect(url);

    const result = await client.callTool({ name: "list_channels", arguments: {} });

    expect(JSON.parse(textOf(result))).toEqual([
      { id: "f1", name: "feature-requests", server: "Team", bots: ["default"], type: "forum" },
      {
        id: "t9",
        name: "Dark mode",
        server: "Team",
        bots: ["default"],
        type: "thread",
        parent_id: "f1",
        parent_name: "feature-requests",
        archived: true,
      },
    ]);
  });
});

describe("start_thread", () => {
  test("send_message can start a public thread from a message", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    const result = await client.callTool({
      name: "send_message",
      arguments: { channel_id: "c1", text: "I can help.", reply_to: "m1", start_thread: "Password reset" },
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("Sent. Message IDs: 1000 Thread ID: 1001");
    expect(discord.sent).toEqual([{ channelId: "c1", text: "I can help.", replyTo: "m1", startThread: "Password reset" }]);
  });
});

describe("add_reaction and list_channels", () => {
  test("add_reaction adds an emoji to a message", async () => {
    const { discord, url } = setup();
    const client = await connect(url);

    await client.callTool({ name: "add_reaction", arguments: { channel_id: "c1", message_id: "m5", emoji: "✅" } });

    expect(discord.reactions).toEqual([{ channelId: "c1", messageId: "m5", emoji: "✅" }]);
  });

  test("list_channels shows the channels where Grok Bot can act", async () => {
    const { discord, url } = setup();
    discord.channels = [
      { id: "c1", name: "general", guildName: "Team", guildId: "g1", ownerId: "123456789012345678" },
    ];
    const client = await connect(url);

    const result = await client.callTool({ name: "list_channels", arguments: {} });

    expect(JSON.parse(textOf(result))).toEqual([
      { id: "c1", name: "general", server: "Team", bots: ["default"], server_id: "g1", owner_id: "123456789012345678" },
    ]);
  });
});

describe("Discord errors", () => {
  test("sends a Discord error to Grok Bot as a tool error, with the Discord message", async () => {
    const { discord, url } = setup();
    discord.sendMessage = async () => {
      throw new Error("Missing Permissions");
    };
    const client = await connect(url);

    const result = await client.callTool({ name: "send_message", arguments: { channel_id: "c1", text: "Hi" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Discord did not do the action: Missing Permissions");
  });
});

describe("more than one Discord bot", () => {
  function setupTwo() {
    const discords = { pia: new FakeDiscord(), ditte: new FakeDiscord() };
    const bridgeFor = (name: "pia" | "ditte") =>
      createBridge({
        discord: discords[name],
        routine: new FakeRoutine(),
        tasks: openTaskStore(":memory:", name),
        clock: () => new Date(),
        newTaskId: () => `${name}-task`,
        log: () => {},
      });
    const bridges = { pia: bridgeFor("pia"), ditte: bridgeFor("ditte") };
    const server = startMcpServer({
      bridges: createBridges(bridges, { userIds: { pia: "pia-user", ditte: "ditte-user" } }),
      token: TOKEN,
      port: 0,
    });
    cleanups.push(() => server.stop());
    return { discords, bridges, url: server.url };
  }

  test("each tool acts as the Discord bot that Grok Bot names", async () => {
    const { discords, url } = setupTwo();
    const client = await connect(url);

    await client.callTool({ name: "send_message", arguments: { bot: "pia", channel_id: "c1", text: "From Pia" } });
    await client.callTool({ name: "add_reaction", arguments: { bot: "ditte", channel_id: "c1", message_id: "m1", emoji: "✅" } });

    expect(discords.pia.sent).toEqual([{ channelId: "c1", text: "From Pia" }]);
    expect(discords.pia.reactions).toEqual([]);
    expect(discords.ditte.sent).toEqual([]);
    expect(discords.ditte.reactions).toEqual([{ channelId: "c1", messageId: "m1", emoji: "✅" }]);
  });

  test("Grok Bot sees the names of the Discord bots in the tools", async () => {
    const { url } = setupTwo();
    const client = await connect(url);

    const { tools } = await client.listTools();
    const send = tools.find((t) => t.name === "send_message")!;

    expect((send.inputSchema.properties as Record<string, { description: string }>).bot!.description).toContain("pia, ditte");
  });

  test("a tool call without a bot does nothing, because the Bridge cannot know which bot must act", async () => {
    const { discords, url } = setupTwo();
    const client = await connect(url);

    const result = await client.callTool({ name: "send_message", arguments: { channel_id: "c1", text: "Hi" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Set "bot" to the name of a Discord bot: pia, ditte.');
    expect(discords.pia.sent).toEqual([]);
    expect(discords.ditte.sent).toEqual([]);
  });

  test("tells Grok Bot the correct names when a bot does not exist", async () => {
    const { url } = setupTwo();
    const client = await connect(url);

    const result = await client.callTool({ name: "read_messages", arguments: { bot: "Pia", channel_id: "c1" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('There is no Discord bot with the name "Pia". The names are: pia, ditte.');
  });

  test("answer_task posts the Answer as the bot that received the Task, without a bot setting", async () => {
    const { discords, bridges, url } = setupTwo();
    await bridges.ditte.giveTask(mention);
    const client = await connect(url);

    const result = await client.callTool({ name: "answer_task", arguments: { task_id: "ditte-task", text: "Done." } });

    expect(result.isError).toBeFalsy();
    expect(discords.ditte.sent).toEqual([{ channelId: "c1", replyTo: "m1", text: "Done." }]);
    expect(discords.pia.sent).toEqual([]);
  });

  test("answer_task and send_message can mention a different bot, so that the bots can give each other tasks", async () => {
    const { discords, bridges, url } = setupTwo();
    await bridges.ditte.giveTask(mention);
    const client = await connect(url);

    await client.callTool({ name: "answer_task", arguments: { task_id: "ditte-task", text: "what is next?", mention: ["pia"] } });
    await client.callTool({ name: "send_message", arguments: { bot: "pia", channel_id: "c1", text: "a logo?", mention: ["ditte"] } });

    expect(discords.ditte.sent).toEqual([
      { channelId: "c1", replyTo: "m1", text: "<@pia-user> what is next?", mentions: ["pia-user"] },
    ]);
    expect(discords.pia.sent).toEqual([{ channelId: "c1", text: "<@ditte-user> a logo?", mentions: ["ditte-user"] }]);
  });

  test("list_channels shows which bots can see each channel", async () => {
    const { discords, url } = setupTwo();
    discords.pia.channels = [
      { id: "c1", name: "general", guildName: "Team" },
      { id: "c2", name: "support", guildName: "Team" },
    ];
    discords.ditte.channels = [{ id: "c1", name: "general", guildName: "Team" }];
    const client = await connect(url);

    const result = await client.callTool({ name: "list_channels", arguments: {} });

    expect(JSON.parse(textOf(result))).toEqual([
      { id: "c1", name: "general", server: "Team", bots: ["pia", "ditte"] },
      { id: "c2", name: "support", server: "Team", bots: ["pia"] },
    ]);
  });
});
