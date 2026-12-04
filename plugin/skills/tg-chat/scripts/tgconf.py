"""Shared settings of tg.py and tgwork.py: where the credentials and sessions live, which accounts and scopes exist.

Config dir: $TG_CHAT_HOME, else ~/.config/tg-chat. Files in it:
  telegram.env        TG_API_ID=...  TG_API_HASH=...   (your own, from my.telegram.org)
  <account>.session   one Telethon session per account (tg.py --acc <account> login)
  config.json         optional, see config.example.json; a key you set replaces its default as a whole
  people.json         optional contacts book, see people.example.json

Accounts: a name -> {"session": file, "label": text for the pane, "scope": optional}. An account with "scope"
is a dedicated one: every private chat and group of it belongs to that scope. An account without it is a mixed
one: only the chats in the scopes' Telegram folders are work.

Scopes: a name -> {"folder": Telegram folder title, "title": how to call it (default: the folder),
"keywords": optional regex of words that name this scope, "cwd": optional list of path fragments (a Claude
session started under one of them sees only this scope), "tickets": optional true (ticket keys are tracked
in these chats and a month of their history is kept)}.
"""
import json, os, re, shutil

HOME = os.path.expanduser('~')
CONF_DIR = os.path.expanduser(os.environ.get('TG_CHAT_HOME') or '~/.config/tg-chat')
STATE_DIR = f'{HOME}/.local/state/tg-chat'                        # sent journal, follow-ups, the lock
WORK_DIR = f'{HOME}/.local/share/tg-work'                         # tgwork.py: the local copy of the work chats
LOCK = f'{STATE_DIR}/tg.lock'                                     # one Telegram connection at a time
HERE = os.path.dirname(os.path.abspath(__file__))
RESERVED = ('all', 'personal', 'ignore')

DEFAULTS = {
    'accounts': {
        'personal': {'session': 'personal.session', 'label': 'особистий'},
        'work': {'session': 'work.session', 'label': 'робочий', 'scope': 'work'},
    },
    'scopes': {
        'work': {'folder': 'Робота', 'tickets': True},
    },
    # Ticket keys to notice in chats, e.g. ["PROJ", "OPS"] -> PROJ-123. Empty: any UPPERCASE-123 key.
    'ticket_prefixes': [],
}


def _load():
    conf = dict(DEFAULTS)
    try:
        with open(os.path.join(CONF_DIR, 'config.json')) as f:
            conf.update({k: v for k, v in json.load(f).items() if k in DEFAULTS})
    except FileNotFoundError:
        pass
    bad = [n for n in conf['scopes'] if n in RESERVED]
    if bad:
        raise SystemExit(f'config.json: a scope cannot be named {bad[0]!r}')
    return conf


CONF = _load()
ACCOUNTS = CONF['accounts']
SESSIONS = {n: os.path.join(CONF_DIR, a.get('session') or f'{n}.session') for n, a in ACCOUNTS.items()}
SCOPES = {
    n: {'folder': s.get('folder'), 'title': s.get('title') or s.get('folder') or n,
        'rx': re.compile(s['keywords'], re.I) if s.get('keywords') else None,
        'cwd': list(s.get('cwd') or []), 'tickets': bool(s.get('tickets'))}
    for n, s in CONF['scopes'].items()
}
FOLDERS = {s['folder']: n for n, s in SCOPES.items() if s['folder']}   # Telegram folder title -> scope


ACC_NAME = re.compile(r'^[a-z0-9][a-z0-9_-]{0,23}$')                # an account name: it becomes a file name and a CLI word


def save_accounts(accounts):
    """Writes the whole account list into config.json (0600), keeping its other keys; the list replaces the defaults."""
    os.makedirs(CONF_DIR, mode=0o700, exist_ok=True)
    path = os.path.join(CONF_DIR, 'config.json')
    try:
        with open(path) as f:
            raw = json.load(f)
    except FileNotFoundError:
        raw = {}
    raw['accounts'] = accounts
    tmp = path + '.tmp'
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
        json.dump(raw, f, ensure_ascii=False, indent=2); f.write('\n')
    os.replace(tmp, path)


def tg_env():
    """TG_API_ID / TG_API_HASH from <config dir>/telegram.env."""
    path = os.path.join(CONF_DIR, 'telegram.env')
    e = {}
    try:
        for l in open(path):
            if '=' in l and not l.startswith('#'):
                k, v = l.strip().split('=', 1); e[k.strip()] = v.strip().strip('"\'')
    except FileNotFoundError:
        raise SystemExit(f'немає {path}: поклади туди TG_API_ID і TG_API_HASH (my.telegram.org)')
    return e


def session(acc):
    path = SESSIONS[acc]
    if not os.path.isfile(path):
        raise SystemExit(f'{acc}: немає сесії {path} (створи: tg.py --acc {acc} login)')
    return path


def has_session(acc):
    return os.path.isfile(SESSIONS[acc])


def account_scope(acc):
    """The scope a dedicated account belongs to, or None for a mixed one."""
    s = ACCOUNTS.get(acc, {}).get('scope')
    return s if s in SCOPES else None


def scope_title(name):
    return SCOPES[name]['title'] if name in SCOPES else (name or '?')


def scope_from_cwd(cwd):
    """The scope of a Claude session by its working directory ("cwd" fragments in config.json), else 'all'."""
    cwd = cwd or ''
    for n, s in SCOPES.items():
        if any(frag and frag in cwd for frag in s['cwd']):
            return n
    return 'all'


def scope_by_keywords(text):
    """The first scope whose keywords name this text, or None."""
    for n, s in SCOPES.items():
        if s['rx'] and s['rx'].search(text or ''):
            return n
    return None


def ticket_rx():
    """Two groups: the project prefix and the number."""
    pre = [re.escape(p) for p in CONF.get('ticket_prefixes') or []]
    if pre:
        return re.compile(rf"\b({'|'.join(pre)})-(\d{{2,6}})\b", re.I)
    return re.compile(r'\b([A-Z][A-Z0-9]{1,9})-(\d{2,6})\b')


def people_path():
    """<config dir>/people.json, else people.local.json beside the skill (git-ignored)."""
    p = os.path.join(CONF_DIR, 'people.json')
    return p if os.path.isfile(p) else os.path.join(HERE, '..', 'people.local.json')


def people():
    try:
        with open(people_path()) as f:
            return {k: v for k, v in json.load(f).items() if isinstance(v, dict) and 'id' in v}
    except Exception:
        return {}


def ffmpeg():
    p = os.environ.get('FFMPEG') or shutil.which('ffmpeg')
    return p if p and os.path.isfile(p) and os.access(p, os.X_OK) else None
