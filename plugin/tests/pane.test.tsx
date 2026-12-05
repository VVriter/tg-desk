import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'tg-desk',
  component: 'Pane',
  requestId: 'tg-desk',
  props: { title: 'Telegram Desk', isFocused: false, bodyColumns: 52, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const DRAFT = {
  tool: 'mcp__tg-desk__show',
  chat: 'Марко',
  target: 'марко',
  account: 'work',
  incoming: [{ from: 'Марко', text: 'Глянеш доступи?', time: '21:02' }],
  messages: [{ text: 'Так, підняв на [vault.example.com](https://vault.example.com), інвайт кину', replyTo: { author: 'Марко', text: 'Глянеш доступи?' } }],
}

/** What `tgwork.py dash --json` prints, around the waiting chats of a test. */
function dashOf(scope: string, now: number, waiting: any[], more: any = {}) {
  return { scope, synced: now, waiting, follow: [], mentions: [], chats: [], unread: {}, stats: { sent: 0, answered: 0, rt_today: null, rt_week: null, waiting: waiting.length }, ...more }
}

function engine(on: any, submitted: string[]) {
  on('command.register', () => ({ value: { command: 'tg-desk' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__tg-desk__show' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('tool.call', () => ({ result: { stdout: 'sent id 1', stderr: '' } }))
}

test('a draft is drawn as a Telegram chat with three buttons', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  engine(on, submitted)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call(DRAFT as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^Марко$/ }))?.text).toBe('Марко')
  expect((await ui.find({ type: 'Text', text: /vault\.example/ }))?.text).toContain('vault.example.com')
  expect(await ui.find({ type: 'Button', text: /Надіслати/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /Перегенерувати/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /Скасувати/ })).toBeDefined()

  const send = await ui.find({ type: 'Button', text: /Надіслати/ })
  await ui.press({ key: (send as any).key })
  expect(submitted[0]).toMatch(/^Надсилай драфт для Марко/)
  expect((await ui.find({ type: 'Text', text: /перечитує/ }))).toBeDefined()

  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc work send марко --text "так"' } as any)
  expect((await ui.find({ type: 'Text', text: /Надіслано/ }))).toBeDefined()
  await ui.unmount()
})

test('cancel tells the model on the next prompt', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  engine(on, submitted)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call(DRAFT as any)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const cancel = await ui.find({ type: 'Button', text: /Скасувати/ })
  await ui.press({ key: (cancel as any).key })
  expect(await ui.find({ type: 'Text', text: /Драфт для Марко скасовано/ })).toBeDefined()
  expect(submitted).toEqual([])
  await ui.unmount()
})

test('attachments are drawn as Telegram shows them and open on press', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: string[][] = []
  engine(on, submitted)
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    runs.push(e.argv)
    if (String(e.argv[2]).endsWith('meta.py')) {
      return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify([
        { path: '/d/plan.pdf', name: 'plan.pdf', ext: 'pdf', kind: 'doc', size: '281 KB' },
        { path: '/d/shot.png', name: 'shot.png', ext: 'png', kind: 'photo', size: '1 MB', thumb: '/tmp/t.png', w: 640, h: 800 },
      ]) } }
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ ...DRAFT, messages: [{ text: 'План і скрін', files: ['/d/plan.pdf', '/d/shot.png'] }] } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /PDF/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /281 KB/ }))?.text).toBe('281 KB')
  expect(await ui.find({ type: 'Image' })).toBeDefined()
  const doc = await ui.find({ type: 'Button', text: /plan\.pdf/ })
  await ui.press({ key: (doc as any).key })
  expect(runs.some(a => a[0] === '/mod/bin/open.sh' && a[1] === '/d/plan.pdf')).toBe(true)
  await ui.unmount()
})


