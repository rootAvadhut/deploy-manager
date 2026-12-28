// Installs an old version, fills it with data, installs the new version over it, and uses the new one like a person does.
// usage: node update.mjs <old installer> <new installer> <new version>   only on a throwaway Windows machine of GitHub
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('This installs the app and changes a user, so it only runs on a throwaway GitHub machine.')
const [oldSetup, newSetup, newVersion] = process.argv.slice(2)
const password = process.env.E2E_PASSWORD
const keys = join(process.env.APPDATA, 'Deploy Manager', 'keys')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim()
const install = (setup) => execFileSync(resolve(setup), ['/S'], { timeout: 300_000 })
const installed = () => JSON.parse(powershell(`ConvertTo-Json @(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* | Where-Object DisplayName -like 'Deploy Manager*' | Select-Object DisplayVersion, DisplayIcon)`))
const processes = () => Number(powershell(`@(Get-Process 'Deploy Manager' -ErrorAction SilentlyContinue).Count`))

/** Starts the installed app and connects to its window. */
async function open() {
  const [{ DisplayIcon }] = installed()
  const { ELECTRON_RUN_AS_NODE: _unused, ...env } = process.env
  spawn(DisplayIcon.replace(/,\d+$/, '').replace(/"/g, ''), ['--remote-debugging-port=9333'], { env, detached: true, stdio: 'ignore' }).unref()
  let page
  for (let turn = 0; !page && turn < 120; turn++) {
    await sleep(500)
    page = await fetch('http://127.0.0.1:9333/json').then((answer) => answer.json()).then((pages) => pages.find((item) => item.type === 'page' && item.url.startsWith('file:')), () => undefined)
  }
  assert(page, 'the app did not open')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done) => socket.addEventListener('open', done))
  const waiting = new Map()
  const problems = []
  let count = 0
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.id) waiting.get(message.id)?.(message)
    else if (message.method === 'Runtime.exceptionThrown') problems.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
    else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') problems.push(message.params.args.map((item) => item.value ?? item.description).join(' '))
  })
  // An app that closes or crashes never answers, so everybody who waits gets this instead.
  const closed = { result: { exceptionDetails: { text: 'The app closed.' } } }
  socket.addEventListener('close', () => { for (const done of waiting.values()) done(closed) })
  const send = (method, params = {}) => new Promise((done) => {
    if (socket.readyState !== WebSocket.OPEN) return done(closed)
    waiting.set(++count, done)
    socket.send(JSON.stringify({ id: count, method, params }))
  })
  await send('Runtime.enable')
  const run = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const until = async (text, seconds = 60) => {
    for (let turn = 0; turn < seconds * 4; turn++) { if ((await run('document.body.innerText')).includes(text)) return; await sleep(250) }
    throw new Error(`"${text}" did not appear. The window shows:\n${await run('document.body.innerText')}`)
  }
  // What a person sees is on top: the last open dialog, or the page.
  const top = `([...document.querySelectorAll('dialog[open]')].at(-1) ?? document)`
  return {
    run, until, problems,
    api: async (method, ...input) => {
      const answer = await run(`window.deployManager.api.${method}(...${JSON.stringify(input)})`)
      if (!answer.ok) throw new Error(`${method}: ${answer.message}`)
      return answer.value
    },
    click: async (text) => { await until(text); await run(`(() => { const found = [...${top}.querySelectorAll('button, nav a')].find((item) => item.textContent.trim() === ${JSON.stringify(text)}); if (!found) throw new Error('No button ' + ${JSON.stringify(text)}); found.click() })()`) },
    type: (label, value) => run(`(() => { const found = [...${top}.querySelectorAll('label')].find((item) => item.textContent.trim().startsWith(${JSON.stringify(label)})); const input = found.htmlFor ? document.getElementById(found.htmlFor) : found.querySelector('input, select');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`),
    close: async () => { await send('Browser.close'); for (let turn = 0; processes() > 0; turn++) { assert(turn < 60, 'the app did not close'); await sleep(500) } }
  }
}

