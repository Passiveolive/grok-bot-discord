import { Refusal } from "./application/bridge";

/** Discord user IDs are snowflakes: 17 to 20 digits. */
export const DISCORD_USER_ID = /^\d{17,20}$/;

export const NO_DM_ALLOWLIST =
  "The Bridge does not open direct messages. The owner must set DM_ALLOWED_USER_IDS to a comma-separated list of Discord user IDs. The Bridge must not DM other members of the server.";

export function dmNotAllowedMessage(userId: string, allowed: string[]): string {
  return `The Bridge can open a direct message only with these user IDs: ${allowed.join(", ")}. "${userId}" is not on the list. The owner sets DM_ALLOWED_USER_IDS. This bot must not DM other members of the server.`;
}

export const INVALID_USER_ID =
  "user_id must be a Discord user ID (a number with 17 to 20 digits), not a name. Each message from read_messages has author.id. Each channel from list_channels has owner_id (the server owner).";

/** Reads DM_ALLOWED_USER_IDS. Empty or unset means the DM tools refuse. */
export function parseDmAllowedUserIds(raw: string): string[] {
  if (!raw.trim()) return [];
  const ids = raw.split(",").map((item) => item.trim()).filter(Boolean);
  for (const id of ids) {
    if (!DISCORD_USER_ID.test(id)) {
      throw new Error(
        `DM_ALLOWED_USER_IDS must be Discord user IDs (numbers with 17 to 20 digits), separated by commas. "${id}" is not a user ID.`,
      );
    }
  }
  return [...new Set(ids)];
}

export function requireDiscordUserId(userId: string): string {
  const id = userId.trim();
  if (!DISCORD_USER_ID.test(id)) throw new Refusal(INVALID_USER_ID);
  return id;
}

/** Throws a Refusal unless the user ID is on the allowlist. Returns the trimmed ID. */
export function requireDmAllowed(userId: string, allowed: string[]): string {
  const id = requireDiscordUserId(userId);
  if (allowed.length === 0) throw new Refusal(NO_DM_ALLOWLIST);
  if (!allowed.includes(id)) throw new Refusal(dmNotAllowedMessage(id, allowed));
  return id;
}
