#!/usr/bin/env python3
"""Telegram helper for Claude (Telethon). Read-only by default; `send` re-reads the chat first.

  uv run -q --with "telethon>=1.40" python -I tg.py [--acc personal|work] <cmd> ...

Setup
  login [--qr]                       create the session of --acc: phone + code, or --qr = a QR code right in the terminal
                                     (uv run … --with qrcode), scanned in Telegram → Settings → Devices
  setup [--status]                   api_id and api_hash from stdin (two lines) → telegram.env; --status says if they are set
  accounts [--check] [--json]        the accounts of config.json, which are connected and (--check) whose they are
  account-add <name> [--label] [--scope]    a new account in config.json (then: --acc <name> login --qr)
  logout <name> / account-remove <name>     end the session at Telegram and delete its file / also drop it from config.json
People / chats
  who <query>                        the contacts book first (key → acc + id), then dialogs of EVERY account
  find <text>                        dialogs of --acc whose name contains text
Reading
  read <chat> [--limit 30] [--full] [--ids 1,2] [--download DIR] [--transcribe]   (voice/round video → text via Telegram Premium)
  thread <chat> <msg_id>             the message, its parent and every reply to it
Sending (re-reads first, lints the text, journals every send, refuses duplicates)
  send <chat> --text "..." [--file PATH ...] [--after MSG_ID] [--reply-to ID] [--schedule "пн 10:00"|ISO] [--force] [--client]
  send <chat> --pair 2038 "відповідь на це" --pair 2039 "а це на те" [--after ID]   ← several messages → replies
  edit <chat> <msg_id> [--file PATH] [--text ...]   delete <chat> <id ...>   (OUR messages only)
  sent [--chat ID] [--days 7]        journal of what was sent from Claude
Staying on top
  inbox [--hours 4] [--days 14] [--folders A,B] [--all] [--groups]   chats where they wrote last and we haven't answered (+ due follow-ups)
  followup <chat> --in 3d [--note "..."]   followups   remind if no answer; auto-cleared when they reply
  summary <chat> [--days 30] [--transcribe]   dump to a file for an «agreements / what's pending» summary
  react <chat> <msg_id> [emoji]          read --images saves photos;  read shows «наше останнє ПРОЧИТАНО / ще не прочитане»
  scheduled [--json]                 scheduled messages sent through tg.py (the journal), still to go; no network
  unschedule <chat> <id ...>         cancel scheduled messages   send-now <chat> <id ...>   send scheduled ones now
Quick actions (the pane's buttons; nothing is sent to anyone)
  mark-read <chat>   mute <chat> [--off]   archive <chat> [--off]
Guards in send: client quiet hours (21–09 and weekends → 10:00, --now to override; contacts book "client": true, "tz"),
  an account that belongs to one scope refuses a text that names another scope (exit 7), a chat in a scope's folder
  gets a warning (the scopes' "keywords" in config.json; no keywords, no guard).
Groups / channels / folders
  search-chats <query> [--limit 20]  public groups by keyword (title, @username, members)
  peek <@group> [--days 3] [--grep REGEX]           recent messages without joining
  join <@group>                      join (prints «request pending» for moderated chats)
  folder list | folder create <title> <chat...> | folder add <title> <chat...>
  mkchannel "<title>" [--about "..."]   setphoto <channel> <img>

chat = numeric id, @username, +phone, or a contacts-book key. Credentials, sessions, accounts and scopes: see
tgconf.py ($TG_CHAT_HOME, default ~/.config/tg-chat). Works on a copy of the session under a lock, so several
runs never collide; nothing is marked as read.
"""
import argparse, asyncio, datetime as dt, fcntl, hashlib, json, os, re, shutil, subprocess, sys, tempfile, time
from telethon import TelegramClient, functions, types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # python -I leaves the script's folder off sys.path
import tgconf as cf

SESS = cf.SESSIONS                                                # account → session file
LOCK = cf.LOCK
JOURNAL = f'{cf.STATE_DIR}/sent.jsonl'
FFMPEG = cf.ffmpeg()                                              # $FFMPEG or the one on PATH; None without it
KYIV = dt.timezone(dt.timedelta(hours=2))
people = cf.people                                                # the contacts book: key → {acc, id, note, ...}


def line(m, full=False):
    t = (m.text or '')
    t = t if full else t.replace('\n', ' / ')
    f = f" [file:{m.file.name or m.file.mime_type}]" if m.file else ''
    re_ = f" ↳{m.reply_to_msg_id}" if getattr(m, 'reply_to_msg_id', None) else ''
    who = 'Я' if m.out else (getattr(m.sender, 'first_name', None) or 'Вони') if getattr(m, 'sender', None) else ('Я' if m.out else 'Вони')
    return f"{m.id} {m.date.astimezone(KYIV).strftime('%m-%d %H:%M')} {who}{re_} | {t}{f}"


# ---------- text lint ----------
GREET = re.compile(r'^\s*(привіт|привет|добрий день|доброго дня|добрый день|вітаю|здравствуйте|hi|hello)\b', re.I)


def lang_of(texts):
    s = ' '.join(texts).lower()
    uk = len(re.findall(r'[іїєґ]', s)) + 2 * len(re.findall(r'\b(як|що|це|дякую|так|мені|тобі|вже|зараз|добре|будь ласка)\b', s))
    ru = len(re.findall(r'[ыэъё]', s)) + 2 * len(re.findall(r'\b(как|что|это|спасибо|да|мне|тебе|уже|сейчас|хорошо|пожалуйста|привет)\b', s))
    return 'uk' if uk > ru else 'ru' if ru > uk else ('en' if re.search(r'[a-z]{4}', s) and not re.search(r'[а-я]', s) else '?')


def lint(text, client=False):
    """Returns (fixed_text, notes). Long dashes → comma (number ranges → hyphen); no **bold** for clients."""
    notes, t = [], text
    if re.search(r'[—–]', t):
        t = re.sub(r'(\d)\s*[—–]\s*(\d)', r'\1-\2', t)
        t = re.sub(r'\s*[—–]\s*', ', ', t); notes.append('довгі тире замінено')
    if client and '**' in t:
        t = t.replace('**', ''); notes.append('прибрано **жирне** (клієнту)')
    return t, notes


FOLLOWUPS = f'{cf.STATE_DIR}/followups.json'


def load_fu():
    try: return json.load(open(FOLLOWUPS))
    except Exception: return []


