# Grok Bot can send a Discord DM only to allowlisted user IDs

A calendar bot must send briefs and alerts to the server owner as a direct message, not in a public channel. The Discord tools now include `send_dm` (text, Markdown, optional files, same limits as `send_message`) and `read_dm`. `send_dm` opens the DM channel if needed and returns that channel id together with the message ids. `read_messages` already works with a DM channel id. `list_channels` includes `owner_id` (the server owner's user ID). `read_messages` already includes `author.id`.

The same Bridge user answers tenants in the public server. To prevent DMs to those tenants, `DM_ALLOWED_USER_IDS` is an allowlist. If it is unset or the user ID is not on it, the tool returns a Refusal. Incoming DMs (a member messages the bot) still create tasks.

Sending a DM does not need new privileged intents or bot permissions. The Direct Messages gateway intent is already on so the bot can receive DMs. Discord can still refuse if the person has Direct Messages from server members turned off, has blocked the bot, or shares no server with the bot; that is also a Refusal.

## Considered options

- **Reuse `send_message` with a user id.** A channel id and a user id are easy to mix up. A separate tool makes the allowlist obvious.
- **No allowlist.** Grok Bot would see tenant user IDs in `read_messages` and could DM them.
- **Server Members Intent to resolve names.** Not necessary: snowflakes are enough, and `list_channels` already has `owner_id`.
