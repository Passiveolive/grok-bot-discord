# Optional listen-all forwards every human message, with the mention path as the default

A tech-support bot must read questions in a channel even when nobody mentions it. The default of this Bridge stays the same: only a mention or a DM gives a Task. When `LISTEN_ALL_MESSAGES` is on, the Bridge also sends each new human message in the channels (and threads) the bot can see. The Grok Bot decides if it replies. Messages from bots, including the Bridge user, never become Listened tasks.

An allowlist and a denylist limit the channels. A cheap pre-filter can skip short messages and emoji-only messages, so a busy channel does not use a routine run for each 👍. The pre-filter is off by default.

A mention always wins. Listen-all does not send a message that already gives a Task. If listen-all sends a message, the router does not send it again.

## Considered options

- **Use only the router.** The router needs an OpenAI key and can miss a support question. Listen-all is for one bot that must see every human message.
- **Forward every message, including bots.** This creates loops. The Bridge never forwards bots in listen-all.
- **Add 👀 to every listened message.** Then the channel looks as if the bot acts on every line. The Grok Bot adds 👀 only if it acts, as with a Routed task.

## Consequences

- Each Listened task uses a routine run of your Grok Bot plan. Use the allowlist and the pre-filter in a busy server.
- With more than one bot, each bot that has listen-all on receives the message. Turn it off on a bot in `bridges.json` with `LISTEN_ALL_MESSAGES: false`.
- The Handoff includes the channel, the thread, the author, the message id, and whether the message is a reply, so Grok Bot can decide, then reply with `answer_task` or start a thread with `start_thread`.
