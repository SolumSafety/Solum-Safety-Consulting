const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')
let assertions = 0
function check(actual, expected) { assert.equal(actual, expected); assertions++ }
function load(relative, mocks = {}, env = {}, extra = {}) {
  const module = { exports: {} }
  const source = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  vm.runInNewContext(source, { exports: module.exports, module, process: { env }, Buffer, URL, Date, Set,
    console: { log() {}, warn() {}, error() {} }, ...extra,
    require(name) {
      if (name === 'server-only') return {}
      if (Object.hasOwn(mocks, name)) return mocks[name]
      if (name === 'node:crypto') return require(name)
      throw new Error(`Unexpected dependency (network forbidden): ${name}`)
    },
  }, { filename: relative })
  return module.exports
}
class Response {
  constructor(body, options = {}) {
    this.body = body; this.status = options.status ?? 200; this.headers = options.headers ?? {}; this.setCookies = []
    this.cookies = { set: (name, value, options) => this.setCookies.push({ name, value, options }) }
  }
  static json(body, options) { return new Response(body, options) }
  static redirect(url) { return new Response(null, { status: 307, headers: { Location: url } }) }
}
const next = { NextResponse: Response }
function request(body = {}, query = '', origin = 'https://solum.example') {
  return { json: async () => body, nextUrl: new URL(`https://solum.example${query || '/api/solly/test'}`),
    headers: { get: (name) => name === 'origin' ? origin : name === 'x-forwarded-for' ? '192.0.2.1' : null } }
}
// Minimal Supabase query mock; the exact filters, projections, and 0-row updates matter.
function database(records, options = {}) {
  const log = []
  const db = { log, from(table) {
    let mode = 'select', values, conflict, ignored, single = false, columns = '*', max = Infinity
    const filters = []
    const query = {
      select(value = '*') { columns = value; return query },
      eq(key, value) { filters.push([key, 'eq', value]); return query },
      neq(key, value) { filters.push([key, 'neq', value]); return query },
      in(key, value) { filters.push([key, 'in', value]); return query },
      limit(value) { max = value; return query },
      update(value) { mode = 'update'; values = value; return query },
      insert(value) { mode = 'insert'; values = value; return query },
      upsert(value, opts) { mode = 'upsert'; values = value; conflict = opts.onConflict; ignored = opts.ignoreDuplicates; return query },
      single() { single = true; return execute() },
      maybeSingle() { single = true; return execute() },
      then(resolve, reject) { return Promise.resolve(execute()).then(resolve, reject) },
    }
    function execute() {
      log.push({ table, mode, values, filters, columns, max, ignored })
      if (options.fail?.(table, mode)) return { data: null, error: { message: 'offline DB failure' } }
      const rows = records[table] ?? (records[table] = [])
      if (mode === 'insert' || mode === 'upsert') {
        options.beforeInsert?.(table, rows, values)
        const existing = mode === 'upsert' && rows.find((row) => row[conflict] === values[conflict])
        if (existing && !ignored) Object.assign(existing, values)
        if (!existing) rows.push({ id: `${table}_${rows.length}`, ...structuredClone(values) })
        return { data: existing && ignored ? (single ? null : []) : single ? rows.at(-1) : [rows.at(-1)], error: null }
      }
      const matches = rows.filter((row) => filters.every(([key, op, value]) => op === 'eq' ? row[key] === value : op === 'neq' ? row[key] !== value : value.includes(row[key]))).slice(0, max)
      if (mode === 'update' && !(table === 'solly_credits' && options.zeroCreditUpdate)) for (const row of matches) Object.assign(row, structuredClone(values))
      const matched = mode === 'update' && table === 'solly_credits' && options.zeroCreditUpdate ? [] : matches
      if (single && matched.length > 1) return { data: null, error: { message: 'Multiple rows' } }
      return { data: single ? matched[0] ?? null : matched, error: null }
    }
    return query
  } }
  return db
}
const conv = () => ({ id: 'conv', client_email: 'victim@example.test', conversation: [], status: 'confirmed', confirmed_form_codes: ['DOC'], recommended_form_codes: ['DOC'] })
const doc = (status = 'ready_for_purchase') => ({ id: 'doc', conversation_id: 'conv', form_code: 'DOC', status, final_html: 'ORIGINAL', preview_html: 'preview' })
const template = () => ({ code: 'DOC', title: 'Document', html_content: '<p>blank</p>', standalone_price_cents: 1000 })
async function main() {
  let jar = new Map()
  const env = { SOLLY_SESSION_SECRET: 'offline-secret-not-real', NODE_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: 'https://offline.example', SUPABASE_SERVICE_ROLE_KEY: 'offline-only' }
  const records = { solly_conversations: [conv()], form_purchases: [], solly_entitlements: [] }
  const db = database(records)
  let isolatedClients = 0, limiter = true
  const access = load('lib/solly/access.ts', {
    'next/headers': { cookies: async () => ({ get: (name) => jar.has(name) ? { value: jar.get(name) } : undefined }) },
    '@supabase/supabase-js': { createClient: (_url, _key, options) => { isolatedClients++; check(options.auth.persistSession, false); check(options.auth.autoRefreshToken, false); return { auth: {} } } },
    '@/lib/supabase-admin': { getSupabaseAdmin: () => db },
    '@/lib/solly-entitlement': { SOLLY_PACKAGE_SKU: 'PACKAGE' },
    '@/lib/solly/rate-limit': { getClientIdentifier: () => '192.0.2.1', checkRateLimit: async (options) => { check(options.bypassKey, undefined); check(options.failClosed, true); return { allowed: limiter } } },
  }, env)
  const adopt = (response) => { for (const cookie of response.setCookies) jar.set(cookie.name, cookie.value) }
  check(await access.requireSollyConversationAccess('conv'), false)
  const capabilityResponse = new Response(); access.setSollyConversationAccess(capabilityResponse, 'conv'); adopt(capabilityResponse)
  const cookie = capabilityResponse.setCookies[0]
  check(cookie.options.httpOnly, true); check(cookie.options.secure, true); check(cookie.options.sameSite, 'lax'); check(cookie.options.path, '/'); check(cookie.options.maxAge, 2592000)
  check(await access.requireSollyConversationAccess('conv'), true); check(await access.requireSollyConversationAccess('other'), false)
  jar.set(cookie.name, cookie.value.slice(0, -2) + 'xx'); check(await access.requireSollyConversationAccess('conv'), false)
  adopt(capabilityResponse); delete env.SOLLY_SESSION_SECRET; check(await access.requireSollyConversationAccess('conv'), false)
  check(await access.getVerifiedSollyEmail(), null)
  assert.throws(() => access.setSollyConversationAccess(new Response(), 'conv')); assertions++
  env.STRIPE_WEBHOOK_SECRET = 'offline-secret-not-real'; check(await access.requireSollyConversationAccess('conv'), true)
  jar.clear(); const identityResponse = new Response(); access.setVerifiedSollyIdentity(identityResponse, 'VICTIM@example.test', 'verified-user'); adopt(identityResponse)
  check(await access.getVerifiedSollyEmail(), 'victim@example.test'); check(await access.requireSollyConversationAccess('conv'), true)
  records.solly_conversations[0].client_email = 'other@example.test'; check(await access.requireSollyConversationAccess('conv'), false)
  records.solly_conversations[0].client_email = 'victim@example.test'
  const future = class extends Date { static now() { return Date.now() + 31 * 24 * 60 * 60 * 1000 } }
  const expired = load('lib/solly/access.ts', {
    'next/headers': { cookies: async () => ({ get: (name) => ({ value: jar.get(name) }) }) },
    '@supabase/supabase-js': { createClient() {} }, '@/lib/supabase-admin': { getSupabaseAdmin: () => db }, '@/lib/solly-entitlement': { SOLLY_PACKAGE_SKU: 'PACKAGE' }, '@/lib/solly/rate-limit': {},
  }, env, { Date: future })
  check(await expired.getVerifiedSollyEmail(), null); check(await expired.requireSollyConversationAccess('conv'), false)
  access.createSollyAuthClient(); access.createSollyAuthClient(); check(isolatedClients, 2)
  limiter = false; check(await access.allowSollyOtpRequest(request(), 'victim@example.test', 'verify'), false); limiter = true
  check(access.isSollySameOrigin(request({}, '', 'https://attacker.example')), false)
  // Linked payment remains mandatory after delivery, including after refunds.
  records.form_purchases.push({ id: 'purchase', status: 'paid', conversation_id: 'conv', form_codes: ['DOC'] })
  const linked = { ...doc('delivered'), form_purchase_id: 'purchase' }
  check(await access.hasActiveSollyDocumentPayment(linked), true)
  records.form_purchases[0].status = 'refunded'; check(await access.hasActiveSollyDocumentPayment(linked), false)
  records.form_purchases[0].status = 'paid'; check(await access.hasActiveSollyDocumentPayment({ ...linked, conversation_id: 'other' }), false)
  records.solly_entitlements.push({ id: 'ent', status: 'paid', product_sku: 'PACKAGE' })
  check(await access.hasActiveSollyDocumentPayment({ ...doc(), solly_entitlement_id: 'ent' }), true)
  records.solly_entitlements[0].status = 'revoked'; check(await access.hasActiveSollyDocumentPayment({ ...doc(), solly_entitlement_id: 'ent' }), false)

  let owned = true, identity = null, allowed = true, aiCalls = 0, rateCalls = 0, mintCalls = 0, checkoutCalls = 0
  let state, routeDb
  const accessMock = {
    isSollySameOrigin: access.isSollySameOrigin,
    requireSollyConversationAccess: async () => owned, getVerifiedSollyEmail: async () => identity,
    hasSollySigningSecret: () => true, normalizeSollyEmail: access.normalizeSollyEmail,
    setSollyConversationAccess: () => mintCalls++, hasActiveSollyDocumentPayment: async () => true,
  }
  let onAi = () => {}
  const common = {
    'next/server': next, '@/lib/supabase-admin': { getSupabaseAdmin: () => routeDb }, '@/lib/solly/access': accessMock,
    '@/lib/solly/rate-limit': { getClientIdentifier: () => 'ip', checkRateLimit: async () => { rateCalls++; return { allowed } } },
    '@/lib/solly/anthropic-client': { SOLLY_MODEL: 'offline', anthropic: { messages: { create: async () => { aiCalls++; onAi(); return { content: [{ type: 'text', text: 'NEW' }, { type: 'tool_use', input: { type: 'question', message: 'reply', hazards: [] } }] } } } } },
    '@/lib/solly/prompts': { SOLLY_DRAFT_SYSTEM_PROMPT: 'offline', SOLLY_INTAKE_SYSTEM_PROMPT: 'offline', SOLLY_WHS_ANALYSIS_FRAMEWORK: 'offline' },
    '@/lib/catalogue': { bundles: [], industryBundles: [] },
    '@/lib/solly-entitlement': { SOLLY_PACKAGE_SKU: 'PACKAGE' },
    '@/lib/stripe': { stripe: { checkout: { sessions: { create: async () => { checkoutCalls++; return { url: 'https://checkout.offline' } } } } } },
  }
  const reset = (options = {}) => {
    state = { solly_conversations: [conv()], form_sessions: [doc()], forms_library: [template()], solly_credits: [{ email: 'victim@example.test', credits_remaining: 1 }], solly_entitlements: [], form_purchases: [] }
    routeDb = database(state, options); aiCalls = 0; rateCalls = 0; mintCalls = 0; checkoutCalls = 0; onAi = () => {}; owned = true; identity = null; allowed = true
  }
  reset()
  const draft = load('app/api/solly/draft/route.ts', common)
  const photo = load('app/api/solly/analyze-photo/route.ts', common)
  const chat = load('app/api/solly/chat/route.ts', common)
  const confirm = load('app/api/solly/confirm/route.ts', common)
  const finalize = load('app/api/solly/finalize/route.ts', common)
  const photoBody = { conversationId: 'conv', imageBase64: 'AAAA', mediaType: 'image/png', email: 'victim@example.test' }
  owned = false
  for (const [handler, body] of [[chat, { conversationId: 'conv', message: 'test' }], [confirm, { conversationId: 'conv', confirmedCodes: ['DOC'] }], [draft, { conversationId: 'conv' }], [photo, photoBody], [finalize, { conversationId: 'conv', email: 'victim@example.test' }]]) {
    check((await handler.POST(request(body))).status, 403)
  }
  check(aiCalls, 0); check(routeDb.log.filter((entry) => entry.mode !== 'select').length, 0); check(mintCalls, 0)
  reset(); allowed = false
  check((await draft.POST(request({ conversationId: 'conv', email: 'victim@example.test' }))).status, 429)
  check(state.solly_credits[0].credits_remaining, 1); check(routeDb.log.some((entry) => entry.table === 'solly_credits'), false)
  check((await photo.POST(request(photoBody))).status, 429); check(state.solly_credits[0].credits_remaining, 1); check(aiCalls, 0)
  reset({ zeroCreditUpdate: true }); identity = 'victim@example.test'; allowed = false
  check((await draft.POST(request({ conversationId: 'conv' }))).status, 429)
  check((await photo.POST(request(photoBody))).status, 429); check(aiCalls, 0); check(rateCalls, 2)
  check(routeDb.log.filter((entry) => entry.table === 'solly_credits' && entry.mode === 'update').every((entry) => entry.columns === 'email'), true)
  reset(); identity = 'victim@example.test'; allowed = false
  check((await draft.POST(request({ conversationId: 'conv', email: 'attacker@example.test' }))).status, 200)
  check(state.solly_credits[0].credits_remaining, 0); check(rateCalls, 0); check(aiCalls, 1)
  reset(); identity = 'victim@example.test'; allowed = false
  check((await photo.POST(request({ ...photoBody, email: 'attacker@example.test' }))).status, 200)
  check(state.solly_credits[0].credits_remaining, 0); check(rateCalls, 0); check(aiCalls, 1)
  reset(); allowed = false
  check((await photo.POST(request({ ...photoBody, conversationId: undefined }))).status, 429)
  check(state.solly_conversations.length, 1); check(mintCalls, 0)
  reset(); identity = 'victim@example.test'; state.form_sessions[0].status = 'delivered'; state.solly_conversations[0].status = 'completed'
  check((await draft.POST(request({ conversationId: 'conv' }))).body.alreadyDelivered, true); check(aiCalls, 0); check(rateCalls, 0); check(state.solly_credits[0].credits_remaining, 1)
  reset(); state.form_sessions.push({ ...doc('delivered'), id: 'delivered', form_code: 'OLD' }); onAi = () => { state.form_sessions[0].status = 'delivered'; state.solly_conversations[0].status = 'completed' }
  check((await draft.POST(request({ conversationId: 'conv' }))).status, 200); check(aiCalls, 1); check(state.form_sessions[0].final_html, 'ORIGINAL'); check(state.form_sessions[1].final_html, 'ORIGINAL'); check(state.solly_conversations[0].status, 'completed')
  reset(); check((await chat.POST(request({ message: 'start' }))).status, 200); check(mintCalls, 1)
  check((await chat.POST(request({ conversationId: 'conv', message: 'continue' }))).status, 200); check(mintCalls, 1)
  reset(); check((await photo.POST(request({ ...photoBody, conversationId: undefined }))).status, 200); check(mintCalls, 1)
  check((await photo.POST(request(photoBody))).status, 200); check(mintCalls, 1)
  // A victim's body email or Stripe contact never substitutes for verified mailbox identity.
  reset(); state.solly_entitlements.push({ id: 'ent', email: 'victim@example.test', product_sku: 'PACKAGE', status: 'paid' })
  check((await finalize.POST(request({ conversationId: 'conv', email: 'victim@example.test' }))).body.method, 'one_off_purchase'); check(checkoutCalls, 1)
  check(state.form_sessions[0].status, 'ready_for_purchase'); check(routeDb.log.some((entry) => entry.table === 'solly_entitlements'), false)
  reset(); identity = 'victim@example.test'; state.solly_entitlements.push(...[{ id: 'wrong', product_sku: 'OTHER' }, { id: 'ent', product_sku: 'PACKAGE' }, { id: 'ent2', product_sku: 'PACKAGE' }].map((row) => ({ ...row, email: identity, status: 'paid' })))
  check((await finalize.POST(request({ conversationId: 'conv', email: 'attacker@example.test' }))).body.method, 'entitlement'); check(checkoutCalls, 0); check(state.form_sessions[0].solly_entitlement_id, 'ent')
  const entQuery = routeDb.log.find((entry) => entry.table === 'solly_entitlements'); check(entQuery.max, 1); check(entQuery.filters.some(([key, op, value]) => key === 'email' && value === identity), true)
  reset({ fail: (table) => table === 'solly_entitlements' }); identity = 'victim@example.test'
  check((await finalize.POST(request({ conversationId: 'conv', email: identity }))).status, 503); check(checkoutCalls, 0); check(state.form_sessions[0].status, 'ready_for_purchase')

  // Checkout verification: exact metadata match, active charge, insert-only, and no paid identity minting.
  let stripeSession = { id: 'cs_offline', mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 1000, metadata: { conversationId: 'conv', codes: 'DOC' }, customer_email: 'victim@example.test', payment_intent: { id: 'pi_offline', status: 'succeeded', latest_charge: { amount: 1000, amount_refunded: 0, refunded: false, disputed: false } } }
  let stripeCalls = 0
  const verify = load('app/api/solly/verify/route.ts', { ...common, '@/lib/stripe': { stripe: { checkout: { sessions: { retrieve: async (_id, opts) => { stripeCalls++; check(opts.expand[0], 'payment_intent.latest_charge'); return stripeSession } } } } } })
  const verifyRequest = () => request({}, '/api/solly/verify?session_id=cs_offline&conversation_id=conv')
  reset(); owned = false; check((await verify.GET(verifyRequest())).status, 403); check(stripeCalls, 0)
  reset(); stripeSession.metadata.conversationId = 'other'; check((await verify.GET(verifyRequest())).status, 403); check(routeDb.log.filter((entry) => entry.mode !== 'select').length, 0)
  stripeSession.metadata.conversationId = 'conv'
  reset(); state.form_purchases.push({ id: 'purchase', stripe_checkout_session_id: 'cs_offline', conversation_id: 'conv', status: 'refunded', form_codes: ['DOC'] })
  check((await verify.GET(verifyRequest())).status, 403); check(state.form_purchases[0].status, 'refunded'); check(state.form_sessions[0].status, 'ready_for_purchase')
  reset({ beforeInsert: (table, rows, value) => { if (table === 'form_purchases') rows.push({ ...value, id: 'race', status: 'refunded' }) } })
  check((await verify.GET(verifyRequest())).status, 403); check(state.form_purchases[0].status, 'refunded'); check(routeDb.log.find((entry) => entry.mode === 'upsert').ignored, true)
  reset({ fail: (table, mode) => table === 'form_purchases' && mode === 'select' }); check((await verify.GET(verifyRequest())).status, 503); check(state.form_sessions[0].status, 'ready_for_purchase')
  reset({ fail: (table, mode) => table === 'form_purchases' && mode === 'upsert' }); check((await verify.GET(verifyRequest())).status, 503); check(state.form_sessions[0].status, 'ready_for_purchase')
  reset(); stripeSession.payment_intent.latest_charge.refunded = true; check((await verify.GET(verifyRequest())).status, 403); check(state.form_purchases.length, 0)
  stripeSession.payment_intent.latest_charge.refunded = false
  reset(); check((await verify.GET(verifyRequest())).status, 307); check(state.form_sessions[0].status, 'delivered'); check(state.form_sessions[0].form_purchase_id, state.form_purchases[0].id); check(mintCalls, 0)
  reset(); stripeSession = { ...stripeSession, payment_status: 'no_payment_required', amount_total: 0, payment_intent: null }
  check((await verify.GET(verifyRequest())).status, 307); check(state.form_sessions[0].status, 'delivered')
  reset(); stripeSession.status = 'open'; check((await verify.GET(verifyRequest())).status, 403); check(state.form_purchases.length, 0)

  // Both document formats gate before returning HTML or invoking the converter.
  let paymentActive = true, conversions = 0
  const downloadMocks = { ...common, '@/lib/solly/access': { ...accessMock, hasActiveSollyDocumentPayment: async () => paymentActive }, 'html-to-docx': async () => { conversions++; return Buffer.from('OFFLINE_DOCX') } }
  const html = load('app/api/solly/document/[sessionId]/route.ts', downloadMocks)
  const docx = load('app/api/solly/document/[sessionId]/docx/route.ts', downloadMocks)
  reset(); state.form_sessions[0].status = 'delivered'; owned = false
  for (const handler of [html, docx]) check((await handler.GET(request(), { params: Promise.resolve({ sessionId: 'doc' }) })).status, 403)
  check(conversions, 0); owned = true; paymentActive = false
  for (const handler of [html, docx]) check((await handler.GET(request(), { params: Promise.resolve({ sessionId: 'doc' }) })).status, 403)
  check(conversions, 0); paymentActive = true
  for (const handler of [html, docx]) { const response = await handler.GET(request(), { params: Promise.resolve({ sessionId: 'doc' }) }); check(response.status, 200); check(response.headers['Cache-Control'], 'private, no-store') }
  check(conversions, 1)
  const complete = load('app/solly/complete/page.tsx', { ...downloadMocks, 'next/link': () => {}, 'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) } })
  reset(); owned = false; await complete.default({ searchParams: Promise.resolve({ conversation: 'conv' }) }); check(routeDb.log.length, 0)
  owned = true; state.form_sessions[0].status = 'delivered'; paymentActive = false
  const deniedPage = await complete.default({ searchParams: Promise.resolve({ conversation: 'conv' }) }); check(JSON.stringify(deniedPage).includes('/api/solly/document/doc'), false)

  // OTP endpoints never mint identity from a client-supplied success/user object.
  let otpSends = 0, otpVerifies = 0, identityMints = 0, otpAllowed = true, authAvailable = true
  let otpResult = { data: { user: { id: 'verified-user', email: 'victim@example.test', email_confirmed_at: '2026-01-01' } }, error: null }
  const authAccess = { ...access, createSollyAuthClient: () => authAvailable ? { auth: {
    signInWithOtp: async () => { otpSends++; return { error: null } }, verifyOtp: async () => { otpVerifies++; return otpResult },
  } } : null, allowSollyOtpRequest: async () => otpAllowed, setVerifiedSollyIdentity: () => identityMints++ }
  const otpRequest = load('app/api/solly/auth/request/route.ts', { 'next/server': next, '@/lib/solly/access': authAccess })
  const otpVerify = load('app/api/solly/auth/verify/route.ts', { 'next/server': next, '@/lib/solly/access': authAccess })
  const otpBody = { email: 'victim@example.test', code: '123456', user: { email: 'victim@example.test', verified: true } }
  check((await otpRequest.POST(request(otpBody, '', 'https://attacker.example'))).status, 403); check((await otpVerify.POST(request(otpBody, '', 'https://attacker.example'))).status, 403); check(otpSends, 0); check(otpVerifies, 0)
  otpAllowed = false; check((await otpRequest.POST(request(otpBody))).status, 429); check((await otpVerify.POST(request(otpBody))).status, 429); check(otpSends, 0); check(otpVerifies, 0)
  otpAllowed = true; authAvailable = false; check((await otpRequest.POST(request(otpBody))).status, 503); authAvailable = true
  check((await otpRequest.POST(request(otpBody))).status, 200); check(otpSends, 1); check(identityMints, 0)
  otpResult = { data: { user: { id: 'user', email: 'victim@example.test' } }, error: null }; check((await otpVerify.POST(request(otpBody))).status, 403); check(identityMints, 0)
  otpResult = { data: { user: { id: 'user', email: 'attacker@example.test', email_confirmed_at: '2026-01-01' } }, error: null }; check((await otpVerify.POST(request(otpBody))).status, 403); check(identityMints, 0)
  otpResult = { data: { user: { id: 'user', email: 'victim@example.test', email_confirmed_at: '2026-01-01' } }, error: null }; check((await otpVerify.POST(request(otpBody))).status, 200); check(identityMints, 1)
  console.log(`PASS: ${assertions} offline Solly security assertions; no real emails, Stripe calls, AI calls or network requests.`)
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
