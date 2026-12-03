# tg-draft

A Telegram draft pane for Claude Code, and the skill that drives it.

You ask Claude to read a Telegram chat and answer it. Claude reads the chat
with your own Telegram account, writes a draft, and shows it in a pane beside
the conversation, drawn the way Telegram will show it. Nothing is sent until
you press **Надіслати** or say so in the chat.

The interface of the pane and the skill's instructions are in Ukrainian.

This repository holds two parts that work together:

| Folder | What it is |
| --- | --- |
| `plugin/` | `tg-draft`, a Claude Code mod: the pane, the `mcp__tg-draft__show` tool, the `/tg-draft` command. |
| `skills/tg-chat/` | `tg-chat`, a Claude Code skill: instructions for Claude and two scripts, `tg.py` (read and send through Telethon) and `tgwork.py` (a local, read-only copy of your work chats). |

## Demo video

[media/tg-draft.mp4](media/tg-draft.mp4)

## What the pane does

- **Draft view.** Each draft is drawn as a Telegram chat in the dark theme: the
  other side's last messages, the reply quote, your message, attachments
  (photo and video thumbnails, document rows with size), the Ukrainian
  translation under a draft written in another language, pings in their own
  colour.
- **Three buttons.** **Надіслати** approves exactly the text you see,
  **Перегенерувати** asks for a new draft (with an optional note on what to
  change), **Скасувати** drops it. Hotkeys: 1, 2, 3.
- **Edit and schedule.** ✎ lets you change the text in the pane (hotkey 4); a
  selector picks when to send: now, tonight, or the next working day at 10:00.
- **Live chat.** The pane reads the last messages of the chat itself, with
  voice messages transcribed (Telegram Premium) and photos as thumbnails.
- **Inbox.** With no draft on, the pane lists the work chats that wait for
  your answer. Per chat: ask Claude for a reply draft, put a 👍, hide it until
  a new message, or hide it until the next working day.
- **Sent card.** A `tg.py send` in the transcript is drawn as a Telegram card
  instead of the raw Bash row.

More detail: [plugin/README.md](plugin/README.md).

## How the two parts work together

1. You ask Claude something like «прочитай чат з Оленою і запропонуй відповідь».
2. The `tg-chat` skill tells Claude to find the chat (`tg.py who`), read it
   (`tg.py read`) and write a draft.
3. Claude shows the draft in the conversation and calls `mcp__tg-draft__show`,
   which puts it in the pane.
4. You press a button. The press reaches Claude as your own prompt:
   «Надсилай драфт для …», «Перегенеруй драфт для …», or, for a cancel, a note
   on your next prompt telling Claude not to send.
5. On «Надсилай…» Claude re-reads the chat and runs `tg.py send`. The script
   refuses to send if a new message came in the meantime, so Claude shows it
   to you and rewrites the draft.
6. The pane sees the successful `tg.py send` and marks the draft sent.

## Safety model

Nothing is sent without your explicit press or approval.

- The pane never sends a message. Its **Надіслати** button only hands your
  approval, with the exact text, to Claude as your prompt.
- The skill instructs Claude to send only a draft you approved, and only that
  text. "Write X a message" means a draft, never a send.
- `tg.py send` re-reads the chat first and stops when the other side wrote
  something new (exit 3), when the same text went to that chat within the last
  hour (exit 5), when a reply is expected and none is given (exit 6), or when
  the text names another scope than the account's own (exit 7, if you
  configured scope keywords).
- A cancelled draft tells Claude, on your next prompt, not to send it.
- The one action the pane performs itself is the 👍 reaction in the inbox, and
  only on your press of that button.
- Reading never marks a message as read.
- `tgwork.py` reads only the chats you declared as work (Telegram folders or a
  dedicated account). Every other chat is never fetched. The copy stays on
  your machine in `~/.local/share/tg-work` (mode 0700, 30 days).
- Every send is written to `~/.local/state/tg-chat/sent.jsonl`.

The scripts act as your own Telegram account through the official API, with a
session file that gives full access to that account. Keep the config folder
private.

## Requirements