test('the chat, an edit and a later time reach Claude as the user approved them', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  engine(on, submitted)
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    if (e.argv.includes('read')) {
      return { value: { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false, stdout: JSON.stringify([
        { id: 1, out: false, from: 'Марко', time: '21:02', date: '2026-12-01', text: 'Глянеш доступи?' },
        { id: 2, out: false, from: 'Марко', time: '21:03', date: '2026-12-01', text: '', voice: '0:24', transcript: 'і ще про резервні коди' },
      ]) } }
    }
    return { value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  }) as any)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call(DRAFT as any)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'refresh-' + ((await ui.find({ type: 'Button', text: /Надіслати/ })) as any).key.slice(5) })
  expect(await ui.find({ type: 'Text', text: /резервні коди/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Голосове 0:24/ })).toBeDefined()

  const sendKey = ((await ui.find({ type: 'Button', text: /Надіслати/ })) as any).key as string
  const id = sendKey.slice(5)
  await ui.press({ key: 'edit-' + id })
  await ui.input({ key: 'edit-' + id + '-0', text: 'Так, інвайт уже на пошті', kind: 'submit' })
  expect(await ui.find({ type: 'Text', text: /змінено тобою/ })).toBeDefined()

  const sel: any = await ui.find({ type: 'Select' })
  const opts = (sel?.props?.options ?? sel?.options ?? []) as { value: string }[]
  await ui.select({ key: 'when-' + id, value: opts.at(-1)?.value ?? 'завтра 10:00' })
  await ui.press({ key: 'send-' + id })
  expect(submitted[0]).toContain('Так, інвайт уже на пошті')
  expect(submitted[0]).toMatch(/відкладено/)
  await ui.unmount()
})

test('a tg.py send in the transcript is drawn as a Telegram card', { options: { language: 'uk' } }, async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'tg-desk',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'tu1',
    props: {
      tool_use_id: 'tu1',
      tool: 'Bash',
      input: { command: `cd ~/x && uv run -q --with "telethon>=1.40" python -I tg.py --acc work send марко --after 5 --pair 2038 "Так, підняв на vault, інвайт кину" --pair 2039 'Двофакторку вмикай одразу'` },
      output: { stdout: '  ↳ 2038 → sent 2040\n  ↳ 2039 → sent 2041\n', stderr: '' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  } as any)
  expect(await ui.find({ type: 'Text', text: /Telegram · марко/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /інвайт кину/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Двофакторку/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Надіслано/ }))?.text).toContain('2040, 2041')
  await ui.unmount()
})

test('pings are drawn apart from the text around them', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  engine(on, submitted)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ ...DRAFT, messages: [{ text: 'Глянь, @example_user, і [Олена](tg://user?id=42) теж, пошта a@b.com' }] } as any)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^@example_user$/ }))?.text).toBe('@example_user')
  expect((await ui.find({ type: 'Text', text: /^Олена$/ }))?.text).toBe('Олена')
  expect(await ui.find({ type: 'Text', text: /^@b$/ })).toBeUndefined()
  await ui.unmount()
})

