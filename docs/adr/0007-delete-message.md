# Grok Bot can delete a Discord message when the Bridge user has Manage Messages

Support bots sometimes need to remove a message, for example a message that posted a secret, or a duplicate in a forum. The Discord tools now include `delete_message`. The Bridge user can always delete its own messages. To delete a message from a different member, the bot role needs **Manage Messages**. If that permission is missing, the tool returns a clear error. The invite URL and the README list this permission.

## Considered options

- **Only delete messages that the bot sent.** This needs no extra permission, but it cannot remove a secret that a person posted.
- **Silent failure.** Grok Bot could not correct the cause. A Refusal that names Manage Messages is better.
