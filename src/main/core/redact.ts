// A Java exception such as BadCredentialsException is a name, and its message is what people look for.
const KEYED = /((?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|credential)[\w.-]*(?<!Exception|Error)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi
const AUTHORIZATION = /\b(bearer\s+|authorization["']?\s*[:=]\s*["']?(?:(?:basic|bearer)\s+)?)[\w.~+/=-]{6,}/gi
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi

/** Removes known secrets and anything that looks like one before text reaches a log or the screen. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) if (secret.length >= 3) out = out.split(secret).join('••••')
  return out.replace(AUTHORIZATION, '$1••••').replace(KEYED, '$1••••').replace(URL_CREDENTIALS, '$1••••@')
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g
export const stripAnsi = (text: string): string => text.replace(ANSI, '')
