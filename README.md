# Telegram Desk

Answer Telegram from Claude Code. Claude reads the chat and writes the reply, you see it in a pane beside the conversation exactly as Telegram will show it, and nothing is sent until you press **Send**.

[![Watch the demo: Telegram Desk](media/tg-desk-preview.gif)](media/tg-desk-en.mp4)

**[Watch the full demo with sound (74 s)](media/tg-desk-en.mp4)** · [Ukrainian version](media/tg-desk.mp4)

## What you get

- **A dashboard** of your work Telegram: who waits for your answer, whom you wait for, mentions, scheduled messages, every work chat, search and reply templates. Details below.
- **A draft, drawn like Telegram:** the last messages of the chat, the reply quote, your message, attachments, a translation under a draft in another language.
- **Context.** Claude re-reads the chat (photos and voice messages too) and writes with what it already knows about your projects and tasks.
- **Your decision.** Send, edit by hand, regenerate with a note, or cancel. Hotkeys 1 to 4. Send now, tonight, or on the next working day at 10:00.
- **Safety.** The pane never sends anything itself. Before sending, Claude re-reads the chat and stops if something new came in. Details: [docs/safety.md](docs/safety.md).

The pane speaks English by default; switch it to Ukrainian with the `language` option (`/plugin` → tg-desk → configure, or `pluginConfigs` in settings). The skill's own instructions for Claude are in Ukrainian.

## How it works

The repository has two parts:

| Folder | What it is |
| --- | --- |
| `plugin/` | `tg-desk`, a Claude Code mod: the pane, the `mcp__tg-desk__show` tool and the `/tg-desk` command. |
| `plugin/skills/tg-chat/` | `tg-chat`, a Claude Code skill: instructions for Claude plus `tg.py` (read and send with your own account through Telethon) and `tgwork.py` (a local, read-only copy of your work chats for the inbox). |

1. You ask Claude to answer a chat, or press **Draft reply** in the inbox.
2. Claude reads the chat with `tg.py`, writes a draft and shows it in the pane.
3. You press a button. The press reaches Claude as your own prompt.
4. On **Send**, Claude re-reads the chat and runs `tg.py send`. The pane marks the draft as sent.

## Dashboard

With no draft on screen, `/tg-desk` opens the dashboard. On top: your accounts (a green dot when the session works, how many chats have new messages, a press opens account management), today's numbers (chats answered, messages sent, the median time to answer) and a sync button.

| Tab | What it shows | Quick actions |
| --- | --- | --- |
| Огляд (Overview) | the top three of each list below | Draft, Remind, Open |
| Чекають (Waiting) | chats where someone waits for your answer | Draft reply, Template, 👍, Not needed, Remind tomorrow, ☆ important |
| Я чекаю (I'm waiting) | direct chats where you asked something and got no answer for a day or more | Remind (Claude drafts a nudge), Template, Later, Not waiting, Open in Telegram |
| Згадки (Mentions) | @mentions and replies to you in groups, a week back | Reply in thread, Group digest, Seen, Open in Telegram |
| Заплановано (Scheduled) | messages `tg.py` scheduled and has not sent yet | Send now, Cancel (both ask first) |
| Чати (Chats) | every work chat, newest first, with its unread count | Draft, Template, Digest, Mark read, Mute, Archive, Open in Telegram, ☆ |
| Пошук (Search) | search over the local copy of the work chats (30 days); nothing goes to Telegram | Reply, Digest, Open in Telegram |
| Шаблони (Templates) | your saved replies; `{name}` (or `{ім'я}`) becomes the person's first name; the draft style Claude learned from your edits | a template opens as a normal draft: edit, pick a time, press Send |

A chat marked ☆ important sends a desktop notification as soon as something new comes in. Important chats and templates are kept by Claude Code across sessions. Quick actions that change something in Telegram (mark read, mute, archive) only touch your own view of the chat; nothing is ever sent without a draft you approved.

### Person card, agreed meetings, drafts that learn

- **Person card.** Press a name anywhere in the dashboard: who they are (`role` and `note` from your contacts book), what is pending between you, a few lines on what you talked about lately (Claude summarises the local copy), shared groups, how fast each of you answers, and **Write**: say what about, Claude drafts it. Ticket keys become links when `ticket_url` is set in `config.json`.
- **Agreed meetings.** When a chat settles a call or a meeting (a date, a time, and the other side agreed), the overview shows it under **Meeting agreed** with **Add to calendar**. The press asks Claude to add it with your own calendar connector, checking for overlaps first. **Not this** hides it.
- **Drafts that learn.** What you change in a draft before **Send**, and what you ask for on **Regenerate**, becomes short style notes per chat and overall (`tgwork.py style`). `tg.py read` prints them for Claude, so the next draft is already written your way. You see and delete them in the person card and under Templates.

These use Claude Code's own model calls (`$.model`), billed like the rest of your session; the meeting check runs only on new talk that mentions a call and a time.

## Install

You need Claude Code with mod support, Python 3.10+ and [uv](https://docs.astral.sh/uv/). `ffmpeg` (thumbnails, voice) and Telegram Premium (voice transcripts) are optional.

1. Install the plugin. At the prompt of a Claude Code session:

       /plugin install tg-desk --marketplace VVriter/tg-desk

   Or from a shell: `claude plugin install tg-desk --marketplace VVriter/tg-desk`. The plugin carries the pane and the `tg-chat` skill, nothing else to copy.

2. Connect your first account. On the first start the pane opens by itself and walks you through it:
   - **Keys**: paste `api_id` and `api_hash` from <https://my.telegram.org> ("API development tools"). Once for all accounts.
   - **Name**: pick `personal`, `work` or type your own.
   - **QR code**: it is drawn right in the terminal. Scan it in Telegram → Settings → Devices → Link Desktop Device.

   Later, `/tg-accounts` lists your accounts and connects, adds or logs out of one. Prefer the command line? See [docs/configuration.md](docs/configuration.md#managing-accounts).

3. Ask Claude to answer someone in Telegram, or run `/tg-desk` to see who is waiting.

4. The inbox fills by itself: the pane keeps a local, read-only copy of your work chats and refreshes it every 10 minutes. Which chats count as work is set by a Telegram folder, see [docs/configuration.md](docs/configuration.md).

The session file gives full access to your Telegram account. Keep `~/.config/tg-chat` private.

## More

- [docs/configuration.md](docs/configuration.md): accounts, scopes, contacts, file locations, notes.
- [docs/safety.md](docs/safety.md): what can and cannot be sent, and when `tg.py send` refuses.
- [plugin/README.md](plugin/README.md): the mod in detail. Tests: `claude plugin test plugin`.

## License

MIT, see [LICENSE](LICENSE).
