const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function load(client, expectedKey = 'offline-admin-key') {
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../lib/solly/rate-limit.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const exports = {}
  vm.runInNewContext(compiled, {
    exports, Buffer, process: { env: { SOLLY_ADMIN_BYPASS_KEY: expectedKey } },
    console: { error() {}, log() {} },
    require(name) {
      if (name === 'server-only') return {}
      if (name === 'node:crypto') return require(name)
      if (name === '@/lib/supabase-admin') return { getSupabaseAdmin: () => client }
      throw new Error(`Unexpected dependency: ${name}`)
    },
  })
  return exports
}

async function main() {
  let assertions = 0
  const params = { identifier: 'offline-user', route: 'offline-test', maxRequests: 3, windowMinutes: 60 }
  const cases = [
    [null, false],
    [{ rpc: async () => ({ data: null, error: { message: 'Offline storage failure' } }) }, false],
    [{ rpc: async () => ({ data: null, error: null }) }, false],
    [{ rpc: async () => ({ data: '1', error: null }) }, false],
    [{ rpc: async () => ({ data: Number.NaN, error: null }) }, false],
    [{ rpc: async () => ({ data: 1, error: null }) }, true],
    [{ rpc: async () => ({ data: 3, error: null }) }, true],
    [{ rpc: async () => ({ data: 4, error: null }) }, false],
  ]
  for (const [client, allowed] of cases) {
    const result = await load(client).checkRateLimit(params)
    assert.equal(result.allowed, allowed)
    assertions += 1
  }
  assert.equal((await load(null).checkRateLimit({ ...params, bypassKey: 'offline-admin-key' })).allowed, true)
  assertions += 1
  assert.equal((await load(null).checkRateLimit({ ...params, bypassKey: 'wrong-key' })).allowed, false)
  assertions += 1
  assert.equal((await load(null, '').checkRateLimit({ ...params, bypassKey: 'offline-admin-key' })).allowed, false)
  assertions += 1
  const helpers = load(null)
  assert.equal(helpers.getClientIdentifier({ headers: new Headers({ 'x-forwarded-for': '203.0.113.1, 127.0.0.1' }) }), '203.0.113.1')
  assert.equal(helpers.getClientIdentifier({ headers: new Headers() }), 'unknown')
  assertions += 2
  console.log(`PASS: ${assertions} offline rate-limit assertions; no network calls.`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
