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

declare module 'claude-code' {
  interface PluginState {
    'tg-draft': {
      drafts: Shaped<Draft[]>
      /** Notes for the model on the user's next prompt (a draft cancelled in the pane). */
      notes: Shaped<string[]>
      /** Work chats waiting for the user's answer: what the pane shows when there is no draft. */
      inbox: Shaped<Inbox>
    }
  }
}
