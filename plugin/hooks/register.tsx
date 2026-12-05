import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import { mediaLabel, plural, setLang, tr } from './i18n'

import type { AccountRow, Accounts, ChatItem, ChatRow, Dash, DashChat, DashMsg, DashTab, Draft, DraftMessage, FileInfo, FollowItem, Inbox, InboxItem, Incoming, Meeting, MentionItem, Person, PersonData, QrLogin, Scheduled, Template } from '../types'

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
const accountLabel = (a: string) => (ACCOUNT[a] ? tr(ACCOUNT[a] as string) : a)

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
  const opts = [{ value: 'now', label: tr('Зараз') }]
  if (h < 18 && wd !== 0 && wd !== 6) opts.push({ value: 'сьогодні 19:00', label: tr('Сьогодні о 19:00') })
  let d = (wd + 1) % 7
  while (d === 0 || d === 6) d = (d + 1) % 7
  opts.push(d === (wd + 1) % 7
    ? { value: 'завтра 10:00', label: tr('Завтра о 10:00') }
    : { value: `${DAY_SHORT[d]} 10:00`, label: tr('У {0} о 10:00', tr(DAY[d] ?? '')) })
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
  throw new Error(tr('uv не знайдено'))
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
        lastErr = (r.stderr || r.stdout || tr('код {0}', r.exitCode)).trim().split('\n').slice(-1)[0]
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
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || tr('код {0}', r.exitCode)).trim().split('\n').slice(-1)[0])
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
  void loadMeetings($)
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
  if (s < 3600) return tr('{0} хв', Math.max(1, Math.round(s / 60)))
  if (s < 86400) return tr('{0} год', Math.round(s / 3600))
  return tr('{0} дн', Math.round(s / 86400))
}

const msgLine = (m: { text: string; media: string }) => `${m.media ? `[${mediaLabel(m.media)}] ` : ''}${(m.text || '').replace(/\s+/g, ' ')}`.trim()

// ---- Accounts: which Telegram accounts the skill has, connecting one by a QR code drawn in the pane ----

const lastLine = (r: { stderr?: string; stdout?: string; exitCode?: number }) =>
  (r.stderr || r.stdout || tr('код {0}', r.exitCode)).trim().split('\n').slice(-1)[0] ?? ''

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
  await update($, accounts, x => ({ ...x, busy: tr('зберігаю ключі…'), error: undefined }))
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
    $.ui.toast(tr('Telegram ще не підключено: відкрив майстер у панелі Telegram Desk'))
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
    if (!done) await set({ phase: 'error', rows: undefined, text: (errTail.trim().split('\n').slice(-1)[0] || tr('вхід перервався')).slice(0, 160) })
    else { $.ui.toast(tr('Telegram: {0} підключено', acc)); void loadAccounts($); void loadInbox($) }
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
  $.ui.toast(add ? tr('Важливий чат: сповіщу, щойно напишуть') : tr('Більше не важливий'))
}

async function saveTemplates($: any, list: Template[]): Promise<void> {
  await update($, dash, x => ({ ...x, templates: list }))
  try { await $.store.set('templates', list) } catch { /* this session only */ }
}

/** A draft made in the pane from a template: no Claude in between, the send prompt carries everything. */
async function draftFromTemplate($: any, t: Template, c: DashChat, reply?: DashMsg): Promise<void> {
  const first = c.kind === 'dm' ? (c.name.split(/\s+/)[0] ?? '') : ''
  const text = t.text.replace(/\{(ім['ʼ’]я|name)\}/gi, first).trim()
  const answer = reply && !reply.out ? reply : undefined
  const d: Draft = {
    id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    chat: c.name,
    target: String(c.id),
    account: c.acc,
    messages: [{ text, replyTo: answer ? { author: answer.who, text: msgLine(answer) || tr('Повідомлення') } : undefined }],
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
  if (!url) { $.ui.toast(tr('Цей чат Telegram відкриває лише зі списку чатів')); return }
  try {
    try { if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { /* no root */ }
    const r = await $.process.run([`${root}/bin/open.sh`, url], { cwd: '/tmp', timeoutMs: 15000 })
    $.ui.toast(r.exitCode === 0 ? tr('Відкриваю {0} у Telegram', c.name) : tr('Telegram не відкрився: {0}', lastLine(r)))
  } catch (err) { $.ui.toast(tr('Telegram не відкрився: {0}', String((err as Error)?.message ?? err).slice(0, 80))) }
}

/** Fetch new messages now (otherwise at most every 10 min), then redraw. */
async function syncNow($: any): Promise<void> {
  if (syncing) return
  syncing = true; syncedAt = Date.now()
  await update($, dash, x => ({ ...x, busy: { ...(x.busy ?? {}), sync: tr('синхронізую…') } }))
  try {
    const uv = await findUv($)
    const { work } = await scripts($)
    const r = await $.process.run([uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', work, 'sync'], { cwd: '/tmp', timeoutMs: 5 * 60e3 })
    if (r.exitCode !== 0) $.ui.toast(tr('Синк не пройшов: {0}', lastLine(r)))
  } catch (err) { $.ui.toast(tr('Синк не пройшов: {0}', String((err as Error)?.message ?? err).slice(0, 80))) }
  syncing = false
  await update($, dash, x => ({ ...x, busy: { ...(x.busy ?? {}), sync: '' } }))
  await loadInbox($, true)
}

const dur = (s: number) => (s < 90 ? tr('{0} хв', Math.max(1, Math.round(s / 60))) : s < 5400 ? tr('{0} хв', Math.round(s / 60)) : s < 86400 * 2 ? tr('{0} год', Math.round(s / 3600)) : tr('{0} дн', Math.round(s / 86400)))

/** «сьогодні 19:00», «завтра 10:00», «пн 07.12 10:00» (Kyiv). */
function whenLabel(sec: number): string {
  const ms = sec * 1000
  try {
    const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t)
    const wd = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', weekday: 'short' }).format(ms)
    const dm = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit' }).format(ms)
    const at = hhmm(ms)
    if (day(ms) === day(Date.now())) return tr('сьогодні {0}', at)
    if (day(ms) === day(Date.now() + 86400e3)) return tr('завтра {0}', at)
    return `${tr(DAY_SHORT[['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd)] ?? '')} ${dm} ${at}`.trim()
  } catch { return hhmm(ms) }
}

// What is typed in the dashboard's fields.
const typed = { q: '', title: '', text: '' }

// ---- Meetings agreed in the chats: tgwork.py finds the talk, the model judges it, the pane offers the calendar ----

type MeetCand = DashChat & { key: string; last_id: number; window: { id: number; ts: number; when: string; who: string; out: boolean; text: string; media: string }[] }
const MEET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['agreed', 'title', 'start', 'minutes', 'link', 'place', 'quote'],
  properties: {
    agreed: { type: 'boolean' },
    title: { type: 'string' },
    start: { type: 'string' },
    minutes: { type: 'number' },
    link: { type: 'string' },
    place: { type: 'string' },
    quote: { type: 'string' },
  },
}
const kyivStamp = (ms = Date.now()) => {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(ms).map(x => [x.type, x.value]))
    return { iso: `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`, text: `${p.weekday} ${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}` }
  } catch { return { iso: new Date(ms).toISOString().slice(0, 16), text: new Date(ms).toISOString() } }
}
/** Kyiv wall time YYYY-MM-DDTHH:MM → epoch seconds (Kyiv is UTC+2 in winter, +3 in summer). */
function kyivToSec(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso)
  if (!m) return 0
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number) as [number, number, number, number, number]
  const utc = Date.UTC(y, mo - 1, d, h, mi)
  for (const off of [2, 3]) {
    const t = utc - off * 3600e3
    if (kyivStamp(t).iso === iso.slice(0, 16)) return Math.floor(t / 1000)
  }
  return Math.floor((utc - 2 * 3600e3) / 1000)
}

async function judgeMeeting($: any, c: MeetCand): Promise<Meeting | null> {
  const now = kyivStamp()
  const talk = c.window.map(w => `[${w.when}] ${w.out ? tr('Я') : w.who}: ${w.media ? `[${w.media}] ` : ''}${w.text}`).join('\n')
  const prompt = [
    tr('Зараз {0} за Києвом. Нижче шматок Telegram-чату «{1}» ({2}), де користувач з кимось домовляється.', now.text, c.name, c.kind === 'dm' ? tr('особистий') : tr('група')),
    tr('Чи домовились вони про конкретний дзвінок чи зустріч з користувачем: є дата й час, і друга сторона погодилась (або сама запропонувала, а користувач погодився)?'),
    tr('Не рахуй: лише пропозицію без згоди, «десь на тижні», регулярні дейліки й стендапи, минулі зустрічі, перенесені без нового часу.'),
    tr('Якщо так: title у форматі «Дзвінок: <компанія або людина>, <тема>» (або «Зустріч: …» для офлайн), start як YYYY-MM-DDTHH:MM за Києвом'),
    tr('(переведи, якщо назвали інший часовий пояс), minutes тривалість (30, якщо не сказали), link посилання на дзвінок або "", place місце або "",'),
    tr('quote повідомлення, яким погодили (до 120 знаків). Якщо ні: agreed false, решта порожні, minutes 0.'),
    tr('Відповідь лише JSON.'),
    '',
    talk,
  ].join('\n')
  try {
    const r = await $.model.complete({ model: 'sonnet', prompt, schema: MEET_SCHEMA, effort: 'low', maxTokens: 500, timeoutMs: 60000 })
    if (!r.isAnswered) return null
    const j = JSON.parse(String(r.text).replace(/^```(json)?|```$/g, '').trim())
    if (!j.agreed || !j.start) return null
    return { ck: c.ck, acc: c.acc, id: c.id, name: c.name, kind: c.kind, scope: c.scope, username: c.username, key: c.key, lastId: c.last_id,
      title: String(j.title || tr('Дзвінок: {0}', c.name)), start: String(j.start).slice(0, 16), minutes: Number(j.minutes) || 30,
      link: j.link || undefined, place: j.place || undefined, quote: j.quote || undefined }
  } catch { return null }
}

/** $.store.get that never throws: a missing store means an empty one. */
async function storeGet($: any, key: string): Promise<unknown> {
  try { return await $.store.get(key) } catch { return undefined }
}

let meetRunning = false
async function loadMeetings($: any): Promise<void> {
  if (meetRunning) return
  meetRunning = true
  try {
    const r = await $.process.run(['python3', '-I', (await scripts($)).work, 'meetings', '--json', '--cwd', sessionCwd || '/'], { cwd: '/tmp', timeoutMs: 20000 })
    if (r.exitCode !== 0) return
    const cands = JSON.parse(r.stdout || '[]') as MeetCand[]
    const judged = ((await storeGet($, 'meet-judged')) as Record<string, Meeting | null> | undefined) ?? {}
    const done = ((await storeGet($, 'meet-done')) as Record<string, string> | undefined) ?? {}
    const keep: Record<string, Meeting | null> = {}
    for (const c of cands) {
      const jk = `${c.key}@${c.last_id}`
      if (!(jk in judged) && !done[c.key]) judged[jk] = await judgeMeeting($, c)
      if (jk in judged) keep[jk] = judged[jk] ?? null
    }
    try { await $.store.set('meet-judged', keep) } catch { /* judged again next time */ }
    const now = Date.now() / 1000
    const list = cands.map(c => keep[`${c.key}@${c.last_id}`]).filter((m): m is Meeting => !!m && !done[m.key] && kyivToSec(m.start) > now - 1800)
      .sort((a, b) => kyivToSec(a.start) - kyivToSec(b.start))
    await update($, dash, x => ({ ...x, meetings: list }))
  } catch { /* the cards wait for the next load */ } finally { meetRunning = false }
}

async function meetingDone($: any, key: string, how: 'added' | 'hidden'): Promise<void> {
  const done = ((await storeGet($, 'meet-done')) as Record<string, string> | undefined) ?? {}
  done[key] = how
  try { await $.store.set('meet-done', done) } catch { /* shown again next session */ }
  await update($, dash, x => ({ ...x, meetings: (x.meetings ?? []).filter(m => m.key !== key) }))
}

// ---- The person card: tgwork.py person, plus a few lines from the model on what they talked about ----

const person = atom({ plugin: 'tg-desk', key: 'person' } as const, { open: false, state: 'loading' } as Person, { shape: 'person-1' })
const ABOUT_SCHEMA = { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'string' } } } }

