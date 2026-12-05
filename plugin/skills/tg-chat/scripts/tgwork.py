"""Work-chat memory for Claude: the user's WORK Telegram chats, read-only, kept on this machine only.

What counts as work (nothing is guessed from content; accounts and scopes come from config.json, see tgconf.py):
  a mixed account (no "scope"):   every chat in the Telegram folder of a scope;
  a dedicated account ("scope"):  every private chat and group of it, bots and channels skipped.
Every other chat is never read: its messages are not fetched, nothing of it is stored. To suggest new work chats
the sync looks only at metadata: a private chat with someone who writes in a work group, or a group whose title
matches a scope's keywords. The user decides once (`classify`), the chat then goes into the Telegram folder too.

  sync                         fetch new messages of work chats (timer every 10 min); nothing is marked read
  digest [--scope S] [--hook]  what's new since the last digest + who waits for an answer (S = a scope or all;
                               --hook: SessionStart hook, scope from the session's cwd)
  mentions [--since TS]        JSON: ticket keys named in the chats of scopes with "tickets": true
  search REGEX [--scope S] [--days 30] [--json] [--literal] [--limit N]   grep the local copy
  chat <acc:id|name> [--limit 40]        the local copy of one chat
  task KEY [--json] [--days 30] everything those chats said about a ticket: mentions with their replies and
                               the next messages around them, open questions to the user, people in the thread and
                               the team by role (contacts book "role") — so Claude can propose whom to write
  waiting [--json] [--cwd DIR | --scope S]   who waits for the user's answer (the TG pane's inbox), minus hidden
  dismiss <acc:id> [--until TS] [--kind wait|follow|mention:ID]   hide a chat from «waiting» (or «я чекаю», or one mention)
                               until a new message (or until TS: «remind tomorrow»)
  dash [--json] [--cwd DIR | --scope S]   the pane's dashboard: waiting, «я чекаю» (the user's message unanswered), mentions,
                               chats, unread per account, today's stats — one read of the local copy
  candidates                   chats that look like work, waiting for the user's choice
  classify <acc:id> <scope>|personal|ignore
  forget <acc:id>              drop a chat's local copy (and mark it personal)
  person <acc:id> [--json]     the pane's person card: what hangs, reply speed, shared groups, tickets, style notes
  meetings [--json] [--cwd DIR | --scope S]   talk that looks like a call or meeting being set (the pane's model judges it)
  style add|set|del|show [key]  draft style notes learned from the user's edits in the pane (tg.py read prints them)

Storage: ~/.local/share/tg-work (0700), messages kept 30 days. Nothing leaves the machine.
"""
import argparse, asyncio, datetime as dt, fcntl, json, os, re, shutil, sys, tempfile, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # python -I leaves the script's folder off sys.path
import tgconf as cf

SESS = cf.SESSIONS                                                # account → session file
LOCK = cf.LOCK                                                    # shared with tg.py
DIR = cf.WORK_DIR
MSGS = f'{DIR}/msgs'
FOLDERS = cf.FOLDERS                                              # Telegram folder title → scope
SCOPES = list(cf.SCOPES)
TICKET_SCOPES = {n for n, s in cf.SCOPES.items() if s['tickets']}
KEEP_DAYS = 30
FIRST_DAYS = 3                                                   # a chat seen for the first time: last 3 days
KYIV = dt.timezone(dt.timedelta(hours=2))
KEY_RX = cf.ticket_rx()                                           # (prefix, number), "ticket_prefixes" in config.json
COURTESY = re.compile(r'^\W*(дякую|дяки|дякс|спасибі|спасибо|спс|ок|окей|ok|okay|добре|супер|топ|ага|ясно|зрозумів|зрозуміла|прийняв|прийняла|thanks|thx|\+)?[\W\d_]*$', re.I)
THANKS = re.compile(r'дяк|спасиб|thank|навзаєм|до зустрічі|гарного|хорошого', re.I)


# A message that asks for something back: a question, a request, something sent to look at.
ASKS = re.compile(r'\?|глянь|гляньте|глянеш|глянете|подивис|подивіть|скинь|скиньте|скинеш|надішли|надішліть|напиши|напишіть|відпиши|відпишіть|підтверд|дай(те)? знати|чекаю|зможеш|зможете|можеш|можете|як тобі|як вам|що скаж|що дума|let me know|could you|can you|please', re.I)


def expects_answer(run):
    """Our last word in a chat (its trailing run of our messages) asks for something, or hands over a file or a link."""
    return any(ASKS.search(r.get('text') or '') or r.get('media') not in ('', 'стікер', None) or 'http' in (r.get('text') or '') for r in run)


def courtesy(r):
    """«дякую», «добре, до зустрічі)», a sticker or an emoji: nothing to answer."""
    t = (r.get('text') or '').strip()
    if r.get('media') not in ('', 'стікер'): return False
    return bool(COURTESY.match(t) or (len(t) < 60 and '?' not in t and THANKS.search(t)))


def all_titles():
    return [cf.scope_title(n) for n in SCOPES]


# ---------- local store ----------
def load(name, default):
    try:
        return json.load(open(f'{DIR}/{name}'))
    except Exception:
        return default


def save(name, data):
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    tmp = f'{DIR}/.{name}.tmp'
    with open(tmp, 'w') as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, f'{DIR}/{name}')


def msg_path(ck):
    return f"{MSGS}/{ck.replace(':', '_')}.jsonl"


def read_msgs(ck):
    try:
        return [json.loads(l) for l in open(msg_path(ck)) if l.strip()]
    except FileNotFoundError:
        return []


def write_msgs(ck, rows):
    os.makedirs(MSGS, mode=0o700, exist_ok=True)
    with open(msg_path(ck), 'w') as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')


def hm(ts):
    t = dt.datetime.fromtimestamp(ts, KYIV); now = dt.datetime.now(KYIV)
    return t.strftime('%H:%M') if t.date() == now.date() else t.strftime('%d.%m %H:%M')


def ago(ts):
    s = time.time() - ts
    return f'{int(s // 60)} хв' if s < 3600 else f'{s / 3600:.0f} год' if s < 86400 * 2 else f'{s / 86400:.0f} дн'


def short(t, n=140):
    t = re.sub(r'\s+', ' ', t or '').strip()
    return t if len(t) <= n else t[:n - 1] + '…'