test('with no draft the pane is the inbox: draft, 👍, hide, remind tomorrow', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: string[][] = []
  const now = Math.floor(Date.now() / 1000)
  const item = (ck: string, name: string, text: string, extra: any = {}) => ({
    ck, acc: 'personal', id: Number(ck.split(':')[1]), name, kind: 'dm', scope: 'job', username: null, n: 1, since: now - 600,
    last: { id: 77, ts: now - 600, who: name, text, media: '' }, before: [], ...extra,
  })
  let items = [
    item('personal:1000001', 'Олена Коваль', 'Напишіть, коли будете на зв’язку, глянемо макет'),
    item('personal:1000002', 'Ірина Бондар', 'демо теж уже дивляться'),
    item('personal:-100777', 'Acme Dev Team', '@example_user глянь плз', { kind: 'group', last: { id: 9, ts: now - 60, who: 'Тарас', text: '@example_user глянь плз', media: '' } }),
  ]
  engine(on, submitted)
  on('process.run', ((_: any, e: any) => {
    runs.push(e.argv)
    const a = e.argv.map(String)
    if (a[0].endsWith('uv') && a[1] === '--version') return { value: { exitCode: 0, stdout: 'uv 0.9', stderr: '' } }
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dash') return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ ...dashOf('job', now, items), scopeTitle: 'Робота' }) } }
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dismiss') { items = items.filter(i => i.ck !== a[4]); return { value: { exitCode: 0, stdout: 'ok', stderr: '' } } }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  await $.session.start({ cwd: '/home/user/code/acme/app', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'tg-desk', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'dash-sync' })
  expect(await ui.find({ type: 'Text', text: /ЧЕКАЮТЬ НА ТЕБЕ/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Робота/ })).toBeDefined()
  await ui.press({ key: 'tab-wait' })
  expect(await ui.find({ type: 'Button', text: /Чекають 3/ })).toBeDefined()
  expect(runs.some(r => r.includes('--cwd') && r.includes('/home/user/code/acme/app'))).toBe(true)

  await ui.press({ key: 'ib-draft-personal:1000001' })
  expect(submitted.at(-1)).toMatch(/Підготуй драфт відповіді в Telegram для Олена Коваль \(акаунт personal, chat 1000001\).*глянемо макет.*лише після мого погодження/s)
  expect(await ui.find({ type: 'Text', text: /чекаю драфт від Claude/ })).toBeDefined()

  await ui.press({ key: 'ib-like-personal:1000002' })
  expect(runs.some(r => r.includes('react') && r.includes('1000002') && r.includes('77') && r.includes('👍'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /демо теж/ })).toBeUndefined()

  await ui.press({ key: 'ib-later-personal:-100777' })
  const later = runs.find(r => r.includes('dismiss') && r.includes('personal:-100777'))
  expect(later).toContain('--until')
  expect(Number(later?.[later.indexOf('--until') + 1])).toBeGreaterThan(now + 3600)
  expect(await ui.find({ type: 'Button', text: /Чекають 1/ })).toBeDefined()

  // a draft takes the pane; once sent to that chat, the chat leaves the inbox
  await $.tool.call({ ...DRAFT, chat: 'Олена Коваль', target: '1000001', account: 'personal' } as any)
  expect(await ui.find({ type: 'Button', text: /Надіслати/ })).toBeDefined()
  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc personal send 1000001 --text "ок, о 15"' } as any)
  expect(runs.some(r => r.includes('dismiss') && r.includes('personal:1000001'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Надіслано: Олена Коваль/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Ніхто не чекає/ })).toBeDefined()
  await ui.unmount()
})

test('an inbox message unfolds in full, every waiting message with its time', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const now = Math.floor(Date.now() / 1000)
  const long = 'Добрий день, дякую за детальний опис! ' + 'Опис проєкту, етапи і строки. '.repeat(6) + 'КІНЕЦЬ ТЕКСТУ'
  const items = [{
    ck: 'work:1000003', acc: 'work', id: 1000003, name: 'Оксана Мельник, Example Studio', kind: 'dm', scope: 'studio', username: null, n: 2, since: now - 900,
    last: { id: 5, ts: now - 600, who: 'Оксана Мельник, Example Studio', text: long, media: '' },
    before: [{ id: 4, ts: now - 900, who: 'Оксана Мельник, Example Studio', text: 'Добрий день!', media: '' }],
    msgs: [{ id: 4, ts: now - 900, who: 'Оксана Мельник, Example Studio', text: 'Добрий день!', media: '' }, { id: 5, ts: now - 600, who: 'Оксана Мельник, Example Studio', text: long, media: '' }],
  }]
  engine(on, submitted)
  on('process.run', ((_: any, e: any) => {
    const a = e.argv.map(String)
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dash') return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ ...dashOf('all', now, items), scopeTitle: 'Робота + Студія' }) } }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  await $.session.start({ cwd: '/home/user', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'dash-sync' })
  await ui.press({ key: 'tab-wait' })
  expect(await ui.find({ type: 'Text', text: /КІНЕЦЬ ТЕКСТУ/ })).toBeUndefined()
  await ui.press({ key: 'ib-open-work:1000003' })
  expect(await ui.find({ type: 'Text', text: /КІНЕЦЬ ТЕКСТУ/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Добрий день!$/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /згорнути/ })).toBeDefined()
  // «чекаю драфт» gives way once the draft for that chat comes
  await ui.press({ key: 'ib-draft-work:1000003' })
  expect(await ui.find({ type: 'Text', text: /чекаю драфт/ })).toBeDefined()
  await $.tool.call({ ...DRAFT, chat: 'Оксана Мельник, Example Studio', target: '1000003', account: 'work' } as any)
  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc work send 999 --text "x"' } as any)
  await ui.press({ key: 'dash-sync' })
  expect(await ui.find({ type: 'Text', text: /чекаю драфт/ })).toBeUndefined()
  await ui.unmount()
})

test('accounts: the list, a QR code drawn in the pane, logout asks twice', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: string[][] = []
  engine(on, submitted)
  const QR = ['       ', ' █▀▀▀█ ', ' █▄▄▄█ ', '       ']
  const pieces: any[] = [
    { stream: 'stdout', text: `${JSON.stringify({ ev: 'qr', text: '', rows: QR, expires: 1900000000 })}\n` },
    { stream: 'stdout', text: `${JSON.stringify({ ev: 'ok', text: '', name: 'Марко', username: 'marko' })}\n` },
    { exit: { code: 0, signal: null } },
  ]
  let gate: (() => void) | null = null
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    runs.push(e.argv)
    const a = e.argv as string[]
    if (a.includes('accounts')) {
      return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify([
        { name: 'personal', label: 'особистий', scope: '', session: true, authorized: true, who: 'Марко', username: 'marko', phone: '+380•••••••67' },
        { name: 'work', label: 'робочий', scope: 'work', session: false },
      ]) } }
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  on('process.open', (() => ({ value: { token: 'child-1' } })) as any)
  on('process.read', (async () => {
    if (pieces.length === 2) await new Promise<void>(res => { gate = res })     // the scan: held until the test lets it through
    return { value: pieces.shift() }
  }) as any)
  on('process.close', (() => ({ value: undefined })) as any)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'tg-accounts', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Акаунти Telegram/ })).toBeDefined()
  const again = await ui.find({ type: 'Button', text: /^↻$/ })          // the list loads in the background: a refresh is awaited
  await ui.press({ key: (again as any).key })
  expect((await ui.find({ type: 'Text', text: /@marko/ }))?.text).toContain('+380•••••••67')
  expect(await ui.find({ type: 'Text', text: /не підключено/ })).toBeDefined()

  const connect = await ui.find({ type: 'Button', text: /Підключити за QR/ })
  await ui.press({ key: (connect as any).key })
  expect((await ui.find({ type: 'Text', text: /█▀▀▀█/ }))?.text).toBe(QR[1])
  expect(runs.length).toBeGreaterThan(0)
  ;(gate as any)?.()
  expect(await ui.find({ type: 'Text', text: /Підключено: Марко @marko/ })).toBeDefined()

  const ok = await ui.find({ type: 'Button', text: /^Готово$/ })
  await ui.press({ key: (ok as any).key })
  const out = await ui.find({ type: 'Button', text: /^Вийти$/ })
  await ui.press({ key: (out as any).key })
  expect(await ui.find({ type: 'Text', text: /Вийти з personal\?/ })).toBeDefined()
  expect(runs.some(a => a.includes('logout'))).toBe(false)
  const yes = await ui.find({ type: 'Button', text: /Так, вийти/ })
  await ui.press({ key: (yes as any).key })
  expect(runs.some(a => a.includes('logout') && a.at(-1) === 'personal')).toBe(true)
  await ui.unmount()
})

