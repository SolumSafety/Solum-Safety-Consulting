const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function load(relative, mocks) {
  const exports = {}
  const output = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', relative), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  vm.runInNewContext(output, { exports, Buffer, process: { env: { ADMIN_REVIEW_KEY: 'offline-admin-key' } },
    console: { log() {}, error() {} }, require(name) {
      if (name === 'server-only') return {}
      if (name === 'node:crypto') return require(name)
      if (Object.hasOwn(mocks, name)) return mocks[name]
      throw new Error(`Unmocked dependency: ${name}`)
    },
  })
  return exports
}
function request({ cookie, origin = 'https://solum.example', header, cross = false } = {}) {
  const headers = new Headers()
  if (origin) headers.set('origin', origin)
  if (header) headers.set('x-solly-bypass', header)
  if (cross) headers.set('sec-fetch-site', 'cross-site')
  return { headers, nextUrl: new URL('https://solum.example/api/blog/publish'),
    cookies: { get: () => cookie ? { value: cookie } : undefined },
    json: async () => ({ postId: 'offline-post', action: 'publish' }),
  }
}
async function main() {
  const access = load('lib/blog-admin.ts', {})
  let checks = 0
  for (const [input, expected] of [
    [{}, false], [{ cookie: 'wrong-key' }, false], [{ cookie: 'offline-admin-key' }, true],
    [{ cookie: 'offline-admin-key', origin: 'https://evil.example' }, false],
    [{ cookie: 'offline-admin-key', origin: '' }, false], [{ cookie: 'offline-admin-key', cross: true }, false],
    [{ header: 'offline-admin-key', origin: '' }, true], [{ header: 'wrong-key' }, false],
  ]) {
    assert.equal(access.hasBlogAdminAccess(request(input)), expected)
    checks += 1
  }
  const next = { NextResponse: { json: (body, options) => ({ body, status: options?.status || 200 }) } }
  let mutations = 0
  const db = { from() { return { update() { mutations += 1; return { eq: async () => ({ error: null }) } } } } }
  const publish = load('app/api/blog/publish/route.ts', {
    'next/server': next, '@/lib/blog-admin': access, '@/lib/supabase-admin': { getSupabaseAdmin: () => db },
  })
  assert.equal((await publish.POST(request({ cookie: 'offline-admin-key' }))).status, 200)
  assert.equal(mutations, 1)
  assert.equal((await publish.POST(request({ cookie: 'offline-admin-key', origin: 'https://evil.example' }))).status, 401)
  assert.equal(mutations, 1)
  checks += 4
  const generate = load('app/api/blog/generate/route.ts', {
    'next/server': next, '@/lib/blog-admin': access, '@/lib/supabase-admin': { getSupabaseAdmin: () => null },
    '@/lib/solly/anthropic-client': { anthropic: { messages: { create: () => { throw new Error('AI must not be called') } } }, SOLLY_MODEL: 'offline' },
  })
  assert.equal((await generate.POST(request({ cookie: 'offline-admin-key' }))).status, 503)
  assert.equal((await generate.POST(request())).status, 401)
  checks += 2
  console.log(`PASS: ${checks} offline blog-admin assertions; no publishing, emails or AI calls.`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