# ---------- Telegram (sync / classify only) ----------
async def connect(acc, tmpd):
    from telethon import TelegramClient
    e = cf.tg_env()
    copy = os.path.join(tmpd, f'{acc}.session')
    shutil.copy(cf.session(acc), copy)                                  # never touch the live session file
    c = TelegramClient(copy, int(e['TG_API_ID']), e['TG_API_HASH'], receive_updates=False)
    await c.connect()
    if not await c.is_user_authorized():
        raise SystemExit(f'{acc}: session not authorized')
    return c


async def folders(c):
    from telethon import functions, types, utils
    r = await c(functions.messages.GetDialogFiltersRequest())
    out = {}
    for f in getattr(r, 'filters', r):
        if isinstance(f, (types.DialogFilter, types.DialogFilterChatlist)):
            t = getattr(f.title, 'text', f.title)
            if t in FOLDERS:
                for p in list(f.include_peers) + list(getattr(f, 'pinned_peers', [])):
                    out[utils.get_peer_id(p)] = FOLDERS[t]
    return out


def who_of(m):
    s = getattr(m, 'sender', None)
    if m.out: return 'Я'
    if s is None: return '?'
    n = ' '.join(x for x in (getattr(s, 'first_name', None), getattr(s, 'last_name', None)) if x)
    return n or getattr(s, 'title', None) or '?'


def is_service(m):
    """Bots, channel posts and anonymous admins: CI, alerts, mail feeds. Kept, but never 'waits for the user'."""
    s = getattr(m, 'sender', None)
    return bool(not m.out and (s is None or getattr(s, 'bot', False) or hasattr(s, 'title') or (m.post and not m.out)))


def media_of(m):
    if getattr(m, 'voice', None):
        return f'голосове {int(getattr(m.file, "duration", 0) or 0) // 60}:{int(getattr(m.file, "duration", 0) or 0) % 60:02d}'
    if getattr(m, 'video_note', None): return 'кружечок'
    if getattr(m, 'photo', None): return 'фото'
    if getattr(m, 'video', None): return 'відео'
    if getattr(m, 'sticker', None): return 'стікер'
    if getattr(m, 'file', None): return f'файл {m.file.name or m.file.mime_type}'
    return ''


async def sync_acc(acc, tmpd, chats, st, dec, cands):
    from telethon import utils
    c = await connect(acc, tmpd)
    try:
        me = await c.get_me(); st.setdefault('me', {})[acc] = me.id
        own = cf.account_scope(acc)                                # a dedicated account: all of it is one scope
        fo = {} if own else await folders(c)
        for k, v in dec.items():                                   # the user's own choices win over the folders
            a, i = k.split(':', 1)
            if a == acc and v in cf.SCOPES: fo[int(i)] = v
            if a == acc and v in ('personal', 'ignore'): fo.pop(int(i), None)
        senders = st.setdefault('senders', {})                     # user id -> a work group they write in
        now = time.time(); n_new = 0
        async for d in c.iter_dialogs(limit=500):
            ent = d.entity; ck = f'{acc}:{d.id}'
            bot = getattr(ent, 'bot', False); channel = d.is_channel and not d.is_group
            if not own:
                scope = fo.get(d.id)
            elif bot or channel or d.id == 777000 or dec.get(ck) in ('personal', 'ignore'):
                scope = None                                       # 777000: Telegram's own service notifications
            else:
                scope = fo.get(d.id) or own
            if not scope:
                # metadata only: is this a chat that looks like work? (never read its messages)
                if not own and ck not in dec and not bot and d.date and now - d.date.timestamp() < 14 * 86400:
                    why = guess = None
                    if d.is_user and str(d.id) in senders: why = f'пише в «{senders[str(d.id)]["chat"]}»'; guess = senders[str(d.id)].get('scope')
                    elif d.is_group and cf.scope_by_keywords(d.name): why = 'назва групи'; guess = cf.scope_by_keywords(d.name)
                    if why and ck not in cands:
                        cands[ck] = {'name': d.name, 'why': why, 'scope': guess if guess in cf.SCOPES else (SCOPES or [None])[0], 'at': now}
                continue
            meta = chats.get(ck) or {'acc': acc, 'id': d.id, 'last_id': 0}
            meta.update(name=d.name, scope=scope, kind='dm' if d.is_user else 'channel' if channel else 'group',
                        username=getattr(ent, 'username', None), unread=d.unread_count)
            chats[ck] = meta
            top = d.message.id if d.message else 0
            if top <= meta['last_id'] and (scope not in TICKET_SCOPES or meta.get('back')): continue
            first = not meta['last_id']
            since = now - FIRST_DAYS * 86400
            rows = read_msgs(ck); have = {r['id'] for r in rows}; got = []
            async for m in c.iter_messages(ent, min_id=meta['last_id'], limit=100 if first else 400):
                if first and m.date.timestamp() < since: break
                if m.id in have or getattr(m, 'action', None): continue
                r = {'id': m.id, 'ts': int(m.date.timestamp()), 'who': who_of(m), 'from': m.sender_id, 'out': bool(m.out),
                     'text': (m.text or '')[:3000], 'reply_to': m.reply_to_msg_id, 'media': media_of(m),
                     'me': bool(getattr(m, 'mentioned', False)) and not m.out, 'bot': is_service(m)}
                got.append(r)
                if not m.out and m.sender_id and d.is_group and scope and not r['bot']:
                    senders[str(m.sender_id)] = {'chat': d.name, 'scope': scope}
            meta['last_id'] = max(top, meta['last_id'])
            if scope in TICKET_SCOPES and not meta.get('back'):
                # once per chat: a month of history, so a ticket's earlier talk is there
                oldest = min([r['id'] for r in rows + got] or [top + 1])
                async for m in c.iter_messages(ent, offset_id=oldest, limit=1500):
                    if m.date.timestamp() < now - KEEP_DAYS * 86400: break
                    if getattr(m, 'action', None): continue
                    got.append({'id': m.id, 'ts': int(m.date.timestamp()), 'who': who_of(m), 'from': m.sender_id, 'out': bool(m.out),
                                'text': (m.text or '')[:3000], 'reply_to': m.reply_to_msg_id, 'media': media_of(m),
                                'me': bool(getattr(m, 'mentioned', False)) and not m.out, 'bot': is_service(m)})
                meta['back'] = 1
            if got:
                n_new += len(got)
                rows = sorted(rows + got, key=lambda r: r['id'])
                meta['last_ts'] = rows[-1]['ts']
            rows = [r for r in rows if r['ts'] > now - KEEP_DAYS * 86400]
            write_msgs(ck, rows)
        return n_new
    finally:
        await c.disconnect()


