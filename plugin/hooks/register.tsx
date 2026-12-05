import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AccountRow, Accounts, ChatItem, ChatRow, Dash, DashChat, DashMsg, DashTab, Draft, DraftMessage, FileInfo, FollowItem, Inbox, InboxItem, Incoming, MentionItem, QrLogin, Scheduled, Template } from '../types'

// A pane beside the chat that draws each Telegram draft the way the chat will
// show it (Telegram's dark theme), with Send / Regenerate / Cancel.
// The buttons never send anything themselves: they hand the user's decision to
// Claude as the user's own prompt, and Claude runs the usual tg-chat flow (re-read the
// chat, then tg.py send). A tg.py send seen in Bash marks the draft as sent.

const PANE = 'tg-desk'
const TOOL = 'show'

const drafts = atom({ plugin: 'tg-desk', key: 'drafts' } as const, [], { shape: 'drafts-3' })
const notes = atom({ plugin: 'tg-desk', key: 'notes' } as const, [], { shape: 'notes-1' })
const inbox = atom({ plugin: 'tg-desk', key: 'inbox' } as const, { state: 'loading', at: 0, items: [] } as Inbox, { shape: 'inbox-1' })

const accounts = atom({ plugin: 'tg-desk', key: 'accounts' } as const, { open: false, state: 'idle', list: [] } as Accounts, { shape: 'accounts-1' })

// Telegram dark ("Night") palette
const C = {
  chatBg: '#0e1621',
  headBg: '#17212b',
  inBg: '#182533',
  outBg: '#2b5278',
  text: '#ffffff',
  sub: '#7f91a4',
  accent: '#6ab3f3',
  outMeta: '#7da8d3',
  quoteBar: '#6ab3f3',
  mention: '#f5c86a',
  sent: '#4fae4e',
  warn: '#e5a64e',
  line: '#22303f',
}

// A terminal that does not announce 24-bit colour (COLORTERM) gets every colour rounded to xterm's 256, and
// Telegram's dark blues turn into a bright navy and a pale teal that swallow the text. There the pane takes
// colours that are exact xterm-256 values, so nothing is rounded: near-black chat, grey incoming, deep blue outgoing.
const C256 = {
  chatBg: '#121212',
  headBg: '#262626',
  inBg: '#303030',
  outBg: '#005f87',
  text: '#ffffff',
  sub: '#a8a8a8',
  accent: '#87d7ff',
  outMeta: '#afd7ff',
  quoteBar: '#5fafff',
  mention: '#ffd75f',
  sent: '#5faf5f',
  warn: '#ffaf5f',
  line: '#3a3a3a',
}
async function fitColours($: any): Promise<void> {
  try {
    const depth = `${(await $.env.get('COLORTERM')) ?? ''}`
    if (!/truecolor|24bit/i.test(depth)) Object.assign(C, C256)
  } catch { /* keep the true colours */ }
}

// The two default accounts of the tg-chat skill; any other account from its config.json is shown by its name.
const ACCOUNT: Record<string, string> = { personal: 'особистий', work: 'робочий' }
const accountLabel = (a: string) => ACCOUNT[a] ?? a

// Comments typed into a draft's "what to change" field, by draft id.
const comments = new Map<string, string>()
// Texts typed while editing, by `${draftId}:${index}`.
const edits = new Map<string, string>()
// Bash calls that were tg.py sends, for their transcript card.
const sendIds = new Set<string>()
// The plugin's folder, for bin/meta.py and bin/open.sh.
let root = ''

// $.env.get takes a literal name, so each variable the mod reads has its own reader.
const text = (v: unknown) => `${v ?? ''}`.trim()
async function homeDir($: any): Promise<string> {
  try { return text(await $.env.get('HOME')) } catch { return '' }
}
async function scriptsEnv($: any): Promise<string> {
  try { return text(await $.env.get('TG_CHAT_SCRIPTS')) } catch { return '' }
}
async function uvEnv($: any): Promise<string> {
  try { return text(await $.env.get('UV')) } catch { return '' }
}

// Where the tg-chat skill's scripts (tg.py, tgwork.py) live: $TG_CHAT_SCRIPTS, else the skill this plugin
// carries (skills/tg-chat), else one beside the plugin, else the skill installed in ~/.claude/skills.
let scriptsDir = ''
async function scripts($: any): Promise<{ tg: string; work: string }> {
  if (!scriptsDir) {
    const fromEnv = await scriptsEnv($)
    if (fromEnv) scriptsDir = fromEnv.replace(/\/+$/, '')
    else {
      try { if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { /* no root */ }
      const home = await homeDir($)
      const candidates = [root ? `${root}/skills/tg-chat/scripts` : '', root ? `${root}/../skills/tg-chat/scripts` : '', home ? `${home}/.claude/skills/tg-chat/scripts` : ''].filter(Boolean)
      for (const c of candidates) {
        try {
          if ((await $.process.run(['test', '-f', `${c}/tg.py`], { cwd: '/tmp', timeoutMs: 5000 })).exitCode === 0) { scriptsDir = c; break }
        } catch { /* try next */ }
      }
      if (!scriptsDir) return { tg: `${candidates.at(-1) ?? '.'}/tg.py`, work: `${candidates.at(-1) ?? '.'}/tgwork.py` }
    }
  }
  return { tg: `${scriptsDir}/tg.py`, work: `${scriptsDir}/tgwork.py` }
}

const pad = (n: number) => String(n).padStart(2, '0')
function hhmm(ms: number): string {
  try {
    return new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' }).format(ms)
  } catch {
    const d = new Date(ms + 2 * 3600e3)
    return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
  }
}

/** Telegram's own rendering of the markdown Telethon sends: links, bold, italic, code.
 *  Pings (@username, [Ім'я](tg://user?id=…)) get their own colour, so the user sees who gets notified. */
function inline(Text: any, s: string, color: string) {
  const out: any[] = []
  const re = /\[([^\]]+)\]\(((?:https?|tg):[^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|(?<![\w@/.])(@[A-Za-z][A-Za-z0-9_]{3,31})\b/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index))
    if (m[1] && m[2]?.startsWith('tg:')) out.push(<Text bold color={C.mention}>{m[1]}</Text>)
    else if (m[1]) out.push(<Text color={C.accent} underline>{m[1]}</Text>)
    else if (m[3]) out.push(<Text bold color={color}>{m[3]}</Text>)
    else if (m[4]) out.push(<Text italic color={color}>{m[4]}</Text>)
    else if (m[5]) out.push(<Text color={C.accent}>{m[5]}</Text>)
    else if (m[6]) out.push(<Text bold color={C.mention}>{m[6]}</Text>)
    last = re.lastIndex
  }
  if (last < s.length) out.push(s.slice(last))
  return out
}

const visibleLen = (s: string) =>
  Math.max(0, ...s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|`/g, '').split('\n').map(l => l.length))

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const widthForInbox = (s: string, cols: number) => Math.min(Math.max(18, Math.floor((cols - 2) * 0.92)), Math.max(16, visibleLen(s) + 4))

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

function toDraft(e: Record<string, unknown>): Draft | string {
  const chat = str(e.chat)
  if (!chat) return 'chat is required'
  const rawMsgs = Array.isArray(e.messages) ? e.messages : []
  const paths = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])
  const topFiles = paths(e.files)
  const messages: DraftMessage[] = rawMsgs
    .map((m: any, i: number) => {
      const own = [...(i === 0 ? topFiles : []), ...paths(m?.files)]
      return {
        text: str(m?.text),
        replyTo: m?.replyTo && str(m.replyTo.text) ? { author: str(m.replyTo.author) || chat, text: str(m.replyTo.text) } : undefined,
        files: own.length ? own.map(path => ({ path, name: path.split('/').pop() || path, ext: '', kind: 'doc' as const })) : undefined,
      }
    })
    .filter(m => m.text || m.files)
  if (messages.length === 0) return 'messages must hold at least one { text } or { files }'
  const incoming: Incoming[] = (Array.isArray(e.incoming) ? e.incoming : [])
    .map((m: any) => ({ from: str(m?.from) || chat, text: str(m?.text), time: str(m?.time) || undefined }))
    .filter(m => m.text)
    .slice(-4)
  return {
    id: `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    chat,
    target: str(e.target) || undefined,
    account: str(e.account) || 'personal',
    messages,
    incoming: incoming.length ? incoming : undefined,
    translation: str(e.translation) || undefined,
    schedule: str(e.schedule) || undefined,
    status: 'pending',
    createdAt: Date.now(),
  }
}

/** Shell words of a command: quotes and backslashes, enough for tg.py's own arguments. */
function shsplit(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  let has = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (q) {
      if (c === q) { q = null; continue }
      if (c === '\\' && q === '"' && i + 1 < s.length && '"\\$`'.includes(s[i + 1] as string)) { cur += s[++i]; continue }
      cur += c
      continue
    }
    if (c === '"' || c === "'") { q = c; has = true; continue }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue }
    if (/\s/.test(c)) { if (cur || has) { out.push(cur); cur = ''; has = false } continue }
    cur += c
  }
  if (cur || has) out.push(cur)
  return out
}

type SendCall = { account: string; chat: string; texts: string[]; files: string[]; schedule?: string }

/** What a `tg.py … send` command sends: the chat, the texts (--text, --pair), files, schedule. */
function parseSend(cmd: string): SendCall | null {
  const w = shsplit(cmd)
  const at = w.findIndex(x => /tg\.py$/.test(x))
  if (at < 0) return null
  let a = w.slice(at + 1)
  const stop = a.findIndex(x => ['&&', '||', ';', '|', '2>&1'].includes(x))
  if (stop >= 0) a = a.slice(0, stop)
  const si = a.indexOf('send')
  if (si < 0) return null
  const call: SendCall = { account: 'personal', chat: a[si + 1] ?? '', texts: [], files: [] }
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    if (x === '--acc') call.account = a[i + 1] ?? call.account
    else if (x === '--text' && a[i + 1] !== undefined) call.texts.push(a[i + 1] as string)
    else if (x === '--pair' && a[i + 2] !== undefined) call.texts.push(a[i + 2] as string)
    else if (x === '--schedule') call.schedule = a[i + 1]
    else if (x === '--file') for (let j = i + 1; j < a.length && !(a[j] as string).startsWith('--'); j++) call.files.push(a[j] as string)
  }
  return call
}

const DAY = ['неділю', 'понеділок', 'вівторок', 'середу', 'четвер', "п'ятницю", 'суботу']
const DAY_SHORT = ['нд', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']

/** Kyiv weekday (0 = Sunday) and hour, now. */
function kyivNow(): { wd: number; h: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(Date.now())
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find(p => p.type === 'weekday')?.value ?? '')
    const h = Number(parts.find(p => p.type === 'hour')?.value ?? 12)
    if (wd >= 0) return { wd, h }
  } catch { /* fall through */ }
  const d = new Date(Date.now() + 2 * 3600e3)
  return { wd: d.getUTCDay(), h: d.getUTCHours() }
}

/** When to send: now, this evening, the next working day at 10:00 (never a weekend). */
function scheduleOptions(extra?: string): { value: string; label: string }[] {
  const { wd, h } = kyivNow()
  const opts = [{ value: 'now', label: 'Зараз' }]
  if (h < 18 && wd !== 0 && wd !== 6) opts.push({ value: 'сьогодні 19:00', label: 'Сьогодні о 19:00' })
  let d = (wd + 1) % 7
  while (d === 0 || d === 6) d = (d + 1) % 7
  opts.push(d === (wd + 1) % 7
    ? { value: 'завтра 10:00', label: 'Завтра о 10:00' }
    : { value: `${DAY_SHORT[d]} 10:00`, label: `У ${DAY[d]} о 10:00` })
  if (extra && !opts.some(o => o.value === extra)) opts.push({ value: extra, label: `⏱ ${extra}` })
  return opts
}

/** The chat's latest messages, read by tg.py itself (Telethon, not marked read), photos with thumbnails. */
// uv may live where a mod's process PATH does not reach: $UV first, then PATH, then the usual places.
let uvPath = ''
async function findUv($: any): Promise<string> {
  if (uvPath) return uvPath
  const home = await homeDir($)
  const candidates = [
    await uvEnv($), 'uv',
    ...(home ? [`${home}/.local/bin/uv`, `${home}/.cargo/bin/uv`] : []),
    '/usr/local/bin/uv', '/usr/bin/uv', '/opt/homebrew/bin/uv',
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      const r = await $.process.run([c, '--version'], { cwd: '/tmp', timeoutMs: 10000 })
      if (r.exitCode === 0) return (uvPath = c)
    } catch { /* try next */ }
  }
  throw new Error('uv не знайдено')
}

// One fetch at a time: several drafts at once would open the same Telethon session in parallel.
let queue: Promise<void> = Promise.resolve()
function fetchHistory($: any, id: string): Promise<void> {
  const job = queue.then(() => fetchHistoryNow($, id))
  queue = job.catch(() => {})
  return job
}