test('first account: API keys, then a name, then the QR code', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: { argv: string[]; stdin?: string }[] = []
  engine(on, submitted)
  let keys = false
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    const a = e.argv as string[]
    runs.push({ argv: a, stdin: e.init?.stdin })
    if (a.includes('setup')) {
      if (a.includes('--status')) return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ api: keys }) } }
      keys = true
      return { value: { exitCode: 0, stderr: '', stdout: 'ok' } }
    }
    if (a.includes('accounts')) return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify([{ name: 'personal', label: 'особистий', scope: '', session: false, extra: true }]) } }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  on('process.open', (() => ({ value: { token: 'child-2' } })) as any)
  on('process.read', (() => new Promise(() => {})) as any)
  on('process.close', (() => ({ value: undefined })) as any)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'tg-accounts', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const again = await ui.find({ type: 'Button', text: /^↻$/ })
  await ui.press({ key: (again as any).key })
  const add = await ui.find({ type: 'Button', text: /Додати акаунт/ })
  await ui.press({ key: (add as any).key })
  expect(await ui.find({ type: 'Text', text: /Ключі застосунку Telegram/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /● Ключі/ })).toBeDefined()

  await ui.input({ key: 'api-id', text: '1234567', kind: 'change' } as any)
  await ui.input({ key: 'api-hash', text: '0123456789abcdef0123456789abcdef', kind: 'change' } as any)
  const next = await ui.find({ type: 'Button', text: /^Далі$/ })
  await ui.press({ key: (next as any).key })
  const saved = runs.find(r => r.argv.includes('setup') && !r.argv.includes('--status'))
  expect(saved?.stdin).toBe('1234567\n0123456789abcdef0123456789abcdef\n')
  expect(saved?.argv.join(' ')).not.toContain('0123456789abcdef')

  expect(await ui.find({ type: 'Text', text: /Який акаунт підключаємо/ })).toBeDefined()
  const pick = await ui.find({ type: 'Button', text: /personal/ })
  await ui.press({ key: (pick as any).key })
  expect(await ui.find({ type: 'Text', text: /Вхід · personal/ })).toBeDefined()
  await ui.unmount()
})