def with_lock(fn):
    os.makedirs(os.path.dirname(LOCK), exist_ok=True)
    with open(LOCK, 'w') as lk:
        for _ in range(120):                                      # tg.py may be sending: wait up to 2 min
            try:
                fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB); break
            except OSError:
                time.sleep(1)
        else:
            print('lock busy, skip'); return 0
        return fn()


def cmd_sync(a):
    def go():
        chats = load('chats.json', {}); st = load('state.json', {}); dec = load('decisions.json', {}); cands = load('candidates.json', {})
        total = 0
        tmpd = tempfile.mkdtemp(prefix='tgwork-')
        try:
            for acc in (a.acc or [x for x in SESS if cf.has_session(x)]):
                try:
                    total += asyncio.run(sync_acc(acc, tmpd, chats, st, dec, cands))
                except Exception as e:                            # one account down must not stop the other
                    print(f'{acc}: {type(e).__name__}: {e}', file=sys.stderr)
        finally:
            shutil.rmtree(tmpd, ignore_errors=True)
        for k in [k for k, v in cands.items() if k in dec or time.time() - v.get('at', 0) > 30 * 86400]: cands.pop(k)
        st['last_sync'] = int(time.time())
        save('chats.json', chats); save('state.json', st); save('candidates.json', cands)
        print(f'sync ok: {total} нових повідомлень, {len(chats)} робочих чатів, кандидатів {len(cands)}')
        return 0
    return with_lock(go)


# ---------- reading the local copy (stdlib only, fast) ----------
scope_from_cwd = cf.scope_from_cwd                                 # the scopes' "cwd" fragments in config.json


def in_scope(meta, scope):
    return scope == 'all' or meta.get('scope') == scope


def waiting(ck, meta, rows):
    """Messages after the user's last own message that wait for them: any in a DM, only @/replies in groups."""
    last_out = max((r['ts'] for r in rows if r['out']), default=0)
    after = [r for r in rows if not r['out'] and not r.get('bot') and r['ts'] > last_out]
    if after and all(courtesy(r) for r in after): return []
    if meta.get('kind') == 'dm': return after
    if meta.get('kind') == 'group': return [r for r in after if r.get('me')]
    return []


def hidden(ck, w, inbox, now=None):
    """The user hid this chat («не треба» / «нагадай завтра») and nothing new came since."""
    h = inbox.get(ck)
    if not h or not w: return False
    if w[-1]['id'] > h.get('id', 0): return False
    return not h.get('until') or h['until'] > (now or time.time())


def waiting_items(scope):
    chats = load('chats.json', {}); inbox = load('inbox.json', {}); out = []
    for ck, meta in chats.items():
        if not in_scope(meta, scope): continue
        rows = read_msgs(ck)
        w = waiting(ck, meta, rows)
        if not w or hidden(ck, w, inbox): continue
        last = w[-1]
        out.append({'ck': ck, 'acc': meta['acc'], 'id': meta['id'], 'name': meta['name'], 'kind': meta['kind'], 'scope': meta['scope'],
                    'username': meta.get('username'), 'n': len(w), 'since': w[0]['ts'],
                    'last': {k: last.get(k) for k in ('id', 'ts', 'who', 'text', 'media')},
                    'before': [{k: r.get(k) for k in ('id', 'ts', 'who', 'text', 'media')} for r in w[-3:-1]],
                    'msgs': [{k: r.get(k) for k in ('id', 'ts', 'who', 'text', 'media', 'reply_to')} for r in w[-12:]]})
    return sorted(out, key=lambda x: -x['last']['ts'])


def cmd_waiting(a):
    scope = scope_from_cwd(a.cwd) if a.cwd else a.scope
    items = waiting_items(scope)
    if a.json:
        print(json.dumps({'scope': scope, 'scopeTitle': ' + '.join(all_titles()) if scope == 'all' else cf.scope_title(scope), 'synced': load('state.json', {}).get('last_sync', 0), 'items': items[:20]}, ensure_ascii=False)); return 0
    for x in items: print(f"{x['ck']} · {x['name']} · {x['n']} · {ago(x['last']['ts'])} · {line_of(x['last'])}")
    if not items: print('ніхто не чекає')
    return 0


def cmd_dismiss(a):
    rows = read_msgs(a.chat)
    if not rows: raise SystemExit('немає такого робочого чату')
    inbox = load('inbox.json', {})
    kind = a.kind or 'wait'
    key = a.chat if kind == 'wait' else f'f:{a.chat}' if kind == 'follow' else f'm:{a.chat}:{kind.split(":", 1)[1]}'
    inbox[key] = {'id': rows[-1]['id'], 'until': a.until or 0, 'at': int(time.time())}
    save('inbox.json', inbox)
    print(f"{a.chat}: {'нагадаю ' + hm(a.until) if a.until else 'сховав до нового повідомлення'}")
    return 0


def line_of(r):
    t = short(r['text']) or ''
    if r.get('media'): t = f"[{r['media']}] {t}".strip()
    return f"{r['who']} {hm(r['ts'])}: {t}"


