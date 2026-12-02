const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')
let assertions = 0
function check(actual, expected) { assert.equal(actual, expected); assertions++ }
function load(relative, mocks = {}, env = {}) {
  const module = { exports: {} }
  const source = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  vm.runInNewContext(source, {
    module, exports: module.exports, URL, Date, process: { env }, console: { log() {}, error() {} },
    require(name) {
      if (name === 'server-only') return {}
      if (Object.hasOwn(mocks, name)) return mocks[name]
      throw new Error(`Unexpected dependency (network is forbidden): ${name}`)
    },
  }, { filename: relative })
  return module.exports
}
class Response {
  constructor(body, options = {}) { this.body = body; this.status = options.status ?? 200; this.headers = options.headers ?? {} }
  static json(body, options) { return new Response(body, options) }
  static redirect(url) { return new Response(null, { status: 307, headers: { location: String(url) } }) }
}
const next = { NextResponse: Response }
const PACKAGE = 'SLMPKG-WHS-Bundle-001'
const sample = {
  id: 'cs_test_offline', mode: 'payment', status: 'complete', livemode: true,
  payment_status: 'paid', amount_total: 1000, currency: 'aud', created: Math.floor(Date.now() / 1000),
  customer_details: { email: 'buyer@example.test' }, metadata: {}, payment_intent: 'pi_offline',
}
const request = { text: async () => '{}' }
const getRequest = (query = '') => {
  const url = `https://www.solumsafetyconsulting.com.au/api/solly/credits/verify${query}`
  return { url, nextUrl: new URL(url) }
}
function database() {
  const state = {
    records: { solly_entitlements: [], form_purchases: [], form_sessions: [], solly_conversations: [], solly_credit_purchases: [] },
    balances: new Map(), rpcCalls: [], failure: null, rpcFailure: false, noRpcResult: false, updates: [],
  }
  state.client = {
    async rpc(name, params) {
      state.rpcCalls.push({ name, params })
      if (state.rpcFailure) return { data: null, error: { message: 'injected RPC failure' } }
      if (state.noRpcResult) return { data: null, error: null }
      // Model the single transaction's externally observable result, not SQL.
      // Actual PostgreSQL concurrency/rollback must be tested separately.
      if (state.records.solly_credit_purchases.some((row) => row.stripe_checkout_session_id === params.p_session_id)) {
        return { data: false, error: null }
      }
      state.records.solly_credit_purchases.push({ id: `credit_${state.records.solly_credit_purchases.length}`, email: params.p_email, stripe_checkout_session_id: params.p_session_id, credits_granted: params.p_credits, amount_cents: params.p_amount_cents, currency: params.p_currency })
      state.balances.set(params.p_email, (state.balances.get(params.p_email) ?? 0) + params.p_credits)
      return { data: true, error: null }
    },
    from(table) {
      let mode = 'select', values, options, single = false
      const filters = []
      const query = {
        select() { return query },
        eq(key, value) { filters.push([key, value]); return query },
        upsert(row, config) { mode = 'upsert'; values = row; options = config; return query },
        update(row) { mode = 'update'; values = row; return query },
        maybeSingle() { single = true; return Promise.resolve(execute()) },
        then(resolve, reject) { return Promise.resolve(execute()).then(resolve, reject) },
      }
      function execute() {
        if (state.failure?.table === table && state.failure.mode === mode) return { data: null, error: { message: 'injected database failure' } }
        const list = state.records[table]
        if (!list) throw new Error(`Unexpected table: ${table}`)
        if (mode === 'upsert') {
          assert.equal(options.ignoreDuplicates, true, 'terminal states require ignored duplicate inserts')
          const existing = list.find((row) => row[options.onConflict] === values[options.onConflict])
          if (existing) return { data: single ? null : [], error: null }
          const row = { id: `${table}_${list.length}`, ...values }; list.push(row)
          return { data: single ? row : [row], error: null }
        }
        const matches = list.filter((row) => filters.every(([key, value]) => row[key] === value))
        if (mode === 'update') {
          state.updates.push({ table, values, count: matches.length })
          matches.forEach((row) => Object.assign(row, values))
        }
        return { data: single ? matches[0] ?? null : matches, error: null }
      }
      return query
    },
  }
  return state
}
function harness(session = sample) {
  const db = database()
  const h = { db, event: { type: 'checkout.session.completed', data: { object: structuredClone(session) } },
    notifications: 0, notificationFailure: false, lookupFailure: false, signatureFailure: false,
    signature: 'offline-signature', noDatabase: false, itemCalls: 0, sessionLists: 0, chargeCalls: 0,
    items: [{ description: '10 extra Solly drafts', quantity: 1 }], sessionList: [structuredClone(session)],
  }
  const stripe = {
    webhooks: { constructEvent() { if (h.signatureFailure) throw new Error('signature'); return h.event } },
    checkout: { sessions: {
      listLineItems: async () => { h.itemCalls++; if (h.lookupFailure) throw new Error('Stripe unavailable'); return { data: h.items, has_more: false } },
      list: async () => { h.sessionLists++; return { data: h.sessionList, has_more: false } },
    } },
    charges: { retrieve: async (id) => { h.chargeCalls++; check(id, 'ch_offline'); return { payment_intent: 'pi_offline' } } },
  }
  const admin = { getSupabaseAdmin: () => h.noDatabase ? null : db.client }
  const entitlement = load('lib/solly-entitlement.ts', { './supabase-admin': admin })
  h.route = load('app/api/stripe/webhook/route.ts', {
    'next/server': next,
    'next/headers': { headers: async () => ({ get: () => h.signature }) },
    '@/lib/stripe': { stripe },
    '@/lib/supabase-admin': admin,
    '@/lib/checkout': { decodeCodesFromMetadata: (metadata) => metadata?.productCode ? [metadata.productCode] : [] },
    '@/lib/solly-entitlement': entitlement,
    '@/lib/purchase-notifications': { notifyPaidPurchase: async () => { h.notifications++; if (h.notificationFailure) throw new Error('notification failure') } },
  }, { STRIPE_WEBHOOK_SECRET: 'offline-only' })
  h.post = () => h.route.POST(request)
  return h
}
const creditSession = (metadata = { type: 'solly_credits', credits: '10' }) => ({ ...structuredClone(sample), metadata })
const documentSession = () => ({ ...structuredClone(sample), metadata: { conversationId: 'conv_offline', codes: 'DOC', productCode: PACKAGE } })
function seedDocuments(h) {
  h.db.records.form_sessions.push({ id: 'doc_offline', conversation_id: 'conv_offline', form_code: 'DOC' })
  h.db.records.solly_conversations.push({ id: 'conv_offline' })
}
function refund(h, amountRefunded = 1000) {
  h.event = { type: 'charge.refunded', data: { object: { id: 'ch_offline', amount: 1000, amount_refunded: amountRefunded, payment_intent: 'pi_offline' } } }
}
async function main() {
  // Static metadata-free links must fetch line items for both paid event types.
  for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded']) {
    const h = harness(); h.event.type = type
    check((await h.post()).status, 200)
    check(h.itemCalls, 1)
    check(h.db.balances.get('buyer@example.test'), 10)
    check(h.db.records.solly_credit_purchases.length, 1)
    check(h.db.rpcCalls[0].name, 'grant_solly_credits_purchase')
    check(h.db.rpcCalls[0].params.p_amount_cents, 1000)
    check(h.notifications, 1)
  }
  const nonCredit = harness(); nonCredit.items = [{ description: 'WHS template', quantity: 1 }]
  check((await nonCredit.post()).status, 200); check(nonCredit.db.rpcCalls.length, 0)
  const unpaid = harness({ ...sample, payment_status: 'unpaid' })
  check((await unpaid.post()).status, 200); check(unpaid.notifications, 0); check(unpaid.itemCalls, 0)
  const incomplete = harness({ ...sample, status: 'open' })
  check((await incomplete.post()).status, 200); check(incomplete.db.rpcCalls.length, 0)
  const subscription = harness({ ...sample, mode: 'subscription' })
  check((await subscription.post()).status, 200); check(subscription.notifications, 0)
  const expanded = harness(); expanded.items = [{ description: 'Updated display text', quantity: 2, price: { currency: 'aud', unit_amount: 1000, product: { id: 'prod_offline', name: '10 extra Solly drafts' } } }]
  check((await expanded.post()).status, 200); check(expanded.db.balances.get('buyer@example.test'), 20)
  const quantity = harness(); quantity.items[0].quantity = -1
  check((await quantity.post()).status, 500); check(quantity.notifications, 1)
  const lookup = harness(); lookup.lookupFailure = true
  check((await lookup.post()).status, 500); check(lookup.notifications, 1); check(lookup.db.rpcCalls.length, 0)

  const retry = harness(creditSession()); retry.db.rpcFailure = true
  check((await retry.post()).status, 500); check(retry.notifications, 1)
  check(retry.db.records.solly_credit_purchases.length, 0); check(retry.db.balances.size, 0)
  retry.db.rpcFailure = false
  check((await retry.post()).status, 200); check(retry.db.balances.get('buyer@example.test'), 10)
  check((await retry.post()).status, 200); check(retry.db.balances.get('buyer@example.test'), 10)
  check(retry.db.records.solly_credit_purchases.length, 1); check(retry.itemCalls, 0)
  const noResult = harness(creditSession()); noResult.db.noRpcResult = true
  check((await noResult.post()).status, 500)
  const owner = harness(creditSession({ type: 'solly_credits', credits: '10', email: 'contact@example.test', creditOwnerEmail: 'account@example.test' }))
  check((await owner.post()).status, 200); check(owner.db.balances.get('account@example.test'), 10); check(owner.db.balances.has('contact@example.test'), false)
  for (const value of ['0', '-1', '10oops', '1.5', 'NaN', '2147483648']) {
    const invalid = harness(creditSession({ type: 'solly_credits', credits: value }))
    check((await invalid.post()).status, 500); check(invalid.notifications, 1); check(invalid.db.rpcCalls.length, 0)
  }
  const missingEmail = harness({ ...creditSession(), customer_details: null })
  check((await missingEmail.post()).status, 500); check(missingEmail.notifications, 1)
  const nullDb = harness(creditSession()); nullDb.noDatabase = true
  check((await nullDb.post()).status, 500); check(nullDb.notifications, 1)
  const badSignature = harness(); badSignature.signatureFailure = true
  check((await badSignature.post()).status, 400); check(badSignature.notifications, 0)
  const missingSignature = harness(); missingSignature.signature = null
  check((await missingSignature.post()).status, 500)

  // Fulfilment errors still attempt independent owner notifications.
  for (const failure of [{ table: 'form_purchases', mode: 'upsert' }, { table: 'form_sessions', mode: 'update' }, { table: 'solly_conversations', mode: 'update' }, { table: 'solly_entitlements', mode: 'upsert' }]) {
    const h = harness(documentSession()); seedDocuments(h); h.db.failure = failure
    check((await h.post()).status, 500); check(h.notifications, 1)
    h.db.failure = null
    check((await h.post()).status, 200)
  }
  const noRows = harness(documentSession())
  check((await noRows.post()).status, 500); check(noRows.notifications, 1)
  const malformedDocument = harness({ ...sample, metadata: { codes: 'DOC' } })
  check((await malformedDocument.post()).status, 500); check(malformedDocument.notifications, 1)
  check(malformedDocument.db.records.form_purchases.length, 0)
  const noConversation = harness(documentSession()); noConversation.db.records.form_sessions.push({ id: 'doc', conversation_id: 'conv_offline', form_code: 'DOC' })
  check((await noConversation.post()).status, 500); check(noConversation.notifications, 1)
  const mailFailure = harness(creditSession()); mailFailure.notificationFailure = true
  check((await mailFailure.post()).status, 500); check(mailFailure.db.balances.get('buyer@example.test'), 10)
  mailFailure.notificationFailure = false
  check((await mailFailure.post()).status, 200); check(mailFailure.db.balances.get('buyer@example.test'), 10)

  // Partial refunds preserve access; full refunds and disputes are terminal.
  const docs = harness(documentSession()); seedDocuments(docs)
  check((await docs.post()).status, 200)
  refund(docs, 500)
  check((await docs.post()).status, 200); check(docs.sessionLists, 0)
  check(docs.db.records.form_purchases[0].status, 'paid'); check(docs.db.records.solly_entitlements[0].status, 'paid')
  refund(docs)
  check((await docs.post()).status, 200)
  check(docs.db.records.form_purchases[0].status, 'refunded'); check(docs.db.records.solly_entitlements[0].status, 'refunded')
  const updatesBeforeReplay = docs.db.updates.filter((item) => item.table === 'form_sessions').length
  docs.event = { type: 'checkout.session.completed', data: { object: documentSession() } }
  check((await docs.post()).status, 200)
  check(docs.db.records.form_purchases[0].status, 'refunded'); check(docs.db.records.solly_entitlements[0].status, 'refunded')
  check(docs.db.updates.filter((item) => item.table === 'form_sessions').length, updatesBeforeReplay)
  const refundError = harness(documentSession()); refund(refundError); refundError.db.failure = { table: 'form_purchases', mode: 'update' }
  check((await refundError.post()).status, 500)
  const dispute = harness(creditSession())
  check((await dispute.post()).status, 200)
  dispute.event = { type: 'charge.dispute.created', data: { object: { id: 'dp_offline', charge: 'ch_offline' } } }
  check((await dispute.post()).status, 200); check(dispute.chargeCalls, 1)
  check(dispute.db.records.solly_credit_purchases[0].credits_granted, 0)
  check(dispute.db.balances.get('buyer@example.test'), 10)
  dispute.event = { type: 'checkout.session.completed', data: { object: creditSession() } }
  check((await dispute.post()).status, 200); check(dispute.db.balances.get('buyer@example.test'), 10)

  // Out-of-order refunds create tombstones without inventing/clawing balances.
  const earlyCredit = harness(creditSession()); refund(earlyCredit)
  check((await earlyCredit.post()).status, 200); check(earlyCredit.db.records.solly_credit_purchases[0].credits_granted, 0)
  check(earlyCredit.db.balances.size, 0)
  earlyCredit.event = { type: 'checkout.session.completed', data: { object: creditSession() } }
  check((await earlyCredit.post()).status, 200); check(earlyCredit.db.balances.size, 0)
  const earlyDocs = harness(documentSession()); seedDocuments(earlyDocs); refund(earlyDocs)
  check((await earlyDocs.post()).status, 200)
  earlyDocs.event = { type: 'checkout.session.completed', data: { object: documentSession() } }
  check((await earlyDocs.post()).status, 200)
  check(earlyDocs.db.records.form_purchases[0].status, 'refunded'); check(earlyDocs.db.records.solly_entitlements[0].status, 'refunded')
  check(earlyDocs.db.records.form_sessions[0].status, undefined)

  const free = harness({ ...documentSession(), payment_status: 'no_payment_required', amount_total: 0, payment_intent: null }); seedDocuments(free)
  check((await free.post()).status, 200); check(free.notifications, 1)
  check(free.db.records.form_purchases[0].amount_cents, 0); check(free.db.records.form_sessions[0].status, 'delivered')

  // GET credits verification retrieves Stripe, redirects, and has no DB module.
  let landingSession = creditSession(), retrieveError = false, retrieved = 0
  const verify = load('app/api/solly/credits/verify/route.ts', {
    'next/server': next,
    '@/lib/stripe': { stripe: { checkout: { sessions: { retrieve: async () => { retrieved++; if (retrieveError) throw new Error('offline error'); return landingSession } } } } },
  })
  check(typeof verify.GET, 'function'); check(verify.POST, undefined)
  check((await verify.GET(getRequest('?session_id=cs_test_offline'))).headers.location, 'https://www.solumsafetyconsulting.com.au/solly?credits=success')
  landingSession = { ...creditSession(), payment_status: 'no_payment_required', amount_total: 0 }
  check((await verify.GET(getRequest('?session_id=cs_test_offline'))).headers.location.endsWith('credits=success'), true)
  for (const invalid of [{ ...creditSession(), payment_status: 'unpaid' }, { ...creditSession(), status: 'open' }, { ...creditSession(), metadata: {} }, { ...creditSession(), mode: 'subscription' }]) {
    landingSession = invalid
    check((await verify.GET(getRequest('?session_id=cs_test_offline'))).headers.location.endsWith('credits=error'), true)
  }
  const previousRetrieves = retrieved
  check((await verify.GET(getRequest())).headers.location.endsWith('credits=error'), true); check(retrieved, previousRetrieves)
  retrieveError = true
  check((await verify.GET(getRequest('?session_id=bad'))).headers.location.endsWith('credits=error'), true)

  // Checkout contact email does not control an authenticated credit owner.
  let created, verifiedEmail = 'account@example.test'
  const checkoutMocks = {
    'next/server': next,
    '@/lib/stripe': { stripe: { checkout: { sessions: { create: async (data) => { created = data; return { url: 'https://checkout.stripe.com/offline' } } } } } },
    '@/lib/solly/access': { getVerifiedSollyEmail: async () => verifiedEmail },
  }
  const checkout = load('app/api/solly/credits/checkout/route.ts', checkoutMocks, { NEXT_PUBLIC_SITE_URL: 'https://preview.example.test/path' })
  const postRequest = (email) => ({ json: async () => ({ email }), headers: { get: () => 'https://attacker.example.test' } })
  check((await checkout.POST(postRequest('contact@example.test'))).status, 200)
  check(created.success_url, 'https://preview.example.test/api/solly/credits/verify?session_id={CHECKOUT_SESSION_ID}')
  check(created.customer_email, 'contact@example.test'); check(created.metadata.creditOwnerEmail, 'account@example.test')
  check(created.metadata.email, 'contact@example.test'); check(created.metadata.credits, '10')
  check(created.line_items[0].price_data.unit_amount, 1000); check(created.line_items[0].price_data.currency, 'aud')
  check(created.line_items[0].price_data.product_data.name, '10 extra Solly drafts')
  verifiedEmail = null
  const fallback = load('app/api/solly/credits/checkout/route.ts', checkoutMocks)
  check((await fallback.POST(postRequest('guest@example.test'))).status, 200)
  check(created.success_url.startsWith('https://www.solumsafetyconsulting.com.au/'), true)
  check(created.metadata.creditOwnerEmail, undefined)
  check((await checkout.POST(postRequest(123))).status, 400)
  check((await checkout.POST(postRequest('not-email'))).status, 400)

  // Template downloads: free promotions work; partial refunds preserve access;
  // full refunds/disputes deny before fetching any private file.
  let downloadSession = { ...sample, payment_status: 'no_payment_required', amount_total: 0, payment_intent: null },
    charge = { amount: 1000, amount_refunded: 0, disputed: false }, blobReads = 0, intentFailure = false, grantFailure = false
  const download = load('app/api/download/route.ts', {
    'next/server': next,
    '@vercel/blob': { get: async () => { blobReads++; return { stream: 'offline-file', blob: { contentType: 'application/pdf' } } } },
    '@/lib/stripe': { stripe: {
      checkout: { sessions: { retrieve: async () => downloadSession } },
      paymentIntents: { retrieve: async () => { if (intentFailure) throw new Error('offline Stripe unavailable'); return { latest_charge: charge } } },
    } },
    '@/lib/products': { getProduct: () => ({ files: ['private/template.pdf'] }) },
    '@/lib/checkout': { decodeCodesFromMetadata: () => ['TEMPLATE'] },
    '@/lib/solly-entitlement': { grantSollyEntitlementIfPurchased: async () => { if (grantFailure) throw new Error('grant failure') } },
  })
  const downloadRequest = { nextUrl: new URL('https://www.solumsafetyconsulting.com.au/api/download?session_id=cs_test_offline&file=private/template.pdf') }
  check((await download.GET(downloadRequest)).status, 200); check(blobReads, 1)
  downloadSession = sample; charge.amount_refunded = 500
  check((await download.GET(downloadRequest)).status, 200); check(blobReads, 2)
  charge.amount_refunded = 1000
  check((await download.GET(downloadRequest)).status, 403); check(blobReads, 2)
  charge.amount_refunded = 0; charge.disputed = true
  check((await download.GET(downloadRequest)).status, 403); check(blobReads, 2)
  intentFailure = true
  check((await download.GET(downloadRequest)).status, 500); check(blobReads, 2)
  intentFailure = false; charge.disputed = false; grantFailure = true
  check((await download.GET(downloadRequest)).status, 500); check(blobReads, 2)
  console.log(`PASS: ${assertions} offline Stripe fulfilment assertions; mocked Stripe/Supabase/notifications only, no live integration or SQL execution.`)
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
