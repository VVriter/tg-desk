import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AccountRow, Accounts, ChatRow, Draft, DraftMessage, FileInfo, Inbox, InboxItem, Incoming, QrLogin } from '../types'

// A pane beside the chat that draws each Telegram draft the way the chat will
// show it (Telegram's dark theme), with Send / Regenerate / Cancel.
// The buttons never send anything themselves: they hand the user's decision to
// Claude as the user's own prompt, and Claude runs the usual tg-chat flow (re-read the
// chat, then tg.py send). A tg.py send seen in Bash marks the draft as sent.

const PANE = 'tg-draft'
const TOOL = 'show'

const drafts = atom({ plugin: 'tg-draft', key: 'drafts' } as const, [], { shape: 'drafts-3' })
const notes = atom({ plugin: 'tg-draft', key: 'notes' } as const, [], { shape: 'notes-1' })
const inbox = atom({ plugin: 'tg-draft', key: 'inbox' } as const, { state: 'loading', at: 0, items: [] } as Inbox, { shape: 'inbox-1' })

const accounts = atom({ plugin: 'tg-draft', key: 'accounts' } as const, { open: false, state: 'idle', list: [] } as Accounts, { shape: 'accounts-1' })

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

// Where the tg-chat skill's scripts (tg.py, tgwork.py) live: $TG_CHAT_SCRIPTS, else the skill beside this
// plugin (the layout of the repository), else the skill installed in ~/.claude/skills.
let scriptsDir = ''
async function scripts($: any): Promise<{ tg: string; work: string }> {
  if (!scriptsDir) {
    const fromEnv = await scriptsEnv($)
    if (fromEnv) scriptsDir = fromEnv.replace(/\/+$/, '')
    else {
      try { if (!root) root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { /* no root */ }
      const home = await homeDir($)
      const candidates = [root ? `${root}/../skills/tg-chat/scripts` : '', home ? `${home}/.claude/skills/tg-chat/scripts` : ''].filter(Boolean)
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

async function loadInbox($: any): Promise<void> {
  try {
    const { work } = await scripts($)
    const r = await $.process.run(['python3', '-I', work, 'waiting', '--json', '--cwd', sessionCwd || '/'], { cwd: '/tmp', timeoutMs: 20000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `код ${r.exitCode}`).trim().split('\n').slice(-1)[0])
    const d = JSON.parse(r.stdout || '{}')
    await update($, inbox, (x): Inbox => ({ ...x, state: 'ok', error: undefined, at: Date.now(), synced: d.synced, scope: d.scope, scopeTitle: d.scopeTitle, items: d.items ?? [] }))
  } catch (err) {
    await update($, inbox, (x): Inbox => ({ ...x, state: 'error', error: String((err as Error)?.message ?? err).slice(0, 140), at: Date.now() }))
  }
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
    await update($, accounts, x => ({ ...x, state: 'ok' as const, list }))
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

const isActive = (d: Draft) => d.status === 'pending' || d.status === 'sending' || d.status === 'regenerating'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try { root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '' } catch { root = '' }
    sessionCwd = String((e as any).cwd ?? '')
    await fitColours($)
    try {
      if (!inboxTimer) inboxTimer = $.clock.every(3 * 60e3, () => { void loadInbox($) })
      $.clock.after(2000, () => { void loadInbox($) })
    } catch { inboxTimer = null }
    await $.tool.register({
      name: TOOL,
      isDeferred: false,
      description: [
        'Shows a Telegram draft to the user in the "TG драфт" pane, drawn as Telegram will show it, with buttons',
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
    await $.command.register({ name: 'tg-draft', description: 'Показати панель TG-драфтів' })
    await $.command.register({ name: 'tg-accounts', description: 'Акаунти Telegram: підключити за QR, вийти, додати' })
    return next(e)
  })

  on('command.run', { command: 'tg-draft' }, async $ => {
    void loadInbox($)
    await $.ui.open({ id: PANE, title: 'TG драфт', backgroundColor: C.chatBg, columns: 56, placement: 'widget' })
    return { text: 'Панель TG-драфтів відкрита.' }
  })

  on('command.run', { command: 'tg-accounts' }, async $ => {
    await update($, accounts, x => ({ ...x, open: true }))
    void loadAccounts($)
    await $.ui.open({ id: PANE, title: 'TG драфт', backgroundColor: C.chatBg, columns: 56, placement: 'widget' })
    return { text: 'Акаунти Telegram відкриті в панелі TG-драфтів.' }
  })

  on('tool.run', { tool: `mcp__tg-draft__${TOOL}` as any }, async ($: any, e: any) => {
    const draft = toDraft(e as unknown as Record<string, unknown>)
    if (typeof draft === 'string') return { deny: `tg-draft: ${draft}` }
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
    const opened = await $.ui.open({ id: PANE, title: 'TG драфт', backgroundColor: C.chatBg, columns: 56, placement: 'widget' })
    return {
      result: opened.isPlaced
        ? `Draft for ${draft.chat} is shown in the TG draft pane. Wait for the user: a button press arrives as the user's prompt.${missing.length ? ` Missing files: ${missing.join(', ')}` : ''}`
        : `Draft stored; the pane is not placed (${'reason' in opened ? opened.reason : 'narrow terminal'}). The user can open it with /tg-draft.`,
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
      const stateOf = (a: AccountRow): { text: string; color: string; on: boolean } =>
        !a.session ? { text: 'не підключено', color: C.sub, on: false }
          : a.error ? { text: `не перевірився: ${short(a.error, 60)}`, color: C.warn, on: true }
            : a.authorized === false ? { text: 'сесія не активна, підключи знову', color: C.warn, on: false }
              : { text: [a.who, a.username ? `@${a.username}` : '', a.phone].filter(Boolean).join(' · ') || 'підключено', color: C.sent, on: true }
      const hms = (ms: number) => { try { return new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/Kyiv' }).format(ms) } catch { return hhmm(ms) } }
      return (
        <Box flexDirection="column" backgroundColor={C.chatBg}>
          <Box flexDirection="row" justifyContent="space-between" backgroundColor={C.headBg} paddingX={1}>
            <Text bold color={C.text}>Акаунти Telegram</Text>
            <Box flexDirection="row" gap={1}>
              <Button key="acc-refresh" plain dimColor label="↻" onPress={() => loadAccounts($)} />
              <Button key="acc-back" plain dimColor label="← назад" onPress={close} />
            </Box>
          </Box>
          {av.state === 'loading' && !av.list.length ? <Box paddingX={1}><Text color={C.sub}>↻ перевіряю сесії…</Text></Box> : null}
          {av.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>акаунти не прочитались: {av.error ?? ''}</Text></Box> : null}
          {av.state !== 'error' && av.error ? <Box paddingX={1}><Text color={C.warn}>{av.error}</Text></Box> : null}
          {av.busy ? <Box paddingX={1}><Text color={C.warn}>{av.busy}</Text></Box> : null}
          {av.list.map(a => {
            const st = stateOf(a)
            const mine = lg?.acc === a.name ? lg : undefined
            return (
              <Box key={`acc-${a.name}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={C.accent} wrap="truncate">{st.on ? '● ' : '○ '}{a.name}{a.label && a.label !== a.name ? ` · ${a.label}` : ''}</Text></Box>
                  <Box flexShrink={0}><Text color={C.sub}>{a.scope ? `сфера ${a.scope}` : 'змішаний'}</Text></Box>
                </Box>
                <Text color={st.color} wrap="truncate">{st.text}</Text>
                {mine ? (
                  <Box flexDirection="column" paddingTop={1}>
                    {mine.phase === 'starting' ? <Text color={C.sub}>↻ прошу код у Telegram…</Text> : null}
                    {mine.phase === 'qr' && mine.rows ? (
                      <Box flexDirection="column">
                        <Text color={C.text}>Telegram → Налаштування → Пристрої → Підключити пристрій:</Text>
                        <Box flexDirection="column" alignSelf="flex-start" marginTop={1} marginBottom={1}>
                          {mine.rows.map((row, k) => <Text key={`qr-${k}`} color="#000000" backgroundColor="#ffffff">{row}</Text>)}
                        </Box>
                        <Text color={C.sub}>{mine.expires ? `код діє до ${hms(mine.expires)}, далі оновиться сам` : ''}</Text>
                      </Box>
                    ) : null}
                    {mine.phase === 'password' ? (
                      <Box flexDirection="column">
                        <Text color={C.warn}>Код прийнято. Увімкнено двоетапну перевірку: введи хмарний пароль.</Text>
                        <Text color={C.sub}>Пароль видно, поки набираєш; він іде лише в Telegram і ніде не зберігається.</Text>
                        <Input
                          key={`pw-${a.name}`}
                          placeholder="хмарний пароль (Enter)"
                          submitLabel="увійти"
                          autoFocus
                          onSubmit={async (v: string) => {
                            if (!loginChild || !v) return
                            await update($, accounts, x => ({ ...x, login: x.login ? { ...x.login, phase: 'checking' as const } : x.login }))
                            try { await $.process.send({ token: loginChild, text: `${v}\n` }) } catch { /* the reader reports the exit */ }
                          }}
                        />
                      </Box>
                    ) : null}
                    {mine.phase === 'checking' ? <Text color={C.sub}>↻ перевіряю пароль…</Text> : null}
                    {mine.phase === 'ok' ? <Text color={C.sent}>✓ Підключено{mine.text ? `: ${mine.text}` : ''}</Text> : null}
                    {mine.phase === 'error' ? <Text color={C.warn}>Не вдалося: {mine.text ?? ''}</Text> : null}
                    {mine.phase === 'ok' || mine.phase === 'error'
                      ? <Button key={`lg-done-${a.name}`} plain label="Закрити" onPress={() => patchA({ login: undefined })} />
                      : <Button key={`lg-stop-${a.name}`} plain label="Скасувати вхід" onPress={async () => { await stopLogin($); await patchA({ login: undefined }) }} />}
                  </Box>
                ) : av.confirm === `logout:${a.name}` || av.confirm === `remove:${a.name}` ? (
                  <Box flexDirection="column">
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
                  <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                    {!st.on ? <Button key={`qr-${a.name}`} label="Підключити за QR" variant="primary" onPress={() => startLogin($, a.name)} /> : null}
                    {a.session ? <Button key={`out-${a.name}`} plain label="Вийти" onPress={() => patchA({ confirm: `logout:${a.name}` })} /> : null}
                    {av.list.length > 1 ? <Button key={`rm-${a.name}`} plain label="Прибрати" onPress={() => patchA({ confirm: `remove:${a.name}` })} /> : null}
                  </Box>
                )}
              </Box>
            )
          })}
          <Box flexDirection="column" paddingX={1} paddingTop={1}>
            {av.adding ? (
              <Box flexDirection="column">
                <Text color={C.sub}>Назва латиницею (shop, team-2). Далі підключиш його за QR.</Text>
                <Input
                  key="acc-new"
                  placeholder="назва акаунта (Enter)"
                  submitLabel="додати"
                  autoFocus
                  onSubmit={async (v: string) => {
                    const name = v.trim().toLowerCase()
                    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name)) { await patchA({ error: 'назва: латинські малі літери, цифри, - і _, до 24 знаків' }); return }
                    if (await accountCmd($, `додаю ${name}…`, ['account-add', name])) { await patchA({ adding: false }); void startLogin($, name) }
                  }}
                />
                <Button key="acc-new-no" plain label="Не додавати" onPress={() => patchA({ adding: false, error: undefined })} />
              </Box>
            ) : <Button key="acc-add" label="+ Додати акаунт" onPress={() => patchA({ adding: true, error: undefined })} />}
            <Text color={C.sub}>Сесії лежать у теці налаштувань tg-chat; кожна дає повний доступ до акаунта.</Text>
          </Box>
        </Box>
      )
    }

    if (active.length === 0) {
      const ib = await read($, inbox)
      const busy = ib.busy ?? {}
      const setBusy = (ck: string, v?: string) => {
        if (v) busySince.set(ck, Date.now()); else busySince.delete(ck)
        return update($, inbox, x => ({ ...x, busy: { ...(x.busy ?? {}), [ck]: v ?? '' } }))
      }
      const stale = (ck: string) => Date.now() - (busySince.get(ck) ?? 0) > 5 * 60e3
      const target = (i: InboxItem) => String(i.id)
      const draftFor = async (i: InboxItem) => {
        await setBusy(i.ck, 'чекаю драфт від Claude…')
        const tail = [...i.before, i.last].map(m => `${m.who} ${hhmm(m.ts * 1000)}: «${msgLine(m)}»`).join('; ')
        await $.prompt.submit({
          asUser: true,
          text: `Підготуй драфт відповіді в Telegram для ${i.name} (акаунт ${i.acc}, chat ${target(i)}${i.username ? `, @${i.username}` : ''}${i.kind === 'group' ? ', група: реплаєм на повідомлення до мене' : ''}). `
            + `Чекає ${i.n} повідомл.: ${tail}. Перечитай чат (tg.py --acc ${i.acc} read ${target(i)}), відповідай реплаями, покажи драфт у панелі TG-драфтів; надсилаю лише після мого погодження. (з вхідних у панелі TG-драфтів)`,
        })
      }
      const react = async (i: InboxItem) => {
        await setBusy(i.ck, 'ставлю 👍…')
        try {
          const uv = await findUv($)
          const { tg } = await scripts($)
          const r = await $.process.run([uv, 'run', '-q', '--with', 'telethon>=1.40', 'python', '-I', tg, '--acc', i.acc, 'react', target(i), String(i.last.id), '👍'], { cwd: '/tmp', timeoutMs: 120000 })
          if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `код ${r.exitCode}`).trim().split('\n').slice(-1)[0])
          $.ui.toast(`👍 ${i.name}`)
          await setBusy(i.ck)
          await dismissChat($, i.ck)
        } catch (err) {
          await setBusy(i.ck, `👍 не вдалося: ${String((err as Error)?.message ?? err).slice(0, 80)}`)
        }
      }
      const lastDone = list.slice(-1)[0]
      const recent = lastDone && lastDone.doneAt && Date.now() - lastDone.doneAt < 15 * 60e3 ? lastDone : undefined
      const scopeName = ib.scopeTitle || (ib.scope && ib.scope !== 'all' ? ib.scope : 'усі робочі')
      return (
        <Box flexDirection="column" backgroundColor={C.chatBg}>
          {recent ? (
            <Box paddingX={1}>
              <Text color={recent.status === 'sent' ? C.sent : C.sub} wrap="truncate">
                {recent.status === 'sent' ? `✓ Надіслано: ${recent.chat} о ${hhmm(recent.doneAt as number)}` : `Драфт для ${recent.chat} скасовано`}
              </Text>
            </Box>
          ) : null}
          <Box flexDirection="row" justifyContent="space-between" backgroundColor={C.headBg} paddingX={1}>
            <Text bold color={C.text}>Чекають на тебе{ib.items.length ? ` · ${ib.items.length}` : ''}</Text>
            <Box flexDirection="row" gap={1}>
              <Text color={C.sub}>{scopeName}</Text>
              <Button key="inbox-refresh" plain dimColor label="↻" onPress={() => loadInbox($)} />
              <Button key="inbox-accounts" plain dimColor label="⚙ акаунти" onPress={async () => { await update($, accounts, x => ({ ...x, open: true })); void loadAccounts($) }} />
            </Box>
          </Box>
          {ib.state === 'error' ? <Box paddingX={1}><Text color={C.warn}>вхідні не прочитались: {ib.error ?? ''}</Text></Box> : null}
          {ib.state === 'loading' && !ib.items.length ? <Box paddingX={1}><Text color={C.sub}>↻ читаю робочі чати…</Text></Box> : null}
          {ib.state === 'ok' && !ib.items.length ? (
            <Box flexDirection="column" paddingX={1} paddingY={1}>
              <Text color={C.sent}>Ніхто не чекає на відповідь ✓</Text>
              <Text color={C.sub}>Драфти з'являться тут, коли попросиш Claude відповісти.</Text>
            </Box>
          ) : null}
          {ib.items.map(i => {
            const full = msgLine(i.last)
            const all = i.msgs?.length ? i.msgs : [...i.before, i.last]
            const folds = full.length > 220 || all.length > 1 || full.includes('\n')
            const open = !!ib.open?.[i.ck]
            const toggle = () => update($, inbox, x => ({ ...x, open: { ...(x.open ?? {}), [i.ck]: !x.open?.[i.ck] } }))
            const bubble = (m: { id: number; ts: number; who: string; text: string; media: string }, whole: boolean) => {
              const body = whole ? `${m.media ? `[${m.media}] ` : ''}${m.text || ''}`.trim() : short(msgLine(m), 220)
              return (
                <Box key={`ibm-${i.ck}-${m.id}${whole ? '-f' : ''}`} flexDirection="column" alignSelf="flex-start" width={widthForInbox(body, cols)} backgroundColor={C.inBg} paddingX={1} marginBottom={whole ? 1 : 0}>
                  {i.kind === 'group' || m.who !== i.name ? <Text bold color={C.accent} wrap="truncate">{m.who}</Text> : null}
                  <Text color={C.text}>{inline(Text, body, C.text)}</Text>
                  {whole ? <Box justifyContent="flex-end"><Text color={C.sub}>{hhmm(m.ts * 1000)}</Text></Box> : null}
                </Box>
              )
            }
            return (
              <Box key={`ib-${i.ck}`} flexDirection="column" paddingX={1} paddingTop={1}>
                <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
                  <Box flexShrink={1}><Text bold color={C.accent} wrap="truncate">{i.name}{i.kind === 'group' ? ' 👥' : ''}{i.n > 1 ? ` · ${i.n}` : ''}</Text></Box>
                  <Box flexShrink={0}><Text color={C.sub}>{ago(i.last.ts * 1000)}{i.acc !== 'personal' ? ` · ${accountLabel(i.acc)}` : ''}</Text></Box>
                </Box>
                {open ? all.map(m => bubble(m, true)) : bubble(i.last, false)}
                {busy[i.ck] && !stale(i.ck) ? <Text color={C.warn}>{busy[i.ck]}</Text> : (
                  <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                    <Button key={`ib-draft-${i.ck}`} label="Драфт відповіді" variant="primary" onPress={() => draftFor(i)} />
                    <Button key={`ib-like-${i.ck}`} label="👍" onPress={() => react(i)} />
                    {folds ? <Button key={`ib-open-${i.ck}`} plain label={open ? '▴ згорнути' : `▾ повністю${all.length > 1 ? ` (${all.length})` : ''}`} onPress={toggle} /> : null}
                    <Button key={`ib-skip-${i.ck}`} plain label="Не треба" onPress={() => dismissChat($, i.ck)} />
                    <Button key={`ib-later-${i.ck}`} plain label="Нагадай завтра" onPress={async () => { await dismissChat($, i.ck, nextWorkday10()); $.ui.toast(`${i.name}: нагадаю ${hhmm(nextWorkday10())}`) }} />
                  </Box>
                )}
              </Box>
            )
          })}
          <Box paddingX={1} paddingTop={1}><Text color={C.sub}>{ib.synced ? `копія чатів на ${hhmm(ib.synced * 1000)}, оновлюється кожні 10 хв` : ''}</Text></Box>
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
      await $.prompt.submit({ text: `Надсилай драфт для ${d.chat} (погоджено кнопкою в панелі TG-драфтів).${when}${body}`, asUser: true })
    }
    const regen = async (d: Draft) => {
      const c = (comments.get(d.id) ?? '').trim()
      comments.delete(d.id)
      await setStatus(d.id, 'regenerating')
      await $.prompt.submit({
        text: `Перегенеруй драфт для ${d.chat}${c ? `: ${c}` : ''} (з панелі TG-драфтів).`,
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
      <Box flexDirection="column" backgroundColor={C.chatBg}>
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
