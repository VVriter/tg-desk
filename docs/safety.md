# Safety model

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
