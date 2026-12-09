import { describe, expect, test } from "bun:test";
import { Refusal } from "../src/application/bridge";
import { createBridges } from "../src/application/bridges";
import { createBridge } from "../src/application/bridge";
import { openTaskStore } from "../src/adapters/sqlite-task-store";
import {
  DM_MISSING_ACCESS,
  DM_NO_MUTUAL_SERVER,
  DM_REFUSED,
  DM_TOO_FAST,
  refusalFromDiscordDm,
} from "../src/adapters/discord-gateway";
import { NO_DM_ALLOWLIST, parseDmAllowedUserIds, requireDmAllowed } from "../src/dm";
import { FakeDiscord, FakeRoutine } from "./support/fakes";

const BEN = "123456789012345678";
const TENANT = "987654321098765432";

describe("DM_ALLOWED_USER_IDS", () => {
  test("reads a comma-separated list of Discord user IDs", () => {
    expect(parseDmAllowedUserIds(` ${BEN}, ${TENANT} `)).toEqual([BEN, TENANT]);
  });

  test("treats empty as no allowlist, so the DM tools refuse", () => {
    expect(parseDmAllowedUserIds("")).toEqual([]);
    expect(parseDmAllowedUserIds("   ")).toEqual([]);
  });

  test("drops duplicate IDs", () => {
    expect(parseDmAllowedUserIds(`${BEN},${BEN}`)).toEqual([BEN]);
  });

  test("gives an error when an entry is not a user ID", () => {
    expect(() => parseDmAllowedUserIds("Ben")).toThrow("DM_ALLOWED_USER_IDS");
    expect(() => parseDmAllowedUserIds("123")).toThrow("DM_ALLOWED_USER_IDS");
  });
});

describe("the DM allowlist", () => {
  test("refuses when the list is empty", () => {
    expect(() => requireDmAllowed(BEN, [])).toThrow(NO_DM_ALLOWLIST);
  });

  test("refuses a user ID that is not on the list, so the bot cannot DM tenants", () => {
    expect(() => requireDmAllowed(TENANT, [BEN])).toThrow(TENANT);
    expect(() => requireDmAllowed(TENANT, [BEN])).toThrow("DM_ALLOWED_USER_IDS");
  });

  test("accepts a user ID on the list", () => {
    expect(requireDmAllowed(` ${BEN} `, [BEN])).toBe(BEN);
  });

  test("refuses a name instead of a user ID", () => {
    expect(() => requireDmAllowed("Ben", [BEN])).toThrow("user_id must be a Discord user ID");
  });
});

describe("Discord DM errors", () => {
  test("maps Discord 50007 to a clear Refusal about DMs from server members", () => {
    expect(refusalFromDiscordDm({ code: 50007 }, BEN)?.message).toBe(DM_REFUSED);
  });

  test("maps Discord 50278 when the user shares no server with the bot", () => {
    expect(refusalFromDiscordDm({ code: 50278 }, BEN)?.message).toBe(DM_NO_MUTUAL_SERVER);
  });

  test("maps Discord 40003 when the bot opens DMs too fast", () => {
    expect(refusalFromDiscordDm({ code: 40003 }, BEN)?.message).toBe(DM_TOO_FAST);
  });

  test("maps Discord 10013 when the user ID does not exist", () => {
    expect(refusalFromDiscordDm({ code: 10013 }, BEN)?.message).toContain(BEN);
  });

  test("maps Discord 50001 when access is missing", () => {
    expect(refusalFromDiscordDm({ code: 50001 }, BEN)?.message).toBe(DM_MISSING_ACCESS);
  });

  test("leaves other Discord errors to the caller", () => {
    expect(refusalFromDiscordDm({ code: 50013 }, BEN)).toBeUndefined();
  });
});

describe("send_dm on a Bridge", () => {
  test("opens the DM channel, sends the message, and returns the DM channel id", async () => {
    const discord = new FakeDiscord();
    const bridge = createBridge({
      discord,
      routine: new FakeRoutine(),
      tasks: openTaskStore(":memory:"),
      clock: () => new Date(),
      newTaskId: () => "task-1",
      log: () => {},
    });

    const result = await bridge.sendDm(BEN, "Brief ready.", {
      files: [{ name: "brief.md", data: new TextEncoder().encode("# hi") }],
    });

    expect(result).toEqual({ messageIds: ["1000"], channelId: `dm-${BEN}` });
    expect(discord.createdDms).toEqual([BEN]);
    expect(discord.sent).toEqual([
      { channelId: `dm-${BEN}`, text: "Brief ready.", files: [{ name: "brief.md", text: "# hi" }] },
    ]);
  });

  test("refuses a message without text or files", async () => {
    const discord = new FakeDiscord();
    const bridge = createBridge({
      discord,
      tasks: openTaskStore(":memory:"),
      clock: () => new Date(),
      newTaskId: () => "task-1",
      log: () => {},
    });

    await expect(bridge.sendDm(BEN, "  ")).rejects.toThrow("The message has no text.");
    expect(discord.createdDms).toEqual([]);
  });
});

describe("the Bridges allowlist", () => {
  function setup(allowed?: string[]) {
    const discord = new FakeDiscord();
    const bridge = createBridge({
      discord,
      routine: new FakeRoutine(),
      tasks: openTaskStore(":memory:"),
      clock: () => new Date(),
      newTaskId: () => "task-1",
      log: () => {},
    });
    const bridges = createBridges({ default: bridge }, allowed ? { dmAllowedUserIds: allowed } : {});
    return { discord, bridges };
  }

  test("send_dm refuses when DM_ALLOWED_USER_IDS is not set", async () => {
    const { discord, bridges } = setup();

    await expect(bridges.sendDm(undefined, BEN, "Hi")).rejects.toThrow(NO_DM_ALLOWLIST);
    expect(discord.sent).toEqual([]);
    expect(discord.createdDms).toEqual([]);
  });

  test("send_dm refuses a user who is not on the allowlist", async () => {
    const { discord, bridges } = setup([BEN]);

    await expect(bridges.sendDm(undefined, TENANT, "Hi tenant")).rejects.toBeInstanceOf(Refusal);
    expect(discord.sent).toEqual([]);
  });

  test("send_dm and read_dm work for an allowlisted user", async () => {
    const { discord, bridges } = setup([BEN]);
    discord.history.set(`dm-${BEN}`, [
      { id: "m1", authorId: BEN, authorName: "Ben", text: "thanks", sentAt: new Date("2026-12-09T08:00:00Z") },
    ]);

    const sent = await bridges.sendDm(undefined, BEN, "Morning brief.");
    const read = await bridges.readDm(undefined, BEN, { limit: 20 });

    expect(sent.channelId).toBe(`dm-${BEN}`);
    expect(discord.sent).toEqual([{ channelId: `dm-${BEN}`, text: "Morning brief." }]);
    expect(read.channelId).toBe(`dm-${BEN}`);
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0]!.text).toBe("thanks");
  });
});