async function openPerson($: any, ref: { acc: string; id: number; name?: string }): Promise<void> {
  await update($, person, () => ({ open: true, state: 'loading' as const, name: ref.name }))
  try {
    const r = await $.process.run(['python3', '-I', (await scripts($)).work, 'person', `${ref.acc}:${ref.id}`, '--json'], { cwd: '/tmp', timeoutMs: 20000 })
    if (r.exitCode !== 0) throw new Error(lastLine(r))
    const data = JSON.parse(r.stdout || '{}') as PersonData
    await update($, person, x => ({ ...x, state: 'ok' as const, data, error: undefined, about: undefined, aboutState: 'loading' as const }))
    void aboutPerson($, data)
  } catch (err) {
    await update($, person, x => ({ ...x, state: 'error' as const, error: String((err as Error)?.message ?? err).slice(0, 160) }))
  }
}

async function aboutPerson($: any, d: PersonData): Promise<void> {
  const key = `about:${d.ck}`
  try {
    const hit = (await $.store.get(key)) as { last: number; items: string[] } | undefined
    if (hit && hit.last === d.last && hit.items.length) { await update($, person, x => (x.data?.ck === d.ck ? { ...x, about: hit.items, aboutState: 'ok' as const } : x)); return }
  } catch { /* ask the model */ }
  const day = (ts: number) => kyivStamp(ts * 1000).iso.slice(5, 16).replace('T', ' ')
  const lines = [
    ...d.recent.map(m => ({ ts: m.ts, t: `[${day(m.ts)}] ${m.out ? tr('Я') : d.name}: ${short(msgLine(m), 300)}` })),
    ...d.theirs.map(m => ({ ts: m.ts, t: tr('[{0}] (група «{1}») {2}: {3}', day(m.ts), m.chat, d.name, short(msgLine(m), 300)) })),
  ].sort((a, b) => a.ts - b.ts).slice(-60).map(x => x.t)
  if (!lines.length) { await update($, person, x => ({ ...x, about: [], aboutState: 'ok' as const })); return }
  const prompt = [
    tr('Переписка користувача з {0} у Telegram за останній місяць: особисті повідомлення і повідомлення {1} у спільних робочих групах.', d.name, d.name),
    tr('Дай 3–5 коротких пунктів українською: про що говорили останнім часом, що вирішили, що висить (хто кому що винен).'),
    tr('Кожен пункт до 90 знаків, без вступу, без довгих тире, лише факти з переписки, свіже першим. Відповідь лише JSON {"items": [...]}.'),
    '',
    ...lines,
  ].join('\n')
  try {
    const r = await $.model.complete({ model: 'sonnet', prompt, schema: ABOUT_SCHEMA, effort: 'low', maxTokens: 700, timeoutMs: 60000 })
    if (!r.isAnswered) throw new Error(r.reason)
    const items = ((JSON.parse(String(r.text).replace(/^```(json)?|```$/g, '').trim()).items ?? []) as string[]).map(s => String(s).replace(/\s+[—–]\s+/g, ', ')).slice(0, 5)
    try { await $.store.set(key, { last: d.last, items }) } catch { /* asked again next time */ }
    await update($, person, x => (x.data?.ck === d.ck ? { ...x, about: items, aboutState: 'ok' as const } : x))
  } catch {
    await update($, person, x => (x.data?.ck === d.ck ? { ...x, aboutState: 'error' as const } : x))
  }
}

// ---- Drafts that learn: what the user changes in a draft (or asks for on regenerate) becomes style notes ----

const STYLE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['chat', 'common'],
  properties: { chat: { type: 'array', items: { type: 'string' } }, common: { type: 'array', items: { type: 'string' } } },
}
type StyleEntry = { key: string; name: string; edits: { ts: number; before: string; after: string }[]; comments: { ts: number; text: string }[]; notes: string[]; common: string[]; others: { chat: string; before: string; after: string }[] }

async function learnStyle($: any, d: Draft, comment?: string): Promise<void> {
  const before = (d.original ?? []).join('\n\n')
  const after = d.messages.map(m => m.text).join('\n\n')
  if (!comment && (!d.original || before.trim() === after.trim())) return
  try {
    const args = ['python3', '-I', (await scripts($)).work, 'style', 'add', '--acc', d.account, '--target', d.target || d.chat, '--name', d.chat,
      ...(comment ? ['--comment', comment] : ['--before', before, '--after', after])]
    const r = await $.process.run(args, { cwd: '/tmp', timeoutMs: 20000 })
    if (r.exitCode !== 0) return
    const e = JSON.parse(r.stdout || '{}') as StyleEntry
    const prompt = [
      tr('Користувач правив драфти Telegram-повідомлень, які Claude писав від його імені (чат «{0}»). Нижче БУЛО → СТАЛО і його коментарі, коли він просив переписати.', e.name),
      tr('Сформулюй, що робити інакше в наступних драфтах:'),
      tr('• chat: до 5 нотаток саме для цього чату (звертання, тон, довжина, слова, які він прибирає чи додає, емодзі);'),
      tr('• common: до 5 нотаток для всіх чатів, лише якщо те саме видно в правках кількох чатів; інакше поверни поточні загальні без змін.'),
      tr('Кожна нотатка: коротка інструкція до 80 знаків українською, без довгих тире, напр. «на ти, без "Добрий день"», «коротше: 1–2 речення».'),
      tr('Не вигадуй того, чого не видно з правок. Поточні нотатки онови: залиш ті, що досі правдиві. Відповідь лише JSON {"chat": [...], "common": [...]}.'),
      '',
      tr('Поточні нотатки для чату: {0}', JSON.stringify(e.notes ?? [])),
      tr('Поточні загальні: {0}', JSON.stringify(e.common ?? [])),
      '',
      ...e.edits.slice(-8).map(x => tr('БУЛО: {0}\nСТАЛО: {1}\n', x.before, x.after)),
      ...e.comments.slice(-6).map(x => tr('КОМЕНТАР: {0}', x.text)),
      '',
      tr('Правки в інших чатах (для загальних нотаток):'),
      ...e.others.slice(0, 8).map(x => tr('[{0}] БУЛО: {1} → СТАЛО: {2}', x.chat, short(x.before, 300), short(x.after, 300))),
    ].join('\n')
    const m = await $.model.complete({ model: 'sonnet', prompt, schema: STYLE_SCHEMA, effort: 'low', maxTokens: 700, timeoutMs: 60000 })
    if (!m.isAnswered) return
    const j = JSON.parse(String(m.text).replace(/^```(json)?|```$/g, '').trim()) as { chat: string[]; common: string[] }
    const clean = (xs: string[]) => (xs ?? []).map(s => String(s).replace(/\s+[—–]\s+/g, ', ').trim()).filter(Boolean).slice(0, 5)
    const chat = clean(j.chat), common = clean(j.common)
    await $.process.run(['python3', '-I', (await scripts($)).work, 'style', 'set', e.key, '--notes', JSON.stringify(chat), '--common', JSON.stringify(common)], { cwd: '/tmp', timeoutMs: 20000 })
    await update($, dash, x => ({ ...x, common }))
    await update($, person, x => (x.data && x.data.ck === e.key ? { ...x, data: { ...x.data, style: chat } } : x))
    if (chat.length) $.ui.toast(tr('Врахую в драфтах для {0}: {1}', d.chat, short(chat[0] ?? "", 60)))
  } catch { /* the edit is saved; notes come with the next one */ }
}

async function loadCommonStyle($: any): Promise<void> {
  try {
    const r = await $.process.run(['python3', '-I', (await scripts($)).work, 'style', 'show', '*', '--json'], { cwd: '/tmp', timeoutMs: 15000 })
    if (r.exitCode === 0) await update($, dash, x => ({ ...x, common: (JSON.parse(r.stdout || '{}').notes ?? []) as string[] }))
  } catch { /* none yet */ }
}

async function dropStyleNote($: any, key: string, note: string): Promise<void> {
  try { await $.process.run(['python3', '-I', (await scripts($)).work, 'style', 'del', key, '--note', note], { cwd: '/tmp', timeoutMs: 15000 }) } catch { /* stays */ }
  if (key === '*') await update($, dash, x => ({ ...x, common: (x.common ?? []).filter(n => n !== note) }))
  else await update($, person, x => (x.data ? { ...x, data: { ...x.data, style: x.data.style.filter(n => n !== note) } } : x))
}

/** A ticket link: the system browser, through bin/open.sh. */
async function openUrl($: any, url: string): Promise<void> {
  try {
    if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
    await $.process.run([`${root}/bin/open.sh`, url], { cwd: '/tmp', timeoutMs: 15000 })
  } catch { $.ui.toast(url) }
}

/** config.json "ticket_url": a template with {key}, or a base the key is appended to. */
const ticketLink = (tpl: string, key: string) => (tpl.includes('{key}') ? tpl.replace('{key}', key) : `${tpl.replace(/\/+$/, '')}/${key}`)

const isActive = (d: Draft) => d.status === 'pending' || d.status === 'sending' || d.status === 'regenerating'