test('dashboard: overview, «я чекаю», a scheduled message asks before it is cancelled, a template draft, search, quick actions', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: string[][] = []
  const now = Math.floor(Date.now() / 1000)
  const waiting = [{
    ck: 'personal:61204310', acc: 'personal', id: 61204310, name: 'Олена Коваль', kind: 'dm', scope: 'job', username: null, n: 1, since: now - 600,
    last: { id: 77, ts: now - 600, who: 'Олена Коваль', text: 'Глянеш форми?', media: '' }, before: [],
  }]
  const follow = [{ ck: 'work:555', acc: 'work', id: 555, name: 'Андрій Клієнт', kind: 'dm', scope: 'studio', username: 'andrii', since: now - 3 * 86400,
    last: { id: 12, ts: now - 3 * 86400, who: 'Я', text: 'Андрію, надсилаю КП, гляньте', media: '', out: true } }]
  const mentions = [{ ck: 'personal:-100900', acc: 'personal', id: -100900, name: 'Dev Team', kind: 'group', scope: 'job', username: null,
    msg: { id: 31, ts: now - 1200, who: 'Марко', text: '@me глянь реліз', media: '' }, answered: false }]
  const chats = [{ ck: 'personal:-100900', acc: 'personal', id: -100900, name: 'Dev Team', kind: 'group', scope: 'job', username: null, unread: 3, today: 4,
    last: { id: 31, ts: now - 1200, who: 'Марко', text: '@me глянь реліз', media: '' } }]
  let sched = [{ acc: 'work', chat: '555', name: 'Андрій Клієнт', ids: [40], at: now + 86400, text: 'Добрий ранок! Нагадую про КП', files: [] }]
  engine(on, submitted)
  on('process.run', ((_: any, e: any) => {
    runs.push(e.argv)
    const a = e.argv.map(String)
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (a[0].endsWith('uv') && a[1] === '--version') return ok('uv 0.9')
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dash') {
      return ok(JSON.stringify(dashOf('all', now, waiting, { follow, mentions, chats, unread: { personal: 2 }, stats: { sent: 5, answered: 2, rt_today: 900, rt_week: 600, waiting: 1 } })))
    }
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'search') {
      return ok(JSON.stringify([{ ck: 'personal:61204310', acc: 'personal', id: 61204310, name: 'Олена Коваль', kind: 'dm', scope: 'job', username: null,
        msg: { id: 70, ts: now - 7200, who: 'Олена Коваль', text: 'форми логіну на тестовому стенді', media: '', out: false } }]))
    }
    if (a.includes('scheduled')) return ok(JSON.stringify(sched))
    if (a.includes('unschedule')) { sched = []; return ok('cancelled [40]') }
    if (a.includes('accounts')) return ok(JSON.stringify([{ name: 'personal', label: 'особистий', scope: '', session: true }, { name: 'work', label: 'робочий', scope: 'studio', session: true }]))
    return ok('')
  }) as any)
  await $.session.start({ cwd: '/home/user', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'tg-desk', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'dash-sync' })

  // overview: four sections, the day in one line, the account strip
  for (const h of [/ЧЕКАЮТЬ НА ТЕБЕ/, /Я ЧЕКАЮ ВІДПОВІДІ/, /ЗГАДКИ/, /ЗАПЛАНОВАНО/]) expect(await ui.find({ type: 'Text', text: h })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Сьогодні відповів/ }))?.text).toMatch(/відповів у 2 чатах, надіслав 5, відповідь за ~15 хв/)
  expect(await ui.find({ type: 'Button', text: /особистий · 2 нових/ })).toBeDefined()

  // «я чекаю»: a reminder is drafted by Claude
  await ui.press({ key: 'tab-follow' })
  await ui.press({ key: 'fw-ping-work:555' })
  expect(submitted.at(-1)).toMatch(/драфт нагадування.*Андрій Клієнт.*акаунт work, chat 555.*КП.*лише після мого погодження/s)

  // a scheduled message: «Скасувати» asks first, then tg.py unschedule
  await ui.press({ key: 'tab-scheduled' })
  await ui.press({ key: 'sc-cancel-s-work-40' })
  expect(runs.some(r => r.includes('unschedule'))).toBe(false)
  expect(await ui.find({ type: 'Text', text: /Скасувати це повідомлення для Андрій Клієнт/ })).toBeDefined()
  await ui.press({ key: 'sc-yes-s-work-40' })
  expect(runs.some(r => r.includes('unschedule') && r.includes('555') && r.includes('40'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Нічого не заплановано/ })).toBeDefined()

  // a template, then a draft from it for a waiting chat: sent only on «Надіслати», verbatim, as a reply
  await ui.press({ key: 'tab-templates' })
  await ui.input({ key: 'tpl-title', text: 'Гляну', kind: 'change' })
  await ui.input({ key: 'tpl-text', text: "{ім'я}, гляну сьогодні й відпишу", kind: 'submit' })
  expect(await ui.find({ type: 'Text', text: /^Гляну$/ })).toBeDefined()
  await ui.press({ key: 'tab-wait' })
  await ui.press({ key: 'tpl-w-personal:61204310' })
  const tid = ((await ui.find({ type: 'Select' })) as any)?.props?.options?.[0]?.value
  await ui.select({ key: 'pick-w-personal:61204310', value: tid })
  expect(await ui.find({ type: 'Text', text: /Олена, гляну сьогодні й відпишу/ })).toBeDefined()
  const sendBtn: any = await ui.find({ type: 'Button', text: /^Надіслати$/ })
  await ui.press({ key: String(sendBtn?.key ?? sendBtn?.props?.key) })
  expect(submitted.at(-1)).toMatch(/Надсилай драфт для Олена Коваль.*шаблон.*акаунт personal, chat 61204310, реплаєм на повідомлення 77.*рівно так:\nОлена, гляну сьогодні й відпишу/s)
  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc personal send 61204310 --reply-to 77 --text "x"' } as any)

  // search over the local copy
  await ui.press({ key: 'tab-search' })
  await ui.input({ key: 'dash-q', text: 'форми', kind: 'submit' })
  expect(runs.some(r => r.includes('search') && r.includes('форми') && r.includes('--literal'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /форми логіну на тестовому стенді/ })).toBeDefined()

  // a chat's quick action: mark read clears its unread pill
  await ui.press({ key: 'tab-chats' })
  expect(await ui.find({ type: 'Text', text: /^ 3 $/ })).toBeDefined()
  await ui.press({ key: 'ch-t-personal:-100900' })
  await ui.press({ key: 'ch-read-personal:-100900' })
  expect(runs.some(r => r.includes('mark-read') && r.includes('-100900'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /^ 3 $/ })).toBeUndefined()
  await ui.unmount()
})

