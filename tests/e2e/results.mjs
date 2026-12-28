// Shows every test and its result on the page of the workflow run, where people can read it without an account.
// usage: node results.mjs <the JSON report of Vitest>
import { existsSync, readFileSync } from 'node:fs'

const [file] = process.argv.slice(2)
const show = (level, title, text) => console.log(`::${level} title=${title}::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)

if (!existsSync(file)) show('error', 'No results', 'The tests did not run.')
else for (const { assertionResults } of JSON.parse(readFileSync(file, 'utf8')).testResults) {
  show('notice', assertionResults[0]?.ancestorTitles[0] ?? 'Results', assertionResults.map((test) => `${test.status}: ${test.title} (${Math.round((test.duration ?? 0) / 1000)}s)`).join('\n'))
}
