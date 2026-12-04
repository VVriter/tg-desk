import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'tg-draft',
  component: 'Pane',
  requestId: 'tg-draft',
  props: { title: 'TG драфт', isFocused: false, bodyColumns: 52, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const DRAFT = {
  tool: 'mcp__tg-draft__show',
  chat: 'Марко',
  target: 'марко',
  account: 'work',
  incoming: [{ from: 'Марко', text: 'Глянеш доступи?', time: '21:02' }],
  messages: [{ text: 'Так, підняв на [vault.example.com](https://vault.example.com), інвайт кину', replyTo: { author: 'Марко', text: 'Глянеш доступи?' } }],
}

function engine(on: any, submitted: string[]) {
  on('command.register', () => ({ value: { command: 'tg-draft' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__tg-draft__show' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text } })
  on('tool.call', () => ({ result: { stdout: 'sent id 1', stderr: '' } }))
}

test('a draft is drawn as a Telegram chat with three buttons', async ($, on) => {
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

test('cancel tells the model on the next prompt', async ($, on) => {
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

test('attachments are drawn as Telegram shows them and open on press', async ($, on) => {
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


test('the chat, an edit and a later time reach Claude as the user approved them', async ($, on) => {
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

test('a tg.py send in the transcript is drawn as a Telegram card', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'tg-draft',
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

test('pings are drawn apart from the text around them', async ($, on) => {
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

test('with no draft the pane is the inbox: draft, 👍, hide, remind tomorrow', async ($, on) => {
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
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'waiting') return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ scope: 'job', scopeTitle: 'Робота', synced: now, items }) } }
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'dismiss') { items = items.filter(i => i.ck !== a[4]); return { value: { exitCode: 0, stdout: 'ok', stderr: '' } } }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  await $.session.start({ cwd: '/home/user/code/acme/app', surface: 'terminal', isInteractive: true })
  await ($ as any).command.run({ command: 'tg-draft', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'inbox-refresh' })
  expect(await ui.find({ type: 'Text', text: /Чекають на тебе · 3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Робота$/ })).toBeDefined()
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
  expect(await ui.find({ type: 'Text', text: /Чекають на тебе · 1/ })).toBeDefined()

  // a draft takes the pane; once sent to that chat, the chat leaves the inbox
  await $.tool.call({ ...DRAFT, chat: 'Олена Коваль', target: '1000001', account: 'personal' } as any)
  expect(await ui.find({ type: 'Button', text: /Надіслати/ })).toBeDefined()
  await $.tool.call({ tool: 'Bash', command: 'uv run python tg.py --acc personal send 1000001 --text "ок, о 15"' } as any)
  expect(runs.some(r => r.includes('dismiss') && r.includes('personal:1000001'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Надіслано: Олена Коваль/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Ніхто не чекає/ })).toBeDefined()
  await ui.unmount()
})

test('an inbox message unfolds in full, every waiting message with its time', async ($, on) => {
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
    if (a[2]?.endsWith('tgwork.py') && a[3] === 'waiting') return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ scope: 'all', scopeTitle: 'Робота + Студія', synced: now, items }) } }
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  }) as any)
  await $.session.start({ cwd: '/home/user', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'inbox-refresh' })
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
  await ui.press({ key: 'inbox-refresh' })
  expect(await ui.find({ type: 'Text', text: /чекаю драфт/ })).toBeUndefined()
  await ui.unmount()
})

test('accounts: the list, a QR code drawn in the pane, logout asks twice', async ($, on) => {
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

test('first account: API keys, then a name, then the QR code', async ($, on) => {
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