def cmd_digest(a):
    scope = a.scope
    if a.hook:
        try:
            scope = scope_from_cwd(json.load(sys.stdin).get('cwd'))
        except Exception:
            scope = scope_from_cwd(os.getcwd())
    chats = load('chats.json', {}); st = load('state.json', {}); cands = load('candidates.json', {})
    if not chats:
        if not a.hook: print('ще не було синку (tgwork.py sync)')
        return 0
    now = time.time()
    seen = st.get('digest', {}).get(scope, 0)
    since = a.since_ts if a.since_ts else min(max(seen, now - 48 * 3600), now - 6 * 3600)
    wait, fresh, keys, service = [], [], {}, []
    inbox = load('inbox.json', {})
    for ck, meta in chats.items():
        if not in_scope(meta, scope): continue
        rows = read_msgs(ck)
        if not rows: continue
        w = waiting(ck, meta, rows)
        if w and not hidden(ck, w, inbox): wait.append((w[-1]['ts'], meta, w))
        new = [r for r in rows if r['ts'] > since]
        human = [r for r in new if not r.get('bot')]
        if human: fresh.append((human[-1]['ts'], meta, human))
        elif new: service.append((len(new), meta['name']))
        for r in human:
            for k in KEY_RX.findall(r['text'] or ''):
                keys.setdefault(f'{k[0].upper()}-{k[1]}', meta['name'])
    sc = ' + '.join(all_titles()) if scope == 'all' else cf.scope_title(scope)
    out = [f"Робочі чати Telegram ({sc}), локальна копія, синк {hm(st.get('last_sync', 0))}. Тільки для контексту: "
           f"відповідати лише драфтом через tg-chat після погодження. Деталі: tgwork.py chat/search."]
    if wait:
        out.append('Чекають на відповідь користувача:')
        for _, meta, w in sorted(wait, key=lambda x: -x[0])[:8]:
            where = meta['name'] + ('' if meta['kind'] == 'dm' else ' (група, @ або реплай)')
            out.append(f"  • {where} · {len(w)} шт., {ago(w[-1]['ts'])} тому · {line_of(w[-1])}")
    if fresh:
        out.append(f"Нове з {hm(since)}:")
        budget = a.lines
        for _, meta, new in sorted(fresh, key=lambda x: -x[0]):
            if budget <= 0:
                out.append(f'  … ще {len(fresh)} чатів, tgwork.py digest --scope {scope}'); break
            tail = new[-3:] if meta['kind'] != 'channel' else new[-1:]
            out.append(f"  ▸ {meta['name']} · {len(new)} повід.")
            for r in tail: out.append(f'      {line_of(r)}')
            budget -= 1 + len(tail)
    if service:
        out.append('Лише боти й розсилки: ' + ', '.join(f'{n} {name}' for n, name in sorted(service, reverse=True)[:8]))
    if keys:
        out.append('Згадані задачі: ' + ', '.join(f'{k} ({v})' for k, v in list(keys.items())[:10]))
    cs = [(k, v) for k, v in cands.items() if scope == 'all' or v.get('scope') == scope]
    if cs:
        out.append(f"Схожі на робочі (спитай користувача один раз: {' / '.join(all_titles())} / особистий):")
        for k, v in cs[:5]: out.append(f"  ? {v['name']} · {v['why']} → tgwork.py classify {k} <{'|'.join(SCOPES)}|personal>")
    if len(out) == 1: out.append('Нічого нового.')
    print('\n'.join(out))
    if a.hook or a.mark:                                          # only a session start moves «new since»
        st.setdefault('digest', {})[scope] = int(now)
        save('state.json', st)
    return 0


def cmd_mentions(a):
    chats = load('chats.json', {}); res = []
    for ck, meta in chats.items():
        if meta.get('scope') not in TICKET_SCOPES: continue
        for r in read_msgs(ck):
            if r['ts'] <= a.since or r['out'] or r.get('bot'): continue
            for k in {f'{x[0].upper()}-{x[1]}' for x in KEY_RX.findall(r['text'] or '')}:
                res.append({'key': k, 'chat': meta['name'], 'ck': ck, 'who': r['who'], 'ts': r['ts'], 'text': short(r['text'], 200)})
    print(json.dumps(sorted(res, key=lambda x: x['ts']), ensure_ascii=False))
    return 0


ROLE_NAME = {'pm': 'PM', 'front-lead': 'фронт-лід, рев\'ю', 'qa': 'QA', 'cto': 'CTO', 'manager': 'менеджер',
             'backend': 'бекенд', 'devops': 'DevOps', 'dev': 'дев'}


def team():
    """People with a "role" in the contacts book, by Telegram id."""
    return {int(v['id']): {'key': k, 'role': v['role'], 'note': v.get('note', ''), 'acc': v.get('acc') or next(iter(SESS))}
            for k, v in cf.people().items() if v.get('role')}


def cmd_task(a):
    key = a.key.upper(); rx = re.compile(rf'(?<![\w-]){re.escape(key)}(?!\d)', re.I)
    chats = load('chats.json', {}); roles = team(); since = time.time() - a.days * 86400
    hits, people = [], {}
    for ck, meta in chats.items():
        if meta.get('scope') not in TICKET_SCOPES: continue
        rows = [r for r in read_msgs(ck) if r['ts'] > since]
        take = set(); about = set()
        for i, r in enumerate(rows):
            if rx.search(r['text'] or '') or r.get('reply_to') in about:
                about.add(r['id']); take.add(i)
                # what followed in the thread: the next human messages within 3 h (a DM: the whole exchange)
                for j in range(i + 1, min(len(rows), i + (8 if meta['kind'] == 'dm' else 4))):
                    if rows[j]['ts'] - r['ts'] > 3 * 3600: break
                    if not rows[j].get('bot'): take.add(j)
        if not take: continue
        last_out = max((r['ts'] for r in rows if r['out']), default=0)
        for i in sorted(take):
            r = rows[i]
            q = (not r['out'] and not r.get('bot') and '?' in (r['text'] or '') and r['ts'] > last_out
                 and (meta['kind'] == 'dm' or r.get('me') or r.get('reply_to') in {x['id'] for x in rows if x['out']}))
            hits.append({'chat': meta['name'], 'ck': ck, 'kind': meta['kind'], 'id': r['id'], 'who': r['who'], 'ts': r['ts'],
                         'text': short(r['text'], 300), 'media': r.get('media', ''), 'bot': bool(r.get('bot')), 'out': r['out'], 'q': bool(q)})
            if not r['out'] and not r.get('bot') and r.get('from'):
                p = people.setdefault(r['from'], {'name': r['who'], 'id': r['from'], 'acc': meta['acc'], 'n': 0, 'last': 0, 'chats': []})
                p['n'] += 1; p['last'] = max(p['last'], r['ts'])
                if meta['name'] not in p['chats']: p['chats'].append(meta['name'])
    for p in people.values():
        dm = f"{p['acc']}:{p['id']}"
        p['dm'] = dm if dm in chats else None
        if p['id'] in roles: p['role'] = roles[p['id']]['role']
    tm = []
    for i, v in roles.items():
        dm = f"{v['acc']}:{i}"
        if dm in chats:
            rows = read_msgs(dm)
            tm.append({'name': chats[dm]['name'], 'id': i, 'dm': dm, 'role': v['role'], 'note': v['note'], 'username': chats[dm].get('username'),
                       'last': rows[-1]['ts'] if rows else 0, 'last_out': max((r['ts'] for r in rows if r['out']), default=0),
                       'about': max((r['ts'] for r in rows if r['out'] and rx.search(r['text'] or '')), default=0)})
    res = {'key': key, 'hits': sorted(hits, key=lambda h: h['ts']), 'people': sorted(people.values(), key=lambda p: -p['last']), 'team': tm,
           'synced': load('state.json', {}).get('last_sync', 0)}
    if a.json:
        print(json.dumps(res, ensure_ascii=False)); return 0
    if not hits:
        print(f'У робочих чатах за {a.days} дн. про {key} нічого (синк {hm(res["synced"])}).')
    else:
        print(f'{key} у робочих чатах за {a.days} дн.: {len(hits)} повідомлень (синк {hm(res["synced"])})')
        cur = None
        for h in res['hits']:
            if h['chat'] != cur: cur = h['chat']; print(f'  {cur} ({h["ck"]}):')
            print(f"    {h['id']} {hm(h['ts'])} {h['who']}{' ❓ без відповіді' if h['q'] else ''}: {(('[' + h['media'] + '] ') if h['media'] else '') + h['text']}")
        if res['people']:
            print('Люди в темі: ' + '; '.join(f"{p['name']}{' (' + ROLE_NAME.get(p.get('role'), p.get('role')) + ')' if p.get('role') else ''} · {p['n']} пов. у {', '.join(p['chats'])}{' · ЛС ' + p['dm'] if p['dm'] else ''}" for p in res['people']))
    print('Команда: ' + '; '.join(f"{t['name']} — {ROLE_NAME.get(t['role'], t['role'])} ({t['dm']})" for t in tm))
    return 0


