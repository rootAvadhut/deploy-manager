// Installs an old version, fills it with data, installs the new version over it, and uses the new one like a person does.
// usage: node update.mjs <old installer> <new installer> <new version> <folder with version 99.0.0>   only on a throwaway Windows machine of GitHub
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createReadStream, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { openWindow } from './window.ts'

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('This installs the app and changes a user, so it only runs on a throwaway GitHub machine.')
const [oldSetup, newSetup, newVersion, nextFolder] = process.argv.slice(2)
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
  const window = await openWindow()
  return {
    ...window,
    close: async () => { await window.send('Browser.close'); for (let turn = 0; processes() > 0; turn++) { assert(turn < 60, 'the app did not close'); await sleep(500) } }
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

  await check('shows the user guide on the Help page', async () => {
    await app.click('Help')
    // The guide is a page of its own, so only the list of pages knows whether it really opened.
    for (let turn = 0; !(await (await fetch('http://127.0.0.1:9333/json')).json()).some((page) => page.type === 'iframe' && page.url.endsWith('/guide.html')); turn++) { assert(turn < 50, 'the guide did not open'); await sleep(200) }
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

  await check('finds a newer version by itself, and installs it with the Update button', async () => {
    const kept = readdirSync(nextFolder)
    const releases = createServer((request, response) => {
      const name = new URL(request.url, 'http://x').pathname.slice(1)
      if (!kept.includes(name) || name.endsWith('.blockmap')) return response.writeHead(404).end()
      createReadStream(join(nextFolder, name)).pipe(response)
    }).listen(8899, '127.0.0.1')
    // Only the address differs from the one of GitHub.
    const program = installed()[0].DisplayIcon.replace(/,\d+$/, '').replace(/"/g, '')
    writeFileSync(join(dirname(program), 'resources', 'app-update.yml'), 'provider: generic\nurl: http://127.0.0.1:8899\nupdaterCacheDirName: deploy-manager-updater\n')
    app = await open()
    const { version } = await app.api('updateGet')
    assert.equal(version, newVersion)
    const data = await facts(app)
    await app.until('Update to 99.0.0', 120)
    await app.click('Update to 99.0.0')
    for (let turn = 0; installed()[0]?.DisplayVersion !== '99.0.0'; turn++) { assert(turn < 120, 'the new version was not installed'); await sleep(1000) }
    for (let turn = 0; processes() === 0; turn++) { assert(turn < 60, 'the app did not start again'); await sleep(1000) }
    releases.close()
    await sleep(3000)
    // It was started by the installer, so this script is not connected to it.
    powershell(`Stop-Process -Name 'Deploy Manager' -Force`)
    while (processes() > 0) await sleep(500)
    app = await open()
    assert.equal((await app.api('updateGet')).version, '99.0.0')
    assert.deepEqual(await facts(app), data)
    await app.close()
  })
} catch (error) {
  annotate('error', now, `${error.stack ?? error}\n${app?.problems.join('\n') ?? ''}`)
  process.exitCode = 1
}
process.exit()