- Claude Code with mod (plugin) support.
- Python 3.10+ and [uv](https://docs.astral.sh/uv/), which fetches Telethon on
  the first run.
- `ffmpeg` on `PATH` (or `$FFMPEG`) for thumbnails, video metadata and voice
  messages. Optional.
- Telegram Premium for voice transcription. Optional.

## Install

1. **Get Telegram API credentials.** Sign in at <https://my.telegram.org>, open
   "API development tools", create an application and note its `api_id` and
   `api_hash`.

2. **Create the config folder** (default `~/.config/tg-chat`; set
   `TG_CHAT_HOME` to use another one):

       mkdir -p ~/.config/tg-chat && chmod 700 ~/.config/tg-chat
       printf 'TG_API_ID=<your api_id>\nTG_API_HASH=<your api_hash>\n' > ~/.config/tg-chat/telegram.env
       chmod 600 ~/.config/tg-chat/telegram.env

3. **Install the skill.** Copy or symlink it into your skills folder:

       ln -s "$PWD/skills/tg-chat" ~/.claude/skills/tg-chat

4. **Log in to Telegram** once per account (asks for the phone number, the
   login code and the 2FA password, then writes
   `~/.config/tg-chat/<account>.session`):

       uv run -q --with "telethon>=1.40" python -I skills/tg-chat/scripts/tg.py --acc personal login

   A second account is optional: `--acc work login`.

5. **Load the mod.** Point Claude Code at the `plugin/` folder, for example
   with `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of
   `~/.claude/settings.json`:

       { "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/tg-draft/plugin" } }

   Start a session and run `/tg-draft` to open the pane. If the skill is not
   in `~/.claude/skills/tg-chat` and not beside the plugin as in this
   repository, set `TG_CHAT_SCRIPTS` to the folder with `tg.py`.

6. **Optional: the inbox.** Tell the scripts which chats are work (see
   Configuration), then keep the local copy fresh:

       uv run -q --with "telethon>=1.40" python -I skills/tg-chat/scripts/tgwork.py sync

   For a sync every 10 minutes, copy `skills/tg-chat/systemd/tg-work.service`
   and `tg-work.timer` to `~/.config/systemd/user/`, check the paths in the
   service file, and run `systemctl --user enable --now tg-work.timer`.

   For a digest of the work chats at the start of each session, add a
   `SessionStart` hook to `~/.claude/settings.json`:

       { "hooks": { "SessionStart": [ { "hooks": [ { "type": "command",
           "command": "python3 -I ~/.claude/skills/tg-chat/scripts/tgwork.py digest --hook" } ] } ] } }

## Configuration

Everything lives in the config folder, `~/.config/tg-chat` unless
`TG_CHAT_HOME` says otherwise.

| File | Purpose |
| --- | --- |
| `telegram.env` | `TG_API_ID` and `TG_API_HASH`. Required. |
| `<account>.session` | Telethon session of an account, written by `tg.py --acc <account> login`. |
| `config.json` | Accounts, scopes, ticket prefixes. Optional. Example: [skills/tg-chat/config.example.json](skills/tg-chat/config.example.json). |
| `people.json` | Contacts book: a short key for a person, so Claude can say `tg.py read олена`. Optional. Example: [skills/tg-chat/people.example.json](skills/tg-chat/people.example.json). |

Without `config.json` there are two accounts and one scope:

- account `personal` (session `personal.session`): a mixed account, where only
  the chats in the Telegram folder «Робота» count as work;
- account `work` (session `work.session`): a dedicated account, where every
  private chat and group counts as work;
- scope `work`: Telegram folder «Робота».

`config.json` keys (a key you set replaces its default as a whole):

- `accounts`: name → `{"session": "<file>", "label": "<text>", "scope": "<scope>"}`.
  With `scope` the account is dedicated to that scope; without it, work chats
  are the ones in the scopes' Telegram folders.
- `scopes`: name → an object with
  - `folder`: the title of the Telegram folder that holds this scope's chats;
  - `title`: how to name the scope in digests and in the pane (default: the folder);
  - `keywords`: a regular expression of words that name this scope. It drives
    the "do not mix contexts" guard in `tg.py send` and the suggestion of new
    work groups by title. Without it both are off;
  - `cwd`: a list of path fragments. A Claude session whose working directory
    contains one of them sees only this scope in the digest and the inbox;
  - `tickets`: `true` to track ticket keys in this scope's chats
    (`tgwork.py task`, `mentions`) and keep a month of their history.
- `ticket_prefixes`: for example `["PROJ"]` to recognise `PROJ-123`. Empty:
  any `UPPERCASE-123` key.

A scope cannot be named `all`, `personal` or `ignore`.

Entries of `people.json`: `acc` (account), `id` (Telegram id), `note`, and
optionally `role` (shown by `tgwork.py task`), `client` (`true` turns on quiet
hours and removes bold) and `tz` (the client's time zone).

Other locations: the sent journal, follow-ups and the lock are in
`~/.local/state/tg-chat`; the local copy of the work chats is in
`~/.local/share/tg-work`.

## Notes

- Times are Kyiv time (UTC+2 in the scripts, `Europe/Kyiv` in the pane).
- `tg.py send` replaces long dashes with commas and refuses a greeting when
  you already wrote in that chat today. These are deliberate defaults of the
  skill.
- Tests of the mod: `claude plugin test plugin`.

## License

MIT, see [LICENSE](LICENSE).