def find_chat(q):
    chats = load('chats.json', {})
    if q in chats: return q, chats[q]
    hits = [(k, v) for k, v in chats.items() if q.lower() in (v.get('name') or '').lower() or q == str(v.get('id'))]
    if len(hits) == 1: return hits[0]
    if hits: raise SystemExit('кілька збігів: ' + '; '.join(f'{k} {v["name"]}' for k, v in hits))
    raise SystemExit('немає такого робочого чату')


def cmd_chat(a):
    ck, meta = find_chat(a.chat)
    print(f"{meta['name']} ({ck}, {cf.scope_title(meta['scope'])}, {meta['kind']})")
    for r in read_msgs(ck)[-a.limit:]:
        print(f"{r['id']} {line_of(r) if a.short else r['who'] + ' ' + hm(r['ts']) + ': ' + (('[' + r['media'] + '] ') if r.get('media') else '') + (r['text'] or '')}"
              + (f" ↳{r['reply_to']}" if r.get('reply_to') else '') + (' @ти' if r.get('me') else ''))
    return 0


def cmd_search(a):
    rx = re.compile(re.escape(a.regex) if a.literal else a.regex, re.I); chats = load('chats.json', {}); since = time.time() - a.days * 86400
    scope = scope_from_cwd(a.cwd) if a.cwd else a.scope
    hits = []
    for ck, meta in chats.items():
        if not in_scope(meta, scope): continue
        for r in read_msgs(ck):
            if r['ts'] > since and rx.search(r['text'] or ''):
                hits.append((ck, meta, r))
    hits.sort(key=lambda x: -x[2]['ts'])
    if a.json:
        print(json.dumps([{**card(ck, meta), 'msg': pick(r)} for ck, meta, r in hits[:a.limit]], ensure_ascii=False)); return 0
    for ck, meta, r in hits[:a.limit]:
        print(f"{meta['name']} · {r['id']} {line_of(r)}")
    return 0


# ---------- the pane's dashboard ----------
MSG_KEYS = ('id', 'ts', 'who', 'text', 'media', 'reply_to', 'out', 'from')


def pick(r):
    return {k: r.get(k) for k in MSG_KEYS}


def card(ck, meta):
    return {'ck': ck, 'acc': meta['acc'], 'id': meta['id'], 'name': meta['name'], 'kind': meta.get('kind'), 'scope': meta.get('scope'),
            'username': meta.get('username')}


def kyiv_midnight(now=None):
    t = dt.datetime.fromtimestamp(now or time.time(), KYIV)
    return t.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def for_me(meta, r, mine):
    """An incoming message that asks the user: any in a DM; in a group only an @mention or a reply to their message."""
    if r['out'] or r.get('bot'): return False
    if meta.get('kind') == 'dm': return True
    return meta.get('kind') == 'group' and (r.get('me') or (r.get('reply_to') in mine))