async function fetchHistoryNow($: any, id: string): Promise<void> {
  const d = (await read($, drafts)).find(x => x.id === id)
  if (!d?.target) return
  const mark = (patch: Partial<Draft>) => update($, drafts, l => l.map(x => (x.id === id ? { ...x, ...patch } : x)))
  await mark({ historyState: 'loading', historyError: undefined })
  let lastErr = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise<void>(res => { $.clock.after(3000 * attempt, () => res()) })
    try {
      const uv = await findUv($)
      const { tg } = await scripts($)
      const r = await $.process.run(
        [uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', tg, '--acc', d.account, 'read', d.target,
          '--limit', '12', '--json', '--transcribe', '--images'],
        { cwd: '/tmp', timeoutMs: 180000 },
      )
      if (r.exitCode !== 0) {
        lastErr = (r.stderr || r.stdout || `код ${r.exitCode}`).trim().split('\n').slice(-1)[0]
        continue
      }
      let rows = JSON.parse(r.stdout) as ChatRow[]
      const photos = rows.map(x => x.photo).filter((x): x is string => typeof x === 'string')
      if (photos.length) {
        try {
          if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
          const ran = await $.process.run(['python3', '-I', `${root}/bin/meta.py`, ...photos], { cwd: '/tmp', timeoutMs: 120000 })
          const facts = JSON.parse(ran.stdout) as FileInfo[]
          const byPath = new Map(facts.map(f => [f.path, f]))
          rows = rows.map(x => {
            const f = typeof x.photo === 'string' ? byPath.get(x.photo) : undefined
            return f?.thumb ? { ...x, thumb: f.thumb, w: f.w, h: f.h } : x
          })
        } catch { /* photos stay as a label */ }
      }
      await mark({ history: rows, historyState: 'ok', historyError: undefined })
      return
    } catch (err) {
      lastErr = String((err as Error)?.message ?? err)
    }
  }
  await mark({ historyState: 'error', historyError: lastErr.slice(0, 160) })
}

// ---- Inbox: the work chats waiting for the user, when no draft is on (tgwork.py keeps a local copy, read-only) ----

// The session's folder: tgwork.py maps it to a scope (the scopes' "cwd" in the skill's config.json), so a
// session started in one project's folder sees only that scope's chats.
let sessionCwd = ''
let inboxTimer: any = null
// When a chat's button was pressed: «чекаю драфт…» gives way after 5 minutes.
const busySince = new Map<string, number>()

let syncing = false
let syncedAt = 0
/** tgwork.py sync: refreshes the local copy of the work chats (read-only), then reloads the inbox. */
async function syncWork($: any): Promise<void> {
  if (syncing || Date.now() - syncedAt < 10 * 60e3) return
  syncing = true; syncedAt = Date.now()
  try {
    const uv = await findUv($)
    const { work } = await scripts($)
    const r = await $.process.run([uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', work, 'sync'], { cwd: '/tmp', timeoutMs: 5 * 60e3 })
    if (r.exitCode === 0) await loadInbox($, true)
  } catch { /* the next load tries again after 10 minutes */ }
  syncing = false
}

/** The dashboard's data in one read of the local copy (tgwork.py dash), the scheduled queue, the account strip. */
async function loadInbox($: any, again = false): Promise<void> {
  await loadStore($)
  try {
    const { work } = await scripts($)
    const r = await $.process.run(['python3', '-I', work, 'dash', '--json', '--cwd', sessionCwd || '/'], { cwd: '/tmp', timeoutMs: 20000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `код ${r.exitCode}`).trim().split('\n').slice(-1)[0])
    const d = JSON.parse(r.stdout || '{}')
    await update($, inbox, (x): Inbox => ({ ...x, state: 'ok', error: undefined, at: Date.now(), synced: d.synced, scope: d.scope, scopeTitle: d.scopeTitle, items: d.waiting ?? [] }))
    await update($, dash, (x): Dash => ({ ...x, state: 'ok', error: undefined, follow: d.follow ?? [], mentions: d.mentions ?? [], chats: d.chats ?? [], unread: d.unread ?? {}, stats: d.stats }))
    void notifyVip($, d.waiting ?? [])
    // No timer keeps the copy fresh (or it is the first run): the pane syncs it itself, at most every 10 minutes.
    if (!again && Date.now() - Number(d.synced ?? 0) * 1000 > 12 * 60e3) void syncWork($)
  } catch (err) {
    const error = String((err as Error)?.message ?? err).slice(0, 140)
    await update($, inbox, (x): Inbox => ({ ...x, state: 'error', error, at: Date.now() }))
    await update($, dash, (x): Dash => ({ ...x, state: 'error', error }))
  }
  void loadScheduled($)
  if (!(await read($, accounts)).list.length) void loadAccountsQuick($)
}

/** Hide a chat until something new comes in it, or until `until` (ms). */
async function dismissChat($: any, ck: string, until = 0): Promise<void> {
  await update($, inbox, x => ({ ...x, items: x.items.filter(i => i.ck !== ck) }))
  try {
    const { work } = await scripts($)
    const argv = ['python3', '-I', work, 'dismiss', ck, ...(until ? ['--until', String(Math.floor(until / 1000))] : [])]
    await $.process.run(argv, { cwd: '/tmp', timeoutMs: 20000 })
  } catch { /* shows again on the next load */ }
}

/** The next working day, 10:00 in Kyiv (never a weekend). */
function nextWorkday10(now = Date.now()): number {
  let off = 2
  try {
    const z = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Kyiv', timeZoneName: 'shortOffset' }).formatToParts(now).find(p => p.type === 'timeZoneName')?.value ?? ''
    const m = /GMT([+-]\d+)/.exec(z)
    if (m) off = Number(m[1])
  } catch { /* EET */ }
  const k = new Date(now + off * 3600e3)
  for (let add = 1; add < 8; add++) {
    const d = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() + add, 10 - off))
    const wd = new Date(d.getTime() + off * 3600e3).getUTCDay()
    if (wd !== 0 && wd !== 6) return d.getTime()
  }
  return now + 86400e3
}