def save_fu(x):
    os.makedirs(os.path.dirname(FOLLOWUPS), exist_ok=True); json.dump(x, open(FOLLOWUPS, 'w'), ensure_ascii=False, indent=1)


def is_client(a, ent):
    if getattr(a, 'client', False): return True
    for v in people().values():
        if v.get('id') == ent.id and v.get('client'): return True
    return False


def quiet_hours(a, ent):
    """Clients/leads: no messages 21:00–09:00 (their tz from the contacts book, else Kyiv) or on weekends → schedule 10:00."""
    if a.schedule or getattr(a, 'now', False) or not is_client(a, ent): return None
    tz = next((v.get('tz') for v in people().values() if v.get('id') == ent.id and v.get('tz')), None)
    try:
        from zoneinfo import ZoneInfo; z = ZoneInfo(tz) if tz else KYIV
    except Exception: z = KYIV
    now = dt.datetime.now(z)
    if 9 <= now.hour < 21 and now.weekday() < 5: return None
    d = now.date() + (dt.timedelta(days=1) if now.hour >= 21 else dt.timedelta())
    while d.weekday() >= 5: d += dt.timedelta(days=1)
    when = dt.datetime.combine(d, dt.time(10, 0), z)
    print(f'  тихі години/вихідні у клієнта ({now:%a %H:%M}) → відкладаю на {when:%d.%m %H:%M} (--now щоб відправити зараз)')
    return when


async def folder_peer_ids(c, titles):
    from telethon import utils
    r = await c(functions.messages.GetDialogFiltersRequest())
    out = set()
    for f in r.filters:
        if isinstance(f, types.DialogFilter) and getattr(f.title, 'text', f.title) in titles:
            out |= {utils.get_peer_id(p) for p in f.include_peers}
    return out


async def context_ok(c, a, ent, text):
    """Contexts must not mix. A text that names another scope (the scopes' "keywords" in config.json) is refused
    from an account that belongs to one scope (exit 7, --force after a check); in a mixed account a chat that sits
    in a scope's folder only gets a warning."""
    hits = [n for n, s in cf.SCOPES.items() if s['rx'] and s['rx'].search(text)]
    if not hits: return True
    names = lambda ns: ', '.join(f'«{cf.scope_title(n)}»' for n in ns)
    own = cf.account_scope(a.acc)
    if own:
        other = [n for n in hits if n != own]
        if other and not a.force:
            print(f'з акаунта «{a.acc}» ({cf.scope_title(own)}) йде текст про {names(other)}: перевір (або --force)'); return False
        return True
    from telethon import utils
    pid = utils.get_peer_id(ent)
    for n, s in cf.SCOPES.items():
        other = [h for h in hits if h != n]
        if other and s['folder'] and pid in await folder_peer_ids(c, {s['folder']}):
            print(f'  увага: згадка {names(other)} у чаті з папки «{s["folder"]}»')
    return True


def journal(rec):
    os.makedirs(os.path.dirname(JOURNAL), exist_ok=True)
    with open(JOURNAL, 'a') as f:
        f.write(json.dumps(rec, ensure_ascii=False) + '\n')


def recent_dup(acc, chat_id, text, sec=3600):
    if not text or not os.path.exists(JOURNAL):
        return None
    h = hashlib.sha1(text.strip().encode()).hexdigest()
    for l in open(JOURNAL):
        try: r = json.loads(l)
        except Exception: continue
        if r.get('acc') == acc and r.get('chat') == chat_id and r.get('hash') == h and time.time() - r.get('ts', 0) < sec:
            return r
    return None


def parse_when(s):
    """'пн 10:00' / 'завтра 9:30' / '2026-11-23 10:00' → aware datetime (Kyiv). Weekend → Monday (no-weekends rule)."""
    s = s.strip().lower(); now = dt.datetime.now(KYIV)
    m = re.match(r'(\d{4}-\d\d-\d\d)[ t](\d{1,2}):(\d\d)', s)
    if m:
        d = dt.datetime.fromisoformat(m.group(1)).replace(hour=int(m.group(2)), minute=int(m.group(3)), tzinfo=KYIV)
    else:
        days = {'пн': 0, 'вт': 1, 'ср': 2, 'чт': 3, 'пт': 4, 'сб': 5, 'нд': 6}
        m = re.match(r'(пн|вт|ср|чт|пт|сб|нд|завтра|сьогодні)\s+(\d{1,2}):(\d\d)', s)
        if not m: raise SystemExit(f'не розумію час: {s!r} (приклад: "пн 10:00" або "2026-11-23 10:00")')
        w, hh, mm = m.groups()
        base = now.date() + dt.timedelta(days=1 if w == 'завтра' else 0)
        if w in days:
            base = now.date() + dt.timedelta(days=(days[w] - now.weekday()) % 7 or 7)
        d = dt.datetime.combine(base, dt.time(int(hh), int(mm)), KYIV)
    if d.weekday() >= 5:
        d = d + dt.timedelta(days=7 - d.weekday()); print('  вихідний → переніс на понеділок', d.strftime('%d.%m %H:%M'))
    return d


