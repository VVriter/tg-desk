# Telegram Desk

Claude Code mod: a small pane beside the chat that shows every Telegram draft
of the `tg-chat` skill as Telegram will show it (dark theme, reply quote,
the other side's last messages, translation under the bubble), with buttons
**Надіслати**, **Перегенерувати** (with an optional "what to change" field)
and **Скасувати**.

The mod sends nothing itself. Claude calls `mcp__tg-desk__show` with the
draft; a press comes back to Claude as the user's prompt ("Надсилай драфт для …",
"Перегенеруй драфт для …: …"), and Claude runs the usual flow: re-read the
chat, then `tg.py send`. A successful `tg.py … send` in Bash marks the draft
sent; a cancel reaches Claude as context on the next prompt. `/tg-desk`
opens the pane.

The pane reads the chat itself (`tg.py read --json`: last messages, voice
transcripts, photo thumbnails, ↻ to refresh), lets you edit the texts (✎,
hotkey 4) and pick when to send (now / tonight / next working day 10:00); a
`tg.py send` in the transcript is drawn as a Telegram card instead of the raw
Bash row. Attachments (`messages[].files`, absolute paths): photos and videos
as thumbnails (ffmpeg via `bin/meta.py`), other files as document rows with
size; a press opens the file with its default app (`bin/open.sh`: Windows from
WSL, macOS `open`, Linux `xdg-open`). Pings (`@username`,
`[Name](tg://user?id=…)`) are drawn bold in amber, apart from links and plain
text. Hotkeys in the pane: 1 send, 2 regenerate, 3 cancel.

**Inbox** (when no draft is on): «Чекають на тебе», the work chats whose last
messages wait for you (`tgwork.py waiting`, the local copy of the work chats:
DMs, and in groups only @ and replies; a bare «дякую» does not count). A
session started inside a folder that the skill's `config.json` maps to a scope
(`"cwd"`) shows only that scope's chats, any other session shows all of them.
Each chat shows its last message and four buttons: **Драфт відповіді** (asks
Claude, as your prompt, for a reply draft that lands in this pane), **👍** (the
pane itself puts the reaction on that message with `tg.py react`, your press
being the approval), **Не треба** (hidden until a new message comes) and
**Нагадай завтра** (hidden until the next working day 10:00); «▾ повністю»
unfolds every waiting message in full with its time. A draft sent to a chat
takes it off the list. The list reloads every 3 minutes and on ↻.

**First run**: while no account has a session, the pane opens by itself on a
wizard (keys → name → QR code); «Пізніше» remembers the refusal in `$.store`.
The API keys typed there reach `tg.py setup` on stdin, never in the command line.

**Accounts** (`/tg-accounts`, or «⚙ акаунти» in the inbox header): the
Telegram accounts of the skill, each with its state (connected as whom, not
connected, session no longer active). **Підключити за QR** runs
`tg.py login --qr --json` as a held child process and draws its QR code in the
pane with half-block characters, black on white; the code renews itself, and a
2FA cloud password, if Telegram asks for one, is typed in the pane and written
to the child's stdin only. **+ Додати акаунт**, **Вийти** and **Прибрати**
call `tg.py account-add / logout / account-remove`; the last two ask twice.

When the terminal does not announce 24-bit colour (`COLORTERM`), the pane uses
exact xterm-256 colours (near-black chat, grey incoming, deep blue outgoing) so
rounding cannot wash the text out; with `COLORTERM=truecolor` it is Telegram's
own dark theme.

## Options

| Option | Meaning |
| --- | --- |
| `language` | `en` (default) or `uk`: the pane, its toasts and the prompts its buttons hand to Claude. Ukrainian is the source text; English comes from `hooks/i18n.ts`. |

## Environment

| Variable | Meaning |
| --- | --- |
| `TG_CHAT_SCRIPTS` | Folder with `tg.py` and `tgwork.py`. Default: `skills/tg-chat/scripts` inside this plugin, then `~/.claude/skills/tg-chat/scripts`. |
| `UV` | Path to `uv`, when it is not on the mod's `PATH`. |
| `FFMPEG` | Path to `ffmpeg` for thumbnails, when it is not on `PATH`. |
| `TG_DRAFT_BROWSER` | WSL only: open images, PDF, video and text in this browser instead of the default app. |

Times in the pane are Kyiv time (`Europe/Kyiv`).

## Tests

    claude plugin test plugin

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, the type
definitions of the plugin API that Claude Code generates locally; that folder
is git-ignored. The tests run without it.