test('person card, a meeting to the calendar, and a draft that learns from the user\'s edit', { options: { language: 'uk' } }, async ($, on) => {
  const submitted: string[] = []
  const runs: string[][] = []
  const asked: string[] = []
  const now = Math.floor(Date.now() / 1000)
  const follow = [{ ck: 'work:555', acc: 'work', id: 555, name: 'Андрій Лід', kind: 'dm', scope: 'studio', username: 'andrii', since: now - 3 * 86400,
    last: { id: 12, ts: now - 3 * 86400, who: 'Я', text: 'Андрію, надсилаю КП, гляньте', media: '', out: true } }]
  const tomorrow = new Date(Date.now() + 86400e3).toISOString().slice(0, 10)
  const cand = [{ ck: 'work:777', acc: 'work', id: 777, name: 'Studio North', kind: 'dm', scope: 'studio', username: null, key: 'work:777:2077', last_id: 2080,
    window: [{ id: 2077, ts: now - 600, when: 'Sat 05.12 13:00', who: 'Я', out: true, text: 'Тоді завтра о 14:00?', media: '' }, { id: 2080, ts: now - 300, when: 'Sat 05.12 13:05', who: 'Studio North', out: false, text: 'Добре, до зустрічі)', media: '' }] }]
  const personData = { ck: 'work:555', acc: 'work', id: 555, name: 'Андрій Лід', username: 'andrii', scope: 'studio', dm: true, role: null, note: 'лід, меблі',
    last: now - 3 * 86400, in30: 4, out30: 6, rt_me: 1200, rt_them: 7200, waiting: [], iwait: follow[0]!.last, mentions: [], groups: [{ ck: 'work:-1', name: 'Furniture UA', n: 3 }],
    tasks: ['PROJ-311'], ticket_url: 'https://tickets.example.com/browse/{key}', recent: [follow[0]!.last], theirs: [], style: ['на ви, без смайлів'] }
  on('command.register', () => ({ value: { command: 'tg-desk' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__tg-desk__show' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', ((_: any, e: any) => { asked.push(`TOAST ${e.text}`); return { value: undefined } }) as any)
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('tool.call', () => ({ result: { stdout: 'sent id 1', stderr: '' } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    runs.push(e.argv)
    const a = e.argv.map(String)
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dash') return ok(JSON.stringify(dashOf('all', now, [], { follow })))
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'meetings') return ok(JSON.stringify(cand))
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'person') return ok(JSON.stringify(personData))
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'style' && a[4] === 'add') {
      return ok(JSON.stringify({ key: 'work:555', name: 'Андрій Лід', edits: [{ ts: now, before: a[a.indexOf('--before') + 1], after: a[a.indexOf('--after') + 1] }], comments: [], notes: [], common: [], others: [] }))
    }
    return ok('[]')
  }) as any)
  on('model.complete', ((_: any, e: any) => {
    asked.push(String(e.prompt))
    const p = String(e.prompt)
    const text = p.includes('домовились') ? JSON.stringify({ agreed: true, title: 'Дзвінок: Studio North, партнерство', start: `${tomorrow}T14:00`, minutes: 30, link: '', place: '', quote: 'Добре, до зустрічі)' })
      : p.includes('БУЛО') ? JSON.stringify({ chat: ['на ви, звертатись на ім\'я'], common: [] })
        : JSON.stringify({ items: ['КП надіслано, чекаємо відповідь'] })
    return { value: { isAnswered: true, text, model: 'sonnet', usage: { inputTokens: 1, outputTokens: 1 } } }
  }) as any)
  await $.session.start({ cwd: '/root', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'tg-desk', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'dash-sync' })
  await new Promise(r => (globalThis as any).setTimeout(r, 50))

  // a meeting agreed in a chat: on the overview, «Додати в календар» hands it to Claude
  expect(runs.some(r => r.includes('meetings'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /ДОМОВИЛИСЬ ПРО ЗУСТРІЧ/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Дзвінок: Studio North, партнерство/ })).toBeDefined()
  await ui.press({ key: 'mt-work:777:2077-add' })
  expect(submitted.at(-1)).toMatch(/Додай у мій календар.*Дзвінок: Studio North, партнерство.*14:00.*Studio North/s)
  expect(await ui.find({ type: 'Text', text: /ДОМОВИЛИСЬ ПРО ЗУСТРІЧ/ })).toBeUndefined()

  // a name opens the person card: what hangs, what they talked about, tasks, style notes
  await ui.press({ key: 'hf-work:555-nm' })
  await new Promise(r => (globalThis as any).setTimeout(r, 50))
  expect(runs.some(r => r.includes('person') && r.includes('work:555'))).toBe(true)
  for (const t of [/ЩО ВИСИТЬ/, /ти чекаєш відповіді/, /ПРО ЩО ГОВОРИЛИ/, /КП надіслано, чекаємо відповідь/, /ЗАДАЧІ/, /СТИЛЬ ДРАФТІВ/, /на ви, без смайлів/, /Furniture UA/]) {
    expect(await ui.find({ type: 'Text', text: t })).toBeDefined()
  }
  await ui.input({ key: 'pv-write-work:555', text: 'чи глянули КП, без тиску', kind: 'submit' })
  expect(submitted.at(-1)).toMatch(/драфт повідомлення в Telegram для Андрій Лід.*акаунт work, chat 555.*чи глянули КП, без тиску/s)
  await ui.press({ key: 'pv-close' })
  expect(await ui.find({ type: 'Text', text: /ЩО ВИСИТЬ/ })).toBeUndefined()

  // the user edits a draft, it goes out: the change becomes a style note
  await $.tool.call({ tool: 'mcp__tg-desk__show', chat: 'Андрій Лід', target: '555', account: 'work', messages: [{ text: 'Привіт! Глянув КП?' }] } as any)
  const id = (((await ui.find({ type: 'Button', text: /Надіслати/ })) as any).key as string).slice(5)
  await ui.press({ key: 'edit-' + id })
  await ui.input({ key: 'edit-' + id + '-0', text: 'Андрію, добрий день! Чи вдалося глянути КП?', kind: 'submit' })
  await ui.press({ key: 'send-' + id })
  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc work send 555 --text "x"' } as any)
  await new Promise(r => (globalThis as any).setTimeout(r, 50))
  const add = runs.find(r => r.includes('style') && r.includes('add'))
  expect(add).toBeDefined()
  expect(add).toContain('Привіт! Глянув КП?')
  expect(add).toContain('Андрію, добрий день! Чи вдалося глянути КП?')
  expect(asked.some(p => p.includes('БУЛО: Привіт! Глянув КП?'))).toBe(true)
  expect(runs.some(r => r.includes('style') && r.includes('set') && r.join(' ').includes('звертатись на ім'))).toBe(true)
  await ui.unmount()
})

