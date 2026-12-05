export type Quote = { author: string; text: string }

/** An attachment as meta.py describes it; `thumb` is a PNG for photos and videos. */
export type FileInfo = {
  path: string
  name: string
  ext: string
  kind: 'photo' | 'video' | 'audio' | 'doc'
  size?: string
  duration?: string
  thumb?: string
  w?: number
  h?: number
  missing?: boolean
}

/** One message of a draft: its text (a caption when it carries files), the files, the message it quotes. */
export type DraftMessage = { text: string; replyTo?: Quote; files?: FileInfo[] }

/** A message of the other side, drawn above the draft for context. */
export type Incoming = { from: string; text: string; time?: string }

/** One message of the chat as `tg.py read --json` gives it; `photo` is its saved path once downloaded. */
export type ChatRow = {
  id: number
  out: boolean
  from: string
  time: string
  date: string
  text: string
  reply?: { id: number; from: string; text: string }
  voice?: string
  transcript?: string
  photo?: boolean | string
  thumb?: string
  w?: number
  h?: number
  file?: string
}

export type DraftStatus = 'pending' | 'sending' | 'sent' | 'cancelled' | 'regenerating'

export type Draft = {
  id: string
  /** The chat as the user sees it: a name or a title. */
  chat: string
  /** What tg.py takes as the chat: a contacts-book key, @username or id. */
  target?: string
  /** An account of the tg-chat skill: 'personal', 'work' or another name from its config.json. */
  account: string
  messages: DraftMessage[]
  incoming?: Incoming[]
  /** The Ukrainian translation of a draft written in another language. */
  translation?: string
  /** A scheduled send, as text ("пн 10:00"). */
  schedule?: string
  status: DraftStatus
  /** The chat's latest messages, read by the pane itself through tg.py. */
  history?: ChatRow[]
  historyState?: 'loading' | 'ok' | 'error'
  historyError?: string
  /** The texts are being edited in the pane. */
  editing?: boolean
  /** The user changed a text in the pane: Claude must send exactly these texts. */
  edited?: boolean
  /** When to send, picked in the pane: 'now' or a label like 'пн 10:00'. */
  sendAt?: string
  createdAt: number
  doneAt?: number
  /** Made in the pane from a template, not by Claude: the send prompt carries the chat, the account and the text. */
  local?: boolean
  /** The message a local draft answers (tg.py --reply-to). */
  replyToId?: number
  /** The texts as Claude wrote them, kept at the user's first edit: what they changed teaches the next drafts. */
  original?: string[]
}

/** A message as tgwork.py keeps it (the local copy of the work chats). */
export type InboxMsg = { id: number; ts: number; who: string; text: string; media: string }

/** A work chat whose last messages wait for the user's answer (tgwork.py waiting). */
export type InboxItem = {
  ck: string
  acc: string
  id: number
  name: string
  kind: 'dm' | 'group' | 'channel'
  /** A scope name from the tg-chat config. */
  scope: string
  username?: string | null
  n: number
  since: number
  last: InboxMsg
  before: InboxMsg[]
  /** Every waiting message (up to 12), full text, for the unfolded view. */
  msgs?: InboxMsg[]
}

export type Inbox = { state: 'loading' | 'ok' | 'error'; error?: string; at: number; synced?: number; scope?: string; scopeTitle?: string; items: InboxItem[]; busy?: Record<string, string>; open?: Record<string, boolean> }

/** An account of the tg-chat skill as `tg.py accounts --json --check` gives it. */
export type AccountRow = {
  name: string
  label: string
  scope: string
  /** Its session file exists. */
  session: boolean
  /** Telegram still accepts the session (absent when not checked). */
  authorized?: boolean
  who?: string
  username?: string
  /** Masked: +380•••••••67. */
  phone?: string
  error?: string
  /** It can be removed from the list. */
  extra?: boolean
}

/** A login by QR code running in the pane (`tg.py login --qr --json`). */
export type QrLogin = {
  acc: string
  phase: 'starting' | 'qr' | 'password' | 'checking' | 'ok' | 'error'
  /** The QR code as text rows of half blocks. */
  rows?: string[]
  /** When this code stops working, ms. */
  expires?: number
  text?: string
}

/** The accounts screen of the pane. */
export type Accounts = {
  open: boolean
  state: 'idle' | 'loading' | 'ok' | 'error'
  error?: string
  list: AccountRow[]
  login?: QrLogin
  /** `${action}:${name}` waiting for a second press (logout, remove). */
  confirm?: string
  adding?: boolean
  busy?: string
  /** First run: no account is connected yet, the pane offers to connect one. */
  welcome?: boolean
  /** telegram.env has no API keys yet: the wizard asks for them first. */
  needApi?: boolean
}