async def media_for(c, path, voice=False):
    """Videos: upload with explicit size/duration/thumb/streaming. Without this Telethon (no hachoir)
    sends w=1 h=1 duration=0 and Telegram clients crop/stretch the video. Needs ffmpeg ($FFMPEG or PATH).
    voice=True (send --voice): the file goes as a voice message — Opus in OGG (anything else is converted), with its real duration and a
    waveform, so it plays in the chat like a recorded one."""
    if voice:
        if not FFMPEG: raise SystemExit('--voice потребує ffmpeg (PATH або $FFMPEG)')
        from telethon.tl.types import InputMediaUploadedDocument, DocumentAttributeAudio
        from telethon import utils
        import array
        src = path
        if not path.lower().endswith(('.ogg', '.oga')):
            src = tempfile.mktemp(suffix='.ogg')
            subprocess.run([FFMPEG, '-y', '-loglevel', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k', src], check=True)
        info = subprocess.run([FFMPEG, '-hide_banner', '-i', src], capture_output=True, text=True).stderr
        hh, mm, ss = re.search(r'Duration: (\d+):(\d+):([\d.]+)', info).groups(); dur = int(hh) * 3600 + int(mm) * 60 + float(ss)
        pcm = array.array('h', subprocess.run([FFMPEG, '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], capture_output=True, check=True).stdout)
        n = max(1, len(pcm) // 100); peaks = [max((abs(v) for v in pcm[i * n:(i + 1) * n]), default=0) for i in range(100)]; top = max(peaks) or 1
        up = await c.upload_file(src)
        return InputMediaUploadedDocument(file=up, mime_type='audio/ogg', attributes=[
            DocumentAttributeAudio(duration=int(round(dur)), voice=True, waveform=utils.encode_waveform(bytes(min(31, p * 31 // top) for p in peaks)))])
    if not path.lower().endswith(('.mp4', '.mov', '.m4v', '.webm')) or not FFMPEG:
        return path
    from telethon.tl.types import InputMediaUploadedDocument, DocumentAttributeVideo, DocumentAttributeFilename
    info = subprocess.run([FFMPEG, '-hide_banner', '-i', path], capture_output=True, text=True).stderr
    w, h = map(int, re.search(r'Video:.*?(\d{2,5})x(\d{2,5})', info).groups())
    hh, mm, ss = re.search(r'Duration: (\d+):(\d+):([\d.]+)', info).groups()
    dur = int(hh) * 3600 + int(mm) * 60 + float(ss)
    thumb = tempfile.mktemp(suffix='.jpg')
    subprocess.run([FFMPEG, '-y', '-loglevel', 'error', '-ss', '1', '-i', path, '-frames:v', '1',
                    '-vf', 'scale=320:-2', '-q:v', '4', thumb], check=True)
    up = await c.upload_file(path); th = await c.upload_file(thumb); os.remove(thumb)
    return InputMediaUploadedDocument(file=up, mime_type='video/mp4', thumb=th, attributes=[
        DocumentAttributeVideo(duration=dur, w=w, h=h, supports_streaming=True),
        DocumentAttributeFilename(os.path.basename(path))])


async def transcribe(c, ent, m):
    """Telegram Premium speech-to-text: no local model, no RAM."""
    for _ in range(12):
        r = await c(functions.messages.TranscribeAudioRequest(peer=ent, msg_id=m.id))
        if not r.pending or r.text:
            if not r.pending: return r.text
        await asyncio.sleep(2.5)
    return r.text or '(розшифровка ще не готова, спробуй ще раз)'


async def client(acc):
    e = cf.tg_env()
    copy = os.path.join(tempfile.gettempdir(), f'tg-{acc}-copy.session')
    shutil.copy(cf.session(acc), copy)  # fresh copy every run: entity cache from the live session
    os.chmod(copy, 0o600)
    c = TelegramClient(copy, int(e['TG_API_ID']), e['TG_API_HASH'], receive_updates=False)
    await c.connect()
    return c


async def resolve(c, chat):
    p = people().get(chat)
    if p: chat = str(p['id'])
    ref = int(chat) if str(chat).lstrip('-').isdigit() else chat
    try:
        return await c.get_entity(ref)
    except ValueError:
        if not isinstance(ref, int): raise
        async for d in c.iter_dialogs(limit=2000):  # entity not in the session cache yet → find it among dialogs
            if d.id == ref or getattr(d.entity, 'id', None) == ref: return d.entity
        raise


def qr_rows(url):
    """A QR code as text rows of half blocks (two modules per row), with a quiet zone: black on white when drawn."""
    try:
        import qrcode
    except ImportError:
        raise SystemExit('для QR потрібен пакет qrcode: додай до uv run «--with qrcode»')
    q = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_L)
    q.add_data(url); q.make()
    m = q.get_matrix()
    if len(m) % 2: m.append([False] * len(m[0]))
    return [''.join(' ▄▀█'[(2 if a else 0) + (1 if b else 0)] for a, b in zip(m[i], m[i + 1])) for i in range(0, len(m), 2)]


def mask_phone(p):
    p = str(p or '')
    return f'+{p[:3]}{"•" * max(0, len(p) - 5)}{p[-2:]}' if len(p) > 5 else ''


async def login(acc, qr=False, as_json=False):
    """Once per account: writes the session file itself (not a copy). Plain: phone, code, 2FA password.
    --qr: a QR code right in the terminal, scanned in Telegram → Settings → Devices → Link Desktop Device.
    --json (with --qr): one JSON event per line for the pane (qr / password / ok / error); the 2FA password is read from stdin."""
    e = cf.tg_env()
    os.makedirs(cf.CONF_DIR, mode=0o700, exist_ok=True)

    def say(ev, text='', **kw):
        if as_json: print(json.dumps({'ev': ev, 'text': text, **kw}, ensure_ascii=False), flush=True)
        elif text: print(text, flush=True)

    if not qr:
        c = TelegramClient(SESS[acc], int(e['TG_API_ID']), e['TG_API_HASH'], receive_updates=False)
        await c.start()
    else:
        from telethon.errors import SessionPasswordNeededError
        c = TelegramClient(SESS[acc], int(e['TG_API_ID']), e['TG_API_HASH'])   # updates on: the scan arrives as one
        await c.connect()
        if not await c.is_user_authorized():
            login_ = await c.qr_login()
            deadline = time.time() + 300
            while True:
                rows = qr_rows(login_.url)
                if as_json:
                    say('qr', rows=rows, expires=login_.expires.timestamp())
                else:
                    print('\nTelegram → Налаштування → Пристрої → Підключити пристрій, наведи камеру:\n')
                    for r in rows: print(f'  \x1b[30;107m{r}\x1b[0m')
                    print(f'\nкод діє до {login_.expires.astimezone(KYIV):%H:%M:%S}, далі оновиться сам', flush=True)
                try:
                    await login_.wait()
                    break
                except asyncio.TimeoutError:
                    if time.time() > deadline:
                        await c.disconnect()
                        say('error', f'{acc}: код так і не відсканували, вхід скасовано')
                        return 4
                    await login_.recreate()
                except SessionPasswordNeededError:
                    if as_json:
                        say('password', 'увімкнено двоетапну перевірку: потрібен хмарний пароль')
                        pw = (await asyncio.get_event_loop().run_in_executor(None, sys.stdin.readline)).rstrip('\n')
                    else:
                        import getpass
                        pw = getpass.getpass('Хмарний пароль (двоетапна перевірка): ')
                    try:
                        await c.sign_in(password=pw)
                    except Exception as err:
                        await c.disconnect()
                        say('error', f'{acc}: пароль не підійшов ({type(err).__name__})')
                        return 5
                    break
    me = await c.get_me()
    await c.disconnect()
    os.chmod(SESS[acc], 0o600)
    say('ok', f'{acc}: сесію збережено → {SESS[acc]} ({me.first_name})', name=me.first_name or '', username=me.username or '')
    return 0


async def accounts(a):
    """The accounts of config.json: is there a session, and with --check whose account it is."""
    rows = []
    for name, conf in cf.ACCOUNTS.items():
        row = {'name': name, 'label': conf.get('label') or name, 'scope': conf.get('scope') or '', 'session': cf.has_session(name), 'extra': len(cf.ACCOUNTS) > 1}
        if row['session'] and a.check:
            try:
                c = await client(name)
                try:
                    row['authorized'] = bool(await c.is_user_authorized())
                    if row['authorized']:
                        me = await c.get_me()
                        row.update(who=' '.join(x for x in (me.first_name, me.last_name) if x), username=me.username or '', phone=mask_phone(me.phone))
                finally:
                    await c.disconnect()
            except Exception as err:
                row['error'] = f'{type(err).__name__}: {err}'[:120]
        rows.append(row)
    if a.json:
        print(json.dumps(rows, ensure_ascii=False)); return 0
    for r in rows:
        state = 'немає сесії' if not r['session'] else r.get('error') or ('сесія не активна' if r.get('authorized') is False else ' '.join(x for x in (r.get('who'), f"@{r['username']}" if r.get('username') else '', r.get('phone')) if x) or 'є сесія')
        print(f"{r['name']:<12} {r['label']:<14} {('сфера ' + r['scope']) if r['scope'] else 'змішаний':<16} {state}")
    return 0


def setup(a):
    """The API keys of the skill. --status: {"api": bool} for the pane. Otherwise two lines on stdin, api_id and api_hash → telegram.env (0600)."""
    path = os.path.join(cf.CONF_DIR, 'telegram.env')
    if a.status:
        ok = False
        try:
            e = cf.tg_env(); ok = bool(int(e.get('TG_API_ID', 0)) and e.get('TG_API_HASH'))
        except (SystemExit, ValueError):
            pass
        print(json.dumps({'api': ok})); return 0
    api_id, api_hash = sys.stdin.readline().strip(), sys.stdin.readline().strip()
    if not api_id.isdigit() or not re.fullmatch(r'[0-9a-f]{32}', api_hash):
        print('api_id має бути числом, api_hash: 32 знаки 0-9a-f (my.telegram.org → API development tools)'); return 2
    os.makedirs(cf.CONF_DIR, mode=0o700, exist_ok=True)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
        f.write(f'TG_API_ID={api_id}\nTG_API_HASH={api_hash}\n')
    print(f'ключі збережено → {path}')
    return 0


def account_add(a):
    if not cf.ACC_NAME.match(a.name):
        print('назва акаунта: латинські малі літери, цифри, - і _, до 24 знаків'); return 2
    if a.name in cf.ACCOUNTS:
        print(f'акаунт {a.name} уже є'); return 2
    if a.scope and a.scope not in cf.SCOPES:
        print(f'немає сфери {a.scope} (є: {", ".join(cf.SCOPES) or "жодної"})'); return 2
    acc = dict(cf.ACCOUNTS)
    acc[a.name] = {'session': f'{a.name}.session', 'label': a.label or a.name, **({'scope': a.scope} if a.scope else {})}
    cf.save_accounts(acc)
    print(f'{a.name}: додано. Підключи: tg.py --acc {a.name} login --qr')
    return 0


async def account_off(a):
    """logout: end the session at Telegram and delete its file. account-remove: the same and drop the account from config.json."""
    name = a.name
    if name not in cf.ACCOUNTS:
        print(f'немає акаунта {name}'); return 2
    if a.cmd == 'account-remove' and len(cf.ACCOUNTS) == 1:
        print('це єдиний акаунт: його можна лише вийти (logout), а не прибрати'); return 2
    path = SESS[name]; had = os.path.isfile(path)
    if had:
        try:
            e = cf.tg_env()
            c = TelegramClient(path, int(e['TG_API_ID']), e['TG_API_HASH'], receive_updates=False)
            await c.connect()
            if await c.is_user_authorized(): await c.log_out()      # Telegram forgets this device
            else: await c.disconnect()
        except Exception as err:
            print(f'  у Telegram сесію закрити не вдалося ({type(err).__name__}); файл видаляю, пристрій прибери в Налаштування → Пристрої')
        for f in (path, path + '-journal', os.path.join(tempfile.gettempdir(), f'tg-{name}-copy.session')):
            if os.path.isfile(f): os.remove(f)
    if a.cmd == 'account-remove':
        cf.save_accounts({k: v for k, v in cf.ACCOUNTS.items() if k != name})
        print(f'{name}: {"вийшов і " if had else ""}прибрав з config.json')
    else:
        print(f'{name}: вийшов, сесію видалено' if had else f'{name}: сесії й не було')
    return 0


def scheduled(a):
    """What tg.py scheduled and is still to go: the journal's sends with a future time, minus cancelled / sent-now."""
    rows, gone = [], set()
    if os.path.exists(JOURNAL):
        for l in open(JOURNAL):
            try: r = json.loads(l)
            except Exception: continue
            if r.get('op') in ('unschedule', 'send-now'):
                gone.update((r.get('acc'), i) for i in r.get('ids', [])); continue
            if r.get('schedule'): rows.append(r)
    now = time.time(); out = []
    for r in rows:
        try: at = dt.datetime.fromisoformat(r['schedule']).timestamp()
        except Exception: continue
        ids = [i for i in r.get('ids', []) if (r.get('acc'), i) not in gone]
        if at <= now or not ids: continue
        out.append({'acc': r.get('acc'), 'chat': str(r.get('peer') or r.get('chat')), 'name': r.get('name') or '', 'ids': ids,
                    'at': int(at), 'text': r.get('text', ''), 'files': r.get('files', [])})
    out.sort(key=lambda x: x['at'])
    if a.json: print(json.dumps(out, ensure_ascii=False)); return 0
    for x in out: print(dt.datetime.fromtimestamp(x['at'], KYIV).strftime('%d.%m %H:%M'), x['acc'], x['chat'], x['name'], x['ids'], '|', x['text'][:100].replace('\n', ' / '))
    if not out: print('нічого не заплановано')
    return 0


async def run(a):
    if a.cmd == 'login':
        return await login(a.acc, a.qr, a.json)
    if a.cmd == 'accounts':
        return await accounts(a)
    if a.cmd == 'account-add':
        return account_add(a)
    if a.cmd == 'setup':
        return setup(a)
    if a.cmd in ('logout', 'account-remove'):
        return await account_off(a)
    if a.cmd == 'scheduled':
        return scheduled(a)
    # `who` and people keys may switch the account
    if a.cmd not in ('who', 'find', 'search-chats', 'folder', 'sent', 'mkchannel', 'inbox', 'followups') and getattr(a, 'chat', None) in people():
        acc = people()[a.chat].get('acc')
        if acc and acc != a.acc:
            print(f'  «{a.chat}» живе в акаунті {acc}, перемикаюсь'); a.acc = acc
    if a.cmd == 'sent':
        if not os.path.exists(JOURNAL): print('журнал порожній'); return 0
        since = time.time() - a.days * 86400
        for l in open(JOURNAL):
            r = json.loads(l)
            if r['ts'] >= since and (not a.chat or str(r['chat']) == a.chat):
                print(dt.datetime.fromtimestamp(r['ts'], KYIV).strftime('%m-%d %H:%M'), r['acc'], r['chat'], r.get('name', ''), r['ids'], '|', r['text'][:160].replace('\n', ' / '))
        return 0
    if a.cmd == 'who':
        q = a.query.lower(); hit = False
        for k, v in people().items():
            if q in k.lower() or q in str(v.get('note', '')).lower():
                print(f'[people] {k}: acc={v.get("acc")} id={v["id"]} {v.get("note", "")}'); hit = True
        for acc in SESS:
            if not cf.has_session(acc): continue
            c = await client(acc)
            try:
                async for d in c.iter_dialogs(limit=600):
                    if q in (d.name or '').lower():
                        last = (d.message.text or '[media]').replace('\n', ' ')[:60] if d.message else ''
                        print(f'[{acc}] {d.id} | {d.name} | {d.date.astimezone(KYIV):%Y-%m-%d} | {last}'); hit = True
            finally:
                await c.disconnect()
        if not hit: print('нічого не знайшов')
        return 0

    c = await client(a.acc)
    try:
        if a.cmd == 'find':
            async for d in c.iter_dialogs(limit=600):
                if a.text.lower() in (d.name or '').lower():
                    print(d.id, '|', d.name, '|', d.date.astimezone(KYIV).strftime('%Y-%m-%d'))
            return 0
        if a.cmd == 'mkchannel':
            r = await c(functions.channels.CreateChannelRequest(title=a.title, about=a.about, broadcast=True))
            ch = r.chats[0]; inv = await c(functions.messages.ExportChatInviteRequest(ch))
            print('channel', f'-100{ch.id}', inv.link); return 0
        if a.cmd == 'search-chats':
            r = await c(functions.contacts.SearchRequest(q=a.query, limit=a.limit))
            for ch in r.chats:
                kind = 'group' if getattr(ch, 'megagroup', False) else 'channel' if getattr(ch, 'broadcast', False) else 'chat'
                print(f'{kind:7} {getattr(ch, "participants_count", "?")!s:>7} @{getattr(ch, "username", None)} | {ch.title}')
            return 0
        if a.cmd == 'folder':
            r = await c(functions.messages.GetDialogFiltersRequest())
            fl = [f for f in r.filters if isinstance(f, types.DialogFilter)]
            title = lambda f: getattr(f.title, 'text', f.title)
            if a.action == 'list':
                for f in fl: print(f.id, title(f), len(f.include_peers), 'чатів')
                return 0
            peers = [await c.get_input_entity(await resolve(c, x)) for x in a.chats]
            ex = next((f for f in fl if title(f) == a.title), None)
            if a.action == 'create' and not ex:
                fid = max([f.id for f in fl] + [1]) + 1
                ex = types.DialogFilter(id=fid, title=types.TextWithEntities(a.title, []), pinned_peers=[], include_peers=[], exclude_peers=[])
            if not ex: print('немає папки', a.title); return 2
            have = {str(p) for p in ex.include_peers}
            ex.include_peers += [p for p in peers if str(p) not in have]
            await c(functions.messages.UpdateDialogFilterRequest(id=ex.id, filter=ex))
            print('folder', ex.id, title(ex), len(ex.include_peers), 'чатів'); return 0

        if a.cmd in ('inbox', 'followups'):
            now = time.time()
            if a.cmd == 'inbox':
                from telethon import utils
                own = cf.account_scope(a.acc)                            # a dedicated account: every private chat is work
                folders = a.folders or ','.join(cf.FOLDERS)
                watch = await folder_peer_ids(c, set(folders.split(','))) | {v['id'] for v in people().values() if v.get('acc') == a.acc}
                rows = []
                async for d in c.iter_dialogs(limit=500):
                    m = d.message
                    if not m or m.out or getattr(d.entity, 'bot', False) or getattr(d.entity, 'broadcast', False): continue
                    if not d.is_user and not a.groups: continue          # groups/alert chats only with --groups
                    allusers = a.all or bool(own)
                    if not (allusers and d.is_user) and d.id not in watch: continue
                    if d.id == 777000: continue                          # Telegram service notifications
                    age = (now - m.date.timestamp()) / 3600
                    if age < a.hours or age > a.days * 24: continue
                    rows.append((age, d))
                print(f'Без нашої відповіді довше {a.hours} год ({a.acc}, {folders}{" + всі особисті" if a.all or own else ""}{" + групи" if a.groups else ""}): {len(rows)}')
                for age, d in sorted(rows, key=lambda x: x[0]):
                    t = (d.message.text or ('[голосове]' if d.message.voice else '[файл]')).replace('\n', ' ')[:90]
                    print(f'  {age:5.0f} год · {d.name} ({d.id}) · {d.unread_count} непрочит. · {t}')
            fu = load_fu(); keep = []
            for x in fu:
                if x['acc'] != a.acc: keep.append(x); continue
                try:
                    ans = [m async for m in c.iter_messages(x['chat'], min_id=x['after'], limit=20) if not m.out]
                except Exception:
                    ans = []
                if ans:
                    print(f'  ✓ фолоуап знято: {x["name"]} відповів'); continue
                keep.append(x)
                if x['due'] <= now or a.cmd == 'followups':
                    st = 'ЧАС ФОЛОУАПУ' if x['due'] <= now else 'чекаємо до ' + dt.datetime.fromtimestamp(x['due'], KYIV).strftime('%d.%m %H:%M')
                    print(f'  ⏰ {st}: {x["name"]} ({x["chat"]}) {x["note"]}')
            save_fu(keep)
            return 0

        ent = await resolve(c, a.chat)
        if a.cmd == 'join':
            try:
                await c(functions.channels.JoinChannelRequest(ent)); print('joined', getattr(ent, 'title', ent.id))
            except Exception as e:
                print('заявку надіслано, чекає схвалення адміна' if 'InviteRequestSent' in type(e).__name__ else f'join: {type(e).__name__} {e}')
            return 0
        if a.cmd == 'peek':
            since = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=a.days)
            rx = re.compile(a.grep, re.I) if a.grep else None
            out = []
            async for m in c.iter_messages(ent, limit=500):
                if m.date < since: break
                if rx and not (m.text and rx.search(m.text)): continue
                out.append(m)
            print(f'{len(out)} повідомлень за {a.days} дн.' + (f' з «{a.grep}»' if rx else ''))
            for m in reversed(out[:60]): print(' ', line(m)[:400])
            return 0
        if a.cmd in ('unschedule', 'send-now'):
            from telethon import utils
            req = functions.messages.DeleteScheduledMessagesRequest if a.cmd == 'unschedule' else functions.messages.SendScheduledMessagesRequest
            await c(req(peer=ent, id=a.ids))
            journal({'ts': time.time(), 'op': a.cmd, 'acc': a.acc, 'chat': ent.id, 'peer': utils.get_peer_id(ent), 'ids': a.ids})
            print('cancelled' if a.cmd == 'unschedule' else 'sent now', a.ids); return 0
        if a.cmd == 'mark-read':
            await c.send_read_acknowledge(ent); print('read'); return 0
        if a.cmd == 'mute':
            until = 0 if a.off else 2 ** 31 - 1
            await c(functions.account.UpdateNotifySettingsRequest(peer=types.InputNotifyPeer(await c.get_input_entity(ent)),
                                                                  settings=types.InputPeerNotifySettings(mute_until=until)))
            print('unmuted' if a.off else 'muted'); return 0
        if a.cmd == 'archive':
            await c.edit_folder(ent, 0 if a.off else 1); print('unarchived' if a.off else 'archived'); return 0
        if a.cmd == 'react':
            await c(functions.messages.SendReactionRequest(peer=ent, msg_id=a.msg_id, reaction=[types.ReactionEmoji(emoticon=a.emoji)]))
            print('reacted', a.emoji, a.msg_id); return 0
        if a.cmd == 'followup':
            n = int(a.when[:-1]); unit = a.when[-1]
            due = time.time() + n * {'h': 3600, 'd': 86400}[unit]
            last_out = max([m.id async for m in c.iter_messages(ent, limit=30) if m.out] or [0])
            fu = [x for x in load_fu() if not (x['acc'] == a.acc and x['chat'] == ent.id)]
            name = getattr(ent, 'title', None) or ' '.join(filter(None, [getattr(ent, 'first_name', None), getattr(ent, 'last_name', None)]))
            fu.append({'acc': a.acc, 'chat': ent.id, 'name': name, 'due': due, 'after': last_out, 'note': a.note or ''})
            save_fu(fu); print('фолоуап', name, dt.datetime.fromtimestamp(due, KYIV).strftime('%d.%m %H:%M'), a.note or ''); return 0
        if a.cmd == 'summary':
            since = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=a.days)
            msgs = []
            async for m in c.iter_messages(ent, limit=3000):
                if m.date < since: break
                msgs.append(m)
            out = os.path.join(tempfile.gettempdir(), f'tg-summary-{ent.id}.txt')
            with open(out, 'w') as f:
                for m in reversed(msgs):
                    t = line(m, True)
                    if a.transcribe and (m.voice or m.video_note):
                        try: t += '\n  🎙 ' + await transcribe(c, ent, m)
                        except Exception: pass
                    f.write(t + '\n')
            print(f'{len(msgs)} повідомлень за {a.days} дн. → {out}')
            print('Далі: прочитай файл і зроби зведення: домовленості, що обіцяли ми, що обіцяли нам, що висить, дати.')
            return 0
        if a.cmd == 'thread':
            m = await c.get_messages(ent, ids=a.msg_id)
            if m.reply_to_msg_id:
                p = await c.get_messages(ent, ids=m.reply_to_msg_id); print('ПИТАННЯ-БАТЬКО:', line(p, True))
            print('ПОВІДОМЛЕННЯ:', line(m, True))
            async for x in c.iter_messages(ent, min_id=a.msg_id, limit=400, reverse=True):
                if x.reply_to_msg_id == a.msg_id: print('  ← ', line(x, True))
            return 0
        if a.cmd == 'read':
            if a.ids:
                msgs = [m for m in await c.get_messages(ent, ids=[int(x) for x in a.ids.split(',')]) if m]
            else:
                msgs = list(reversed([m async for m in c.iter_messages(ent, limit=a.limit)]))
            if a.json:  # for the tg-desk pane: the chat as structured rows
                byid = {m.id: m for m in msgs}
                rows = []
                for m in msgs:
                    who = 'Я' if m.out else (getattr(m.sender, 'first_name', None) or getattr(m.sender, 'title', None) or 'Вони') if getattr(m, 'sender', None) else 'Вони'
                    r = {'id': m.id, 'out': bool(m.out), 'from': who, 'time': m.date.astimezone(KYIV).strftime('%H:%M'),
                         'date': m.date.astimezone(KYIV).strftime('%Y-%m-%d'), 'text': m.text or ''}
                    rid = getattr(m, 'reply_to_msg_id', None)
                    if rid:
                        q = byid.get(rid)
                        r['reply'] = {'id': rid, 'from': ('Я' if q.out else who) if q else '', 'text': ((q.text or ('Голосове' if q.voice else 'Фото' if q.photo else 'Файл')) if q else '')[:120]}
                    if m.voice or m.video_note:
                        dur = next((getattr(x, 'duration', 0) for x in (m.document.attributes if m.document else []) if hasattr(x, 'duration')), 0)
                        r['voice'] = f'{int(dur) // 60}:{int(dur) % 60:02d}'
                        if a.transcribe:
                            try: r['transcript'] = await transcribe(c, ent, m)
                            except Exception: pass
                    elif m.photo:
                        r['photo'] = True
                        if a.images:
                            d = a.download or tempfile.mkdtemp(prefix='tg-img-')
                            r['photo'] = await m.download_media(file=d.rstrip('/') + '/')
                    elif m.file:
                        r['file'] = m.file.name or m.file.mime_type
                    rows.append(r)
                print(json.dumps(rows, ensure_ascii=False))
                return 0
            for m in msgs:
                extra = ''
                if a.download and m.file and not m.out:
                    p = await m.download_media(file=a.download.rstrip('/') + '/'); extra = f' -> {p}'
                if a.images and m.photo:
                    d = a.download or tempfile.mkdtemp(prefix='tg-img-')
                    p = await m.download_media(file=d.rstrip('/') + '/'); extra += f'\n     🖼 {p}'
                if a.transcribe and (m.voice or m.video_note):
                    try: extra += f'\n     🎙 {await transcribe(c, ent, m)}'
                    except Exception as e: extra += f'\n     🎙 (не вдалося: {type(e).__name__} {e})'
                print(line(m, a.full) + extra)
            inc = [m.text for m in msgs if not m.out and m.text]
            today = dt.datetime.now(KYIV).date()
            greeted = any(m.out and m.text and GREET.search(m.text) and m.date.astimezone(KYIV).date() == today for m in msgs)
            seen = ''
            try:
                pd = (await c(functions.messages.GetPeerDialogsRequest(peers=[await c.get_input_entity(ent)]))).dialogs[0]
                mine = [m for m in msgs if m.out]
                if mine:
                    seen = ' · наше останнє ' + ('ПРОЧИТАНО' if mine[-1].id <= pd.read_outbox_max_id else 'ще не прочитане')
            except Exception:
                pass
            print(f'-- мова співрозмовника: {lang_of(inc[-10:])}' + (' · сьогодні вже віталися, без «привіт»' if greeted else '') + seen)
            try:   # what the user keeps changing in drafts for this chat (learned in the pane, tgwork.py style)
                from telethon import utils
                st = json.load(open(os.path.join(cf.WORK_DIR, 'style.json')))
                own = (st.get(f'{a.acc}:{utils.get_peer_id(ent)}') or {}).get('notes') or []
                common = (st.get('*') or {}).get('notes') or []
                if own: print('-- the user\'s draft style for this chat (learned from their edits): ' + '; '.join(own))
                if common: print('-- the user\'s draft style overall: ' + '; '.join(common))
            except Exception:
                pass
            return 0
        if a.cmd == 'delete':  # only OUR messages; prints what it deletes first
            ms = [m for m in await c.get_messages(ent, ids=a.ids) if m]
            bad = [m.id for m in ms if not m.out]
            if bad: print('not ours, refusing:', bad); return 2
            for m in ms: print('  del', line(m)[:100])
            await c.delete_messages(ent, [m.id for m in ms]); print('deleted', [m.id for m in ms]); return 0
        if a.cmd in ('setphoto', 'edit'):
            for m in reversed([m async for m in c.iter_messages(ent, limit=5)]): print('  ', line(m))  # re-read first
            if a.cmd == 'setphoto':
                await c(functions.channels.EditPhotoRequest(ent, types.InputChatUploadedPhoto(await c.upload_file(a.photo))))
                print('photo set'); return 0
            old = await c.get_messages(ent, ids=a.msg_id)
            text = lint(a.text, a.client)[0] if a.text is not None else old.text
            m = await c.edit_message(ent, a.msg_id, text=text, file=await media_for(c, a.file) if a.file else None)
            print('edited', m.id); return 0
        if a.cmd == 'send' and a.pair:
            recent = [m async for m in c.iter_messages(ent, limit=60)]
            after = a.after or max([m.id for m in recent if m.out] or [0])
            fresh = [m for m in recent if not m.out and m.id > after]
            if fresh and not a.force:
                print('NEW MESSAGES — not sent, show the user first:')
                for m in reversed(fresh): print('  ', line(m))
                return 3
            name = getattr(ent, 'title', None) or ' '.join(filter(None, [getattr(ent, 'first_name', None), getattr(ent, 'last_name', None)]))
            for _, raw in a.pair:
                if not await context_ok(c, a, ent, raw): return 7
            qh = quiet_hours(a, ent)
            for rid, raw in a.pair:
                text, notes = lint(raw, a.client)
                if recent_dup(a.acc, ent.id, text) and not a.force:
                    print('  дубль, пропускаю відповідь на', rid); continue
                mid = (await c.send_message(ent, text, reply_to=int(rid), schedule=qh)).id
                journal({'ts': time.time(), 'acc': a.acc, 'chat': ent.id, 'name': name, 'ids': [mid], 'reply_to': int(rid), 'text': text,
                         'files': [], 'schedule': None, 'hash': hashlib.sha1(text.strip().encode()).hexdigest()})
                print('  ↳', rid, '→ sent', mid, *(['(' + ', '.join(notes) + ')'] if notes else []))
                await asyncio.sleep(1.2)
            return 0
        if a.cmd == 'send':
            recent = [m async for m in c.iter_messages(ent, limit=30)]
            after = a.after or max([m.id for m in recent if m.out] or [0])
            fresh = [m for m in recent if not m.out and m.id > after]
            if fresh and not a.force:
                print('NEW MESSAGES — not sent, show the user first:')
                for m in reversed(fresh): print('  ', line(m))
                return 3
            last = recent[0] if recent else None
            if last and not last.out and not a.reply_to and not a.new and not getattr(ent, 'broadcast', False):
                print(f'останнє повідомлення від співрозмовника ({last.id}): відповідай реплаєм '
                      f'(--reply-to {last.id} або --pair <id> "<текст>" для кількох), --new якщо це нова тема'); return 6
            text, notes = lint(a.text, a.client)
            for n in notes: print('  lint:', n)
            today = dt.datetime.now(KYIV).date()
            if GREET.search(text) and any(m.out and m.date.astimezone(KYIV).date() == today for m in recent) and not a.force:
                print('сьогодні в цьому чаті вже писали — прибери привітання з початку (або --force)'); return 4
            inc = [m.text for m in recent if not m.out and m.text][:10]
            lo, lt = lang_of(inc), lang_of([text])
            if lo in ('uk', 'ru') and lt in ('uk', 'ru') and lo != lt:
                print(f'  увага: співрозмовник пише {lo}, а текст {lt}')
            dup = recent_dup(a.acc, ent.id, text)
            if dup and not a.force:
                print('такий самий текст уже йшов у цей чат', dt.datetime.fromtimestamp(dup['ts'], KYIV).strftime('%H:%M'), dup['ids'], '— не дублюю'); return 5
            if not await context_ok(c, a, ent, text): return 7
            sched = parse_when(a.schedule) if a.schedule else quiet_hours(a, ent)
            kw = {'reply_to': a.reply_to, 'schedule': sched}
            if a.file:
                caps = [''] * (len(a.file) - 1) + [text]
                files = [await media_for(c, f, getattr(a, 'voice', False)) for f in a.file]
                r = await c.send_file(ent, files if len(files) > 1 else files[0], caption=caps if len(a.file) > 1 else text, **kw)
                ids = [x.id for x in r] if isinstance(r, list) else [r.id]
            else:
                ids = [(await c.send_message(ent, text, **kw)).id]
            name = getattr(ent, 'title', None) or ' '.join(filter(None, [getattr(ent, 'first_name', None), getattr(ent, 'last_name', None)]))
            from telethon import utils
            journal({'ts': time.time(), 'acc': a.acc, 'chat': ent.id, 'peer': utils.get_peer_id(ent), 'name': name, 'ids': ids, 'text': text,
                     'files': [os.path.basename(f) for f in (a.file or [])], 'schedule': sched.isoformat() if sched else None,
                     'hash': hashlib.sha1(text.strip().encode()).hexdigest()})
            print(('scheduled ' + sched.strftime('%d.%m %H:%M') + ' ') if sched else '', 'sent', ids)
            return 0
    finally:
        await c.disconnect()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--acc', default=next(iter(SESS)), choices=list(SESS))
    sp = p.add_subparsers(dest='cmd', required=True)
    lg = sp.add_parser('login'); lg.add_argument('--qr', action='store_true', help='QR code in the terminal instead of phone + code'); lg.add_argument('--json', action='store_true', help='JSON events for the pane (with --qr)')
    ac = sp.add_parser('accounts'); ac.add_argument('--json', action='store_true'); ac.add_argument('--check', action='store_true', help='connect and say whose account each session is')
    sp.add_parser('setup').add_argument('--status', action='store_true')
    aa = sp.add_parser('account-add'); aa.add_argument('name'); aa.add_argument('--label'); aa.add_argument('--scope')
    sp.add_parser('logout').add_argument('name'); sp.add_parser('account-remove').add_argument('name')
    w = sp.add_parser('who'); w.add_argument('query')
    f = sp.add_parser('find'); f.add_argument('text')
    r = sp.add_parser('read'); r.add_argument('chat'); r.add_argument('--limit', type=int, default=30)
    r.add_argument('--download'); r.add_argument('--full', action='store_true'); r.add_argument('--ids'); r.add_argument('--transcribe', action='store_true')
    r.add_argument('--images', action='store_true', help='save photos so Claude can look at them')
    r.add_argument('--json', action='store_true', help='structured rows (the tg-desk pane)')
    ib = sp.add_parser('inbox'); ib.add_argument('--hours', type=float, default=4); ib.add_argument('--folders', help='Telegram folder titles, comma-separated (default: the folders of every scope)'); ib.add_argument('--all', action='store_true'); ib.add_argument('--groups', action='store_true'); ib.add_argument('--days', type=float, default=14)
    fu = sp.add_parser('followup'); fu.add_argument('chat'); fu.add_argument('--in', dest='when', default='3d', help='3d / 48h'); fu.add_argument('--note')
    sp.add_parser('followups')
    rc = sp.add_parser('react'); rc.add_argument('chat'); rc.add_argument('msg_id', type=int); rc.add_argument('emoji', nargs='?', default='👍')
    sm = sp.add_parser('summary'); sm.add_argument('chat'); sm.add_argument('--days', type=int, default=30); sm.add_argument('--transcribe', action='store_true')
    t = sp.add_parser('thread'); t.add_argument('chat'); t.add_argument('msg_id', type=int)
    s = sp.add_parser('send'); s.add_argument('chat'); s.add_argument('--text', default=''); s.add_argument('--file', nargs='*')
    s.add_argument('--after', type=int); s.add_argument('--force', action='store_true'); s.add_argument('--reply-to', type=int)
    s.add_argument('--schedule'); s.add_argument('--client', action='store_true', help='client/lead: no **bold**')
    s.add_argument('--new', action='store_true', help='we start a new topic: no reply required')
    s.add_argument('--now', action='store_true', help='ignore client quiet hours')
    s.add_argument('--voice', action='store_true', help='send --file as a voice message (converted to Opus/OGG if needed)')
    s.add_argument('--pair', nargs=2, action='append', metavar=('MSG_ID', 'TEXT'), help='reply to MSG_ID with TEXT; repeat for each message answered')
    j = sp.add_parser('sent'); j.add_argument('--chat'); j.add_argument('--days', type=int, default=7)
    sc = sp.add_parser('search-chats'); sc.add_argument('query'); sc.add_argument('--limit', type=int, default=20)
    pk = sp.add_parser('peek'); pk.add_argument('chat'); pk.add_argument('--days', type=int, default=3); pk.add_argument('--grep')
    jn = sp.add_parser('join'); jn.add_argument('chat')
    fo = sp.add_parser('folder'); fo.add_argument('action', choices=['list', 'create', 'add']); fo.add_argument('title', nargs='?'); fo.add_argument('chats', nargs='*')
    m = sp.add_parser('mkchannel'); m.add_argument('title'); m.add_argument('--about', default='')
    ph = sp.add_parser('setphoto'); ph.add_argument('chat'); ph.add_argument('photo')
    ed = sp.add_parser('edit'); ed.add_argument('chat'); ed.add_argument('msg_id', type=int); ed.add_argument('--file'); ed.add_argument('--text')
    ed.add_argument('--client', action='store_true')
    dl = sp.add_parser('delete'); dl.add_argument('chat'); dl.add_argument('ids', type=int, nargs='+')
    sq = sp.add_parser('scheduled'); sq.add_argument('--json', action='store_true')
    for n in ('unschedule', 'send-now'):
        x = sp.add_parser(n); x.add_argument('chat'); x.add_argument('ids', type=int, nargs='+')
    sp.add_parser('mark-read').add_argument('chat')
    for n in ('mute', 'archive'):
        x = sp.add_parser(n); x.add_argument('chat'); x.add_argument('--off', action='store_true')
    a = p.parse_args()
    os.makedirs(os.path.dirname(LOCK), mode=0o700, exist_ok=True)
    if a.cmd in ('login', 'account-add', 'setup', 'scheduled'):                           # touch no live session: no need to hold the others up while a QR waits
        sys.exit(asyncio.run(run(a)))
    with open(LOCK, 'w') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        sys.exit(asyncio.run(run(a)))


if __name__ == '__main__':
    main()