def cmd_dash(a):
    scope = scope_from_cwd(a.cwd) if a.cwd else a.scope
    chats = load('chats.json', {}); inbox = load('inbox.json', {}); now = time.time(); today = kyiv_midnight(now)
    follow, mentions, rows_all, unread = [], [], [], {}
    sent_today = 0; answered = set(); rt_today = []; rt_week = []
    for ck, meta in chats.items():
        if not in_scope(meta, scope) or meta.get('kind') not in ('dm', 'group'): continue
        rows = read_msgs(ck)
        if int(meta.get('unread') or 0): unread[meta['acc']] = unread.get(meta['acc'], 0) + 1      # chats with unread, not messages: one busy group would be thousands
        mine = {r['id'] for r in rows if r['out']}
        # response times and today's answers
        pending = None
        for r in rows:
            if r['out']:
                if r['ts'] >= today: sent_today += 1
                if pending is not None:
                    d = r['ts'] - pending
                    if r['ts'] >= today: rt_today.append(d); answered.add(ck)
                    if r['ts'] >= now - 7 * 86400: rt_week.append(d)
                    pending = None
            elif pending is None and for_me(meta, r, mine) and not courtesy(r):
                pending = r['ts']
        # «я чекаю»: a DM where our message is the last word, asks for something (a question, a request, a file), from a day to three weeks ago
        real = [r for r in rows if not r.get('bot')]
        tail = []
        for r in reversed(real):
            if not r['out']: break
            tail.append(r)
        if meta.get('kind') == 'dm' and tail and not courtesy(real[-1]) and expects_answer(tail) and 20 * 3600 < now - real[-1]['ts'] < 21 * 86400:
            h = inbox.get(f'f:{ck}')
            if not (h and h.get('id', 0) >= real[-1]['id'] and (not h.get('until') or h['until'] > now)):
                follow.append({**card(ck, meta), 'last': pick(real[-1]), 'since': real[-1]['ts']})
        # mentions and replies to the user in groups, a week back
        if meta.get('kind') == 'group':
            for r in rows:
                if r['ts'] < now - 7 * 86400 or not for_me(meta, r, mine): continue
                if f'm:{ck}:{r["id"]}' in inbox: continue
                done = any(x['out'] and x['ts'] > r['ts'] for x in rows)
                mentions.append({**card(ck, meta), 'msg': pick(r), 'answered': done})
        last = real[-1] if real else (rows[-1] if rows else None)
        if last:
            rows_all.append({**card(ck, meta), 'unread': int(meta.get('unread') or 0), 'last': pick(last),
                             'today': sum(1 for r in rows if r['ts'] >= today and not r['out'])})
    med = lambda xs: int(sorted(xs)[len(xs) // 2]) if xs else None
    waiting_now = waiting_items(scope)
    st = load('state.json', {})
    out = {'scope': scope, 'synced': st.get('last_sync', 0), 'waiting': waiting_now[:20],
           'follow': sorted(follow, key=lambda x: x['since'])[:20],
           'mentions': sorted(mentions, key=lambda x: -x['msg']['ts'])[:30],
           'chats': sorted(rows_all, key=lambda x: -x['last']['ts'])[:40], 'unread': unread,
           'stats': {'sent': sent_today, 'answered': len(answered), 'rt_today': med(rt_today), 'rt_week': med(rt_week), 'waiting': len(waiting_now)}}
    if a.json: print(json.dumps(out, ensure_ascii=False)); return 0
    s = out['stats']
    print(f"чекають {s['waiting']} · я чекаю {len(follow)} · згадки {sum(1 for m in mentions if not m['answered'])} · сьогодні відповів у {s['answered']} чатах, надіслав {s['sent']}")
    return 0


def cmd_candidates(a):
    cands = load('candidates.json', {})
    for k, v in cands.items(): print(f"{k} · {v['name']} · {v['why']} · пропоную {cf.scope_title(v.get('scope'))}")
    if not cands: print('нема')
    return 0


def cmd_classify(a):
    dec = load('decisions.json', {}); dec[a.chat] = a.to; save('decisions.json', dec)
    cands = load('candidates.json', {}); cands.pop(a.chat, None); save('candidates.json', cands)
    if a.to in ('personal', 'ignore'):
        drop(a.chat); print(f'{a.chat}: {a.to}, не читаю'); return 0
    acc, cid = a.chat.split(':', 1)
    folder = cf.SCOPES[a.to]['folder']
    if cf.account_scope(acc) or not folder: print(f'{a.chat}: {a.to}'); return 0   # nothing to add to a folder

    async def add():
        from telethon import functions, types
        tmpd = tempfile.mkdtemp(prefix='tgwork-')
        c = await connect(acc, tmpd)
        try:
            ent = None
            async for d in c.iter_dialogs(limit=800):
                if d.id == int(cid): ent = d.entity; break
            if ent is None: return print('чат не знайдено в діалогах')
            peer = await c.get_input_entity(ent)
            r = await c(functions.messages.GetDialogFiltersRequest())
            f = next((x for x in getattr(r, 'filters', r) if isinstance(x, types.DialogFilter) and getattr(x.title, 'text', x.title) == folder), None)
            if not f: return print(f'немає папки {folder}, лишаю лише рішення')
            if str(peer) not in {str(p) for p in f.include_peers}:
                f.include_peers.append(peer)
                await c(functions.messages.UpdateDialogFilterRequest(id=f.id, filter=f))
            print(f'{a.chat}: {a.to}, додано в папку «{folder}»')
        finally:
            await c.disconnect(); shutil.rmtree(tmpd, ignore_errors=True)
    return with_lock(lambda: asyncio.run(add()) or 0)


def drop(ck):
    chats = load('chats.json', {}); chats.pop(ck, None); save('chats.json', chats)
    try: os.remove(msg_path(ck))
    except FileNotFoundError: pass


def cmd_forget(a):
    dec = load('decisions.json', {}); dec[a.chat] = 'personal'; save('decisions.json', dec); drop(a.chat)
    print(f'{a.chat}: забув, більше не читаю (з папки в Telegram прибери сам, якщо треба)')
    return 0


# ---------- the pane's person card ----------
def people_book():
    return cf.people()


def median(xs):
    return int(sorted(xs)[len(xs) // 2]) if xs else None


def cmd_person(a):
    """Everything about one person from the local copy: who they are, what hangs, how fast each side answers, shared groups, tasks."""
    chats = load('chats.json', {}); now = time.time(); since = now - 30 * 86400
    acc, uid = a.who.split(':', 1) if ':' in a.who else (a.acc, a.who)
    uid = int(uid); ck = f'{acc}:{uid}'; meta = chats.get(ck)
    dm = [r for r in read_msgs(ck) if not r.get('bot')] if meta and meta.get('kind') == 'dm' else []
    name = meta['name'] if meta else None; scope = meta.get('scope') if meta else None
    groups, theirs, mentions = [], [], []
    for gck, gm in chats.items():
        if gm.get('acc') != acc or gm.get('kind') != 'group': continue
        rows = read_msgs(gck); mine = {r['id'] for r in rows if r['out']}; n = 0
        for r in rows:
            if r.get('from') != uid or r['out']: continue
            n += 1; name = name or r['who']
            if r['ts'] > since: theirs.append({**pick(r), 'chat': gm['name'], 'ck': gck})
            if r['ts'] > now - 7 * 86400 and for_me(gm, r, mine) and not any(x['out'] and x['ts'] > r['ts'] for x in rows):
                mentions.append({'chat': gm['name'], 'ck': gck, 'msg': pick(r)})
        if n:
            groups.append({'ck': gck, 'name': gm['name'], 'n': n}); scope = scope or gm.get('scope')
    if not name:
        raise SystemExit('цієї людини немає в робочих чатах')
    entry = next(({'key': k, **v} for k, v in people_book().items() if str(v.get('id')) == str(uid) and v.get('acc', acc) == acc), None)
    mine_rt, their_rt = [], []; pin = pout = None
    for r in dm:
        if r['out']:
            if pin is not None: mine_rt.append(r['ts'] - pin); pin = None
            if pout is None and expects_answer([r]): pout = r['ts']
        else:
            if pout is not None: their_rt.append(r['ts'] - pout); pout = None
            if pin is None and not courtesy(r): pin = r['ts']
    tail_in, tail_out = [], []
    for r in reversed(dm):
        if r['out']: break
        tail_in.append(r)
    for r in reversed(dm):
        if not r['out']: break
        tail_out.append(r)
    waiting_me = [pick(r) for r in reversed(tail_in) if not courtesy(r)]
    i_wait = pick(tail_out[0]) if tail_out and expects_answer(tail_out) else None
    keys = []
    for r in sorted(dm + theirs, key=lambda r: -r['ts']):
        for k in KEY_RX.findall(r.get('text') or ''):
            k = f'{k[0].upper()}-{k[1]}'
            if k not in keys: keys.append(k)
    last = max([r['ts'] for r in dm] + [r['ts'] for r in theirs] or [0])
    st = load('style.json', {})
    out = {'ck': ck, 'acc': acc, 'id': uid, 'name': name, 'username': meta.get('username') if meta else None, 'scope': scope,
           'dm': bool(dm), 'role': (entry or {}).get('role'), 'note': (entry or {}).get('note'), 'key': (entry or {}).get('key'),
           'last': last, 'in30': sum(1 for r in dm if not r['out'] and r['ts'] > since) + len(theirs),
           'out30': sum(1 for r in dm if r['out'] and r['ts'] > since),
           'rt_me': median(mine_rt), 'rt_them': median(their_rt),
           'waiting': waiting_me[-5:], 'iwait': i_wait, 'mentions': mentions[-5:],
           'groups': sorted(groups, key=lambda g: -g['n'])[:6], 'tasks': keys[:8],
           'recent': [pick(r) for r in dm[-40:]], 'theirs': theirs[-20:],
           'style': (st.get(ck) or {}).get('notes') or [],
           'ticket_url': cf.CONF.get('ticket_url') or '', 'scopeTitle': cf.scope_title(scope) if scope else ''}
    if a.json:
        print(json.dumps(out, ensure_ascii=False)); return 0
    print(f"{name} ({ck}){' · ' + str(out['role']) if out['role'] else ''}{' · ' + out['note'] if out['note'] else ''}")
    print(f"30 днів: від нього {out['in30']}, від тебе {out['out30']} · ти відповідаєш ~{ago(now - (out['rt_me'] or 0)) if out['rt_me'] else '?'}, він ~{ago(now - (out['rt_them'] or 0)) if out['rt_them'] else '?'}")
    if out['groups']: print('Спільні групи: ' + ', '.join(f"{g['name']} ({g['n']})" for g in out['groups']))
    if out['tasks']: print('Задачі: ' + ', '.join(out['tasks']))
    return 0


# ---------- the pane's meetings: talk that looks like an agreed call or meeting ----------
MEET_RX = re.compile(r'дзвін|дзвон|созвон|зідзвон|созвон|зустріч|зустрін|встреч|мітинг|митинг|колл|\bcall\b|meet|zoom|\bзум|teams|демо\b|demo\b|онлайн|офлайн|кав[уиі]', re.I)
WHEN_RX = re.compile(r'\b([01]?\d|2[0-3])[:.][0-5]\d\b|\b[оo]\s?([01]?\d|2[0-3])\b|\bat\s?\d{1,2}\b|\d{1,2}\s?(am|pm)\b|сьогодні|сегодня|завтра|післязавтра|понеділ|понедел|вівтор|вторник|серед|четвер|п.ятниц|пятниц|субот|неділ|воскрес|tomorrow|today|monday|tuesday|wednesday|thursday|friday|\b\d{1,2}[./]\d{1,2}\b', re.I)
LINK_RX = re.compile(r'meet\.google\.com/|zoom\.us/j|teams\.microsoft\.com/l/meetup|teams\.live\.com|calendly\.com/', re.I)


def cmd_meetings(a):
    """Chats where the last days' talk looks like a call or meeting being set: the window around it for the pane's model to judge."""
    scope = scope_from_cwd(a.cwd) if a.cwd else a.scope
    chats = load('chats.json', {}); now = time.time(); since = now - a.days * 86400; out = []
    for ck, meta in chats.items():
        if not in_scope(meta, scope) or meta.get('kind') not in ('dm', 'group'): continue
        rows = [r for r in read_msgs(ck) if r['ts'] > since and not r.get('bot')]
        if not rows: continue
        mine = {r['id'] for r in rows if r['out']}
        hits = [i for i, r in enumerate(rows)
                if (LINK_RX.search(r['text'] or '') or (MEET_RX.search(r['text'] or '') and WHEN_RX.search(r['text'] or '')))
                and (meta['kind'] == 'dm' or r['out'] or for_me(meta, r, mine) or LINK_RX.search(r['text'] or ''))]
        if not hits: continue
        h = hits[-1]
        lo = max(0, h - 8)
        while lo > 0 and rows[h]['ts'] - rows[lo]['ts'] > 2 * 86400: lo += 1
        win = rows[lo:]
        if meta['kind'] == 'group':   # in a group only the user's part of the talk: their messages, the ones to them and the hit itself
            win = [r for i, r in enumerate(rows[lo:], lo) if i == h or r['out'] or for_me(meta, r, mine) or r.get('reply_to') in mine]
        win = win[-16:]
        out.append({**card(ck, meta), 'key': f'{ck}:{rows[h]["id"]}', 'last_id': win[-1]['id'],
                    'window': [{'id': r['id'], 'ts': r['ts'], 'when': dt.datetime.fromtimestamp(r['ts'], KYIV).strftime('%a %d.%m %H:%M'),
                                'who': r['who'], 'out': r['out'], 'text': short(r['text'], 400), 'media': r.get('media', '')} for r in win]})
    out.sort(key=lambda x: -x['window'][-1]['ts'])
    if a.json:
        print(json.dumps(out[:a.limit], ensure_ascii=False)); return 0
    for m in out[:a.limit]:
        print(f"{m['name']} ({m['key']}): " + ' | '.join(f"{w['who']}: {short(w['text'], 60)}" for w in m['window'][-3:]))
    return 0


# ---------- drafts that learn from the user's edits (the pane writes, tg.py read prints the notes) ----------
def resolve_ck(acc, target):
    t = str(target or '').strip()
    if re.fullmatch(r'-?\d+', t): return f'{acc}:{int(t)}'
    if re.fullmatch(r'[a-z0-9_-]+:-?\d+', t): return t
    v = people_book().get(t)
    if v and v.get('id'): return f"{v.get('acc', acc)}:{int(v['id'])}"
    chats = load('chats.json', {}); u = t.lstrip('@').lower()
    for ck, m in chats.items():
        if m.get('acc') == acc and u and (m.get('username') or '').lower() == u: return ck
    for ck, m in chats.items():
        if m.get('acc') == acc and (m.get('name') or '').lower() == t.lower(): return ck
    return f'{acc}:{t}'


def cmd_style(a):
    st = load('style.json', {})
    if a.op == 'add':
        ck = resolve_ck(a.acc, a.target)
        e = st.setdefault(ck, {'name': a.name or ck, 'edits': [], 'comments': [], 'notes': []}); e['name'] = a.name or e['name']
        if a.before is not None and a.after is not None and a.before.strip() != a.after.strip():
            e['edits'] = (e.get('edits', []) + [{'ts': int(time.time()), 'before': a.before[:2000], 'after': a.after[:2000]}])[-20:]
        if a.comment:
            e['comments'] = (e.get('comments', []) + [{'ts': int(time.time()), 'text': a.comment[:500]}])[-20:]
        save('style.json', st)
        others = sorted(((k, x) for k, v in st.items() if k not in (ck, '*') for x in v.get('edits', [])), key=lambda kx: -kx[1]['ts'])[:10]
        print(json.dumps({'key': ck, **e, 'common': (st.get('*') or {}).get('notes', []),
                          'others': [{'chat': st[k].get('name', k), **x} for k, x in others]}, ensure_ascii=False)); return 0
    if a.op == 'set':
        ck = a.key if a.key == '*' else resolve_ck(a.acc, a.key)
        if a.notes is not None: st.setdefault(ck, {'name': ck, 'edits': [], 'comments': [], 'notes': []})['notes'] = json.loads(a.notes)[:6]
        if a.common is not None: st.setdefault('*', {'notes': []})['notes'] = json.loads(a.common)[:6]
        for k in (ck, '*'):
            if k in st: st[k]['at'] = int(time.time())
        save('style.json', st); print('ok'); return 0
    if a.op == 'del':
        ck = a.key if a.key == '*' else resolve_ck(a.acc, a.key)
        if ck in st: st[ck]['notes'] = [n for n in st[ck].get('notes', []) if n != a.note]
        save('style.json', st); print('ok'); return 0
    ck = '*' if (a.key or '*') == '*' else resolve_ck(a.acc, a.key)
    e = st.get(ck) or {}
    if a.json: print(json.dumps({'key': ck, **e, 'common': (st.get('*') or {}).get('notes', [])}, ensure_ascii=False)); return 0
    print(f"{e.get('name', ck)}: " + ('; '.join(e.get('notes', [])) or 'нотаток нема') + f" · правок {len(e.get('edits', []))}")
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = p.add_subparsers(dest='cmd', required=True)
    s = sp.add_parser('sync'); s.add_argument('--acc', action='append', choices=list(SESS))
    d = sp.add_parser('digest'); d.add_argument('--scope', default='all', choices=['all', *SCOPES]); d.add_argument('--hook', action='store_true'); d.add_argument('--mark', action='store_true')
    d.add_argument('--lines', type=int, default=30); d.add_argument('--since-ts', type=int, default=0)
    m = sp.add_parser('mentions'); m.add_argument('--since', type=int, default=0)
    c = sp.add_parser('chat'); c.add_argument('chat'); c.add_argument('--limit', type=int, default=40); c.add_argument('--short', action='store_true')
    se = sp.add_parser('search'); se.add_argument('regex'); se.add_argument('--scope', default='all'); se.add_argument('--days', type=int, default=30)
    se.add_argument('--json', action='store_true'); se.add_argument('--literal', action='store_true'); se.add_argument('--limit', type=int, default=40); se.add_argument('--cwd')
    tk = sp.add_parser('task'); tk.add_argument('key'); tk.add_argument('--json', action='store_true'); tk.add_argument('--days', type=int, default=30)
    wt = sp.add_parser('waiting'); wt.add_argument('--json', action='store_true'); wt.add_argument('--cwd'); wt.add_argument('--scope', default='all', choices=['all', *SCOPES])
    ds = sp.add_parser('dismiss'); ds.add_argument('chat'); ds.add_argument('--until', type=int, default=0); ds.add_argument('--kind')
    da = sp.add_parser('dash'); da.add_argument('--json', action='store_true'); da.add_argument('--cwd'); da.add_argument('--scope', default='all', choices=['all', *SCOPES])
    sp.add_parser('candidates')
    cl = sp.add_parser('classify'); cl.add_argument('chat'); cl.add_argument('to', choices=[*SCOPES, 'personal', 'ignore'])
    fg = sp.add_parser('forget'); fg.add_argument('chat')
    pe = sp.add_parser('person'); pe.add_argument('who', help='acc:id or a user id'); pe.add_argument('--acc', default=next(iter(SESS))); pe.add_argument('--json', action='store_true')
    mt = sp.add_parser('meetings'); mt.add_argument('--json', action='store_true'); mt.add_argument('--cwd'); mt.add_argument('--scope', default='all', choices=['all', *SCOPES])
    mt.add_argument('--days', type=int, default=4); mt.add_argument('--limit', type=int, default=12)
    sy = sp.add_parser('style'); sy.add_argument('op', choices=['add', 'set', 'del', 'show']); sy.add_argument('key', nargs='?')
    sy.add_argument('--acc', default=next(iter(SESS))); sy.add_argument('--target'); sy.add_argument('--name'); sy.add_argument('--before'); sy.add_argument('--after')
    sy.add_argument('--comment'); sy.add_argument('--notes'); sy.add_argument('--common'); sy.add_argument('--note'); sy.add_argument('--json', action='store_true')
    a = p.parse_args()
    os.umask(0o077)
    sys.exit({'sync': cmd_sync, 'digest': cmd_digest, 'mentions': cmd_mentions, 'chat': cmd_chat, 'search': cmd_search,
              'candidates': cmd_candidates, 'task': cmd_task, 'waiting': cmd_waiting, 'dismiss': cmd_dismiss, 'dash': cmd_dash, 'classify': cmd_classify, 'forget': cmd_forget,
              'person': cmd_person, 'meetings': cmd_meetings, 'style': cmd_style}[a.cmd](a))


if __name__ == '__main__':
    main()
