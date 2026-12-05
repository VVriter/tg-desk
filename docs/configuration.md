# Configuration and details

## Configuration

Everything lives in the config folder, `~/.config/tg-chat` unless
`TG_CHAT_HOME` says otherwise.

| File | Purpose |
| --- | --- |
| `telegram.env` | `TG_API_ID` and `TG_API_HASH`. Required. |
| `<account>.session` | Telethon session of an account, written by `tg.py --acc <account> login` (`--qr` for a QR code in the terminal) or by the pane's accounts screen. |
| `config.json` | Accounts, scopes, ticket prefixes. Optional. Example: [plugin/skills/tg-chat/config.example.json](../plugin/skills/tg-chat/config.example.json). |
| `people.json` | Contacts book: a short key for a person, so Claude can say `tg.py read олена`. Optional. Example: [plugin/skills/tg-chat/people.example.json](../plugin/skills/tg-chat/people.example.json). |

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
- `ticket_url`: a link for a ticket key in the person card, for example
  `"https://example.atlassian.net/browse/{key}"` (or a base the key is appended to).
  Empty: the card shows no tickets.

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

## Keeping the inbox fresh

While a session with the pane is open, the pane itself runs `tgwork.py sync` whenever the local copy of the work chats is older than about 10 minutes. Nothing to set up.

Optional extras, for a clone of this repository (`git clone` it and link the skill: `ln -s "$PWD/plugin/skills/tg-chat" ~/.claude/skills/tg-chat`):

- **Sync with no session open:** copy `plugin/skills/tg-chat/systemd/tg-work.service` and `tg-work.timer` to `~/.config/systemd/user/`, check the paths in the service file, and run `systemctl --user enable --now tg-work.timer`.
- **A digest of the work chats at the start of each session:** add a `SessionStart` hook to `~/.claude/settings.json`:

      { "hooks": { "SessionStart": [ { "hooks": [ { "type": "command",
          "command": "python3 -I ~/.claude/skills/tg-chat/scripts/tgwork.py digest --hook" } ] } ] } }

The pane looks for the scripts in `skills/tg-chat/scripts` inside the plugin, then in `~/.claude/skills/tg-chat/scripts`; `TG_CHAT_SCRIPTS` overrides both.

## Managing accounts

In the pane: `/tg-accounts`, or «⚙ акаунти» in the inbox header. On the first
start, while no account is connected, the pane opens on this wizard by itself
(«Пізніше» turns the offer off). Each account
shows whether it is connected and whose it is (name, @username, masked phone).

- **Підключити за QR** draws a QR code in the pane; scan it in Telegram →
  Settings → Devices → Link Desktop Device. The code renews itself every 30
  seconds for up to five minutes. With two-step verification on, the pane then
  asks for the cloud password and passes it straight to Telegram.
- **+ Додати акаунт** adds a name to `config.json` and starts its QR login.
- **Вийти** ends the session at Telegram and deletes its file; **Прибрати**
  also drops the account from `config.json`. Both ask twice.

The same from the command line (`uv run -q --with "telethon>=1.40" --with qrcode python -I tg.py …`):

| Command | What it does |
| --- | --- |
| `setup` | Reads `api_id` and `api_hash` from stdin (two lines) and writes `telegram.env`; `--status` says if they are set. |
| `accounts [--check]` | The accounts, which have a session and, with `--check`, whose they are. |
| `account-add <name> [--label <text>] [--scope <scope>]` | A new account in `config.json`. |
| `--acc <name> login --qr` | QR code in the terminal (black on white, half-block characters). |
| `logout <name>` / `account-remove <name>` | End the session and delete its file / also remove the account. |

## Dashboard data

The dashboard needs no extra configuration: it reads the same local copy (`tgwork.py dash`) and the send journal of `tg.py` (`tg.py scheduled`). Important (☆) chats and reply templates live in Claude Code's plugin store, not in `config.json`. "Open in Telegram" hands a `tg://` link to `plugin/bin/open.sh` (Windows from WSL, macOS `open`, Linux `xdg-open`).
