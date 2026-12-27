export interface SshAddress { host: string; port: number; username: string | null; keyPath: string | null }

/** Reads the command people already use, such as `ssh -p 2222 root@10.0.0.1`. Returns null when it is something else. */
export function parseSshCommand(text: string): SshAddress | null {
  const words = (text.trim().match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"(.*)"$/, '$1'))
  if (words.shift()?.replace(/\.exe$/i, '') !== 'ssh') return null
  const found: SshAddress = { host: '', port: 22, username: null, keyPath: null }
  while (words.length > 0) {
    const word = words.shift()!
    const option = /^-([pil])(.*)$/.exec(word)
    if (option) {
      const value = option[2] || words.shift()
      if (!value) return null
      if (option[1] === 'p') found.port = Number(value)
      else if (option[1] === 'i') found.keyPath = value
      else found.username = value
    } else if (word.startsWith('-') || found.host) return null
    else {
      const at = word.lastIndexOf('@')
      found.host = word.slice(at + 1)
      if (at > 0) found.username = word.slice(0, at)
    }
  }
  return /^[A-Za-z0-9.:_-]+$/.test(found.host) && Number.isInteger(found.port) && found.port > 0 && found.port < 65_536 ? found : null
}
