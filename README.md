# tg-draft

Answer Telegram from Claude Code. Claude reads the chat and writes the reply, you see it in a pane beside the conversation exactly as Telegram will show it, and nothing is sent until you press **Send**.

[![Watch the demo: tg-draft in 60 seconds](media/tg-draft-preview.gif)](media/tg-draft-en.mp4)

**[Watch the full demo with sound (1 min)](media/tg-draft-en.mp4)** · [Ukrainian version](media/tg-draft.mp4)

## What you get

- **An inbox** of the work chats that wait for your answer. Per chat: ask for a draft, put a like, hide it, or get reminded tomorrow.
- **A draft, drawn like Telegram:** the last messages of the chat, the reply quote, your message, attachments, a translation under a draft in another language.
- **Context.** Claude re-reads the chat (photos and voice messages too) and writes with what it already knows about your projects and tasks.
- **Your decision.** Send, edit by hand, regenerate with a note, or cancel. Hotkeys 1 to 4. Send now, tonight, or on the next working day at 10:00.
- **Safety.** The pane never sends anything itself. Before sending, Claude re-reads the chat and stops if something new came in. Details: [docs/safety.md](docs/safety.md).

The pane's interface and the skill's instructions are in Ukrainian. The demo video shows them translated.

## How it works

The repository has two parts:

| Folder | What it is |
| --- | --- |
| `plugin/` | `tg-draft`, a Claude Code mod: the pane, the `mcp__tg-draft__show` tool and the `/tg-draft` command. |
| `skills/tg-chat/` | `tg-chat`, a Claude Code skill: instructions for Claude plus `tg.py` (read and send with your own account through Telethon) and `tgwork.py` (a local, read-only copy of your work chats for the inbox). |

1. You ask Claude to answer a chat, or press **Draft reply** in the inbox.
2. Claude reads the chat with `tg.py`, writes a draft and shows it in the pane.
3. You press a button. The press reaches Claude as your own prompt.
4. On **Send**, Claude re-reads the chat and runs `tg.py send`. The pane marks the draft as sent.

## Install

You need Claude Code with mod support, Python 3.10+ and [uv](https://docs.astral.sh/uv/). `ffmpeg` (thumbnails, voice) and Telegram Premium (voice transcripts) are optional.

1. Get `api_id` and `api_hash` at <https://my.telegram.org> ("API development tools") and save them:

       mkdir -p ~/.config/tg-chat && chmod 700 ~/.config/tg-chat
       printf 'TG_API_ID=<your api_id>\nTG_API_HASH=<your api_hash>\n' > ~/.config/tg-chat/telegram.env
       chmod 600 ~/.config/tg-chat/telegram.env

2. Install the skill and log in to Telegram. A QR code is drawn right in the terminal: scan it in Telegram → Settings → Devices → Link Desktop Device.

       ln -s "$PWD/skills/tg-chat" ~/.claude/skills/tg-chat
       uv run -q --with "telethon>=1.40" --with qrcode python -I skills/tg-chat/scripts/tg.py --acc personal login --qr

   Without `--qr` it asks for the phone number, the code and the 2FA password. Later, `/tg-accounts` in the pane lists your accounts and connects, adds or logs out of one.

3. Load the mod: add the `plugin/` folder to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`, start a session and run `/tg-draft`.

       { "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/tg-draft/plugin" } }

4. Optional, for the inbox: say which chats are work and keep the local copy fresh. See [docs/configuration.md](docs/configuration.md).

       uv run -q --with "telethon>=1.40" python -I skills/tg-chat/scripts/tgwork.py sync

The session file gives full access to your Telegram account. Keep `~/.config/tg-chat` private.

## More

- [docs/configuration.md](docs/configuration.md): accounts, scopes, contacts, file locations, notes.
- [docs/safety.md](docs/safety.md): what can and cannot be sent, and when `tg.py send` refuses.
- [plugin/README.md](plugin/README.md): the mod in detail. Tests: `claude plugin test plugin`.

## License

MIT, see [LICENSE](LICENSE).