export const register: Register = (on, options) => {
  setLang(options?.language)
  on('session.start', async ($, e, next) => {
    try { root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { root = '' }
    sessionCwd = String((e as any).cwd ?? '')
    await fitColours($)
    try {
      if (!inboxTimer) inboxTimer = $.clock.every(3 * 60e3, () => { void loadInbox($) })
      $.clock.after(2000, () => { void loadInbox($) })
      $.clock.after(3000, () => { void loadCommonStyle($) })
      $.clock.after(2500, () => { void offerFirstAccount($) })
    } catch { inboxTimer = null }
    await $.tool.register({
      name: TOOL,
      isDeferred: false,
      description: [
        'Shows a Telegram draft to the user in the "Telegram Desk" pane, drawn as Telegram will show it, with buttons',
        'Надіслати / Перегенерувати / Скасувати (Send / Regenerate / Cancel in English). Call it every time you present a TG draft (tg-chat skill),',
        'in addition to the draft in your chat reply. It sends nothing. A press comes back to you as the user\'s prompt:',
        '"Надсилай…" / "Send the draft…" = approval of exactly that text (then re-read the chat and send with tg.py as usual);',
        'when it carries "надсилай рівно так" / "send exactly this" texts, the user edited them in the pane: send those texts verbatim;',
        'when it says "Відправити відкладено: <time>" / "Send later: <time>", send with tg.py --schedule at that Kyiv time.',
        'Pass `target` (the tg.py chat argument): the pane then reads the chat itself and shows it like Telegram.',
        '"Перегенеруй…" / "Regenerate the draft…" = write a new draft (and call this tool again), a cancel arrives as context on the user\'s next prompt.',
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
    await $.command.register({ name: 'tg-desk', description: tr('Показати панель Telegram Desk') })
    await $.command.register({ name: 'tg-accounts', description: tr('Акаунти Telegram: підключити за QR, вийти, додати') })
    return next(e)
  })

  on('command.run', { command: 'tg-desk' }, async $ => {
    void loadInbox($)
    await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    return { text: tr('Панель Telegram Desk відкрита.') }
  })

  on('command.run', { command: 'tg-accounts' }, async $ => {
    await update($, accounts, x => ({ ...x, open: true }))
    void loadAccounts($)
    await $.ui.open({ id: PANE, title: 'Telegram Desk', backgroundColor: 'transparent', columns: 56, placement: 'widget' })
    return { text: tr('Акаунти Telegram відкриті в панелі Telegram Desk.') }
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
    const live = (await read($, drafts)).filter(d => d.status === 'pending' || d.status === 'sending')
    const hit =
      live.find(d => d.target && cmd.includes(d.target)) ??
      live.find(d => d.status === 'sending') ??
      (live.length === 1 ? live[0] : undefined)
    if (hit) {
      await update($, drafts, list => list.map(d => (d.id === hit.id ? { ...d, status: 'sent' as const, doneAt: Date.now() } : d)))
      if (hit.edited && hit.original) void learnStyle($, hit)
    }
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
        !a.session ? { text: tr('не підключено'), color: C.sub, on: false }
          : a.error ? { text: tr('не перевірився: {0}', short(a.error, 60)), color: C.warn, on: true }
            : a.authorized === false ? { text: tr('сесія не активна, підключи знову'), color: C.warn, on: false }
              : { text: [a.who, a.username ? `@${a.username}` : '', a.phone].filter(Boolean).join(' · ') || tr('підключено'), color: C.sent, on: true }
      const head = (title: string) => (
        <Box flexDirection="row" justifyContent="space-between" backgroundColor={C.headBg} paddingX={1}>
          <Text bold color={C.text}>{title}</Text>
          <Box flexDirection="row" gap={1}>
            {title === tr('Акаунти Telegram') ? <Button key="acc-refresh" plain dimColor label="↻" onPress={() => loadAccounts($)} /> : null}
            <Button key="acc-back" plain dimColor label={tr('✕ закрити')} onPress={close} />
          </Box>
        </Box>
      )
      const cardW = Math.min(cols - 2, 52)

      // ---- The wizard: API keys (first run only) → name → QR → done. One card, one step at a time. ----
      const wizard = av.needApi && (av.adding || av.welcome) ? 'api' : lg ? 'qr' : av.adding ? 'name' : none && av.welcome ? 'hello' : ''
      if (wizard) {
        const names = av.needApi || none ? [tr('Ключі'), tr('Назва'), tr('QR-код')] : [tr('Назва'), tr('QR-код')]
        const at = wizard === 'api' ? tr('Ключі') : wizard === 'qr' ? tr('QR-код') : wizard === 'hello' ? '' : tr('Назва')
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
          if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name)) { await patchA({ error: tr('Назва: латинські малі літери, цифри, - і _, до 24 знаків') }); return }
          if (taken.has(name)) { await patchA({ adding: false, error: undefined }); void startLogin($, name); return }
          if (await accountCmd($, tr('додаю {0}…', name), ['account-add', name])) { await patchA({ adding: false }); void startLogin($, name) }
        }
        return (
          <Box flexDirection="column">
            {head(none ? tr('Підключення Telegram') : tr('Новий акаунт'))}
            {wizard !== 'hello' ? steps : null}
            {av.error ? <Box paddingX={1} paddingTop={1}><Text color={C.warn}>{av.error}</Text></Box> : null}
            {av.busy ? <Box paddingX={1} paddingTop={1}><Text color={C.warn}>{av.busy}</Text></Box> : null}

            {wizard === 'hello' ? card(tr('Telegram ще не підключено'), (
              <Box flexDirection="column">
                <Text color={C.sub}>{tr('Підключи перший акаунт, і тут з\'являться чати, що чекають на відповідь, і драфти від Claude.')}</Text>
                <Box flexDirection="column" paddingY={1}>
                  <Text color={C.text}>{tr('• Claude читає чат і пише відповідь')}</Text>
                  <Text color={C.text}>{tr('• ти бачиш її так, як покаже Telegram')}</Text>
                  <Text color={C.text}>{tr('• без твоєї кнопки нічого не йде')}</Text>
                </Box>
                <Box flexDirection="row" columnGap={1}>
                  <Button key="hello-go" label={tr('Підключити акаунт')} variant="primary" autoFocus onPress={() => patchA({ adding: true, error: undefined })} />
                  <Button key="hello-later" plain label={tr('Пізніше')} onPress={async () => { try { await $.store.set('welcome-skipped', '1') } catch { /* asks again next time */ } await close(); await patchA({ welcome: false }) }} />
                </Box>
              </Box>
            )) : null}

            {wizard === 'api' ? card(tr('Ключі застосунку Telegram'), (
              <Box flexDirection="column">
                <Text color={C.sub}>{tr('Раз на всі акаунти. Візьми їх на my.telegram.org → API development tools.')}</Text>
                <Box flexDirection="column" paddingTop={1}>
                  <Input key="api-id" label="api_id" placeholder={tr('число, напр. 1234567')} autoFocus onInput={(v: string) => { apiKeys.id = v }} onSubmit={(v: string) => { apiKeys.id = v }} />
                  <Input key="api-hash" label="api_hash" placeholder={tr('32 знаки')} onInput={(v: string) => { apiKeys.hash = v }} onSubmit={(v: string) => { apiKeys.hash = v; void saveApi($) }} />
                </Box>
                <Box flexDirection="row" columnGap={1}>
                  <Button key="api-save" label={tr('Далі')} variant="primary" onPress={() => saveApi($)} />
                  <Button key="api-no" plain label={tr('Скасувати')} onPress={() => patchA({ adding: false, welcome: false, error: undefined })} />
                </Box>
                <Text color={C.sub}>{tr('Ключі лягають у файл налаштувань на цьому комп\'ютері й нікуди не надсилаються.')}</Text>
              </Box>
            )) : null}

            {wizard === 'name' ? card(none ? tr('Який акаунт підключаємо?') : tr('Як назвати акаунт?'), (
              <Box flexDirection="column">
                <Text color={C.sub}>{tr('Коротка назва латиницею: нею Claude розрізняє акаунти.')}</Text>
                {free.length ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.text}>{tr('Вже у списку, ще не підключені:')}</Text>
                    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                      {free.map((a, k) => <Button key={`free-${a.name}`} label={a.label && a.label !== a.name ? `${a.name} · ${a.label}` : a.name} variant={k === 0 ? 'primary' : undefined} onPress={() => addNamed(a.name)} />)}
                    </Box>
                  </Box>
                ) : null}
                {ideas.length ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.text}>{free.length ? tr('Або новий:') : tr('Швидкий вибір:')}</Text>
                    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                      {ideas.map((n, k) => <Button key={`idea-${n}`} label={n} variant={!free.length && k === 0 ? 'primary' : undefined} onPress={() => addNamed(n)} />)}
                    </Box>
                  </Box>
                ) : null}
                <Box flexDirection="column" paddingTop={1}>
                  <Input key="acc-new" label={tr('своя')} placeholder={tr('назва, напр. shop-2 (Enter)')} submitLabel={tr('далі')} onSubmit={(v: string) => addNamed(v)} />
                </Box>
                {ACC_NOTE ? <Text color={C.sub}>{ACC_NOTE}</Text> : null}
                <Button key="acc-new-no" plain label={tr('Скасувати')} onPress={cancelAdd} />
              </Box>
            )) : null}

            {wizard === 'qr' && lg ? card(tr('Вхід · {0}', lg.acc), (
              <Box flexDirection="column">
                {lg.phase === 'starting' ? <Text color={C.sub}>{tr('↻ прошу код у Telegram…')}</Text> : null}
                {lg.phase === 'qr' && lg.rows ? (
                  <Box flexDirection="column">
                    <Box flexDirection="column" paddingTop={1}>
                      <Text color={C.text}><Text bold color={C.accent}>1</Text>{tr('  Відкрий Telegram на телефоні')}</Text>
                      <Text color={C.text}><Text bold color={C.accent}>2</Text>{tr('  Налаштування → Пристрої → Підключити пристрій')}</Text>
                      <Text color={C.text}><Text bold color={C.accent}>3</Text>{tr('  Наведи камеру на код')}</Text>
                    </Box>
                    <Box flexDirection="column" alignSelf="center" marginY={1}>
                      {lg.rows.map((row, k) => <Text key={`qr-${k}`} color="#000000" backgroundColor="#ffffff">{row}</Text>)}
                    </Box>
                    <Box justifyContent="center"><Text color={C.sub}>{lg.expires ? tr('код діє до {0} і оновиться сам', hms(lg.expires)) : ''}</Text></Box>
                  </Box>
                ) : null}
                {lg.phase === 'password' ? (
                  <Box flexDirection="column" paddingTop={1}>
                    <Text color={C.sent}>{tr('✓ Код прийнято')}</Text>
                    <Text color={C.text}>{tr('Увімкнено двоетапну перевірку: введи хмарний пароль.')}</Text>
                    <Input
                      key={`pw-${lg.acc}`}
                      label={tr('пароль')}
                      placeholder={tr('хмарний пароль (Enter)')}
                      submitLabel={tr('увійти')}
                      autoFocus
                      onSubmit={async (v: string) => {
                        if (!loginChild || !v) return
                        await update($, accounts, x => ({ ...x, login: x.login ? { ...x.login, phase: 'checking' as const } : x.login }))
                        try { await $.process.send({ token: loginChild, text: `${v}\n` }) } catch { /* the reader reports the exit */ }
                      }}
                    />
                    <Text color={C.sub}>{tr('Пароль видно, поки набираєш. Він іде лише в Telegram і ніде не зберігається.')}</Text>
                  </Box>
                ) : null}
                {lg.phase === 'checking' ? <Text color={C.sub}>{tr('↻ перевіряю пароль…')}</Text> : null}
                {lg.phase === 'ok' ? (
                  <Box flexDirection="column" paddingY={1}>
                    <Text bold color={C.sent}>{tr('✓ Підключено')}{lg.text ? `: ${lg.text}` : ''}</Text>
                    <Text color={C.sub}>{tr('Тепер Claude може читати чати цього акаунта й готувати драфти.')}</Text>
                  </Box>
                ) : null}
                {lg.phase === 'error' ? <Box paddingY={1}><Text color={C.warn}>{tr('Не вдалося: ')}{lg.text ?? ''}</Text></Box> : null}
                <Box flexDirection="row" columnGap={1}>
                  {lg.phase === 'ok' ? <Button key="lg-done" label={tr('Готово')} variant="primary" autoFocus onPress={() => patchA({ login: undefined, welcome: false })} /> : null}
                  {lg.phase === 'error' ? <Button key="lg-retry" label={tr('Спробувати ще')} variant="primary" onPress={() => startLogin($, lg.acc)} /> : null}
                  {lg.phase !== 'ok' ? <Button key="lg-stop" plain label={lg.phase === 'error' ? tr('Закрити') : tr('Скасувати вхід')} onPress={cancelAdd} /> : null}
                </Box>
              </Box>
            )) : null}
          </Box>
        )
      }

      // ---- The list ----
      return (
        <Box flexDirection="column">
          {head(tr('Акаунти Telegram'))}
          {av.state === 'loading' && !av.list.length ? <Box paddingX={1}><Text color={C.sub}>{tr('↻ перевіряю сесії…')}</Text></Box> : null}
          {av.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>{tr('акаунти не прочитались: ')}{av.error ?? ''}</Text></Box> : null}
          {av.state !== 'error' && av.error ? <Box paddingX={1}><Text color={C.warn}>{av.error}</Text></Box> : null}
          {av.busy ? <Box paddingX={1}><Text color={C.warn}>{av.busy}</Text></Box> : null}
          {av.list.map(a => {
            const st = stateOf(a)
            return (
              <Box key={`acc-${a.name}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={st.on ? C.accent : C.sub} wrap="truncate">{st.on ? '● ' : '○ '}{a.name}{a.label && a.label !== a.name ? ` · ${a.label}` : ''}</Text></Box>
                  <Box flexShrink={0}><Text color={C.sub}>{a.scope ? tr('сфера {0}', a.scope) : tr('змішаний')}</Text></Box>
                </Box>
                <Text color={st.color} wrap="truncate">  {st.text}</Text>
                {av.confirm === `logout:${a.name}` || av.confirm === `remove:${a.name}` ? (
                  <Box flexDirection="column" marginTop={1} width={cardW} borderStyle="round" borderColor={C.warn} paddingX={1}>
                    <Text color={C.warn}>{av.confirm.startsWith('logout')
                      ? tr('Вийти з {0}? Сесію буде закрито в Telegram і видалено з цього комп\'ютера.', a.name)
                      : tr('Прибрати {0} зі списку{1}?', a.name, a.session ? tr(' і вийти з нього') : '')}</Text>
                    <Box flexDirection="row" columnGap={1}>
                      <Button key={`yes-${a.name}`} label={av.confirm.startsWith('logout') ? tr('Так, вийти') : tr('Так, прибрати')} variant="primary"
                        onPress={() => accountCmd($, av.confirm?.startsWith('logout') ? tr('виходжу з {0}…', a.name) : tr('прибираю {0}…', a.name), [av.confirm?.startsWith('logout') ? 'logout' : 'account-remove', a.name])} />
                      <Button key={`no-${a.name}`} label={tr('Ні')} onPress={() => patchA({ confirm: undefined })} />
                    </Box>
                  </Box>
                ) : (
                  <Box flexDirection="row" flexWrap="wrap" columnGap={1} paddingLeft={2}>
                    {!st.on ? <Button key={`qr-${a.name}`} label={tr('Підключити за QR')} variant="primary" onPress={() => (av.needApi ? patchA({ adding: true, error: undefined }) : startLogin($, a.name))} /> : null}
                    {a.session ? <Button key={`out-${a.name}`} plain label={tr('Вийти')} onPress={() => patchA({ confirm: `logout:${a.name}` })} /> : null}
                    {a.extra ? <Button key={`rm-${a.name}`} plain label={tr('Прибрати')} onPress={() => patchA({ confirm: `remove:${a.name}` })} /> : null}
                  </Box>
                )}
              </Box>
            )
          })}
          <Box flexDirection="column" paddingX={1} paddingTop={1}>
            <Box flexDirection="row"><Button key="acc-add" label={tr('+ Додати акаунт')} onPress={() => patchA({ adding: true, error: undefined })} /></Box>
            <Text color={C.sub}>{tr('Кожна сесія дає повний доступ до акаунта: тримай теку налаштувань приватною.')}</Text>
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
      const chatRef = (c: DashChat) => tr('акаунт {0}, chat {1}{2}', c.acc, c.id, c.username ? `, @${c.username}` : '')
      const ask = async (key: string, text: string) => {
        await setDBusy(key, tr('передав Claude…'))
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
          await setDBusy(key, tr('не вдалося: {0}', String((err as Error)?.message ?? err).slice(0, 90)))
          $.clock.after(9000, () => { void setDBusy(key) })
        }
      }
      const hide = async (ck: string, kind: string, until = 0) => {
        try { await $.process.run(['python3', '-I', workPath(), 'dismiss', ck, '--kind', kind, ...(until ? ['--until', String(Math.floor(until / 1000))] : [])], { cwd: '/tmp', timeoutMs: 20000 }) } catch { /* back on the next load */ }
        await loadInbox($)
      }
      const digest = (c: DashChat) => ask(`dg-${c.ck}`,
        tr('Зроби короткий дайджест чату «{0}» ({1}) з локальної копії: python3 {2} chat {3} --limit 150. ', c.name, chatRef(c), workPath(), c.ck)
        + tr('Про що говорили останні дні, що вирішили, що стосується мене, які питання до мене без відповіді. Нічого не надсилай. (дайджест із панелі Telegram Desk)'))

      // ---- pieces ----
      const line = (w = cols - 2) => <Text color={C.line}>{'─'.repeat(Math.max(8, w))}</Text>
      const heading = (key: string, title: string, n: number, tab: DashTab) => (
        <Box key={key} flexDirection="row" justifyContent="space-between" paddingX={1} paddingTop={1}>
          <Text bold color={C.sub}>{title}</Text>
          {n > 3 ? <Button key={`${key}-all`} plain dimColor label={tr('усі {0} →', n)} onPress={() => patch({ tab, confirm: undefined, pick: undefined })} /> : null}
        </Box>
      )
      /** A row's title; with `onName` the name is a link to the person card. */
      const titleRow = (name: string, right: string, star = false, sub = '', nameKey?: string, onName?: () => unknown) => (
        <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
          <Box flexShrink={1}>{onName && nameKey
            ? <Button key={nameKey} plain onPress={onName}>{star ? <Text color={C.mention}>★ </Text> : null}<Text bold color={C.accent}>{short(name, Math.max(12, cols - 24 - visibleLen(sub)))}</Text>{sub ? <Text color={C.sub}>{sub}</Text> : null}</Button>
            : <Text bold color={C.accent} wrap="truncate">{star ? <Text color={C.mention}>★ </Text> : null}{name}{sub ? <Text color={C.sub}>{sub}</Text> : null}</Text>}</Box>
          <Box flexShrink={0}><Text color={C.sub}>{right}</Text></Box>
        </Box>
      )
      const personOf = (c: { acc: string; id: number; name: string; kind?: string }) => (c.kind === 'dm' ? () => openPerson($, c) : undefined)
      const outBub = (text: string, meta: string, key: string, lines = 4) => (
        <Box key={key} flexDirection="column" alignSelf="flex-end" width={widthForInbox(text, cols)} backgroundColor={C.outBg} paddingX={1}>
          <Text color={C.text} maxLines={lines}>{inline(Text, text, C.text)}</Text>
          <Box justifyContent="flex-end"><Text color={C.outMeta}>{meta}</Text></Box>
        </Box>
      )
      const inBub = (who: string, text: string, key: string, showWho = true, onWho?: () => unknown) => (
        <Box key={key} flexDirection="column" alignSelf="flex-start" width={widthForInbox(showWho && who.length > visibleLen(text) ? who : text, cols)} backgroundColor={C.inBg} paddingX={1}>
          {showWho ? (onWho ? <Button key={`${key}-who`} plain onPress={onWho}><Text bold color={C.accent}>{short(who, 40)}</Text></Button> : <Text bold color={C.accent} wrap="truncate">{who}</Text>) : null}
          <Text color={C.text} maxLines={5}>{inline(Text, text, C.text)}</Text>
        </Box>
      )
      const working = (key: string) => (dbusy[key] ? <Text color={C.warn}>{dbusy[key]}</Text> : null)
      const picker = (key: string, c: DashChat, reply?: DashMsg) => (ds.pick === key ? (
        templates.length ? (
          <Box flexDirection="column">
            <Select key={`pick-${key}`} label={tr('Шаблон:')} options={templates.map(t => ({ value: t.id, label: t.title }))} autoFocus
              onSelect={(v: string) => { const t = templates.find(x => x.id === v); return t ? draftFromTemplate($, t, c, reply) : undefined }} />
            <Button key={`pick-no-${key}`} plain dimColor label={tr('закрити')} onPress={() => patch({ pick: undefined })} />
          </Box>
        ) : (
          <Box flexDirection="row" columnGap={1}>
            <Text color={C.sub}>{tr('Шаблонів ще немає.')}</Text>
            <Button key={`pick-go-${key}`} plain label={tr('Додати →')} onPress={() => patch({ tab: 'templates', pick: undefined })} />
          </Box>
        )
      ) : null)
      const tplBtn = (key: string) => <Button key={`tpl-${key}`} plain label={tr('Шаблон')} onPress={() => patch({ pick: ds.pick === key ? undefined : key })} />

      // ---- «Чекають на тебе»: one waiting chat, whole ----
      const target = (i: InboxItem) => String(i.id)
      const draftFor = async (i: InboxItem) => {
        await setBusy(i.ck, tr('чекаю драфт від Claude…'))
        const tail = [...i.before, i.last].map(m => `${m.who} ${hhmm(m.ts * 1000)}: «${msgLine(m)}»`).join('; ')
        await $.prompt.submit({
          asUser: true,
          text: tr('Підготуй драфт відповіді в Telegram для {0} (акаунт {1}, chat {2}{3}{4}). ', i.name, i.acc, target(i), i.username ? `, @${i.username}` : '', i.kind === 'group' ? tr(', група: реплаєм на повідомлення до мене') : '')
            + tr('Чекає {0} повідомл.: {1}. Перечитай чат (tg.py --acc {2} read {3}), відповідай реплаями, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з вхідних у панелі Telegram Desk)', i.n, tail, i.acc, target(i)),
        })
      }
      const react = async (i: InboxItem) => {
        await setBusy(i.ck, tr('ставлю 👍…'))
        try {
          await tgRun($, i.acc, ['react', target(i), String(i.last.id), '👍'])
          $.ui.toast(`👍 ${i.name}`)
          await setBusy(i.ck)
          await dismissChat($, i.ck)
        } catch (err) {
          await setBusy(i.ck, tr('👍 не вдалося: {0}', String((err as Error)?.message ?? err).slice(0, 80)))
        }
      }
      const waitCard = (i: InboxItem) => {
        const full = msgLine(i.last)
        const all = i.msgs?.length ? i.msgs : [...i.before, i.last]
        const folds = full.length > 220 || all.length > 1 || full.includes('\n')
        const open = !!ib.open?.[i.ck]
        const toggle = () => update($, inbox, x => ({ ...x, open: { ...(x.open ?? {}), [i.ck]: !x.open?.[i.ck] } }))
        const bubble = (m: { id: number; ts: number; who: string; text: string; media: string }, whole: boolean) => {
          const body = whole ? `${m.media ? `[${mediaLabel(m.media)}] ` : ''}${m.text || ''}`.trim() : short(msgLine(m), 220)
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
            {titleRow(i.name, `${ago(i.last.ts * 1000)}${accLabel(i.acc)}`, vip.has(i.ck), `${i.kind === 'group' ? tr(' · група') : ''}${i.n > 1 ? ` · ${i.n}` : ''}`, `nm-ib-${i.ck}`, personOf(i))}
            {open ? all.map(m => bubble(m, true)) : bubble(i.last, false)}
            {busy[i.ck] && !stale(i.ck) ? <Text color={C.warn}>{busy[i.ck]}</Text> : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`ib-draft-${i.ck}`} label={tr('Драфт відповіді')} variant="primary" onPress={() => draftFor(i)} />
                {tplBtn(`w-${i.ck}`)}
                <Button key={`ib-like-${i.ck}`} plain label="👍" onPress={() => react(i)} />
                {folds ? <Button key={`ib-open-${i.ck}`} plain label={open ? tr('▴ згорнути') : tr('▾ повністю{0}', all.length > 1 ? ` (${all.length})` : '')} onPress={toggle} /> : null}
                <Button key={`ib-skip-${i.ck}`} plain label={tr('Не треба')} onPress={() => dismissChat($, i.ck)} />
                <Button key={`ib-later-${i.ck}`} plain label={tr('Нагадай завтра')} onPress={async () => { await dismissChat($, i.ck, nextWorkday10()); $.ui.toast(tr('{0}: нагадаю {1}', i.name, whenLabel(nextWorkday10() / 1000))) }} />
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
            {titleRow(f.name, tr('{0} без відповіді{1}', ago(f.since * 1000), accLabel(f.acc)), vip.has(f.ck), '', `nm-fw-${f.ck}`, () => openPerson($, f))}
            {outBub(short(msgLine(f.last), 160), `${hhmm(f.since * 1000)} ✓`, `fwb-${f.ck}`, 2)}
            {working(k) ?? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`fw-ping-${f.ck}`} label={tr('Нагадати')} variant="primary" onPress={() => ask(k,
                  tr('Підготуй драфт нагадування в Telegram для {0} ({1}). Я писав {2} тому: «{3}», відповіді немає. ', f.name, chatRef(f), ago(f.since * 1000), short(msgLine(f.last), 400))
                  + tr('Перечитай чат (tg.py --acc {0} read {1}), напиши коротке ненав\'язливе нагадування, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з «Я чекаю» у панелі)', f.acc, f.id))} />
                {tplBtn(k)}
                <Button key={`fw-later-${f.ck}`} plain label={tr('Відкласти')} onPress={async () => { await hide(f.ck, 'follow', nextWorkday10()); $.ui.toast(tr('{0}: покажу {1}', f.name, whenLabel(nextWorkday10() / 1000))) }} />
                <Button key={`fw-drop-${f.ck}`} plain label={tr('Не чекаю')} onPress={() => hide(f.ck, 'follow')} />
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
            {inBub(m.msg.who, short(msgLine(m.msg), 300), `mnb-${k}`, true, m.msg.from ? () => openPerson($, { acc: m.acc, id: Number(m.msg.from), name: m.msg.who }) : undefined)}
            {working(k) ?? (m.answered ? (
              <Box flexDirection="row" columnGap={2}>
                <Text color={C.sent}>{tr('✓ ти вже писав після цього')}</Text>
                <Button key={`mn-hide-${k}`} plain dimColor label={tr('сховати')} onPress={() => hide(m.ck, `mention:${m.msg.id}`)} />
              </Box>
            ) : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`mn-reply-${k}`} label={tr('Відповісти')} variant="primary" onPress={() => ask(k,
                  tr('Підготуй драфт відповіді в Telegram у групі {0} ({1}), реплаєм на повідомлення {2} від {3}: «{4}». ', m.name, chatRef(m), m.msg.id, m.msg.who, short(msgLine(m.msg), 400))
                  + tr('Перечитай гілку (tg.py --acc {0} thread {1} {2}), покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (зі «Згадок» у панелі)', m.acc, m.id, m.msg.id))} />
                {tplBtn(k)}
                <Button key={`mn-dg-${k}`} plain label={tr('Дайджест групи')} onPress={() => digest(m)} />
                <Button key={`mn-seen-${k}`} plain label={tr('Прочитано')} onPress={() => hide(m.ck, `mention:${m.msg.id}`)} />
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
                <Text color={C.warn}>{ask2 === 'cancel' ? tr('Скасувати це повідомлення для {0}? Воно не піде.', c.name) : tr('Надіслати {0} просто зараз, не чекаючи {1}?', c.name, whenLabel(s.at))}</Text>
                <Box flexDirection="row" columnGap={1}>
                  <Button key={`sc-yes-${k}`} label={ask2 === 'cancel' ? tr('Так, скасувати') : tr('Так, надіслати')} variant="primary" onPress={async () => {
                    await patch({ confirm: undefined })
                    await act(k, s.acc, ask2 === 'cancel' ? tr('скасовую') : tr('надсилаю'), [ask2 === 'cancel' ? 'unschedule' : 'send-now', s.chat, ...s.ids.map(String)],
                      ask2 === 'cancel' ? tr('Скасовано: {0}', c.name) : tr('Надіслано: {0}', c.name), () => loadScheduled($))
                  }} />
                  <Button key={`sc-no-${k}`} label={tr('Ні')} onPress={() => patch({ confirm: undefined })} />
                </Box>
              </Box>
            ) : (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key={`sc-now-${k}`} label={tr('Надіслати зараз')} onPress={() => patch({ confirm: `now:${k}` })} />
                <Button key={`sc-cancel-${k}`} plain label={tr('Скасувати')} onPress={() => patch({ confirm: `cancel:${k}` })} />
              </Box>
            ))}
          </Box>
        )
      }

      // ---- «Чати»: every work chat, the newest first; a press unfolds its actions ----
      const chatRow = (c: ChatItem) => {
        const k = `c-${c.ck}`
        const open = !!ds.open?.[k]
        const who = c.last.out ? tr('Ти: ') : c.kind === 'group' ? `${c.last.who}: ` : ''
        const toggle = () => update($, dash, x => ({ ...x, open: { ...(x.open ?? {}), [k]: !x.open?.[k] } }))
        const zero = () => update($, dash, x => ({ ...x, chats: x.chats.map(y => (y.ck === c.ck ? { ...y, unread: 0 } : y)) }))
        return (
          <Box key={`ch-${c.ck}`} flexDirection="column" paddingX={1} paddingTop={1}>
            <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
              <Box flexShrink={1}>
                <Button key={`ch-t-${c.ck}`} plain onPress={toggle}>
                  {vip.has(c.ck) ? <Text color={C.mention}>★ </Text> : null}<Text bold color={C.accent}>{short(c.name, Math.max(12, cols - 22))}</Text>{c.kind === 'group' ? <Text color={C.sub}>{tr(' · група')}</Text> : null}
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
                {!c.last.out ? <Button key={`ch-draft-${c.ck}`} label={tr('Драфт відповіді')} variant="primary" onPress={() => ask(k,
                  tr('Підготуй драфт відповіді в Telegram для {0} ({1}). Перечитай чат (tg.py --acc {2} read {3}), відповідай реплаями, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з «Чатів» у панелі)', c.name, chatRef(c), c.acc, c.id))} /> : null}
                {tplBtn(k)}
                {c.kind === 'dm' ? <Button key={`ch-p-${c.ck}`} plain label={tr('Картка')} onPress={() => openPerson($, c)} /> : null}
                <Button key={`ch-dg-${c.ck}`} plain label={tr('Дайджест')} onPress={() => digest(c)} />
                {c.unread ? <Button key={`ch-read-${c.ck}`} plain label={tr('Прочитано')} onPress={() => act(k, c.acc, tr('позначаю'), ['mark-read', String(c.id)], tr('{0}: прочитано', c.name), zero)} /> : null}
                <Button key={`ch-mute-${c.ck}`} plain label={tr('Без звуку')} onPress={() => act(k, c.acc, tr('вимикаю звук'), ['mute', String(c.id)], tr('{0}: без звуку', c.name))} />
                <Button key={`ch-arch-${c.ck}`} plain label={tr('В архів')} onPress={() => act(k, c.acc, tr('архівую'), ['archive', String(c.id)], tr('{0}: в архіві', c.name))} />
                <Button key={`ch-tg-${c.ck}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, c)} />
                <Button key={`ch-vip-${c.ck}`} plain dimColor label={vip.has(c.ck) ? tr('★ важливий') : tr('☆ важливий')} onPress={() => toggleVip($, c.ck, c.last.id)} />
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
            {titleRow(hit.name, `${ago(hit.msg.ts * 1000)}${accLabel(hit.acc)}`, vip.has(hit.ck), '', `nm-h-${k}`, personOf(hit))}
            <Text color={C.text} maxLines={3}><Text color={hit.msg.out ? C.outMeta : C.accent}>{hit.msg.out ? tr('Ти') : hit.msg.who}: </Text>{short(cut, 300)}</Text>
            {working(k) ?? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {!hit.msg.out ? <Button key={`hit-reply-${k}`} plain label={tr('Відповісти')} onPress={() => ask(k,
                  tr('Підготуй драфт відповіді в Telegram для {0} ({1}) на повідомлення {2} від {3}: «{4}». ', hit.name, chatRef(hit), hit.msg.id, hit.msg.who, short(text, 400))
                  + tr('Перечитай чат (tg.py --acc {0} thread {1} {2}), покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з пошуку в панелі)', hit.acc, hit.id, hit.msg.id))} /> : null}
                <Button key={`hit-dg-${k}`} plain label={tr('Дайджест')} onPress={() => digest(hit)} />
                <Button key={`hit-tg-${k}`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, hit, hit.msg.id)} />
              </Box>
            )}
          </Box>
        )
      }

      // ---- The person card: takes the pane while it is open ----
      const pv = await read($, person)
      if (pv.open) {
        const d = pv.data
        const close = () => update($, person, x => ({ ...x, open: false }))
        const head = (
          <Box flexDirection="row" justifyContent="space-between" columnGap={1} backgroundColor={C.headBg} paddingX={1}>
            <Box flexShrink={1}><Text bold color={C.text} wrap="truncate">{d?.name ?? pv.name ?? tr('Людина')}{d?.role ? <Text color={C.sub}> · {d.role}</Text> : null}</Text></Box>
            <Box flexShrink={0}><Button key="pv-close" plain dimColor label={tr('✕ закрити')} onPress={close} /></Box>
          </Box>
        )
        if (pv.state !== 'ok' || !d) {
          return (
            <Box flexDirection="column">
              {head}
              <Box paddingX={1} paddingTop={1}>{pv.state === 'loading' ? <Text color={C.sub}>{tr('↻ збираю все про людину з робочих чатів…')}</Text> : <Text color={C.warn}>{pv.error ?? tr('не вдалося прочитати')}</Text>}</Box>
            </Box>
          )
        }
        const c: DashChat = { ck: d.ck, acc: d.acc, id: d.id, name: d.name, kind: 'dm', scope: d.scope ?? '', username: d.username }
        const k = `p-${d.ck}`
        const sec = (key: string, title: string, right?: any) => (
          <Box key={key} flexDirection="row" justifyContent="space-between" paddingX={1} paddingTop={1}>
            <Text bold color={C.sub}>{title}</Text>
            {right ?? null}
          </Box>
        )
        const meta = [d.username ? `@${d.username}` : '', d.scopeTitle ?? '', tr('акаунт {0}', accountLabel(d.acc))].filter(Boolean).join(' · ')
        const slow = (d.rt_me ?? 0) > 4 * 3600
        const speed: string[] = []
        if (d.rt_me != null) speed.push(tr('ти відповідаєш за ~{0}', dur(d.rt_me)))
        if (d.rt_them != null) speed.push(tr('тобі за ~{0}', dur(d.rt_them)))
        const refresh = async () => {
          try { await $.store.set(`about:${d.ck}`, { last: -1, items: [] }) } catch { /* asked anyway */ }
          await update($, person, x => ({ ...x, aboutState: 'loading' as const }))
          void aboutPerson($, d)
        }
        const hanging: any[] = []
        if (d.waiting.length) {
          const last = d.waiting[d.waiting.length - 1] as DashMsg
          hanging.push(
            <Box key="pv-w" flexDirection="column">
              <Text color={C.warn}>{tr('● чекає на тебе')}{d.waiting.length > 1 ? ` · ${d.waiting.length}` : ''} · {ago(last.ts * 1000)}</Text>
              {inBub(d.name, short(msgLine(last), 240), 'pv-wb', false)}
              {working(`${k}-r`) ?? (
                <Box flexDirection="row" columnGap={2}>
                  <Button key="pv-reply" label={tr('Драфт відповіді')} variant="primary" onPress={() => ask(`${k}-r`,
                    tr('Підготуй драфт відповіді в Telegram для {0} ({1}). Перечитай чат (tg.py --acc {2} read {3}), відповідай реплаями, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з картки людини в панелі)', d.name, chatRef(c), d.acc, d.id))} />
                </Box>
              )}
            </Box>,
          )
        }
        if (d.iwait) {
          const m = d.iwait
          hanging.push(
            <Box key="pv-i" flexDirection="column" paddingTop={hanging.length ? 1 : 0}>
              <Text color={C.sub}>{tr('○ ти чекаєш відповіді · ')}{ago(m.ts * 1000)}</Text>
              {outBub(short(msgLine(m), 200), `${hhmm(m.ts * 1000)} ✓`, 'pv-ib', 2)}
              {working(`${k}-f`) ?? (
                <Box flexDirection="row" columnGap={2}>
                  <Button key="pv-ping" plain label={tr('Нагадати')} onPress={() => ask(`${k}-f`,
                    tr('Підготуй драфт нагадування в Telegram для {0} ({1}). Я писав {2} тому: «{3}», відповіді немає. ', d.name, chatRef(c), ago(m.ts * 1000), short(msgLine(m), 400))
                    + tr('Перечитай чат (tg.py --acc {0} read {1}), напиши коротке ненав\'язливе нагадування, покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з картки людини в панелі)', d.acc, d.id))} />
                </Box>
              )}
            </Box>,
          )
        }
        d.mentions.forEach((m, n) => hanging.push(
          <Text key={`pv-m-${n}`} color={C.text} wrap="truncate"><Text color={C.mention}>@ </Text><Text color={C.sub}>{m.chat}: </Text>{msgLine(m.msg)}</Text>,
        ))
        return (
          <Box flexDirection="column">
            {head}
            <Box flexDirection="column" paddingX={1}>
              <Text color={C.sub} wrap="truncate">{meta}</Text>
              {d.note ? <Text color={C.text}>{d.note}</Text> : null}
              <Text color={C.sub}>{d.last ? tr('востаннє {0} тому · ', ago(d.last * 1000)) : ''}{tr('за 30 днів: вхідних ')}{d.in30}{tr(', твоїх ')}{d.out30}</Text>
              {speed.length ? <Text color={slow ? C.warn : C.sub}>{speed.join(' · ')}</Text> : null}
            </Box>

            {sec('pv-h', tr('ЩО ВИСИТЬ'))}
            <Box flexDirection="column" paddingX={1}>
              {hanging.length ? hanging : <Text color={C.sent}>{tr('Нічого не висить ✓')}</Text>}
            </Box>

            {sec('pv-a', tr('ПРО ЩО ГОВОРИЛИ'), pv.aboutState === 'loading' ? <Text color={C.sub}>{tr('↻ Claude читає…')}</Text> : <Button key="pv-a-re" plain dimColor label="↻" onPress={refresh} />)}
            <Box flexDirection="column" paddingX={1}>
              {pv.aboutState === 'error' ? <Text color={C.warn}>{tr('Не вийшло підсумувати, спробуй ↻')}</Text> : null}
              {pv.aboutState === 'ok' && !(pv.about ?? []).length ? <Text color={C.sub}>{tr('За місяць переписки немає.')}</Text> : null}
              {(pv.about ?? []).map((t, n) => <Box key={`pv-ab-${n}`} flexDirection="row"><Text color={C.sub}>• </Text><Box flexShrink={1}><Text color={C.text}>{t}</Text></Box></Box>)}
            </Box>

            {d.tasks.length && d.ticket_url ? sec('pv-t', tr('ЗАДАЧІ')) : null}
            {d.tasks.length && d.ticket_url ? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1}>
                {d.tasks.map(t => <Button key={`pv-t-${t}`} plain label={t} onPress={() => openUrl($, ticketLink(d.ticket_url ?? '', t))} />)}
              </Box>
            ) : null}

            {d.groups.length ? sec('pv-g', tr('СПІЛЬНІ ГРУПИ')) : null}
            {d.groups.length ? (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1}>
                {d.groups.map(g => <Text key={`pv-g-${g.ck}`} color={C.text}>{g.name}<Text color={C.sub}> {g.n}</Text></Text>)}
              </Box>
            ) : null}

            {sec('pv-s', tr('СТИЛЬ ДРАФТІВ'))}
            <Box flexDirection="column" paddingX={1}>
              {d.style.length ? d.style.map((n, i) => (
                <Box key={`pv-s-${i}`} flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1} flexDirection="row"><Text color={C.sub}>• </Text><Box flexShrink={1}><Text color={C.text}>{n}</Text></Box></Box>
                  <Button key={`pv-s-del-${i}`} plain dimColor label="✕" onPress={() => dropStyleNote($, d.ck, n)} />
                </Box>
              )) : <Text color={C.sub}>{tr('Поки порожньо. Те, що ти правиш у драфтах для цієї людини, стане тут нотатками, і Claude писатиме вже так.')}</Text>}
            </Box>

            <Box flexDirection="column" paddingX={1} paddingTop={1}>
              {working(`${k}-w`) ?? (
                <Input key={`pv-write-${d.ck}`} label={tr('Написати')} placeholder={tr('про що? Enter, і Claude зробить драфт')} submitLabel={tr('драфт')}
                  onSubmit={(v: string) => (v.trim() ? ask(`${k}-w`,
                    tr('Підготуй драфт повідомлення в Telegram для {0} ({1}): {2}. Перечитай чат (tg.py --acc {3} read {4}), покажи драфт у панелі Telegram Desk; надсилаю лише після мого погодження. (з картки людини в панелі)', d.name, chatRef(c), v.trim(), d.acc, d.id)) : undefined)} />
              )}
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                <Button key="pv-tg" plain label="↗ Telegram" onPress={() => openInTelegram($, c)} />
                {d.dm ? <Button key="pv-vip" plain dimColor label={vip.has(d.ck) ? tr('★ важливий') : tr('☆ важливий')} onPress={() => toggleVip($, d.ck, d.recent.slice(-1)[0]?.id ?? 0)} /> : null}
              </Box>
            </Box>
          </Box>
        )
      }

      // ---- the frame ----
      const scopeName = ib.scopeTitle || (ib.scope && ib.scope !== 'all' ? ib.scope : tr('усі робочі'))
      const openMentions = ds.mentions.filter(m => !m.answered)
      const waiting = [...ib.items].sort((a, b) => Number(vip.has(b.ck)) - Number(vip.has(a.ck)))
      const st = ds.stats
      const day: string[] = []
      if (st?.answered) day.push(tr('відповів у {0} {1}', st.answered, plural(st.answered, tr('чаті'), tr('чатах'), tr('чатах'))))
      if (st?.sent) day.push(tr('надіслав {0}', st.sent))
      if (st?.rt_today != null) day.push(tr('відповідь за ~{0}', dur(st.rt_today)))
      const dayLine = day.length ? tr('Сьогодні {0}', day.join(', ')) : st?.rt_week != null ? tr('Сьогодні ще без відповідей · за тиждень відповідаєш за ~{0}', dur(st.rt_week)) : ''
      const openAccounts = async (login?: string) => {
        await update($, accounts, x => ({ ...x, open: true }))
        if (login) void startLogin($, login); else void loadAccounts($)
      }
      const lastDone = list.slice(-1)[0]
      const recent = lastDone && lastDone.doneAt && Date.now() - lastDone.doneAt < 15 * 60e3 ? lastDone : undefined
      const TABS: [DashTab, string, number][] = [
        ['home', tr('Огляд'), 0], ['wait', tr('Чекають'), waiting.length], ['follow', tr('Я чекаю'), ds.follow.length], ['mentions', tr('Згадки'), openMentions.length],
        ['scheduled', tr('Заплановано'), ds.scheduled.length], ['chats', tr('Чати'), 0], ['search', tr('Пошук'), 0], ['templates', tr('Шаблони'), 0],
      ]
      const empty = (text: string, sub = '') => (
        <Box flexDirection="column" paddingX={1} paddingY={1}>
          <Text color={C.sent}>{text}</Text>
          {sub ? <Text color={C.sub}>{sub}</Text> : null}
        </Box>
      )
      const compact = (key: string, name: string, right: string, text: string, star: boolean, primary: any, onName?: () => unknown) => (
        <Box key={key} flexDirection="column" paddingX={1}>
          {titleRow(name, right, star, '', `${key}-nm`, onName)}
          <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
            <Box flexShrink={1}><Text color={C.text} wrap="truncate">{text}</Text></Box>
            <Box flexShrink={0}>{primary}</Box>
          </Box>
        </Box>
      )
      const meetCard = (m: Meeting) => {
        const k = `mt-${m.key}`
        const at = kyivToSec(m.start)
        const add = async () => {
          await meetingDone($, m.key, 'added')
          $.ui.toast(tr('Передав Claude: {0}', short(m.title, 50)))
          await $.prompt.submit({
            asUser: true,
            text: tr('Додай у мій календар зустріч, про яку домовились у Telegram: «{0}», {1} ({2} за Києвом, {3} хв)', m.title, whenLabel(at), m.start, m.minutes)
              + tr('{0}{1}. Чат: {2} ({3}){4}. ', m.link ? tr(', посилання {0}', m.link) : '', m.place ? tr(', місце: {0}', m.place) : '', m.name, chatRef(m), m.quote ? tr(', погодили так: «{0}»', m.quote) : '')
              + tr('Перевір накладки й чи такої події ще немає; в описі хто, про що, чат TG і посилання на дзвінок або «посилання чекаємо». (з домовлених зустрічей у панелі Telegram Desk)'),
          })
        }
        return (
          <Box key={k} flexDirection="column" paddingX={1}>
            {titleRow(m.title, whenLabel(at))}
            <Text color={C.sub} wrap="truncate">{m.name}{m.link ? tr(' · є посилання') : m.place ? ` · ${m.place}` : ''}{m.quote ? ` · «${m.quote}»` : ''}</Text>
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              <Button key={`${k}-add`} label={tr('Додати в календар')} variant="primary" onPress={add} />
              <Button key={`${k}-no`} plain label={tr('Не те')} onPress={() => meetingDone($, m.key, 'hidden')} />
              <Button key={`${k}-tg`} plain dimColor label="↗ Telegram" onPress={() => openInTelegram($, m)} />
            </Box>
          </Box>
        )
      }
      const home = () => {
        const parts: any[] = []
        const meets = ds.meetings ?? []
        if (meets.length) {
          parts.push(heading('hd-mt', tr('ДОМОВИЛИСЬ ПРО ЗУСТРІЧ'), 0, 'home'))
          meets.slice(0, 3).forEach(m => parts.push(meetCard(m)))
        }
        if (waiting.length) {
          parts.push(heading('hd-w', tr('ЧЕКАЮТЬ НА ТЕБЕ'), waiting.length, 'wait'))
          waiting.slice(0, 3).forEach(i => parts.push(compact(`hw-${i.ck}`, i.name, `${ago(i.last.ts * 1000)}${accLabel(i.acc)}`, `${i.kind === 'group' ? `${i.last.who}: ` : ''}${msgLine(i.last)}`, vip.has(i.ck),
            busy[i.ck] && !stale(i.ck) ? <Text color={C.warn}>…</Text> : <Button key={`hw-d-${i.ck}`} plain label={tr('Драфт')} onPress={() => draftFor(i)} />, personOf(i))))
        }
        if (ds.follow.length) {
          parts.push(heading('hd-f', tr('Я ЧЕКАЮ ВІДПОВІДІ'), ds.follow.length, 'follow'))
          ds.follow.slice(0, 3).forEach(f => parts.push(compact(`hf-${f.ck}`, f.name, tr('{0} тиша', ago(f.since * 1000)), tr('Ти: {0}', msgLine(f.last)), vip.has(f.ck),
            <Button key={`hf-go-${f.ck}`} plain label={tr('Нагадати')} onPress={() => patch({ tab: 'follow' })} />, () => openPerson($, f))))
        }
        if (openMentions.length) {
          parts.push(heading('hd-m', tr('ЗГАДКИ'), openMentions.length, 'mentions'))
          openMentions.slice(0, 3).forEach(m => parts.push(compact(`hm-${m.ck}-${m.msg.id}`, m.name, ago(m.msg.ts * 1000), `${m.msg.who}: ${msgLine(m.msg)}`, vip.has(m.ck),
            <Button key={`hm-go-${m.ck}-${m.msg.id}`} plain label={tr('Відкрити')} onPress={() => patch({ tab: 'mentions' })} />)))
        }
        if (ds.scheduled.length) {
          parts.push(heading('hd-s', tr('ЗАПЛАНОВАНО'), ds.scheduled.length, 'scheduled'))
          ds.scheduled.slice(0, 3).forEach(s => parts.push(compact(`hs-${s.acc}-${s.ids.join('-')}`, s.name || s.chat, whenLabel(s.at), s.text.replace(/\s+/g, ' '), false,
            <Button key={`hs-go-${s.acc}-${s.ids.join('-')}`} plain dimColor label="→" onPress={() => patch({ tab: 'scheduled' })} />)))
        }
        if (!parts.length) return empty(tr('Усе чисто ✓'), tr('Ніхто не чекає, ти нікого не чекаєш, згадок без відповіді немає.'))
        return <Box flexDirection="column">{parts}</Box>
      }
      const body = () => {
        if (ds.tab === 'wait') return waiting.length ? <Box flexDirection="column">{waiting.map(waitCard)}</Box> : empty(tr('Ніхто не чекає на відповідь ✓'), tr('Драфти з\'являться тут, коли попросиш Claude відповісти. Сюди потрапляють чати з папки Telegram «Робота» (назву й сфери задає config.json) і всі чати окремого робочого акаунта.'))
        if (ds.tab === 'follow') return ds.follow.length ? <Box flexDirection="column">{ds.follow.map(followCard)}</Box> : empty(tr('Ти нікого не чекаєш ✓'), tr('Тут з\'являються особисті чати, де ти писав останнім і тобі не відповіли за добу.'))
        if (ds.tab === 'mentions') return ds.mentions.length ? <Box flexDirection="column">{[...openMentions, ...ds.mentions.filter(m => m.answered)].map(mentionCard)}</Box> : empty(tr('Згадок за тиждень немає ✓'))
        if (ds.tab === 'scheduled') return ds.scheduled.length ? <Box flexDirection="column">{ds.scheduled.map(schedCard)}</Box> : empty(tr('Нічого не заплановано'), tr('Коли Claude відкладає відправку (вибір «Коли» в драфті або тихі години клієнта), повідомлення стоїть тут до свого часу.'))
        if (ds.tab === 'chats') return (
          <Box flexDirection="column">
            <Box paddingX={1} paddingTop={1}><Text color={C.sub}>{tr('Робочі чати, нові вгорі. Натисни назву, щоб відкрити дії.')}</Text></Box>
            {ds.chats.map(chatRow)}
          </Box>
        )
        if (ds.tab === 'search') return (
          <Box flexDirection="column">
            <Box flexDirection="column" paddingX={1} paddingTop={1}>
              <Input key="dash-q" label={tr('Пошук')} placeholder={tr('слово, ім\'я, номер задачі (Enter)')} submitLabel={tr('знайти')} autoFocus value={ds.query ?? ''}
                onInput={(v: string) => { typed.q = v }} onSubmit={(v: string) => runSearch(v || typed.q)} />
              <Text color={C.sub}>{ds.searching ? tr('↻ шукаю…') : ds.results ? tr('{0} у робочих чатах за 30 днів', ds.results.length ? tr('Знайдено {0}{1}', ds.results.length, ds.results.length >= 30 ? '+' : '') : tr('Нічого не знайшов')) : tr('Шукає в локальній копії робочих чатів за 30 днів, в Telegram нічого не йде.')}</Text>
            </Box>
            {(ds.results ?? []).map(hitRow)}
          </Box>
        )
        if (ds.tab === 'templates') return (
          <Box flexDirection="column">
            {templates.length ? null : <Box paddingX={1} paddingTop={1}><Text color={C.sub}>{tr('Шаблонів ще немає. Збережи відповідь, яку пишеш найчастіше, і вона буде під рукою в кожному чаті.')}</Text></Box>}
            {templates.map(t => (
              <Box key={`tp-${t.id}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={C.accent} wrap="truncate">{t.title}</Text></Box>
                  {ds.confirm === `tpl:${t.id}`
                    ? <Box flexDirection="row" columnGap={1}><Button key={`tp-yes-${t.id}`} plain label={tr('так, видалити')} onPress={() => saveTemplates($, templates.filter(x => x.id !== t.id)).then(() => patch({ confirm: undefined }))} /><Button key={`tp-no-${t.id}`} plain dimColor label={tr('ні')} onPress={() => patch({ confirm: undefined })} /></Box>
                    : <Button key={`tp-del-${t.id}`} plain dimColor label="✕" onPress={() => patch({ confirm: `tpl:${t.id}` })} />}
                </Box>
                {outBub(t.text, tr('шаблон'), `tpb-${t.id}`)}
              </Box>
            ))}
            <Box flexDirection="column" marginX={1} marginTop={1} width={Math.min(cols - 2, 56)} borderStyle="round" borderColor={C.line} paddingX={1}>
              <Text bold color={C.text}>{tr('Новий шаблон')}</Text>
              <Input key="tpl-title" label={tr('назва')} placeholder={tr('напр. «Отримав, гляну»')} onInput={(v: string) => { typed.title = v }} onSubmit={(v: string) => { typed.title = v }} />
              <Input key="tpl-text" label={tr('текст')} rows={3} placeholder={tr('{ім\'я}, дякую! Гляну сьогодні й повернуся з відповіддю.')} submitLabel={tr('зберегти')}
                onInput={(v: string) => { typed.text = v }}
                onSubmit={async (v: string) => {
                  typed.text = v
                  const text = typed.text.trim(), title = typed.title.trim() || short(text, 28)
                  if (!text) return
                  await saveTemplates($, [...templates, { id: `t${Date.now().toString(36)}`, title, text }])
                  typed.title = ''; typed.text = ''
                  $.ui.toast(tr('Шаблон «{0}» збережено', title))
                }} />
              <Text color={C.sub}>{tr('{ім\'я}')}{tr(' стане іменем співрозмовника. Шаблон відкривається як звичайний драфт: правиш, вибираєш час, тиснеш «Надіслати».')}</Text>
            </Box>
            <Box flexDirection="column" paddingX={1} paddingTop={1}>
              <Text bold color={C.sub}>{tr('СТИЛЬ ДРАФТІВ')}</Text>
              <Text color={C.sub}>{tr('Claude вчиться на твоїх правках: що ти змінюєш у драфтах, стає нотатками для наступних. Нотатки окремої людини в її картці.')}</Text>
              {(ds.common ?? []).length ? (ds.common ?? []).map((n, k) => (
                <Box key={`cs-${k}`} flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1} flexDirection="row"><Text color={C.sub}>• </Text><Box flexShrink={1}><Text color={C.text}>{n}</Text></Box></Box>
                  <Button key={`cs-del-${k}`} plain dimColor label="✕" onPress={() => dropStyleNote($, '*', n)} />
                </Box>
              )) : <Text color={C.sub}>{tr('Загальних нотаток ще немає.')}</Text>}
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
              <Text color={dbusy.sync ? C.warn : C.sub}>{dbusy.sync || (ib.synced ? tr('синк {0}', hhmm(ib.synced * 1000)) : '')}</Text>
              <Button key="dash-sync" plain dimColor label="↻" onPress={() => syncNow($)} />
            </Box>
          </Box>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1}>
            {av.list.map(a => {
              const live = a.session && a.authorized !== false
              const n = ds.unread[a.name] ?? 0
              return (
                <Button key={`chip-${a.name}`} plain onPress={() => openAccounts(live ? undefined : a.name)}>
                  <Text color={live ? C.sent : C.sub}>{live ? '●' : '○'}</Text><Text color={live ? C.text : C.sub}> {accountLabel(a.name)}</Text>{live && n ? <Text color={C.sub}> · {n} {plural(n, tr('новий'), tr('нових'), tr('нових'))}</Text> : null}{!live ? <Text color={C.accent}>{tr(' · увійти')}</Text> : null}
                </Button>
              )
            })}
            <Button key="chip-add" plain dimColor label={tr('+ додати')} onPress={async () => { await update($, accounts, x => ({ ...x, open: true, adding: true, error: undefined })) }} />
          </Box>
          {dayLine ? <Box paddingX={1}><Text color={C.sub} wrap="truncate">{dayLine}</Text></Box> : null}
          {recent ? (
            <Box paddingX={1}>
              <Text color={recent.status === 'sent' ? C.sent : C.sub} wrap="truncate">
                {recent.status === 'sent' ? tr('✓ Надіслано: {0} о {1}', recent.chat, hhmm(recent.doneAt as number)) : tr('Драфт для {0} скасовано', recent.chat)}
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
          {ib.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>{tr('робочі чати не прочитались: ')}{ib.error ?? ''}</Text></Box> : null}
          {ib.state === 'loading' && !ib.items.length && ds.state === 'loading' ? <Box paddingX={1}><Text color={C.sub}>{tr('↻ читаю робочі чати…')}</Text></Box> : null}
          {body()}
        </Box>
      )
    }

    const setStatus = (id: string, status: Draft['status']) =>
      update($, drafts, l => l.map(d => (d.id === id ? { ...d, status, doneAt: status === 'cancelled' ? Date.now() : d.doneAt } : d)))

    const send = async (d: Draft) => {
      await setStatus(d.id, 'sending')
      const when = d.sendAt && d.sendAt !== 'now'
        ? tr(' Відправити відкладено: {0} (за Києвом).', d.sendAt)
        : d.schedule && d.sendAt === 'now' ? tr(' Відправити зараз, без відкладення.') : ''
      const body = d.edited
        ? tr('\nТекст змінено в панелі, надсилай рівно так:\n{0}', d.messages.map((m, i) => `${d.messages.length > 1 ? `${i + 1}) ` : ''}${m.text}`).join('\n'))
        : ''
      if (d.local) {
        const texts = d.messages.map((m, i) => `${d.messages.length > 1 ? `${i + 1}) ` : ''}${m.text}`).join('\n')
        await $.prompt.submit({
          asUser: true,
          text: tr('Надсилай драфт для {0} (погоджено кнопкою в панелі Telegram Desk; це мій шаблон, ти його ще не бачив): акаунт {1}, chat {2}', d.chat, d.account, d.target)
            + tr('{0}. Перечитай чат перед відправкою.{1}\nНадсилай рівно так:\n{2}', d.replyToId ? tr(', реплаєм на повідомлення {0}', d.replyToId) : '', when, texts),
        })
        return
      }
      await $.prompt.submit({ text: tr('Надсилай драфт для {0} (погоджено кнопкою в панелі Telegram Desk).{1}{2}', d.chat, when, body), asUser: true })
    }
    const regen = async (d: Draft) => {
      const c = (comments.get(d.id) ?? '').trim()
      comments.delete(d.id)
      await setStatus(d.id, 'regenerating')
      if (c) void learnStyle($, d, c)
      await $.prompt.submit({
        text: tr('Перегенеруй драфт для {0}{1} (з панелі Telegram Desk).', d.chat, c ? `: ${c}` : ''),
        asUser: true,
      })
    }
    const cancel = async (d: Draft) => {
      await setStatus(d.id, 'cancelled')
      await update($, notes, n => [...n, `The user cancelled the Telegram draft for ${d.chat} in the TG draft pane: do not send it.`])
      $.ui.toast(tr('Драфт для {0} скасовано', d.chat))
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
      const label = r.voice ? tr('🎤 Голосове {0}', r.voice) : r.file ? `📎 ${r.file}` : ''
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
                  <Text bold color={r.out ? C.text : C.accent} wrap="truncate">{r.reply.from || tr('Повідомлення')}</Text>
                  <Text color={r.out ? C.outMeta : C.sub} wrap="truncate">{r.reply.text.replace(/\s+/g, ' ')}</Text>
                </Box>
              </Box>
            ) : null}
            {rows && Image ? <Image source={{ file: r.thumb, format: 'png' }} columns={inner} rows={rows} alt={tr('Фото')} /> : r.photo ? <Text color={C.outMeta}>{tr('🖼 Фото')}</Text> : null}
            {r.voice ? <Text color={r.out ? C.outMeta : C.accent}>{tr('🎤 Голосове ')}{r.voice}</Text> : null}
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
      if (await once()) { $.ui.toast(tr('Відкриваю {0}', f.name)); return }
      $.ui.toast(tr('Не вдалося відкрити {0}', f.name))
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
            <Button key={`open-${key}`} plain dimColor label={tr('⤢ Переглянути ({0})', f.size ?? f.name)} onPress={() => openFile(f)} />
          </Box>
        )
      }
      const badge = f.kind === 'audio' ? ' ♪ ' : f.kind === 'photo' ? 'IMG' : f.kind === 'video' ? ' ▶ ' : (f.ext || 'file').slice(0, 4).toUpperCase()
      const sub = f.missing ? tr('файл не знайдено') : [f.size, f.duration].filter(Boolean).join(' · ')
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
      if (d.status === 'sent') return <Text color={C.sent}>{tr('✓ Надіслано о ')}{hhmm(d.doneAt ?? Date.now())}</Text>
      if (d.status === 'cancelled') return <Text color={C.sub}>{tr('Скасовано, нічого не надіслано')}</Text>
      if (d.status === 'sending') return <Text color={C.warn}>{tr('Погоджено. Claude перечитує чат і надсилає…')}</Text>
      if (d.status === 'regenerating') return <Text color={C.warn}>{tr('Claude переписує драфт…')}</Text>
      const patch = (p: Partial<Draft>) => update($, drafts, l => l.map(x => (x.id === d.id ? { ...x, ...p } : x)))
      const applyEdits = async () => {
        const texts = d.messages.map((m, i) => edits.get(`${d.id}:${i}`) ?? m.text)
        d.messages.forEach((_, i) => edits.delete(`${d.id}:${i}`))
        const changed = texts.some((t, i) => t !== d.messages[i]?.text)
        await patch({
          editing: false,
          edited: d.edited || changed,
          original: d.original ?? (changed ? d.messages.map(m => m.text) : undefined),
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
                submitLabel={tr('зберегти')}
                autoFocus={i === 0 ? true : undefined}
                onInput={(v: string) => { edits.set(`${d.id}:${i}`, v) }}
                onSubmit={(v: string) => { edits.set(`${d.id}:${i}`, v); void applyEdits() }}
              />
            ))}
            <Box flexDirection="row" gap={1}>
              <Button key={`save-${d.id}`} label={tr('Зберегти правки')} variant="primary" onPress={applyEdits} />
              <Button key={`noedit-${d.id}`} label={tr('Без змін')} onPress={() => { d.messages.forEach((_, i) => edits.delete(`${d.id}:${i}`)); return patch({ editing: false }) }} />
            </Box>
          </Box>
        )
      }
      return (
        <Box flexDirection="column" gap={0}>
          <Box flexDirection="row" gap={1} flexWrap="wrap">
            <Button key={`send-${d.id}`} label={d.sendAt && d.sendAt !== 'now' ? tr('Надіслати {0}', d.sendAt) : tr('Надіслати')} variant="primary" hotkey={first ? '1' : undefined} autoFocus={first ? true : undefined} onPress={() => send(d)} />
            <Button key={`edit-${d.id}`} label={tr('✎ Редагувати')} hotkey={first ? '4' : undefined} onPress={() => patch({ editing: true })} />
            <Button key={`regen-${d.id}`} label={tr('Перегенерувати')} hotkey={first ? '2' : undefined} onPress={() => regen(d)} />
            <Button key={`cancel-${d.id}`} label={tr('Скасувати')} hotkey={first ? '3' : undefined} onPress={() => cancel(d)} />
          </Box>
          <Select
            key={`when-${d.id}`}
            label={tr('Коли:')}
            options={scheduleOptions(d.schedule)}
            value={d.sendAt ?? (d.schedule || 'now')}
            onSelect={(v: string) => patch({ sendAt: v })}
          />
          {d.edited ? <Text color={C.warn}>{tr('✎ текст змінено тобою, піде рівно так')}</Text> : null}
          <Input
            key={`comment-${d.id}`}
            placeholder={tr('що змінити (Enter = перегенерувати)')}
            submitLabel={tr('перегенерувати')}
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
              {d.historyState === 'loading' ? <Box justifyContent="center" marginBottom={1}><Text color={C.sub}>{tr('↻ підтягую чат…')}</Text></Box> : null}
              {d.historyState === 'error' ? <Box justifyContent="center" marginBottom={1}><Text color={C.warn}>{tr('чат не підтягнувся')}{d.historyError ? `: ${d.historyError}` : ''}{tr(' · ↻ спробувати ще')}</Text></Box> : null}
              {d.messages.map((m, i) => outBubble(d, m, i, i === d.messages.length - 1))}
              {d.translation ? (
                <Box alignSelf="flex-end" width={bubbleMax} marginTop={0}>
                  <Text color={C.sub} italic>{tr('переклад: ')}{d.translation}</Text>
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
        {(call.texts.length ? call.texts : [tr('(текст у команді)')]).map((t, i) => (
          <Box key={`t${i}`} alignSelf="flex-end" width={bw} backgroundColor={C.outBg} paddingX={1} marginTop={i ? 1 : 0}>
            <Text color={C.text}>{inline(Text, t, C.text)}</Text>
          </Box>
        ))}
        <Text color={sched ? C.warn : C.sent}>{sched ? tr('🕓 Заплановано на {0}', sched) : tr('✓ Надіслано')} · id {ids.join(', ')}</Text>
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