const passed = []
let now = ''
async function check(title, work) { now = title; const started = Date.now(); await work(); passed.push(`passed: ${title} (${Math.round((Date.now() - started) / 1000)}s)`); console.log(passed.at(-1)) }
const annotate = (level, title, text) => console.log(`::${level} title=${title}::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)

// Also when the script stops in the middle, the run shows how far it came.
process.on('exit', (code) => {
  if (code === 13) annotate('error', now, 'The script waited for an answer that never came.')
  annotate('notice', 'Update over an older version', passed.join('\n') || 'nothing passed')
})

const server = { name: 'Old server', host: '127.0.0.1', port: 22, username: 'dmtest', authMethod: 'PASSWORD', privateKeyPath: null, defaultDirectory: '/srv/acme', environment: 'DEVELOPMENT', useSudo: false }
const facts = async (app) => ({
  settings: await app.api('settingsGet'),
  projects: (await app.api('projectsList')).map(({ id, name, path, modules }) => ({ id, name, path, modules })),
  servers: await app.api('serversList'), profiles: await app.api('profilesList')
})
let app
let before
const works = async (id) => { const answer = await app.api('serversTest', id); assert.equal(answer.status, 'OK', answer.message) }
try {
  await check('installs the old version and logs in with a password', async () => {
    install(oldSetup)
    app = await open()
    await app.api('settingsSave', { ...(await app.api('settingsGet')), theme: 'light', keepArtifacts: 7 })
    const [project] = await app.api('projectsRegister', [resolve('tests/e2e/project')])
    const { id } = await app.api('serversSave', { ...server, secret: password })
    const first = await app.api('serversTest', id)
    assert.equal(first.status, 'UNTRUSTED')
    await app.api('serversTrust', id, first.fingerprint)
    await works(id)
    await app.api('profilesSave', {
      name: 'orders', projectId: project.id, modulePath: 'orders-service', serverId: id, environment: 'DEVELOPMENT', deploymentType: 'SYSTEMD', remoteDirectory: '/srv/acme', remoteFileName: 'acme-orders-service.jar',
      uploadDirectory: null, buildName: null, composeDirectory: null, composeFiles: [], composeEnvFiles: [], composeProject: null, composeService: null, rebuildImage: false, systemdService: 'acme', restartCommand: null, statusCommand: null,
      healthType: 'RUNNING', healthUrl: null, healthPort: null, healthTimeoutSeconds: 120, autoRollback: true, expectedSpringProfile: null, mavenProfiles: []
    })
    before = await facts(app)
  })

  await check('installs the new version while the old one is open', async () => {
    install(newSetup)
    const found = installed()
    assert.deepEqual(found.map((item) => item.DisplayVersion), [newVersion], 'exactly one version is installed')
    assert.equal(powershell(`(Get-Item '${found[0].DisplayIcon.replace(/,\d+$/, '').replace(/"/g, '')}').VersionInfo.ProductVersion`).split('.').slice(0, 3).join('.'), newVersion)
    for (let turn = 0; processes() > 0 && turn < 20; turn++) await sleep(500)
    assert.equal(processes(), 0, 'the old version is closed')
  })

  await check('keeps settings, projects, servers, profiles and the saved password', async () => {
    app = await open()
    assert.deepEqual(await facts(app), before)
    await works(before.servers[0].id)
  })

  await check('replaces a saved password with a key when the person presses the button', async () => {
    await app.click('Servers')
    await app.click('Test connection')
    await app.until('Connected to Old server')
    await app.click('Create a key')
    await app.until('logs in with its own key')
    await app.click('Done')
    const [saved] = await app.api('serversList')
    assert.equal(saved.authMethod, 'KEY')
    assert.equal(saved.hostFingerprint, before.servers[0].hostFingerprint)
    assert.equal(readdirSync(keys).length, 1)
  })

  await check('makes the key by itself after the first login on a new server', async () => {
    await app.click('Add server')
    await app.until('SSH command')
    for (const [label, value] of [['Name', 'New server'], ['Host or IP', 'localhost'], ['Username', 'dmtest'], ['Login with', 'PASSWORD'], ['Environment', 'DEVELOPMENT']]) await app.type(label, value)
    await app.type('Password', password)
    await app.click('Save and test')
    await app.click('Trust this server')
    await app.until('logs in with its own key')
    await app.click('Done')
    assert.equal((await app.api('serversList')).find((item) => item.name === 'New server').authMethod, 'KEY')
    assert.equal(readdirSync(keys).length, 2)
  })

  await check('logs in after a restart, also when the password is changed on the server', async () => {
    assert.deepEqual(app.problems, [], 'the window shows no errors')
    await app.close()
    powershell(`Set-LocalUser dmtest -Password (ConvertTo-SecureString ('bB2?' + [guid]::NewGuid()) -AsPlainText -Force)`)
    app = await open()
    for (const { id } of await app.api('serversList')) await works(id)
  })

  await check('deletes the key file together with its server', async () => {
    const added = (await app.api('serversList')).find((item) => item.name === 'New server')
    await app.api('serversRemove', added.id)
    assert.equal(existsSync(added.privateKeyPath), false)
    assert.equal(readdirSync(keys).length, 1)
    assert.deepEqual(app.problems, [])
    await app.close()
  })
} catch (error) {
  annotate('error', now, `${error.stack ?? error}\n${app?.problems.join('\n') ?? ''}`)
  process.exitCode = 1
}
process.exit()