test('English by default: the overview, a meeting, the person card, and the prompts the buttons send', async ($, on) => {
  const submitted: string[] = []
  const asked: string[] = []
  const now = Math.floor(Date.now() / 1000)
  const tomorrow = new Date(Date.now() + 86400e3).toISOString().slice(0, 10)
  const waiting = [{ ck: 'work:42', acc: 'work', id: 42, name: 'Dana Client', kind: 'dm', scope: 'studio', username: 'dana', n: 1, since: now - 600,
    last: { id: 9, ts: now - 600, who: 'Dana Client', text: 'Any news on the mockups?', media: 'фото' }, before: [] }]
  const cand = [{ ck: 'work:42', acc: 'work', id: 42, name: 'Dana Client', kind: 'dm', scope: 'studio', username: 'dana', key: 'work:42:7', last_id: 9,
    window: [{ id: 7, ts: now - 900, when: 'Sat 05.12 13:00', who: 'Я', out: true, text: 'Call tomorrow at 11:00?', media: '' }, { id: 8, ts: now - 800, when: 'Sat 05.12 13:02', who: 'Dana Client', out: false, text: 'Works for me', media: '' }] }]
  const personData = { ck: 'work:42', acc: 'work', id: 42, name: 'Dana Client', username: 'dana', scope: 'studio', scopeTitle: 'Studio', dm: true, role: 'client', note: null,
    last: now - 600, in30: 12, out30: 9, rt_me: 900, rt_them: 3600, waiting: [waiting[0]!.last], iwait: null, mentions: [], groups: [], tasks: ['PROJ-12'], recent: [waiting[0]!.last], theirs: [], style: [] }
  on('command.register', () => ({ value: { command: 'tg-desk' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__tg-desk__show' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('process.run', ((_: any, e: any) => {
    const a = e.argv.map(String)
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dash') return ok(JSON.stringify(dashOf('all', now, waiting, { stats: { sent: 3, answered: 1, rt_today: 600, rt_week: 600, waiting: 1 } })))
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'meetings') return ok(JSON.stringify(cand))
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'person') return ok(JSON.stringify(personData))
    return ok('[]')
  }) as any)
  on('model.complete', ((_: any, e: any) => {
    asked.push(String(e.prompt))
    const p = String(e.prompt)
    const text = p.includes('Did they agree') ? JSON.stringify({ agreed: true, title: 'Call: Dana Client, mockups', start: `${tomorrow}T11:00`, minutes: 30, link: '', place: '', quote: 'Works for me' })
      : JSON.stringify({ items: ['Mockups are due, Dana asked for news'] })
    return { value: { isAnswered: true, text, model: 'sonnet', usage: { inputTokens: 1, outputTokens: 1 } } }
  }) as any)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'tg-desk', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'dash-sync' })
  await new Promise(r => (globalThis as any).setTimeout(r, 50))

  for (const t of [/^Overview$/, /^Waiting$/, /MEETING AGREED/, /Call: Dana Client, mockups/, /WAITING FOR YOU/, /\[photo\] Any news on the mockups\?/, /Today answered in 1 chat, sent 3/]) {
    expect([String(t), !!(await ui.find({ type: 'Text', text: t }))]).toEqual([String(t), true])
  }
  expect(asked.some(p => p.includes('Did they agree on a specific call'))).toBe(true)
  await ui.press({ key: 'mt-work:42:7-add' })
  expect(submitted.at(-1)).toMatch(/^Add to my calendar a meeting agreed in Telegram: «Call: Dana Client, mockups», (today|tomorrow) 11:00.*Kyiv time, 30 min.*Dana Client/s)

  await ui.press({ key: 'hw-work:42-nm' })
  await new Promise(r => (globalThis as any).setTimeout(r, 50))
  for (const t of [/WHAT IS PENDING/, /waiting for you/, /WHAT YOU TALKED ABOUT/, /Mockups are due/, /DRAFT STYLE/, /you answer in ~15 min/]) {
    expect([String(t), !!(await ui.find({ type: 'Text', text: t }))]).toEqual([String(t), true])
  }
  expect(await ui.find({ type: 'Text', text: /TICKETS/ })).toBeUndefined()       // no ticket_url in config.json: no links
  expect(asked.some(p => p.includes('in English'))).toBe(true)
  await ui.press({ key: 'pv-reply' })
  expect(submitted.at(-1)).toMatch(/^Prepare a Telegram reply draft for Dana Client \(account work, chat 42.*I send only after my approval/s)
  await ui.unmount()
})
