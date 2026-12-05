# Grok Bot can moderate forum posts: delete threads, archive them, and set tags

Support bots review forums such as feature-requests. They need to remove a whole post, close a thread, and apply the forum's tags. The Discord tools now include `delete_thread`, `set_thread_archived`, `list_forum_tags`, `set_thread_tags`, and `create_forum_tag`. `delete_message` also works in an archived thread: the Bridge unarchives, deletes, then archives again. `read_messages` on a forum already listed archived posts; `list_channels` now lists them too.

These actions need **Manage Threads**. Creating a tag needs **Manage Channels**. A missing permission or an unknown id returns a Refusal that Grok Bot can correct. The invite URL and the README list both permissions.

## Considered options

- **Only operate on active threads.** Archived posts are the ones a support bot most often closes or removes. Discord rejects some actions on archived threads, so the Bridge unarchives, acts, then restores.
- **Omit `create_forum_tag`.** A person can create tags in Discord. The tool is a small use of `setAvailableTags`, so the Bridge includes it and documents Manage Channels.
