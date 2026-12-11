// Fails unless every version number, the registry name and the changelog agree.
// Usage: node scripts/check-release.mjs [tag]
import { readFileSync } from 'node:fs'

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const server = JSON.parse(read('server.json'))
const tag = process.argv[2]
const errors = []

const expect = (label, actual, wanted) => {
  if (actual !== wanted) errors.push(`${label} is ${actual}, expected ${wanted}`)
}

expect('package-lock.json version', lock.version, pkg.version)
expect('package-lock.json root package version', lock.packages[''].version, pkg.version)
expect('server.json version', server.version, pkg.version)
expect('server.json package version', server.packages[0].version, pkg.version)
expect('server.json package', server.packages[0].identifier, pkg.name)
expect('server.json name', server.name, pkg.mcpName)
expect('index.js version', read('index.js').match(/name: 'wip-notes', version: '([^']+)'/)?.[1], pkg.version)
if (server.description.length > 100) errors.push('server.json description is over 100 characters')
if (!read('CHANGELOG.md').includes(`## [${pkg.version}] - `)) errors.push(`CHANGELOG.md has no ${pkg.version} entry`)
if (tag) expect('tag', tag, `v${pkg.version}`)

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log(`Release files agree on ${pkg.version}`)