function ago(ms: number): string {
  const s = (Date.now() - ms) / 1000
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} хв`
  if (s < 86400) return `${Math.round(s / 3600)} год`
  return `${Math.round(s / 86400)} дн`
}

const msgLine = (m: { text: string; media: string }) => `${m.media ? `[${m.media}] ` : ''}${(m.text || '').replace(/\s+/g, ' ')}`.trim()

// ---- Accounts: which Telegram accounts the skill has, connecting one by a QR code drawn in the pane ----

const lastLine = (r: { stderr?: string; stdout?: string; exitCode?: number }) =>
  (r.stderr || r.stdout || `код ${r.exitCode}`).trim().split('\n').slice(-1)[0] ?? ''

/** tg.py with the packages its account commands need (qrcode draws the code). */
async function tgArgv($: any, args: string[]): Promise<string[]> {
  const uv = await findUv($)
  const { tg } = await scripts($)
  return [uv, 'run', '-q', '--with', 'telethon>=1.40', '--with', 'qrcode>=7', 'python', '-I', tg, ...args]
}

async function loadAccounts($: any): Promise<void> {
  await update($, accounts, x => ({ ...x, state: 'loading' as const, error: undefined }))
  try {
    const r = await $.process.run(await tgArgv($, ['accounts', '--json', '--check']), { cwd: '/tmp', timeoutMs: 120000 })
    if (r.exitCode !== 0) throw new Error(lastLine(r))
    const list = JSON.parse(r.stdout || '[]') as AccountRow[]
    const needApi = list.some(a => a.session) ? false : !(await checkApi($))
    await update($, accounts, x => ({ ...x, state: 'ok' as const, list, needApi, welcome: x.welcome && !list.some(a => a.session) }))
  } catch (err) {
    await update($, accounts, x => ({ ...x, state: 'error' as const, error: String((err as Error)?.message ?? err).slice(0, 160) }))
  }
}

/** account-add, logout, account-remove: one tg.py call, then the list again. */
async function accountCmd($: any, busy: string, args: string[]): Promise<boolean> {
  await update($, accounts, x => ({ ...x, busy, confirm: undefined, error: undefined }))
  let ok = false
  try {
    const r = await $.process.run(await tgArgv($, args), { cwd: '/tmp', timeoutMs: 120000 })
    ok = r.exitCode === 0
    if (!ok) await update($, accounts, x => ({ ...x, error: lastLine(r).slice(0, 160) }))
  } catch (err) {
    await update($, accounts, x => ({ ...x, error: String((err as Error)?.message ?? err).slice(0, 160) }))
  }
  await update($, accounts, x => ({ ...x, busy: undefined }))
  if (ok) await loadAccounts($)
  return ok
}

// Shown under the add form (a build whose inbox knows only some accounts says so here).
const ACC_NOTE = ''
// What is typed into the API keys step.
const apiKeys = { id: '', hash: '' }

/** Are api_id / api_hash saved (tg.py setup --status)? */
async function checkApi($: any): Promise<boolean> {
  try {
    const r = await $.process.run(await tgArgv($, ['setup', '--status']), { cwd: '/tmp', timeoutMs: 60000 })
    return r.exitCode === 0 && JSON.parse(r.stdout || '{}').api === true
  } catch { return true }
}

/** Saves the keys: they go to tg.py on stdin, never in the command line. */
async function saveApi($: any): Promise<void> {
  await update($, accounts, x => ({ ...x, busy: 'зберігаю ключі…', error: undefined }))
  try {
    const r = await $.process.run(await tgArgv($, ['setup']), { cwd: '/tmp', timeoutMs: 60000, stdin: `${apiKeys.id.trim()}\n${apiKeys.hash.trim()}\n` })
    if (r.exitCode !== 0) { await update($, accounts, x => ({ ...x, busy: undefined, error: lastLine(r).slice(0, 160) })); return }
    apiKeys.id = ''; apiKeys.hash = ''
    await update($, accounts, x => ({ ...x, busy: undefined, needApi: false, adding: true }))
  } catch (err) {
    await update($, accounts, x => ({ ...x, busy: undefined, error: String((err as Error)?.message ?? err).slice(0, 160) }))
  }
}

/** First run: when no account has a session yet, the pane opens on the wizard, once per install unless skipped. */
async function offerFirstAccount($: any): Promise<void> {
  try {
    if (await $.store.get('welcome-skipped')) return
    const r = await $.process.run(await tgArgv($, ['accounts', '--json']), { cwd: '/tmp', timeoutMs: 60000 })
    if (r.exitCode !== 0) return
    const list = JSON.parse(r.stdout || '[]') as AccountRow[]
    if (list.some(a => a.session)) return
    const needApi = !(await checkApi($))
    await update($, accounts, x => ({ ...x, open: true, welcome: true, needApi, state: 'ok' as const, list }))
    await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    $.ui.toast('Telegram ще не підключено: відкрив майстер у панелі Telegram Desk')
  } catch { /* the pane still has ⚙ акаунти */ }
}

// The login child held open: its QR events come on stdout, a 2FA password goes to its stdin.
let loginChild: any = null

async function stopLogin($: any): Promise<void> {
  const t = loginChild
  loginChild = null
  if (t) { try { await $.process.close({ token: t }) } catch { /* already gone */ } }
}

async function startLogin($: any, acc: string): Promise<void> {
  await stopLogin($)
  const set = (p: Partial<QrLogin>) => update($, accounts, x => ({ ...x, login: { ...(x.login?.acc === acc ? x.login : { acc, phase: 'starting' as const }), ...p } }))
  await update($, accounts, x => ({ ...x, login: { acc, phase: 'starting' as const }, confirm: undefined, error: undefined }))
  let token: any
  try {
    token = (await $.process.open({ argv: await tgArgv($, ['--acc', acc, 'login', '--qr', '--json']), cwd: '/tmp' })).token
  } catch (err) {
    await set({ phase: 'error', text: String((err as Error)?.message ?? err).slice(0, 160) })
    return
  }
  loginChild = token
  void (async () => {
    let buf = ''
    let errTail = ''
    let done = false
    try {
      for (;;) {
        const piece: any = await $.process.read({ token })
        if (piece.exit) break
        if (typeof piece.text !== 'string') continue
        if (piece.stream === 'stderr') { errTail = (errTail + piece.text).slice(-600); continue }
        buf += piece.text
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line.startsWith('{')) continue
          let ev: any
          try { ev = JSON.parse(line) } catch { continue }
          if (ev.ev === 'qr') await set({ phase: 'qr', rows: ev.rows, expires: Math.round(Number(ev.expires) * 1000), text: undefined })
          else if (ev.ev === 'password') await set({ phase: 'password', rows: undefined, text: ev.text })
          else if (ev.ev === 'ok') { done = true; await set({ phase: 'ok', rows: undefined, text: [ev.name, ev.username ? `@${ev.username}` : ''].filter(Boolean).join(' ') }) }
          else if (ev.ev === 'error') { done = true; await set({ phase: 'error', rows: undefined, text: ev.text }) }
        }
      }
    } catch { /* the child was closed */ }
    if (loginChild !== token) return                    // cancelled, or another login took over
    loginChild = null
    if (!done) await set({ phase: 'error', rows: undefined, text: (errTail.trim().split('\n').slice(-1)[0] || 'вхід перервався').slice(0, 160) })
    else { $.ui.toast(`Telegram: ${acc} підключено`); void loadAccounts($); void loadInbox($) }
  })()
}

const workPath = () => (scriptsDir ? `${scriptsDir}/tgwork.py` : 'tgwork.py')

// ---- Dashboard: the whole work Telegram at a glance, beside the chat (tgwork.py dash + tg.py scheduled) ----

const dash = atom({ plugin: 'tg-desk', key: 'dash' } as const,
  { tab: 'home', state: 'loading', follow: [], mentions: [], chats: [], scheduled: [], unread: {} } as Dash, { shape: 'dash-1' })

// Kept across sessions: ★ chats, the last message of a ★ chat already announced, reply templates.
let vipSeen: Record<string, number> = {}
let storeLoaded = false
async function loadStore($: any): Promise<void> {
  if (storeLoaded) return
  storeLoaded = true
  try {
    const vip = (await $.store.get('vip')) as string[] | undefined
    const templates = (await $.store.get('templates')) as Template[] | undefined
    vipSeen = ((await $.store.get('vip-seen')) as Record<string, number> | undefined) ?? {}
    await update($, dash, x => ({ ...x, vip: vip ?? [], templates: templates ?? [] }))
  } catch { storeLoaded = false }
}

/** tg.py with Telethon, one call, the last line of its error when it fails. */
async function tgRun($: any, acc: string, args: string[], timeoutMs = 120000): Promise<string> {
  const uv = await findUv($)
  const { tg } = await scripts($)
  const r = await $.process.run([uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', tg, '--acc', acc, ...args], { cwd: '/tmp', timeoutMs })
  if (r.exitCode !== 0) throw new Error(lastLine(r))
  return String(r.stdout ?? '')
}

async function loadScheduled($: any): Promise<void> {
  try {
    const rows = JSON.parse(await tgRun($, 'personal', ['scheduled', '--json'], 60000) || '[]') as Scheduled[]
    await update($, dash, x => ({ ...x, scheduled: rows }))
  } catch { /* the queue keeps what it had */ }
}

/** The account strip needs only the list (no network): the full check runs when the accounts screen opens. */
async function loadAccountsQuick($: any): Promise<void> {
  try {
    const r = await $.process.run(await tgArgv($, ['accounts', '--json']), { cwd: '/tmp', timeoutMs: 60000 })
    if (r.exitCode !== 0) return
    const list = JSON.parse(r.stdout || '[]') as AccountRow[]
    await update($, accounts, x => (x.list.length ? x : { ...x, list }))
  } catch { /* the strip waits for the accounts screen */ }
}

/** A ★ chat that has something new for the user: a system notification (a toast where none can be shown). */
async function notifyVip($: any, items: InboxItem[]): Promise<void> {
  const vip = new Set((await read($, dash)).vip ?? [])
  let changed = false
  for (const i of items) {
    if (!vip.has(i.ck) || (vipSeen[i.ck] ?? 0) >= i.last.id) continue
    vipSeen[i.ck] = i.last.id
    changed = true
    const text = `${i.kind === 'group' ? `${i.last.who}: ` : ''}${short(msgLine(i.last), 160)}`
    try {
      const sent = await $.ui.notify(text, { title: `★ ${i.name}`, key: `vip-${i.ck}` })
      if (!sent?.isSent) $.ui.toast(`★ ${i.name}: ${short(msgLine(i.last), 80)}`)
    } catch { $.ui.toast(`★ ${i.name}: ${short(msgLine(i.last), 80)}`) }
  }
  if (changed) { try { await $.store.set('vip-seen', vipSeen) } catch { /* announced again next session */ } }
}

async function toggleVip($: any, ck: string, lastId = 0): Promise<void> {
  const cur = (await read($, dash)).vip ?? []
  const add = !cur.includes(ck)
  const next = add ? [...cur, ck] : cur.filter(x => x !== ck)
  if (add && lastId) vipSeen[ck] = lastId                 // what is already there is not news
  await update($, dash, x => ({ ...x, vip: next }))
  try { await $.store.set('vip', next); await $.store.set('vip-seen', vipSeen) } catch { /* this session only */ }
  $.ui.toast(add ? 'Важливий чат: сповіщу, щойно напишуть' : 'Більше не важливий')
}

async function saveTemplates($: any, list: Template[]): Promise<void> {
  await update($, dash, x => ({ ...x, templates: list }))
  try { await $.store.set('templates', list) } catch { /* this session only */ }
}

/** A draft made in the pane from a template: no Claude in between, the send prompt carries everything. */
async function draftFromTemplate($: any, t: Template, c: DashChat, reply?: DashMsg): Promise<void> {
  const first = c.kind === 'dm' ? (c.name.split(/\s+/)[0] ?? '') : ''
  const text = t.text.replace(/\{ім['ʼ’]я\}/gi, first).trim()
  const answer = reply && !reply.out ? reply : undefined
  const d: Draft = {
    id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    chat: c.name,
    target: String(c.id),
    account: c.acc,
    messages: [{ text, replyTo: answer ? { author: answer.who, text: msgLine(answer) || 'Повідомлення' } : undefined }],
    status: 'pending',
    createdAt: Date.now(),
    local: true,
    replyToId: answer?.id,
  }
  await update($, drafts, list => [...list.filter(x => !(x.chat === d.chat && x.status !== 'sent')), d].slice(-12))
  await update($, dash, x => ({ ...x, pick: undefined }))
  $.clock.after(10, () => { void fetchHistory($, d.id) })
}

/** The Telegram app opens the chat: tg:// links handed to bin/open.sh (xdg-open, macOS open, Windows from WSL). */
function tgUrl(c: DashChat, msgId?: number): string {
  if (c.username) return `tg://resolve?domain=${c.username}${msgId && c.kind !== 'dm' ? `&post=${msgId}` : ''}`
  const id = String(c.id)
  if (id.startsWith('-100')) return `tg://privatepost?channel=${id.slice(4)}${msgId ? `&post=${msgId}` : ''}`
  return c.kind === 'dm' ? `tg://user?id=${id}` : ''
}
async function openInTelegram($: any, c: DashChat, msgId?: number): Promise<void> {
  const url = tgUrl(c, msgId)
  if (!url) { $.ui.toast('Цей чат Telegram відкриває лише зі списку чатів'); return }
  try {
    try { if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { /* no root */ }
    const r = await $.process.run([`${root}/bin/open.sh`, url], { cwd: '/tmp', timeoutMs: 15000 })
    $.ui.toast(r.exitCode === 0 ? `Відкриваю ${c.name} у Telegram` : `Telegram не відкрився: ${lastLine(r)}`)
  } catch (err) { $.ui.toast(`Telegram не відкрився: ${String((err as Error)?.message ?? err).slice(0, 80)}`) }
}

/** Fetch new messages now (otherwise at most every 10 min), then redraw. */
async function syncNow($: any): Promise<void> {
  if (syncing) return
  syncing = true; syncedAt = Date.now()
  await update($, dash, x => ({ ...x, busy: { ...(x.busy ?? {}), sync: 'синхронізую…' } }))
  try {
    const uv = await findUv($)
    const { work } = await scripts($)
    const r = await $.process.run([uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', work, 'sync'], { cwd: '/tmp', timeoutMs: 5 * 60e3 })
    if (r.exitCode !== 0) $.ui.toast(`Синк не пройшов: ${lastLine(r)}`)
  } catch (err) { $.ui.toast(`Синк не пройшов: ${String((err as Error)?.message ?? err).slice(0, 80)}`) }
  syncing = false
  await update($, dash, x => ({ ...x, busy: { ...(x.busy ?? {}), sync: '' } }))
  await loadInbox($, true)
}

const dur = (s: number) => (s < 90 ? `${Math.max(1, Math.round(s / 60))} хв` : s < 5400 ? `${Math.round(s / 60)} хв` : s < 86400 * 2 ? `${Math.round(s / 3600)} год` : `${Math.round(s / 86400)} дн`)
const plural = (n: number, one: string, few: string, many: string) => {
  const t = n % 100, u = n % 10
  return t >= 11 && t <= 14 ? many : u === 1 ? one : u >= 2 && u <= 4 ? few : many
}

/** «сьогодні 19:00», «завтра 10:00», «пн 07.12 10:00» (Kyiv). */
function whenLabel(sec: number): string {
  const ms = sec * 1000
  try {
    const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t)
    const wd = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', weekday: 'short' }).format(ms)
    const dm = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit' }).format(ms)
    const at = hhmm(ms)
    if (day(ms) === day(Date.now())) return `сьогодні ${at}`
    if (day(ms) === day(Date.now() + 86400e3)) return `завтра ${at}`
    return `${DAY_SHORT[['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd)] ?? ''} ${dm} ${at}`.trim()
  } catch { return hhmm(ms) }
}

// What is typed in the dashboard's fields.
const typed = { q: '', title: '', text: '' }

const isActive = (d: Draft) => d.status === 'pending' || d.status === 'sending' || d.status === 'regenerating'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try { root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { root = '' }
    sessionCwd = String((e as any).cwd ?? '')
    await fitColours($)
    try {
      if (!inboxTimer) inboxTimer = $.clock.every(3 * 60e3, () => { void loadInbox($) })
      $.clock.after(2000, () => { void loadInbox($) })
      $.clock.after(2500, () => { void offerFirstAccount($) })
    } catch { inboxTimer = null }
    await $.tool.register({
      name: TOOL,
      isDeferred: false,
      description: [
        'Shows a Telegram draft to the user in the "Telegram Desk" pane, drawn as Telegram will show it, with buttons',
        'Надіслати / Перегенерувати / Скасувати. Call it every time you present a TG draft (tg-chat skill),',
        'in addition to the draft in your chat reply. It sends nothing. A press comes back to you as the user\'s prompt:',
        '"Надсилай…" = approval of exactly that text (then re-read the chat and send with tg.py as usual);',
        'when it carries "надсилай рівно так" texts, the user edited them in the pane: send those texts verbatim;',
        'when it says "Відправити відкладено: <time>", send with tg.py --schedule at that Kyiv time.',
        'Pass `target` (the tg.py chat argument): the pane then reads the chat itself and shows it like Telegram.',
        '"Перегенеруй…" = write a new draft (and call this tool again), a cancel arrives as context on the user\'s next prompt.',
        'A new draft for the same chat replaces the previous one. One message per reply pair (tg.py --pair).',
      ].join(' '),
      inputSchema: {
        type: 'object',
        required: ['chat', 'account', 'messages'],
        properties: {
          chat: { type: 'string', description: 'Chat name as the user sees it (contact or group title).' },
          target: { type: 'string', description: 'The chat argument you will pass to tg.py send (contacts-book key, @username or id).' },
          account: { type: 'string', description: 'Which TG account sends: "personal" or "work" (or another account name from the tg-chat config).' },
          messages: {
            type: 'array',
            description: 'The messages that will be sent, in order.',
            items: {
              type: 'object',
              required: ['text'],
              properties: {
                text: { type: 'string', description: 'Exact text to send (Telethon markdown allowed); the caption when the message carries files.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of the files this message sends (tg.py --file), shown as Telegram shows them.' },
                replyTo: {
                  type: 'object',
                  description: 'The message this one replies to, as Telegram quotes it.',
                  properties: { author: { type: 'string' }, text: { type: 'string', description: 'Quoted text or "Голосове 0:40", "Фото".' } },
                },
              },
            },
          },
          incoming: {
            type: 'array',
            description: 'Up to 4 latest messages of the other side for context, oldest first.',
            items: { type: 'object', properties: { from: { type: 'string' }, text: { type: 'string' }, time: { type: 'string', description: 'HH:MM' } } },
          },
          translation: { type: 'string', description: 'Ukrainian translation, when the draft is in another language.' },
          schedule: { type: 'string', description: 'Scheduled send time, if tg.py --schedule will be used.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of files sent with the first message (same as messages[0].files).' },
        },
      },
    })
    await $.command.register({ name: 'tg-desk', description: 'Показати панель Telegram Desk' })
    await $.command.register({ name: 'tg-accounts', description: 'Акаунти Telegram: підключити за QR, вийти, додати' })
    return next(e)
  })

  on('command.run', { command: 'tg-desk' }, async $ => {
    void loadInbox($)
    await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    return { text: 'Панель Telegram Desk відкрита.' }
  })

  on('command.run', { command: 'tg-accounts' }, async $ => {
    await update($, accounts, x => ({ ...x, open: true }))
    void loadAccounts($)
    await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    return { text: 'Акаунти Telegram відкриті в панелі Telegram Desk.' }
  })

  on('tool.run', { tool: `mcp__tg-desk__${TOOL}` as any }, async ($: any, e: any) => {
    const draft = toDraft(e as unknown as Record<string, unknown>)
    if (typeof draft === 'string') return { deny: `tg-desk: ${draft}` }
    const all = draft.messages.flatMap(m => (m.files ?? []).map(f => f.path))
    if (all.length) {
      try {
        if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
        const ran = await $.process.run(['python3', '-I', `${root}/bin/meta.py`, ...all], { timeoutMs: 120000 })
        const facts = JSON.parse(ran.stdout) as FileInfo[]
        const byPath = new Map<string, FileInfo>()
        all.forEach((p, i) => { const f = facts[i]; if (f) byPath.set(p, f) })
        draft.messages = draft.messages.map(m => (m.files ? { ...m, files: m.files.map(f => byPath.get(f.path) ?? f) } : m))
      } catch { /* the names alone are drawn */ }
    }
    const missing = draft.messages.flatMap(m => m.files ?? []).filter(f => f.missing).map(f => f.path)
    await update($, drafts, list =>
      [...list.filter(d => !(d.chat === draft.chat && d.status !== 'sent')), draft].slice(-12),
    )
    const tgt = (draft.target ?? '').replace(/^@/, '').toLowerCase()
    await update($, inbox, x => {
      const hit = x.items.find(i => String(i.id) === tgt || (i.username ?? '').toLowerCase() === tgt || i.name === draft.chat)
      if (!hit || !x.busy?.[hit.ck]) return x
      busySince.delete(hit.ck)
      return { ...x, busy: { ...x.busy, [hit.ck]: '' } }
    })
    if (draft.target) $.clock.after(10, () => { void fetchHistory($, draft.id) })
    const opened = await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    return {
      result: opened.isPlaced
        ? `Draft for ${draft.chat} is shown in the TG draft pane. Wait for the user: a button press arrives as the user's prompt.${missing.length ? ` Missing files: ${missing.join(', ')}` : ''}`
        : `Draft stored; the pane is not placed (${'reason' in opened ? opened.reason : 'narrow terminal'}). The user can open it with /tg-desk.`,
    }
  })

  // A real send through tg.py marks the matching draft as sent.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    const cmd = e.command
    if (!/tg\.py\b/.test(cmd) || !/\bsend\b/.test(cmd)) return ran
    sendIds.add(e.tool_use_id)
    if (ran.deny !== undefined || ran.isError === true) {
      await update($, drafts, list => list.map(d => (d.status === 'sending' ? { ...d, status: 'pending' as const } : d)))
      return ran
    }
    await update($, drafts, list => {
      const live = list.filter(d => d.status === 'pending' || d.status === 'sending')
      const hit =
        live.find(d => d.target && cmd.includes(d.target)) ??
        live.find(d => d.status === 'sending') ??
        (live.length === 1 ? live[0] : undefined)
      return hit ? list.map(d => (d.id === hit.id ? { ...d, status: 'sent' as const, doneAt: Date.now() } : d)) : list
    })
    void loadScheduled($)
    const call = parseSend(cmd)
    const t = (call?.chat ?? '').replace(/^@/, '').toLowerCase()
    const answered = t ? (await read($, inbox)).items.find(i => String(i.id) === t || (i.username ?? '').toLowerCase() === t) : undefined
    if (answered) await dismissChat($, answered.ck)
    return ran
  }).catch(($, e, next) => next(e))

  // A draft cancelled in the pane reaches the model with the user's next prompt.
  on('prompt.submit', async ($, e, next) => {
    const pending = await read($, notes)
    if (pending.length === 0) return next(e)
    await update($, notes, () => [])
    return next({ ...e, context: [...(e.context ?? []), ...pending] })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Image, Select } = $.ui.resolve(e) as any
    const cols = Math.max(24, (e.props as any)?.bodyColumns ?? e.viewport?.columns ?? 56)
    const list = await read($, drafts)
    const active = list.filter(isActive)
    const shown = active.length ? active : list.slice(-1)

    // The accounts screen takes the whole pane while it is open and no draft waits for a decision.
    const av = await read($, accounts)
    if (av.open && active.length === 0) {
      const patchA = (p: Partial<Accounts>) => update($, accounts, x => ({ ...x, ...p }))
      const close = async () => { await stopLogin($); await patchA({ open: false, login: undefined, confirm: undefined, adding: false, error: undefined }) }
      const lg = av.login
      const none = av.state === 'ok' && !av.list.some(a => a.session)
      const hms = (ms: number) => { try { return new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/Kyiv' }).format(ms) } catch { return hhmm(ms) } }
      const stateOf = (a: AccountRow): { text: string; color: string; on: boolean } =>
        !a.session ? { text: 'не підключено', color: C.sub, on: false }
          : a.error ? { text: `не перевірився: ${short(a.error, 60)}`, color: C.warn, on: true }
            : a.authorized === false ? { text: 'сесія не активна, підключи знову', color: C.warn, on: false }
              : { text: [a.who, a.username ? `@${a.username}` : '', a.phone].filter(Boolean).join(' · ') || 'підключено', color: C.sent, on: true }
      const head = (title: string) => (
        <Box flexDirection="row" justifyContent="space-between" backgroundColor={C.headBg} paddingX={1}>
          <Text bold color={C.text}>{title}</Text>
          <Box flexDirection="row" gap={1}>
            {title === 'Акаунти Telegram' ? <Button key="acc-refresh" plain dimColor label="↻" onPress={() => loadAccounts($)} /> : null}
            <Button key="acc-back" plain dimColor label="✕ закрити" onPress={close} />
          </Box>
        </Box>
      )
      const cardW = Math.min(cols - 2, 52)

      // ---- The wizard: API keys (first run only) → name → QR → done. One card, one step at a time. ----
      const wizard = av.needApi && (av.adding || av.welcome) ? 'api' : lg ? 'qr' : av.adding ? 'name' : none && av.welcome ? 'hello' : ''
      if (wizard) {
        const names = av.needApi || none ? ['Ключі', 'Назва', 'QR-код'] : ['Назва', 'QR-код']
        const at = wizard === 'api' ? 'Ключі' : wizard === 'qr' ? 'QR-код' : wizard === 'hello' ? '' : 'Назва'
        const done = (n: string) => names.indexOf(n) < names.indexOf(at) || lg?.phase === 'ok'
        const steps = (
          <Box flexDirection="row" columnGap={1} paddingX={1} paddingTop={1}>
            {names.map((n, k) => (
              <Box key={`st-${n}`} flexDirection="row" columnGap={1}>
                {k ? <Text color={C.sub}>──</Text> : null}
                <Text bold={n === at} color={done(n) ? C.sent : n === at ? C.accent : C.sub}>{done(n) ? '✓' : n === at ? '●' : '○'} {n}</Text>
              </Box>
            ))}
          </Box>
        )
        const card = (title: string, body: any) => (
          <Box flexDirection="column" marginX={1} marginTop={1} width={cardW} borderStyle="round" borderColor={C.accent} paddingX={1}>
            <Text bold color={C.text}>{title}</Text>
            {body}
          </Box>
        )
        const cancelAdd = async () => { await stopLogin($); await patchA({ adding: false, login: undefined, error: undefined }) }
        const taken = new Set(av.list.map(a => a.name))
        const free = av.list.filter(a => !a.session && a.authorized !== false)
        const ideas = ['personal', 'work', 'shop', 'team'].filter(n => !taken.has(n)).slice(0, 3)
        const addNamed = async (raw: string) => {
          const name = raw.trim().toLowerCase()
          if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name)) { await patchA({ error: 'Назва: латинські малі літери, цифри, - і _, до 24 знаків' }); return }
          if (taken.has(name)) { await patchA({ adding: false, error: undefined }); void startLogin($, name); return }
          if (await accountCmd($, `додаю ${name}…`, ['account-add', name])) { await patchA({ adding: false }); void startLogin($, name) }
        }
        return (
          <Box flexDirection="column">
            {head(none ? 'Підключення Telegram' : 'Новий акаунт')}
            {wizard !== 'hello' ? steps : null}
            {av.error ? <Box paddingX={1} paddingTop={1}><Text color={C.warn}>{av.error}</Text></Box> : null}
            {av.busy ? <Box paddingX={1} paddingTop={1}><Text color={C.warn}>{av.busy}</Text></Box> : null}

            {wizard === 'hello' ? card('Telegram ще не підключено', (
              <Box flexDirection="column">
                <Text color={C.sub}>Підключи перший акаунт, і тут з'являться чати, що чекають на відповідь, і драфти від Claude.</Text>
                <Box flexDirection="column" paddingY={1}>
                  <Text color={C.text}>• Claude читає чат і пише відповідь</Text>
                  <Text color={C.text}>• ти бачиш її так, як покаже Telegram</Text>
                  <Text color={C.text}>• без твоєї кнопки нічого не йде</Text>
                </Box>
                <Box flexDirection="row" columnGap={1}>
                  <Button key="hello-go" label="Підключити акаунт" variant="primary" autoFocus onPress={() => patchA({ adding: true, error: undefined })} />
                  <Button key="hello-later" plain label="Пізніше" onPress={async () => { try { await $.store.set('welcome-skipped', '1') } catch { /* asks again next time */ } await close(); await patchA({ welcome: false }) }} />
                </Box>
              </Box>
            )) : null}

            {wizard === 'api' ? card('Ключі застосунку Telegram', (
              <Box flexDirection="column">
                <Text color={C.sub}>Раз на всі акаунти. Візьми їх на my.telegram.org → API development tools.</Text>
                <Box flexDirection="column" paddingTop={1}>
                  <Input key="api-id" label="api_id" placeholder="число, напр. 1234567" autoFocus onInput={(v: string) => { apiKeys.id = v }} onSubmit={(v: string) => { apiKeys.id = v }} />
                  <Input key="api-hash" label="api_hash" placeholder="32 знаки" onInput={(v: string) => { apiKeys.hash = v }} onSubmit={(v: string) => { apiKeys.hash = v; void saveApi($) }} />
                </Box>
                <Box flexDirection="row" columnGap={1}>
                  <Button key="api-save" label="Далі" variant="primary" onPress={() => saveApi($)} />
                  <Button key="api-no" plain label="Скасувати" onPress={() => patchA({ adding: false, welcome: false, error: undefined })} />
                </Box>
                <Text color={C.sub}>Ключі лягають у файл налаштувань на цьому комп'ютері й нікуди не надсилаються.</Text>
              </Box>
            )) : null}

            {wizard === 'name' ? card(none ? 'Який акаунт підключаємо?' : 'Як назвати акаунт?', (
              <Box flexDirection="column">
                <Text color={C.sub}>Коротка назва латиницею: нею Claude розрізняє акаунти.</Text>
                {free.length ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.text}>Вже у списку, ще не підключені:</Text>
                    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                      {free.map((a, k) => <Button key={`free-${a.name}`} label={a.label && a.label !== a.name ? `${a.name} · ${a.label}` : a.name} variant={k === 0 ? 'primary' : undefined} onPress={() => addNamed(a.name)} />)}
                    </Box>
                  </Box>
                ) : null}
                {ideas.length ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.text}>{free.length ? 'Або новий:' : 'Швидкий вибір:'}</Text>
                    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                      {ideas.map((n, k) => <Button key={`idea-${n}`} label={n} variant={!free.length && k === 0 ? 'primary' : undefined} onPress={() => addNamed(n)} />)}
                    </Box>
                  </Box>
                ) : null}
                <Box flexDirection="column" paddingTop={1}>
                  <Input key="acc-new" label="своя" placeholder="назва, напр. shop-2 (Enter)" submitLabel="далі" onSubmit={(v: string) => addNamed(v)} />
                </Box>
                {ACC_NOTE ? <Text color={C.sub}>{ACC_NOTE}</Text> : null}
                <Button key="acc-new-no" plain label="Скасувати" onPress={cancelAdd} />
              </Box>
            )) : null}

            {wizard === 'qr' && lg ? card(`Вхід · ${lg.acc}`, (
              <Box flexDirection="column">
                {lg.phase === 'starting' ? <Text color={C.sub}>↻ прошу код у Telegram…</Text> : null}
                {lg.phase === 'qr' && lg.rows ? (
                  <Box flexDirection="column">
                    <Box flexDirection="column" paddingTop={1}>
                      <Text color={C.text}><Text bold color={C.accent}>1</Text>  Відкрий Telegram на телефоні</Text>
                      <Text color={C.text}><Text bold color={C.accent}>2</Text>  Налаштування → Пристрої → Підключити пристрій</Text>
                      <Text color={C.text}><Text bold color={C.accent}>3</Text>  Наведи камеру на код</Text>
                    </Box>
                    <Box flexDirection="column" alignSelf="center" marginY={1}>
                      {lg.rows.map((row, k) => <Text key={`qr-${k}`} color="#000000" backgroundColor="#ffffff">{row}</Text>)}
                    </Box>
                    <Box justifyContent="center"><Text color={C.sub}>{lg.expires ? `код діє до ${hms(lg.expires)} і оновиться сам` : ''}</Text></Box>
                  </Box>
                ) : null}
                {lg.phase === 'password' ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.sent}>✓ Код прийнято</Text>
                    <Text color={C.text}>Увімкнено двоетапну перевірку: введи хмарний пароль.</Text>
                    <Input
                      key={`pw-${lg.acc}`}
                      label="пароль"
                      placeholder="хмарний пароль (Enter)"
                      submitLabel="увійти"
                      autoFocus
                      onSubmit={async (v: string) => {
                        if (!loginChild || !v) return
                        await update($, accounts, x => ({ ...x, login: x.login ? { ...x.login, phase: 'checking' as const } : x.login }))
                        try { await $.process.send({ token: loginChild, text: `${v}\n` }) } catch { /* the reader reports the exit */ }
                      }}
                    />
                    <Text color={C.sub}>Пароль видно, поки набираєш. Він іде лише в Telegram і ніде не зберігається.</Text>
                  </Box>
                ) : null}
                {lg.phase === 'checking' ? <Text color={C.sub}>↻ перевіряю пароль…</Text> : null}
                {lg.phase === 'ok' ? (
                  <Box flexDirection="column" paddingY={1}>
                    <Text bold color={C.sent}>✓ Підключено{lg.text ? `: ${lg.text}` : ''}</Text>
                    <Text color={C.sub}>Тепер Claude може читати чати цього акаунта й готувати драфти.</Text>
                  </Box>
                ) : null}
                {lg.phase === 'error' ? <Box paddingY={1}><Text color={C.warn}>Не вдалося: {lg.text ?? ''}</Text></Box> : null}
                <Box flexDirection="row" columnGap={1}>
                  {lg.phase === 'ok' ? <Button key="lg-done" label="Готово" variant="primary" autoFocus onPress={() => patchA({ login: undefined, welcome: false })} /> : null}
                  {lg.phase === 'error' ? <Button key="lg-retry" label="Спробувати ще" variant="primary" onPress={() => startLogin($, lg.acc)} /> : null}
                  {lg.phase !== 'ok' ? <Button key="lg-stop" plain label={lg.phase === 'error' ? 'Закрити' : 'Скасувати вхід'} onPress={cancelAdd} /> : null}
                </Box>
              </Box>
            )) : null}
          </Box>
        )
      }

      // ---- The list ----
      return (
        <Box flexDirection="column">
          {head('Акаунти Telegram')}
          {av.state === 'loading' && !av.list.length ? <Box paddingX={1}><Text color={C.sub}>↻ перевіряю сесії…</Text></Box> : null}
          {av.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>акаунти не прочитались: {av.error ?? ''}</Text></Box> : null}
          {av.state !== 'error' && av.error ? <Box paddingX={1}><Text color={C.warn}>{av.error}</Text></Box> : null}
          {av.busy ? <Box paddingX={1}><Text color={C.warn}>{av.busy}</Text></Box> : null}
          {av.list.map(a => {
            const st = stateOf(a)
            return (
              <Box key={`acc-${a.name}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={st.on ? C.accent : C.sub} wrap="truncate">{st.on ? '● ' : '○ '}{a.name}{a.label && a.label !== a.name ? ` · ${a.label}` : ''}</Text></Box>
                  <Box flexShrink={0}><Text color={C.sub}>{a.scope ? `сфера ${a.scope}` : 'змішаний'}</Text></Box>
                </Box>
                <Text color={st.color} wrap="truncate">  {st.text}</Text>
                {av.confirm === `logout:${a.name}` || av.confirm === `remove:${a.name}` ? (
                  <Box flexDirection="column" marginTop={1} width={cardW} borderStyle="round" borderColor={C.warn} paddingX={1}>
                    <Text color={C.warn}>{av.confirm.startsWith('logout')
                      ? `Вийти з ${a.name}? Сесію буде закрито в Telegram і видалено з цього комп'ютера.`
                      : `Прибрати ${a.name} зі списку${a.session ? ' і вийти з нього' : ''}?`}</Text>
                    <Box flexDirection="row" columnGap={1}>
                      <Button key={`yes-${a.name}`} label={av.confirm.startsWith('logout') ? 'Так, вийти' : 'Так, прибрати'} variant="primary"
                        onPress={() => accountCmd($, av.confirm?.startsWith('logout') ? `виходжу з ${a.name}…` : `прибираю ${a.name}…`, [av.confirm?.startsWith('logout') ? 'logout' : 'account-remove', a.name])} />
                      <Button key={`no-${a.name}`} label="Ні" onPress={() => patchA({ confirm: undefined })} />
                    </Box>
                  </Box>
                ) : (
                  <Box flexDirection="row" flexWrap="wrap" columnGap={1} paddingLeft={2}>
                    {!st.on ? <Button key={`qr-${a.name}`} label="Підключити за QR" variant="primary" onPress={() => (av.needApi ? patchA({ adding: true, error: undefined }) : startLogin($, a.name))} /> : null}
                    {a.session ? <Button key={`out-${a.name}`} plain label="Вийти" onPress={() => patchA({ confirm: `logout:${a.name}` })} /> : null}
                    {a.extra ? <Button key={`rm-${a.name}`} plain label="Прибрати" onPress={() => patchA({ confirm: `remove:${a.name}` })} /> : null}
                  </Box>
                )}
              </Box>
            )
          })}
          <Box flexDirection="column" paddingX={1} paddingTop={1}>
            <Box flexDirection="row"><Button key="acc-add" label="+ Додати акаунт" onPress={() => patchA({ adding: true, error: undefined })} /></Box>
            <Text color={C.sub}>Кожна сесія дає повний доступ до акаунта: тримай теку налаштувань приватною.</Text>
          </Box>
        </Box>
      )
    }

    if (active.length === 0) {
      const ib = await read($, inbox)
      const ds = await read($, dash)
      const busy = ib.busy ?? {}
      const dbusy = ds.busy ?? {}
      const patch = (p: Partial<Dash>) => update($, dash, x => ({ ...x, ...p }))
      const setDBusy = (k: string, v?: string) => update($, dash, x => ({ ...x, busy: { ...(x.busy ?? {}), [k]: v ?? '' } }))
      const setBusy = (ck: string, v?: string) => {
        if (v) busySince.set(ck, Date.now()); else busySince.delete(ck)
        return update($, inbox, x => ({ ...x, busy: { ...(x.busy ?? {}), [ck]: v ?? '' } }))
      }
      const stale = (ck: string) => Date.now() - (busySince.get(ck) ?? 0) > 5 * 60e3
      const vip = new Set(ds.vip ?? [])
      const templates = ds.templates ?? []
      const accLabel = (acc: string) => (acc === 'personal' ? '' : ` · ${accountLabel(acc)}`)
      const chatRef = (c: DashChat) => `акаунт ${c.acc}, chat ${c.id}${c.username ? `, @${c.username}` : ''}`
      const ask = async (key: string, text: string) => {
        await setDBusy(key, 'передав Claude…')
        $.clock.after(4 * 60e3, () => { void setDBusy(key) })
        await $.prompt.submit({ asUser: true, text })
      }
      /** A quick action through tg.py: nothing goes to anyone, the account's own state changes. */
      const act = async (key: string, acc: string, what: string, args: string[], done: string, after?: () => Promise<unknown>) => {
        await setDBusy(key, `${what}…`)
        try {
          await tgRun($, acc, args)
          await setDBusy(key)
          $.ui.toast(done)
          if (after) await after()
        } catch (err) {
          await setDBusy(key, `не вдалося: ${String((err as Error)?.message ?? err).slice(0, 90)}`)
          $.clock.after(9000, () => { void setDBusy(key) })
        }
      }
      const hide = async (ck: string, kind: string, until = 0) => {
        try { await $.process.run(['python3', '-I', workPath(), 'dismiss', ck, '--kind', kind, ...(until ? ['--until', String(Math.floor(until / 1000))] : [])], { cwd: '/tmp', timeoutMs: 20000 }) } catch { /* back on the next load */ }
        await loadInbox($)
      }
      const digest = (c: DashChat) => ask(`dg-${c.ck}`,
        `Зроби короткий дайджест чату «${c.name}» (${chatRef(c)}) з локальної копії: python3 ${workPath()} chat ${c.ck} --limit 150. `
        + 'Про що говорили останні дні, що вирішили, що стосується мене, які питання до мене без відповіді. Нічого не надсилай. (дайджест із панелі Telegram Desk)')

      // ---- pieces ----
      const line = (w = cols - 2) => <Text color={C.line}>{'─'.repeat(Math.max(8, w))}</Text>
      const heading = (key: string, title: string, n: number, tab: DashTab) => (
        <Box key={key} flexDirection="row" justifyContent="space-between" paddingX={1} paddingTop={1}>
          <Text bold color={C.sub}>{title}</Text>
          {n > 3 ? <Button key={`${key}-all`} plain dimColor label={`усі ${n} →`} onPress={() => patch({ tab, confirm: undefined, pick: undefined })} /> : null}
        </Box>
      )
      const titleRow = (name: string, right: string, star = false, sub = '') => (
        <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
          <Box flexShrink={1}><Text bold color={C.accent} wrap="truncate">{star ? <Text color={C.mention}>★ </Text> : null}{name}{sub ? <Text color={C.sub}>{sub}</Text> : null}</Text></Box>
          <Box flexShrink={0}><Text color={C.sub}>{right}</Text></Box>
        </Box>
      )
      const outBub = (text: string, meta: string, key: string, lines = 4) => (
        <Box key={key} flexDirection="column" alignSelf="flex-end" width={widthForInbox(text, cols)} backgroundColor={C.outBg} paddingX={1}>
          <Text color={C.text} maxLines={lines}>{inline(Text, text, C.text)}</Text>
          <Box justifyContent="flex-end"><Text color={C.outMeta}>{meta}</Text></Box>
        </Box>
      )
      const inBub = (who: string, text: string, key: string, showWho = true) => (
        <Box key={key} flexDirection="column" alignSelf="flex-start" width={widthForInbox(showWho && who.length > visibleLen(text) ? who : text, cols)} backgroundColor={C.inBg} paddingX={1}>
          {showWho ? <Text bold color={C.accent} wrap="truncate">{who}</Text> : null}
          <Text color={C.text} maxLines={5}>{inline(Text, text, C.text)}</Text>
        </Box>
      )
      const working = (key: string) => (dbusy[key] ? <Text color={C.warn}>{dbusy[key]}</Text> : null)
      const picker = (key: string, c: DashChat, reply?: DashMsg) => (ds.pick === key ? (
        templates.length ? (
          <Box flexDirection="column">
            <Select key={`pick-${key}`} label="Шаблон:" options={templates.map(t => ({ value: t.id, label: t.title }))} autoFocus
              onSelect={(v: string) => { const t = templates.find(x => x.id === v); return t ? draftFromTemplate($, t, c, reply) : undefined }} />
            <Button key={`pick-no-${key}`} plain dimColor label="закрити" onPress={() => patch({ pick: undefined })} />
          </Box>
        ) : (
          <Box flexDirection="row" columnGap={1}>
            <Text color={C.sub}>Шаблонів ще немає.</Text>
            <Button key={`pick-go-${key}`} plain label="Додати →" onPress={() => patch({ tab: 'templates', pick: undefined })} />
          </Box>
        )
      ) : null)
      const tplBtn = (key: string) => <Button key={`tpl-${key}`} plain label="Шаблон" onPress={() => patch({ pick: ds.pick === key ? undefined : key })} />

      // ---- «Чекають на тебе»: one waiting chat, whole ----
      const target = (i: InboxItem) => String(i.id)
      const draftFor = async (i: InboxItem) => {
        await setBusy(i.ck, 'чекаю драфт від Claude…')
        const tail = [...i.before, i.last].map(m => `${m.who} ${hhmm(m.ts * 1000)}: «${msgLine(m)}»`).join('; ')
        await $.prompt.submit({
          asUser: true,
          text: `Підготуй драфт відповіді в Telegram для ${i.name} (акаунт ${i.acc}, chat ${target(i)}${i.username ? `, @${i.username}` : ''}${i.kind === 'group' ? ', група: реплаєм на повідомлення до мене' : ''}). `
            + `Чекає ${i.n} повідомл.: ${tail}. Перечитай чат (tg.py --acc ${i.acc} read ${target(i)}), відповідай реплаями, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з вхідних у панелі Telegram Desk)`,
        })
      }
      const react = async (i: InboxItem) => {
        await setBusy(i.ck, 'ставлю 👍…')
        try {
          await tgRun($, i.acc, ['react', target(i), String(i.last.id), '👍'])
          $.ui.toast(`👍 ${i.name}`)
          await setBusy(i.ck)
          await dismissChat($, i.ck)
        } catch (err) {
          await setBusy(i.ck, `👍 не вдалося: ${String((err as Error)?.message ?? err).slice(0, 80)}`)
        }
      }
      const waitCard = (i: InboxItem) => {
        const full = msgLine(i.last)
        const all = i.msgs?.length ? i.msgs : [...i.before, i.last]
        const folds = full.length > 220 || all.length > 1 || full.includes('\n')
        const open = !!ib.open?.[i.ck]
        const toggle = () => update($, inbox, x => ({ ...x, open: { ...(x.open ?? {}), [i.ck]: !x.open?.[i.ck] } }))
        const bubble = (m: { id: number; ts: number; who: string; text: string; media: string }, whole: boolean) => {
          const body = whole ? `${m.media ? `[${m.media}] ` : ''}${m.text || ''}`.trim() : short(msgLine(m), 220)
          return (
            <Box key={`ibm-${i.ck}-${m.id}${whole ? '-f' : ''}`} flexDirection="column" alignSelf="flex-start" width={widthForInbox(visibleLen(body) >= m.who.length ? body : m.who, cols)} backgroundColor={C.inBg} paddingX={1} marginBottom={whole ? 1 : 0}>
              {i.kind === 'group' || m.who !== i.name ? <Text bold color={C.accent} wrap="truncate">{m.who}</Text> : null}
              <Text color={C.text}>{inline(Text, body, C.text)}</Text>
              {whole ? <Box justifyContent="flex-end"><Text color={C.sub}>{hhmm(m.ts * 1000)}</Text></Box> : null}
            </Box>
          )
        }
        const c: DashChat = { ck: i.ck, acc: i.acc, id: i.id, name: i.name, kind: i.kind, scope: i.scope, username: i.username }
        return (
          <Box key={`ib-${i.ck}`} flexDirection="column" paddingX={1} paddingTop={1}>
            {titleRow(i.name, `${ago(i.last.ts * 1000)}${accLabel(i.acc)}`, vip.has(i.ck), `${i.kind === 'group' ? ' · група' : ''}${i.n > 1 ? ` · ${i.n}` : ''}`)}
            {open ? all.map(m => bubble(m, true)) : bubble(i.last, false)}
            {busy[i.ck] && !stale(i.ck) ? <Text color={C.warn}>{busy[i.ck]}</Text> : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`ib-draft-${i.ck}`} label="Драфт відповіді" variant="primary" onPress={() => draftFor(i)} />
                {tplBtn(`w-${i.ck}`)}
                <Button key={`ib-like-${i.ck}`} plain label="👍" onPress={() => react(i)} />
                {folds ? <Button key={`ib-open-${i.ck}`} plain label={open ? '▴ згорнути' : `▾ повністю${all.length > 1 ? ` (${all.length})` : ''}`} onPress={toggle} /> : null}
                <Button key={`ib-skip-${i.ck}`} plain label="Не треба" onPress={() => dismissChat($, i.ck)} />
                <Button key={`ib-later-${i.ck}`} plain label="Нагадай завтра" onPress={async () => { await dismissChat($, i.ck, nextWorkday10()); $.ui.toast(`${i.name}: нагадаю ${whenLabel(nextWorkday10() / 1000)}`) }} />
                <Button key={`ib-vip-${i.ck}`} plain dimColor label={vip.has(i.ck) ? '★' : '☆'} onPress={() => toggleVip($, i.ck, i.last.id)} />
              </Box>
            )}
            {picker(`w-${i.ck}`, c, i.last as DashMsg)}
          </Box>
        )
      }

      // ---- «Я чекаю»: the user wrote last and nobody answered ----
      const followCard = (f: FollowItem) => {
        const k = `f-${f.ck}`
        return (
          <Box key={`fw-${f.ck}`} flexDirection="column" paddingX={1} paddingTop={1}>
            {titleRow(f.name, `${ago(f.since * 1000)} без відповіді${accLabel(f.acc)}`, vip.has(f.ck))}
            {outBub(short(msgLine(f.last), 160), `${hhmm(f.since * 1000)} ✓`, `fwb-${f.ck}`, 2)}
            {working(k) ?? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`fw-ping-${f.ck}`} label="Нагадати" variant="primary" onPress={() => ask(k,
                  `Підготуй драфт нагадування в Telegram для ${f.name} (${chatRef(f)}). Я писав ${ago(f.since * 1000)} тому: «${short(msgLine(f.last), 400)}», відповіді немає. `
                  + `Перечитай чат (tg.py --acc ${f.acc} read ${f.id}), напиши коротке ненав'язливе нагадування, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з «Я чекаю» у панелі)`)} />
                {tplBtn(k)}
                <Button key={`fw-later-${f.ck}`} plain label="Відкласти" onPress={async () => { await hide(f.ck, 'follow', nextWorkday10()); $.ui.toast(`${f.name}: покажу ${whenLabel(nextWorkday10() / 1000)}`) }} />
                <Button key={`fw-drop-${f.ck}`} plain label="Не чекаю" onPress={() => hide(f.ck, 'follow')} />
                <Button key={`fw-tg-${f.ck}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, f)} />
              </Box>
            )}
            {picker(k, f)}
          </Box>
        )
      }

      // ---- «Згадки»: @ and replies to the user in groups ----
      const mentionCard = (m: MentionItem) => {
        const k = `m-${m.ck}-${m.msg.id}`
        return (
          <Box key={`mn-${m.ck}-${m.msg.id}`} flexDirection="column" paddingX={1} paddingTop={1}>
            {titleRow(m.name, `${ago(m.msg.ts * 1000)}${accLabel(m.acc)}`, vip.has(m.ck))}
            {inBub(m.msg.who, short(msgLine(m.msg), 300), `mnb-${k}`)}
            {working(k) ?? (m.answered ? (
              <Box flexDirection="row" columnGap={2}>
                <Text color={C.sent}>✓ ти вже писав після цього</Text>
                <Button key={`mn-hide-${k}`} plain dimColor label="сховати" onPress={() => hide(m.ck, `mention:${m.msg.id}`)} />
              </Box>
            ) : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`mn-reply-${k}`} label="Відповісти" variant="primary" onPress={() => ask(k,
                  `Підготуй драфт відповіді в Telegram у групі ${m.name} (${chatRef(m)}), реплаєм на повідомлення ${m.msg.id} від ${m.msg.who}: «${short(msgLine(m.msg), 400)}». `
                  + `Перечитай гілку (tg.py --acc ${m.acc} thread ${m.id} ${m.msg.id}), покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (зі «Згадок» у панелі)`)} />
                {tplBtn(k)}
                <Button key={`mn-dg-${k}`} plain label="Дайджест групи" onPress={() => digest(m)} />
                <Button key={`mn-seen-${k}`} plain label="Прочитано" onPress={() => hide(m.ck, `mention:${m.msg.id}`)} />
                <Button key={`mn-tg-${k}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, m, m.msg.id)} />
              </Box>
            ))}
            {picker(k, m, m.msg)}
          </Box>
        )
      }

      // ---- «Заплановано»: what tg.py will send later ----
      const schedCard = (s: Scheduled) => {
        const k = `s-${s.acc}-${s.ids.join('-')}`
        const c: DashChat = { ck: `${s.acc}:${s.chat}`, acc: s.acc, id: Number(s.chat), name: s.name || s.chat, kind: Number(s.chat) < 0 ? 'group' : 'dm', scope: '' }
        const ask2 = ds.confirm === `cancel:${k}` ? 'cancel' : ds.confirm === `now:${k}` ? 'now' : ''
        return (
          <Box key={`sc-${k}`} flexDirection="column" paddingX={1} paddingTop={1}>
            {titleRow(s.name || s.chat, `${whenLabel(s.at)}${accLabel(s.acc)}`)}
            {outBub(short(`${s.files.length ? `[${s.files.join(', ')}] ` : ''}${s.text}`, 300), `◷ ${hhmm(s.at * 1000)}`, `scb-${k}`)}
            {working(k) ?? (ask2 ? (
              <Box flexDirection="column" width={Math.min(cols - 2, 52)} borderStyle="round" borderColor={C.warn} paddingX={1}>
                <Text color={C.warn}>{ask2 === 'cancel' ? `Скасувати це повідомлення для ${c.name}? Воно не піде.` : `Надіслати ${c.name} просто зараз, не чекаючи ${whenLabel(s.at)}?`}</Text>
                <Box flexDirection="row" columnGap={1}>
                  <Button key={`sc-yes-${k}`} label={ask2 === 'cancel' ? 'Так, скасувати' : 'Так, надіслати'} variant="primary" onPress={async () => {
                    await patch({ confirm: undefined })
                    await act(k, s.acc, ask2 === 'cancel' ? 'скасовую' : 'надсилаю', [ask2 === 'cancel' ? 'unschedule' : 'send-now', s.chat, ...s.ids.map(String)],
                      ask2 === 'cancel' ? `Скасовано: ${c.name}` : `Надіслано: ${c.name}`, () => loadScheduled($))
                  }} />
                  <Button key={`sc-no-${k}`} label="Ні" onPress={() => patch({ confirm: undefined })} />
                </Box>
              </Box>
            ) : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`sc-now-${k}`} label="Надіслати зараз" onPress={() => patch({ confirm: `now:${k}` })} />
                <Button key={`sc-cancel-${k}`} plain label="Скасувати" onPress={() => patch({ confirm: `cancel:${k}` })} />
              </Box>
            ))}
          </Box>
        )
      }

      // ---- «Чати»: every work chat, the newest first; a press unfolds its actions ----
      const chatRow = (c: ChatItem) => {
        const k = `c-${c.ck}`
        const open = !!ds.open?.[k]
        const who = c.last.out ? 'Ти: ' : c.kind === 'group' ? `${c.last.who}: ` : ''
        const toggle = () => update($, dash, x => ({ ...x, open: { ...(x.open ?? {}), [k]: !x.open?.[k] } }))
        const zero = () => update($, dash, x => ({ ...x, chats: x.chats.map(y => (y.ck === c.ck ? { ...y, unread: 0 } : y)) }))
        return (
          <Box key={`ch-${c.ck}`} flexDirection="column" paddingX={1} paddingTop={1}>
            <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
              <Box flexShrink={1}>
                <Button key={`ch-t-${c.ck}`} plain onPress={toggle}>
                  {vip.has(c.ck) ? <Text color={C.mention}>★ </Text> : null}<Text bold color={C.accent}>{short(c.name, Math.max(12, cols - 22))}</Text>{c.kind === 'group' ? <Text color={C.sub}> · група</Text> : null}
                </Button>
              </Box>
              <Box flexShrink={0} flexDirection="row" columnGap={1}>
                <Text color={C.sub}>{ago(c.last.ts * 1000)}</Text>
                {c.unread ? <Text bold color={C.chatBg} backgroundColor={c.kind === 'group' ? C.sub : C.accent}>{` ${c.unread > 999 ? '999+' : c.unread} `}</Text> : null}
              </Box>
            </Box>
            <Text color={C.sub} wrap="truncate">{who}{short(msgLine(c.last), 200)}</Text>
            {open ? (working(k) ?? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {!c.last.out ? <Button key={`ch-draft-${c.ck}`} label="Драфт відповіді" variant="primary" onPress={() => ask(k,
                  `Підготуй драфт відповіді в Telegram для ${c.name} (${chatRef(c)}). Перечитай чат (tg.py --acc ${c.acc} read ${c.id}), відповідай реплаями, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з «Чатів» у панелі)`)} /> : null}
                {tplBtn(k)}
                <Button key={`ch-dg-${c.ck}`} plain label="Дайджест" onPress={() => digest(c)} />
                {c.unread ? <Button key={`ch-read-${c.ck}`} plain label="Прочитано" onPress={() => act(k, c.acc, 'позначаю', ['mark-read', String(c.id)], `${c.name}: прочитано`, zero)} /> : null}
                <Button key={`ch-mute-${c.ck}`} plain label="Без звуку" onPress={() => act(k, c.acc, 'вимикаю звук', ['mute', String(c.id)], `${c.name}: без звуку`)} />
                <Button key={`ch-arch-${c.ck}`} plain label="В архів" onPress={() => act(k, c.acc, 'архівую', ['archive', String(c.id)], `${c.name}: в архіві`)} />
                <Button key={`ch-tg-${c.ck}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, c)} />
                <Button key={`ch-vip-${c.ck}`} plain dimColor label={vip.has(c.ck) ? '★ важливий' : '☆ важливий'} onPress={() => toggleVip($, c.ck, c.last.id)} />
              </Box>
            )) : null}
            {open ? picker(k, c, c.last) : null}
          </Box>
        )
      }

      // ---- «Пошук» over the local copy ----
      const runSearch = async (q: string) => {
        const query = q.trim()
        if (!query) return
        await patch({ query, searching: true, results: undefined })
        try {
          const r = await $.process.run(['python3', '-I', workPath(), 'search', query, '--literal', '--json', '--limit', '30', '--cwd', sessionCwd || '/'], { cwd: '/tmp', timeoutMs: 30000 })
          await patch({ searching: false, results: r.exitCode === 0 ? JSON.parse(r.stdout || '[]') : [] })
        } catch { await patch({ searching: false, results: [] }) }
      }
      const hitRow = (hit: DashChat & { msg: DashMsg }, n: number) => {
        const k = `h-${hit.ck}-${hit.msg.id}`
        const text = msgLine(hit.msg)
        const q = (ds.query ?? '').toLowerCase()
        const at = q ? text.toLowerCase().indexOf(q) : -1
        const cut = at > 60 ? `…${text.slice(at - 40)}` : text
        return (
          <Box key={`hit-${n}-${hit.ck}-${hit.msg.id}`} flexDirection="column" paddingX={1} paddingTop={1}>
            {titleRow(hit.name, `${ago(hit.msg.ts * 1000)}${accLabel(hit.acc)}`, vip.has(hit.ck))}
            <Text color={C.text} maxLines={3}><Text color={hit.msg.out ? C.outMeta : C.accent}>{hit.msg.out ? 'Ти' : hit.msg.who}: </Text>{short(cut, 300)}</Text>
            {working(k) ?? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {!hit.msg.out ? <Button key={`hit-reply-${k}`} plain label="Відповісти" onPress={() => ask(k,
                  `Підготуй драфт відповіді в Telegram для ${hit.name} (${chatRef(hit)}) на повідомлення ${hit.msg.id} від ${hit.msg.who}: «${short(text, 400)}». `
                  + `Перечитай чат (tg.py --acc ${hit.acc} thread ${hit.id} ${hit.msg.id}), покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з пошуку в панелі)`)} /> : null}
                <Button key={`hit-dg-${k}`} plain label="Дайджест" onPress={() => digest(hit)} />
                <Button key={`hit-tg-${k}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, hit, hit.msg.id)} />
              </Box>
            )}
          </Box>
        )
      }

      // ---- the frame ----
      const scopeName = ib.scopeTitle || (ib.scope && ib.scope !== 'all' ? ib.scope : 'усі робочі')
      const openMentions = ds.mentions.filter(m => !m.answered)
      const waiting = [...ib.items].sort((a, b) => Number(vip.has(b.ck)) - Number(vip.has(a.ck)))
      const st = ds.stats
      const day: string[] = []
      if (st?.answered) day.push(`відповів у ${st.answered} ${plural(st.answered, 'чаті', 'чатах', 'чатах')}`)
      if (st?.sent) day.push(`надіслав ${st.sent}`)
      if (st?.rt_today != null) day.push(`відповідь за ~${dur(st.rt_today)}`)
      const dayLine = day.length ? `Сьогодні ${day.join(', ')}` : st?.rt_week != null ? `Сьогодні ще без відповідей · за тиждень відповідаєш за ~${dur(st.rt_week)}` : ''
      const openAccounts = async (login?: string) => {
        await update($, accounts, x => ({ ...x, open: true }))
        if (login) void startLogin($, login); else void loadAccounts($)
      }
      const lastDone = list.slice(-1)[0]
      const recent = lastDone && lastDone.doneAt && Date.now() - lastDone.doneAt < 15 * 60e3 ? lastDone : undefined
      const TABS: [DashTab, string, number][] = [
        ['home', 'Огляд', 0], ['wait', 'Чекають', waiting.length], ['follow', 'Я чекаю', ds.follow.length], ['mentions', 'Згадки', openMentions.length],
        ['scheduled', 'Заплановано', ds.scheduled.length], ['chats', 'Чати', 0], ['search', 'Пошук', 0], ['templates', 'Шаблони', 0],
      ]
      const empty = (text: string, sub = '') => (
        <Box flexDirection="column" paddingX={1} paddingY={1}>
          <Text color={C.sent}>{text}</Text>
          {sub ? <Text color={C.sub}>{sub}</Text> : null}
        </Box>
      )
      const compact = (key: string, name: string, right: string, text: string, star: boolean, primary: any) => (
        <Box key={key} flexDirection="column" paddingX={1}>
          {titleRow(name, right, star)}
          <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
            <Box flexShrink={1}><Text color={C.text} wrap="truncate">{text}</Text></Box>
            <Box flexShrink={0}>{primary}</Box>
          </Box>
        </Box>
      )
      const home = () => {
        const parts: any[] = []
        if (waiting.length) {
          parts.push(heading('hd-w', 'ЧЕКАЮТЬ НА ТЕБЕ', waiting.length, 'wait'))
          waiting.slice(0, 3).forEach(i => parts.push(compact(`hw-${i.ck}`, i.name, `${ago(i.last.ts * 1000)}${accLabel(i.acc)}`, `${i.kind === 'group' ? `${i.last.who}: ` : ''}${msgLine(i.last)}`, vip.has(i.ck),
            busy[i.ck] && !stale(i.ck) ? <Text color={C.warn}>…</Text> : <Button key={`hw-d-${i.ck}`} plain label="Драфт" onPress={() => draftFor(i)} />)))
        }
        if (ds.follow.length) {
          parts.push(heading('hd-f', 'Я ЧЕКАЮ ВІДПОВІДІ', ds.follow.length, 'follow'))
          ds.follow.slice(0, 3).forEach(f => parts.push(compact(`hf-${f.ck}`, f.name, `${ago(f.since * 1000)} тиша`, `Ти: ${msgLine(f.last)}`, vip.has(f.ck),
            <Button key={`hf-go-${f.ck}`} plain label="Нагадати" onPress={() => patch({ tab: 'follow' })} />)))
        }
        if (openMentions.length) {
          parts.push(heading('hd-m', 'ЗГАДКИ', openMentions.length, 'mentions'))
          openMentions.slice(0, 3).forEach(m => parts.push(compact(`hm-${m.ck}-${m.msg.id}`, m.name, ago(m.msg.ts * 1000), `${m.msg.who}: ${msgLine(m.msg)}`, vip.has(m.ck),
            <Button key={`hm-go-${m.ck}-${m.msg.id}`} plain label="Відкрити" onPress={() => patch({ tab: 'mentions' })} />)))
        }
        if (ds.scheduled.length) {
          parts.push(heading('hd-s', 'ЗАПЛАНОВАНО', ds.scheduled.length, 'scheduled'))
          ds.scheduled.slice(0, 3).forEach(s => parts.push(compact(`hs-${s.acc}-${s.ids.join('-')}`, s.name || s.chat, whenLabel(s.at), s.text, false,
            <Button key={`hs-go-${s.acc}-${s.ids.join('-')}`} plain dimColor label="→" onPress={() => patch({ tab: 'scheduled' })} />)))
        }
        if (!parts.length) return empty('Усе чисто ✓', 'Ніхто не чекає, ти нікого не чекаєш, згадок без відповіді немає.')
        return <Box flexDirection="column">{parts}</Box>
      }
      const body = () => {
        if (ds.tab === 'wait') return waiting.length ? <Box flexDirection="column">{waiting.map(waitCard)}</Box> : empty('Ніхто не чекає на відповідь ✓', 'Драфти з\'являться тут, коли попросиш Claude відповісти. Сюди потрапляють чати з папки Telegram «Робота» (назву й сфери задає config.json) і всі чати окремого робочого акаунта.')
        if (ds.tab === 'follow') return ds.follow.length ? <Box flexDirection="column">{ds.follow.map(followCard)}</Box> : empty('Ти нікого не чекаєш ✓', 'Тут з\'являються особисті чати, де ти писав останнім і тобі не відповіли за добу.')
        if (ds.tab === 'mentions') return ds.mentions.length ? <Box flexDirection="column">{[...openMentions, ...ds.mentions.filter(m => m.answered)].map(mentionCard)}</Box> : empty('Згадок за тиждень немає ✓')
        if (ds.tab === 'scheduled') return ds.scheduled.length ? <Box flexDirection="column">{ds.scheduled.map(schedCard)}</Box> : empty('Нічого не заплановано', 'Коли Claude відкладає відправку (вибір «Коли» в драфті або тихі години клієнта), повідомлення стоїть тут до свого часу.')
        if (ds.tab === 'chats') return (
          <Box flexDirection="column">
            <Box paddingX={1} paddingTop={1}><Text color={C.sub}>Робочі чати, нові вгорі. Натисни назву, щоб відкрити дії.</Text></Box>
            {ds.chats.map(chatRow)}
          </Box>
        )
        if (ds.tab === 'search') return (
          <Box flexDirection="column">
            <Box flexDirection="column" paddingX={1} paddingTop={1}>
              <Input key="dash-q" label="Пошук" placeholder="слово, ім'я, номер задачі (Enter)" submitLabel="знайти" autoFocus value={ds.query ?? ''}
                onInput={(v: string) => { typed.q = v }} onSubmit={(v: string) => runSearch(v || typed.q)} />
              <Text color={C.sub}>{ds.searching ? '↻ шукаю…' : ds.results ? `${ds.results.length ? `Знайдено ${ds.results.length}${ds.results.length >= 30 ? '+' : ''}` : 'Нічого не знайшов'} у робочих чатах за 30 днів` : 'Шукає в локальній копії робочих чатів за 30 днів, в Telegram нічого не йде.'}</Text>
            </Box>
            {(ds.results ?? []).map(hitRow)}
          </Box>
        )
        if (ds.tab === 'templates') return (
          <Box flexDirection="column">
            {templates.length ? null : <Box paddingX={1} paddingTop={1}><Text color={C.sub}>Шаблонів ще немає. Збережи відповідь, яку пишеш найчастіше, і вона буде під рукою в кожному чаті.</Text></Box>}
            {templates.map(t => (
              <Box key={`tp-${t.id}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={C.accent} wrap="truncate">{t.title}</Text></Box>
                  {ds.confirm === `tpl:${t.id}`
                    ? <Box flexDirection="row" columnGap={1}><Button key={`tp-yes-${t.id}`} plain label="так, видалити" onPress={() => saveTemplates($, templates.filter(x => x.id !== t.id)).then(() => patch({ confirm: undefined }))} /><Button key={`tp-no-${t.id}`} plain dimColor label="ні" onPress={() => patch({ confirm: undefined })} /></Box>
                    : <Button key={`tp-del-${t.id}`} plain dimColor label="✕" onPress={() => patch({ confirm: `tpl:${t.id}` })} />}
                </Box>
                {outBub(t.text, 'шаблон', `tpb-${t.id}`)}
              </Box>
            ))}
            <Box flexDirection="column" marginX={1} marginTop={1} width={Math.min(cols - 2, 56)} borderStyle="round" borderColor={C.line} paddingX={1}>
              <Text bold color={C.text}>Новий шаблон</Text>
              <Input key="tpl-title" label="назва" placeholder="напр. «Отримав, гляну»" onInput={(v: string) => { typed.title = v }} onSubmit={(v: string) => { typed.title = v }} />
              <Input key="tpl-text" label="текст" rows={3} placeholder="{ім'я}, дякую! Гляну сьогодні й повернуся з відповіддю." submitLabel="зберегти"
                onInput={(v: string) => { typed.text = v }}
                onSubmit={async (v: string) => {
                  typed.text = v
                  const text = typed.text.trim(), title = typed.title.trim() || short(text, 28)
                  if (!text) return
                  await saveTemplates($, [...templates, { id: `t${Date.now().toString(36)}`, title, text }])
                  typed.title = ''; typed.text = ''
                  $.ui.toast(`Шаблон «${title}» збережено`)
                }} />
              <Text color={C.sub}>{'{ім\'я}'} стане іменем співрозмовника. Шаблон відкривається як звичайний драфт: правиш, вибираєш час, тиснеш «Надіслати».</Text>
            </Box>
          </Box>
        )
        return home()
      }

      return (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
            <Text bold color={C.text}>Telegram <Text color={C.sub}>· {scopeName}</Text></Text>
            <Box flexDirection="row" columnGap={1}>
              <Text color={dbusy.sync ? C.warn : C.sub}>{dbusy.sync || (ib.synced ? `синк ${hhmm(ib.synced * 1000)}` : '')}</Text>
              <Button key="dash-sync" plain dimColor label="↻" onPress={() => syncNow($)} />
            </Box>
          </Box>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1}>
            {av.list.map(a => {
              const live = a.session && a.authorized !== false
              const n = ds.unread[a.name] ?? 0
              return (
                <Button key={`chip-${a.name}`} plain onPress={() => openAccounts(live ? undefined : a.name)}>
                  <Text color={live ? C.sent : C.sub}>{live ? '●' : '○'}</Text><Text color={live ? C.text : C.sub}> {accountLabel(a.name)}</Text>{live && n ? <Text color={C.sub}> · {n} {plural(n, 'новий', 'нових', 'нових')}</Text> : null}{!live ? <Text color={C.accent}> · увійти</Text> : null}
                </Button>
              )
            })}
            <Button key="chip-add" plain dimColor label="+ додати" onPress={async () => { await update($, accounts, x => ({ ...x, open: true, adding: true, error: undefined })) }} />
          </Box>
          {dayLine ? <Box paddingX={1}><Text color={C.sub} wrap="truncate">{dayLine}</Text></Box> : null}
          {recent ? (
            <Box paddingX={1}>
              <Text color={recent.status === 'sent' ? C.sent : C.sub} wrap="truncate">
                {recent.status === 'sent' ? `✓ Надіслано: ${recent.chat} о ${hhmm(recent.doneAt as number)}` : `Драфт для ${recent.chat} скасовано`}
              </Text>
            </Box>
          ) : null}
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1} paddingTop={1}>
            {TABS.map(([id, name, n]) => (
              <Button key={`tab-${id}`} plain onPress={() => patch({ tab: id, confirm: undefined, pick: undefined })}>
                {id === ds.tab ? <Text bold underline color={C.text}>{name}</Text> : <Text color={C.sub}>{name}</Text>}{n ? <Text color={id === ds.tab ? C.accent : C.sub}> {n}</Text> : null}
              </Button>
            ))}
          </Box>
          <Box paddingX={1}>{line()}</Box>
          {ib.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>робочі чати не прочитались: {ib.error ?? ''}</Text></Box> : null}
          {ib.state === 'loading' && !ib.items.length && ds.state === 'loading' ? <Box paddingX={1}><Text color={C.sub}>↻ читаю робочі чати…</Text></Box> : null}
          {body()}
        </Box>
      )
    }

    const setStatus = (id: string, status: Draft['status']) =>
      update($, drafts, l => l.map(d => (d.id === id ? { ...d, status, doneAt: status === 'cancelled' ? Date.now() : d.doneAt } : d)))

    const send = async (d: Draft) => {
      await setStatus(d.id, 'sending')
      const when = d.sendAt && d.sendAt !== 'now'
        ? ` Відправити відкладено: ${d.sendAt} (за Києвом).`
        : d.schedule && d.sendAt === 'now' ? ' Відправити зараз, без відкладення.' : ''
      const body = d.edited
        ? `\nТекст змінено в панелі, надсилай рівно так:\n${d.messages.map((m, i) => `${d.messages.length > 1 ? `${i + 1}) ` : ''}${m.text}`).join('\n')}`
        : ''
      if (d.local) {
        const texts = d.messages.map((m, i) => `${d.messages.length > 1 ? `${i + 1}) ` : ''}${m.text}`).join('\n')
        await $.prompt.submit({
          asUser: true,
          text: `Надсилай драфт для ${d.chat} (погоджено кнопкою в панелі Telegram Desk; це мій шаблон, ти його ще не бачив): акаунт ${d.account}, chat ${d.target}`
            + `${d.replyToId ? `, реплаєм на повідомлення ${d.replyToId}` : ''}. Перечитай чат перед відправкою.${when}\nНадсилай рівно так:\n${texts}`,
        })
        return
      }
      await $.prompt.submit({ text: `Надсилай драфт для ${d.chat} (погоджено кнопкою в панелі Telegram Desk).${when}${body}`, asUser: true })
    }
    const regen = async (d: Draft) => {
      const c = (comments.get(d.id) ?? '').trim()
      comments.delete(d.id)
      await setStatus(d.id, 'regenerating')
      await $.prompt.submit({
        text: `Перегенеруй драфт для ${d.chat}${c ? `: ${c}` : ''} (з панелі Telegram Desk).`,
        asUser: true,
      })
    }
    const cancel = async (d: Draft) => {
      await setStatus(d.id, 'cancelled')
      await update($, notes, n => [...n, `The user cancelled the Telegram draft for ${d.chat} in the TG draft pane: do not send it.`])
      $.ui.toast(`Драфт для ${d.chat} скасовано`)
    }

    const bubbleMax = Math.max(18, Math.floor((cols - 2) * 0.86))
    const widthFor = (s: string, extra = 0) => Math.min(bubbleMax, Math.max(16, visibleLen(s) + 2, extra + 2))

    const incomingBubble = (m: Incoming, i: number) => (
      <Box key={`in${i}`} flexDirection="column" alignSelf="flex-start" width={widthFor(m.text, m.from.length + 6)} backgroundColor={C.inBg} paddingX={1} marginBottom={1}>
        <Text bold color={C.accent} wrap="truncate">{m.from}</Text>
        <Text color={C.text}>{inline(Text, m.text, C.text)}</Text>
        {m.time ? <Box justifyContent="flex-end"><Text color={C.sub}>{m.time}</Text></Box> : null}
      </Box>
    )

    const historyBubble = (r: ChatRow, i: number, prev?: ChatRow) => {
      const label = r.voice ? `🎤 Голосове ${r.voice}` : r.file ? `📎 ${r.file}` : ''
      const body = r.text || label
      const w = widthFor(body, Math.max(r.out ? 0 : r.from.length, r.reply ? Math.min(bubbleMax, r.reply.text.length + 3) : 0, r.transcript ? bubbleMax : 0, r.thumb ? bubbleMax : 0))
      const inner = w - 2
      const rows = r.thumb && r.w && r.h ? Math.max(4, Math.min(12, Math.round((inner * r.h) / r.w / 2))) : 0
      return (
        <Box key={`h${r.id}`} flexDirection="column">
          {!prev || prev.date !== r.date ? (
            <Box justifyContent="center" marginBottom={1}><Text color={C.sub}>{r.date.split('-').reverse().slice(0, 2).join('.')}</Text></Box>
          ) : null}
          <Box flexDirection="column" alignSelf={r.out ? 'flex-end' : 'flex-start'} width={w} backgroundColor={r.out ? C.outBg : C.inBg} paddingX={1} marginBottom={1}>
            {!r.out ? <Text bold color={C.accent} wrap="truncate">{r.from}</Text> : null}
            {r.reply ? (
              <Box flexDirection="row">
                <Text color={C.quoteBar}>▍</Text>
                <Box flexDirection="column" flexShrink={1}>
                  <Text bold color={r.out ? C.text : C.accent} wrap="truncate">{r.reply.from || 'Повідомлення'}</Text>
                  <Text color={r.out ? C.outMeta : C.sub} wrap="truncate">{r.reply.text.replace(/\s+/g, ' ')}</Text>
                </Box>
              </Box>
            ) : null}
            {rows && Image ? <Image source={{ file: r.thumb, format: 'png' }} columns={inner} rows={rows} alt="Фото" /> : r.photo ? <Text color={C.outMeta}>🖼 Фото</Text> : null}
            {r.voice ? <Text color={r.out ? C.outMeta : C.accent}>🎤 Голосове {r.voice}</Text> : null}
            {r.transcript ? <Text color={C.text} italic>{r.transcript}</Text> : null}
            {r.file && !r.voice ? <Text color={r.out ? C.outMeta : C.accent}>📎 {r.file}</Text> : null}
            {r.text ? <Text color={C.text}>{inline(Text, r.text, C.text)}</Text> : null}
            <Box justifyContent="flex-end"><Text color={r.out ? C.outMeta : C.sub}>{r.time}{r.out ? ' ✓' : ''}</Text></Box>
          </Box>
        </Box>
      )
    }

    const openFile = async (f: FileInfo) => {
      try { if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { /* below fails */ }
      const once = async () => {
        try { return (await $.process.run([`${root}/bin/open.sh`, f.path], { timeoutMs: 8000 })).exitCode === 0 } catch { return false }
      }
      if (await once()) { $.ui.toast(`Відкриваю ${f.name}`); return }
      $.ui.toast(`Не вдалося відкрити ${f.name}`)
    }

    // A photo or a video as Telegram shows it in a bubble; any other file as its document row.
    const media = (f: FileInfo, inner: number, key: string) => {
      if ((f.kind === 'photo' || f.kind === 'video') && f.thumb && f.w && f.h && Image) {
        const rows = Math.max(4, Math.min(16, Math.round((inner * f.h) / f.w / 2)))
        return (
          <Box key={key} flexDirection="column" marginBottom={1}>
            <Box position="relative" width={inner} height={rows}>
              <Image source={{ file: f.thumb, format: 'png' }} columns={inner} rows={rows} alt={f.name} />
              {f.kind === 'video' ? (
                <Box position="absolute" top={0} left={0} backgroundColor="#000000">
                  <Text color={C.text}> ▶ {f.duration ?? ''} </Text>
                </Box>
              ) : null}
            </Box>
            <Button key={`open-${key}`} plain dimColor label={`⤢ Переглянути (${f.size ?? f.name})`} onPress={() => openFile(f)} />
          </Box>
        )
      }
      const badge = f.kind === 'audio' ? ' ♪ ' : f.kind === 'photo' ? 'IMG' : f.kind === 'video' ? ' ▶ ' : (f.ext || 'file').slice(0, 4).toUpperCase()
      const sub = f.missing ? 'файл не знайдено' : [f.size, f.duration].filter(Boolean).join(' · ')
      return (
        <Box key={key} flexDirection="row" gap={1} marginBottom={1}>
          <Box width={6} height={2} backgroundColor={C.accent} justifyContent="center" alignItems="center">
            <Text bold color={C.outBg}>{badge}</Text>
          </Box>
          <Box flexDirection="column" flexShrink={1}>
            <Button key={`open-${key}`} plain label={f.name} onPress={() => openFile(f)} />
            <Text color={f.missing ? C.warn : C.outMeta}>{sub}</Text>
          </Box>
        </Box>
      )
    }

    const outBubble = (d: Draft, m: DraftMessage, i: number, last: boolean) => {
      const time = d.status === 'sent' && d.doneAt ? hhmm(d.doneAt) : hhmm(d.createdAt)
      const tick = d.status === 'sent' ? ' ✓' : d.status === 'cancelled' ? ' ✕' : ' ◷'
      const files = m.files ?? []
      const w = files.length
        ? Math.min(bubbleMax, Math.max(28, widthFor(m.text), ...files.map(f => f.name.length + 10)))
        : widthFor(m.text, m.replyTo ? Math.min(bubbleMax, m.replyTo.text.length + 3) : 0)
      return (
        <Box key={`out${i}`} flexDirection="column" alignSelf="flex-end" width={w} backgroundColor={C.outBg} paddingX={1} marginBottom={last ? 0 : 1}>
          {m.replyTo ? (
            <Box flexDirection="row" marginBottom={0}>
              <Text color={C.quoteBar}>▍</Text>
              <Box flexDirection="column" flexShrink={1}>
                <Text bold color={C.text} wrap="truncate">{m.replyTo.author}</Text>
                <Text color={C.outMeta} wrap="truncate">{m.replyTo.text.replace(/\s+/g, ' ')}</Text>
              </Box>
            </Box>
          ) : null}
          {files.map((f, k) => media(f, w - 2, `${d.id}-${i}-${k}`))}
          {m.text ? <Text color={C.text}>{inline(Text, m.text, C.text)}</Text> : null}
          <Box justifyContent="flex-end">
            <Text color={d.status === 'sent' ? C.text : C.outMeta}>{time}{tick}</Text>
          </Box>
        </Box>
      )
    }

    const footer = (d: Draft, first: boolean) => {
      if (d.status === 'sent') return <Text color={C.sent}>✓ Надіслано о {hhmm(d.doneAt ?? Date.now())}</Text>
      if (d.status === 'cancelled') return <Text color={C.sub}>Скасовано, нічого не надіслано</Text>
      if (d.status === 'sending') return <Text color={C.warn}>Погоджено. Claude перечитує чат і надсилає…</Text>
      if (d.status === 'regenerating') return <Text color={C.warn}>Claude переписує драфт…</Text>
      const patch = (p: Partial<Draft>) => update($, drafts, l => l.map(x => (x.id === d.id ? { ...x, ...p } : x)))
      const applyEdits = async () => {
        const texts = d.messages.map((m, i) => edits.get(`${d.id}:${i}`) ?? m.text)
        d.messages.forEach((_, i) => edits.delete(`${d.id}:${i}`))
        const changed = texts.some((t, i) => t !== d.messages[i]?.text)
        await patch({
          editing: false,
          edited: d.edited || changed,
          messages: d.messages.map((m, i) => ({ ...m, text: texts[i] ?? m.text })),
        })
      }
      if (d.editing) {
        return (
          <Box flexDirection="column">
            {d.messages.map((m, i) => (
              <Input
                key={`edit-${d.id}-${i}`}
                label={d.messages.length > 1 ? `${i + 1})` : undefined}
                value={edits.get(`${d.id}:${i}`) ?? m.text}
                rows={Math.min(6, Math.max(2, Math.ceil(visibleLen(m.text) / Math.max(20, cols - 6)) + 1))}
                submitLabel="зберегти"
                autoFocus={i === 0 ? true : undefined}
                onInput={(v: string) => { edits.set(`${d.id}:${i}`, v) }}
                onSubmit={(v: string) => { edits.set(`${d.id}:${i}`, v); void applyEdits() }}
              />
            ))}
            <Box flexDirection="row" gap={1}>
              <Button key={`save-${d.id}`} label="Зберегти правки" variant="primary" onPress={applyEdits} />
              <Button key={`noedit-${d.id}`} label="Без змін" onPress={() => { d.messages.forEach((_, i) => edits.delete(`${d.id}:${i}`)); return patch({ editing: false }) }} />
            </Box>
          </Box>
        )
      }
      return (
        <Box flexDirection="column" gap={0}>
          <Box flexDirection="row" gap={1} flexWrap="wrap">
            <Button key={`send-${d.id}`} label={d.sendAt && d.sendAt !== 'now' ? `Надіслати ${d.sendAt}` : 'Надіслати'} variant="primary" hotkey={first ? '1' : undefined} autoFocus={first ? true : undefined} onPress={() => send(d)} />
            <Button key={`edit-${d.id}`} label="✎ Редагувати" hotkey={first ? '4' : undefined} onPress={() => patch({ editing: true })} />
            <Button key={`regen-${d.id}`} label="Перегенерувати" hotkey={first ? '2' : undefined} onPress={() => regen(d)} />
            <Button key={`cancel-${d.id}`} label="Скасувати" hotkey={first ? '3' : undefined} onPress={() => cancel(d)} />
          </Box>
          <Select
            key={`when-${d.id}`}
            label="Коли:"
            options={scheduleOptions(d.schedule)}
            value={d.sendAt ?? (d.schedule || 'now')}
            onSelect={(v: string) => patch({ sendAt: v })}
          />
          {d.edited ? <Text color={C.warn}>✎ текст змінено тобою, піде рівно так</Text> : null}
          <Input
            key={`comment-${d.id}`}
            placeholder="що змінити (Enter = перегенерувати)"
            submitLabel="перегенерувати"
            onInput={(v: string) => { comments.set(d.id, v) }}
            onSubmit={(v: string) => { comments.set(d.id, v); void regen(d) }}
          />
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {shown.map((d, di) => (
          <Box key={d.id} flexDirection="column" marginBottom={di < shown.length - 1 ? 1 : 0}>
            <Box flexDirection="row" justifyContent="space-between" backgroundColor={C.headBg} paddingX={1}>
              <Text bold color={C.text} wrap="truncate">{d.chat}</Text>
              <Box flexDirection="row" gap={1}>
                <Text color={C.sub}>{accountLabel(d.account)}</Text>
                {d.target ? <Button key={`refresh-${d.id}`} plain dimColor label="↻" onPress={() => fetchHistory($, d.id)} /> : null}
              </Box>
            </Box>
            <Box flexDirection="column" paddingX={1} paddingTop={1}>
              {d.history?.length
                ? d.history.slice(-10).map((r, i, arr) => historyBubble(r, i, arr[i - 1]))
                : (d.incoming ?? []).map(incomingBubble)}
              {d.historyState === 'loading' ? <Box justifyContent="center" marginBottom={1}><Text color={C.sub}>↻ підтягую чат…</Text></Box> : null}
              {d.historyState === 'error' ? <Box justifyContent="center" marginBottom={1}><Text color={C.warn}>чат не підтягнувся{d.historyError ? `: ${d.historyError}` : ''} · ↻ спробувати ще</Text></Box> : null}
              {d.messages.map((m, i) => outBubble(d, m, i, i === d.messages.length - 1))}
              {d.translation ? (
                <Box alignSelf="flex-end" width={bubbleMax} marginTop={0}>
                  <Text color={C.sub} italic>переклад: {d.translation}</Text>
                </Box>
              ) : null}
            </Box>
            <Box paddingX={1} paddingTop={1}>{footer(d, di === 0)}</Box>
          </Box>
        ))}
      </Box>
    )
  })

  // A tg.py send in the transcript: a Telegram card instead of the raw Bash row (ctrl+o shows the row).
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const p: any = e.props
    if (p.tool !== 'Bash' || p.isRunning || p.isErrored || p.isInterrupted || p.isExpanded) return next(e)
    const cmd = String(p.input?.command ?? '')
    if (!/tg\.py/.test(cmd) || !/\bsend\b/.test(cmd)) return next(e)
    const out = String(p.output?.stdout ?? '')
    const ids = [...out.matchAll(/(?:→ sent (\d+))|(?:\bsent \[?([\d, ]+)\]?)/g)].map(m => (m[1] ?? m[2] ?? '').trim()).filter(Boolean)
    if (!ids.length) return next(e)
    const call = parseSend(cmd)
    if (!call) return next(e)
    const sched = out.match(/scheduled (\d\d\.\d\d \d\d:\d\d)/)?.[1]
    const { Box, Text } = $.ui.resolve(e) as any
    const known = (await read($, drafts)).find(d => d.target && d.target === call.chat)
    const name = known?.chat ?? call.chat
    const cols = Math.max(30, Math.min(72, (e.viewport?.columns ?? 80) - 4))
    const bw = Math.min(cols - 4, Math.max(20, ...call.texts.map(t => visibleLen(t) + 2)))
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={C.accent} paddingX={1} width={cols}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color={C.accent} wrap="truncate">✈ Telegram · {name}</Text>
          <Text color={C.sub}>{accountLabel(call.account)}</Text>
        </Box>
        {call.files.length ? <Box alignSelf="flex-end"><Text color={C.outMeta}>📎 {call.files.map(f => f.split('/').pop()).join(', ')}</Text></Box> : null}
        {(call.texts.length ? call.texts : ['(текст у команді)']).map((t, i) => (
          <Box key={`t${i}`} alignSelf="flex-end" width={bw} backgroundColor={C.outBg} paddingX={1} marginTop={i ? 1 : 0}>
            <Text color={C.text}>{inline(Text, t, C.text)}</Text>
          </Box>
        ))}
        <Text color={sched ? C.warn : C.sent}>{sched ? `🕓 Заплановано на ${sched}` : '✓ Надіслано'} · id {ids.join(', ')}</Text>
      </Box>
    )
  })

  // Its raw result stays folded away under the card.
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    const p: any = e.props
    if (p.tool !== 'Bash' || p.isErrored || p.isExpanded || !sendIds.has(p.tool_use_id)) return next(e)
    const out = String(p.output?.stdout ?? '')
    if (!/(→ sent \d+)|(\bsent \[?\d)/.test(out)) return next(e)
    const { Box } = $.ui.resolve(e) as any
    return <Box />
  })
}