/** A message of the local copy, as the dashboard gets it (tgwork.py dash). */
export type DashMsg = { id: number; ts: number; who: string; text: string; media: string; reply_to?: number | null; out?: boolean; from?: number | null }

/** A work chat as the dashboard names it. */
export type DashChat = { ck: string; acc: string; id: number; name: string; kind: 'dm' | 'group' | 'channel'; scope: string; username?: string | null }

/** «Я чекаю»: the user wrote last in a DM, a day to three weeks ago. */
export type FollowItem = DashChat & { last: DashMsg; since: number }

/** An @mention of the user or a reply to them in a group, a week back. */
export type MentionItem = DashChat & { msg: DashMsg; answered: boolean }

/** A chat of the «Чати» tab: its last message and the unread count at the last sync. */
export type ChatItem = DashChat & { unread: number; last: DashMsg; today: number }

/** A message tg.py scheduled and that is still to go (tg.py scheduled --json). */
export type Scheduled = { acc: string; chat: string; name: string; ids: number[]; at: number; text: string; files: string[] }

export type DashStats = { sent: number; answered: number; rt_today: number | null; rt_week: number | null; waiting: number }

/** A reply template, kept across sessions in $.store. */
export type Template = { id: string; title: string; text: string }

export type DashTab = 'home' | 'wait' | 'follow' | 'mentions' | 'scheduled' | 'chats' | 'search' | 'templates'

/** The dashboard: what the pane shows when no draft waits for a decision. */
export type Dash = {
  tab: DashTab
  state: 'loading' | 'ok' | 'error'
  error?: string
  follow: FollowItem[]
  mentions: MentionItem[]
  chats: ChatItem[]
  scheduled: Scheduled[]
  unread: Record<string, number>
  stats?: DashStats
  /** Rows unfolded in a list, by key. */
  open?: Record<string, boolean>
  /** A row whose template picker is open. */
  pick?: string
  /** `${action}:${key}` waiting for a second press. */
  confirm?: string
  /** A row's work in progress, by key. */
  busy?: Record<string, string>
  /** Chats marked important (★). */
  vip?: string[]
  templates?: Template[]
  query?: string
  searching?: boolean
  results?: (DashChat & { msg: DashMsg })[]
  /** Calls and meetings agreed in the chats, judged by the model, not yet in the calendar. */
  meetings?: Meeting[]
  /** Style notes for every chat, learned from the user's edits (tgwork.py style). */
  common?: string[]
}

/** A call or meeting both sides agreed on in a chat (tgwork.py meetings, judged by the model). */
export type Meeting = DashChat & {
  key: string
  lastId: number
  title: string
  /** Kyiv local time, YYYY-MM-DDTHH:MM. */
  start: string
  minutes: number
  link?: string
  place?: string
  /** The message that settled it. */
  quote?: string
}

/** Everything about one person from the local copy (tgwork.py person). */
export type PersonData = {
  ck: string
  acc: string
  id: number
  name: string
  username?: string | null
  scope?: string | null
  dm: boolean
  role?: string | null
  note?: string | null
  key?: string | null
  last: number
  in30: number
  out30: number
  /** Median seconds the user takes to answer them, and they the user (DM). */
  rt_me: number | null
  rt_them: number | null
  waiting: DashMsg[]
  iwait: DashMsg | null
  mentions: { chat: string; ck: string; msg: DashMsg }[]
  groups: { ck: string; name: string; n: number }[]
  tasks: string[]
  recent: DashMsg[]
  theirs: (DashMsg & { chat: string; ck: string })[]
  /** Draft style notes for this chat, learned from the user's edits. */
  style: string[]
  /** config.json "ticket_url": a ticket key becomes a link; empty hides the tickets. */
  ticket_url?: string
  scopeTitle?: string
}

/** The person card: opened from a name in the dashboard. */
export type Person = {
  open: boolean
  state: 'loading' | 'ok' | 'error'
  error?: string
  name?: string
  data?: PersonData
  /** What they talked about lately, a few lines from the model. */
  about?: string[]
  aboutState?: 'loading' | 'ok' | 'error'
}


declare module 'claude-code' {
  interface PluginState {
    'tg-desk': {
      drafts: Shaped<Draft[]>
      /** Notes for the model on the user's next prompt (a draft cancelled in the pane). */
      notes: Shaped<string[]>
      /** Work chats waiting for the user's answer: what the pane shows when there is no draft. */
      inbox: Shaped<Inbox>
      /** The accounts screen: the list, a login by QR in progress. */
      accounts: Shaped<Accounts>
      /** The dashboard: follow-ups, mentions, chats, scheduled, search, templates. */
      dash: Shaped<Dash>
      /** The person card. */
      person: Shaped<Person>
    }
  }
}
