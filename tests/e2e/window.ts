const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
interface Answer { result: { result?: { value: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } } }

/** Connects to the window of an app that was started with --remote-debugging-port=9333, and uses it like a person does. */
export async function openWindow() {
  let page: { webSocketDebuggerUrl: string } | undefined
  for (let turn = 0; !page && turn < 120; turn++) {
    await sleep(500)
    page = await fetch('http://127.0.0.1:9333/json').then((answer) => answer.json() as Promise<{ type: string; url: string; webSocketDebuggerUrl: string }[]>)
      .then((pages) => pages.find((item) => item.type === 'page' && item.url.startsWith('file:')), () => undefined)
  }
  if (!page) throw new Error('The app did not open.')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done) => socket.addEventListener('open', done))
  const waiting = new Map<number, (answer: Answer) => void>()
  const problems: string[] = []
  let count = 0
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data))
    if (message.id) waiting.get(message.id)?.(message)
    else if (message.method === 'Runtime.exceptionThrown') problems.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
    else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') problems.push(message.params.args.map((item: { value?: string; description?: string }) => item.value ?? item.description).join(' '))
  })
  // An app that closes or crashes never answers, so everybody who waits gets this instead.
  const closed: Answer = { result: { exceptionDetails: { text: 'The app closed.' } } }
  socket.addEventListener('close', () => { for (const done of waiting.values()) done(closed) })
  const send = (method: string, params: object = {}): Promise<Answer> => new Promise((done) => {
    if (socket.readyState !== WebSocket.OPEN) return done(closed)
    waiting.set(++count, done)
    socket.send(JSON.stringify({ id: count, method, params }))
  })
  await send('Runtime.enable')
  const run = async (expression: string): Promise<any> => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result?.value
  }
  const waitFor = async (expression: string, what: string, seconds = 60): Promise<void> => {
    for (let turn = 0; turn < seconds * 4; turn++) { if (await run(expression)) return; await sleep(250) }
    throw new Error(`${what}. The window shows:\n${await run('document.body.innerText')}`)
  }
  // What a person sees is on top: the last open dialog, or the page.
  const top = `([...document.querySelectorAll('dialog[open]')].at(-1) ?? document)`
  const button = (text: string): string => `[...${top}.querySelectorAll('button, nav a')].find((item) => item.textContent.trim() === ${JSON.stringify(text)})`
  const field = (label: string): string => `[...${top}.querySelectorAll('label')].find((item) => item.textContent.trim().startsWith(${JSON.stringify(label)}))`
  return {
    run, send, problems,
    until: (text: string, seconds?: number): Promise<void> => waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, `"${text}" did not appear`, seconds),
    api: async (method: string, ...input: unknown[]): Promise<any> => {
      const answer = await run(`window.deployManager.api.${method}(...${JSON.stringify(input)})`)
      if (!answer.ok) throw new Error(`${method}: ${answer.message}`)
      return answer.value
    },
    canClick: (text: string): Promise<boolean> => run(`(() => { const found = ${button(text)}; return Boolean(found) && !found.disabled })()`),
    /** Waits until the button can be pressed. */
    click: async (text: string): Promise<void> => {
      await waitFor(`(() => { const found = ${button(text)}; return Boolean(found) && !found.disabled })()`, `The button "${text}" could not be pressed`)
      await run(`${button(text)}.click()`)
    },
    tick: async (label: string, on: boolean): Promise<void> => {
      await waitFor(`Boolean(${field(label)})`, `"${label}" did not appear`)
      await run(`(() => { const box = ${field(label)}.querySelector('input'); if (box.checked !== ${on}) box.click() })()`)
    },
    type: (label: string, value: string): Promise<void> => run(`(() => { const found = ${field(label)}; const input = found.htmlFor ? document.getElementById(found.htmlFor) : found.querySelector('input, select');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
  }
}
