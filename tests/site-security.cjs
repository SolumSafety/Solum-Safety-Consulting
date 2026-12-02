// Offline only: every API/database/blob dependency is mocked. No dev server,
// network, email, payment, production write, or browser is used by this suite.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const jsxRuntime = require('react/jsx-runtime')
const DOMPurify = require('isomorphic-dompurify')
const root = path.resolve(__dirname, '..')
let assertions = 0
function check(value, expected, message) { assert.equal(value, expected, message); assertions++ }
function okay(value, message) { assert.ok(value, message); assertions++ }
function load(relative, mocks = {}, env = {}) {
  const module = { exports: {} }
  const source = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  vm.runInNewContext(source, {
    module, exports: module.exports, process: { env }, Buffer, URL, URLSearchParams, Response,
    console: { log() {}, warn() {}, error() {} },
    fetch() { throw new Error('Network calls are prohibited in offline tests') },
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name]
      if (name === 'react/jsx-runtime') return jsxRuntime
      if (name === 'isomorphic-dompurify') return DOMPurify
      throw new Error(`Unmocked dependency: ${name}`)
    },
  }, { filename: relative })
  return module.exports
}
const next = {
  NextResponse: {
    json: (body, options = {}) => ({ body, status: options.status ?? 200 }),
    redirect: (url) => ({ location: String(url), status: 307, cookieWrites: [], cookies: {
      set(name, value, options) { this.owner.cookieWrites.push({ name, value, options }) },
    } }),
  },
}
const redirect = next.NextResponse.redirect
next.NextResponse.redirect = (url) => { const response = redirect(url); response.cookies.owner = response; return response }
const headers = (values = {}) => ({ get: (name) => values[name] ?? null })
const request = (body, values = {}) => ({ json: async () => body, headers: headers(values) })
function rawNodes(node, predicate, output = []) {
  if (node == null || typeof node === 'boolean') return output
  if (Array.isArray(node)) { node.forEach((child) => rawNodes(child, predicate, output)); return output }
  if (typeof node !== 'object') return output
  if (predicate(node)) output.push(node)
  rawNodes(node.props?.children, predicate, output)
  return output
}
const htmlSinks = (tree) => rawNodes(tree, (node) => !!node.props?.dangerouslySetInnerHTML)
const badHtml = '<h2>Safe heading</h2><p><strong>Keep this</strong><a href="https://example.test/guide">Guide</a></p><script>alert(1)</script><img src=x onerror="alert(2)"><a href="javascript:alert(3)">bad</a><svg onload="alert(4)"><script>alert(5)</script></svg><iframe src="https://evil.test"></iframe>'
function checkSanitized(html) {
  okay(html.includes('<h2>Safe heading</h2>'))
  okay(html.includes('<strong>Keep this</strong>'))
  okay(html.includes('href="https://example.test/guide"'))
  check(/<script|onerror|onload|javascript:|<svg|<iframe/i.test(html), false)
}

async function testRedirects() {
  const env = { ADMIN_REVIEW_KEY: 'offline-secret' }
  const route = load('app/api/solly/admin-login/route.ts', { 'next/server': next }, env)
  const origin = 'https://solum.example.test'
  const post = (redirectTo, key) => route.POST({
    nextUrl: new URL(origin + '/api/solly/admin-login'),
    formData: async () => new Map([['key', key], ['redirect', redirectTo]]),
  })
  for (const badPath of ['@evil.test', '//evil.test', 'https://evil.test', 'blog/admin', '/\\evil.test', '\\evil.test', '/\n/evil.test', '///evil.test']) {
    for (const [configured, key, error] of [[true, 'offline-secret', null], [true, 'wrong', 'wrong_key'], [false, 'offline-secret', 'not_configured']]) {
      env.ADMIN_REVIEW_KEY = configured ? 'offline-secret' : undefined
      const response = await post(badPath, key)
      const location = new URL(response.location)
      check(location.origin, origin, badPath)
      check(location.pathname, '/', badPath)
      check(location.searchParams.get('error'), error)
      check(response.cookieWrites.length, configured && key === 'offline-secret' ? 1 : 0)
    }
  }
  env.ADMIN_REVIEW_KEY = 'offline-secret'
  const success = await post('/blog/admin?tab=drafts#preview', 'offline-secret')
  check(success.location, origin + '/blog/admin?tab=drafts#preview')
  check(success.cookieWrites[0].name, 'solly_admin_key')
  check(success.cookieWrites[0].options.httpOnly, true)
  check(success.cookieWrites[0].options.secure, true)
  check(success.cookieWrites[0].options.sameSite, 'lax')
  const failure = new URL((await post('/blog/admin?tab=drafts&error=old#preview', 'wrong')).location)
  check(failure.pathname, '/blog/admin')
  check(failure.searchParams.get('tab'), 'drafts')
  check(failure.searchParams.getAll('error').length, 1)
  check(failure.searchParams.get('error'), 'wrong_key')
  check(failure.hash, '#preview')
  console.log('PASS admin redirects: all branches stay same-origin, query preserved, cookie gated')
}

async function testUploads() {
  // Filesystem App Router mapping, not a live Next.js routing/runtime assertion.
  const endpoint = '/api/solly/upload-logo'
  const routeFile = path.posix.join('app', endpoint.slice(1), 'route.ts')
  okay(fs.existsSync(path.join(root, routeFile)))
  check(fs.existsSync(path.join(root, 'app/solly/upload-logo/route.ts')), false)
  okay(fs.readFileSync(path.join(root, 'components/solly/solly-chat.tsx'), 'utf8').includes('"/api/solly/upload-logo"'))
  const writes = [], uploads = [], events = []
  let authorized = true, found = true, dbAvailable = true, allowed = true, updateError = false
  const db = { from(table) {
    events.push('database')
    check(table, 'solly_conversations')
    return {
      select() { return { eq() { return { maybeSingle: async () => ({ data: found ? { id: 'owned-id' } : null, error: null }) } } } },
      update(value) { writes.push(value); return { eq: async () => { events.push('update'); return { error: updateError ? { message: 'offline failure' } : null } } } },
    }
  } }
  const route = load(routeFile, {
    'next/server': next,
    '@vercel/blob': { put: async (pathname, buffer, options) => { events.push('put'); uploads.push({ pathname, buffer, options }); return { url: 'https://blob.example.test/logo' } } },
    '@/lib/supabase-admin': { getSupabaseAdmin: () => dbAvailable ? db : null },
    '@/lib/solly/access': { requireSollyConversationAccess: async (id) => { events.push('access'); check(id, 'owned-id'); return authorized } },
    '@/lib/solly/rate-limit': { getClientIdentifier: () => 'offline-ip', checkRateLimit: async () => ({ allowed }) },
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvE0AAAAASUVORK5CYII=', 'base64')
  const fixtures = [
    [png, 'image/png', '.png'],
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9]), 'image/jpeg', '.jpg'],
    [Buffer.from('524946461a000000574542505650384c0d0000002f000000000710fd8ffe0722a2ff01', 'hex'), 'image/webp', '.webp'],
  ]
  const payload = (bytes = png, mediaType = 'image/png') => ({ conversationId: 'owned-id', imageBase64: bytes.toString('base64'), mediaType })
  for (const [bytes, mime, extension] of fixtures) {
    events.length = 0
    const response = await route.POST(request(payload(bytes, mime)))
    check(response.status, 200)
    check(response.body.logoUrl, 'https://blob.example.test/logo')
    okay(uploads.at(-1).pathname.endsWith(extension))
    check(uploads.at(-1).options.contentType, mime)
    check(uploads.at(-1).options.access, 'public')
    okay(events.indexOf('access') < events.indexOf('put'))
    okay(events.indexOf('access') < events.indexOf('update'))
    check(writes.at(-1).client_logo_url, response.body.logoUrl)
  }
  const beforeUploads = uploads.length, beforeWrites = writes.length
  for (const invalid of [
    payload(Buffer.from('<svg><script>alert(1)</script></svg>'), 'image/svg+xml'),
    payload(Buffer.from('<svg><script>alert(1)</script></svg>'), 'image/png'),
    payload(Buffer.from('not an image'), 'image/jpeg'),
    payload(png, 'image/jpeg'), payload(Buffer.from('RIFFxxxxNOTP'), 'image/webp'),
    payload(png.subarray(0, 7)), { ...payload(), imageBase64: 'a===', },
    { ...payload(), imageBase64: 'a b c d' }, { ...payload(), imageBase64: 'AB==' },
    { ...payload(), imageBase64: 'AAAA'.repeat(1_250_001) },
    { ...payload(), conversationId: 123 }, null, {},
  ]) check((await route.POST(request(invalid))).status, 400)
  check((await route.POST({ ...request(null), json: async () => { throw new Error('bad JSON') } })).status, 400)
  check(uploads.length, beforeUploads)
  check(writes.length, beforeWrites)
  authorized = false; events.length = 0
  check((await route.POST(request(payload()))).status, 403)
  check(events.includes('put'), false)
  check(events.includes('database'), false)
  check(writes.length, beforeWrites)
  authorized = true; found = false
  check((await route.POST(request(payload()))).status, 404)
  check(uploads.length, beforeUploads)
  found = true; allowed = false
  check((await route.POST(request(payload()))).status, 429)
  allowed = true; dbAvailable = false
  check((await route.POST(request(payload()))).status, 503)
  dbAvailable = true; updateError = true
  check((await route.POST(request(payload()))).status, 500)
  // Signature checks are not full image decoding; only mocked storage was used.
  console.log('PASS logo upload: API file dispatch, raster signatures/MIME, malformed/oversized data, ownership and failures')
}

async function testPrivateSync() {
  const item = { code: 'OFFLINE-FORM', name: 'Offline form' }
  let result, dbReads = 0, blobReads = 0
  const inserted = []
  const route = load('app/api/solly/admin/sync-templates/route.ts', {
    'next/server': next,
    '@vercel/blob': { get: async (pathname, options) => { blobReads++; check(pathname, 'private/offline.html'); check(options.access, 'private'); if (result instanceof Error) throw result; return result } },
    '@/lib/supabase-admin': { getSupabaseAdmin: () => ({ from(table) {
      check(table, 'forms_library'); dbReads++
      return { select: async () => ({ data: [], error: null }), insert: async (row) => { inserted.push(row); return { error: null } } }
    } }) },
    '@/lib/catalogue': { whsTemplates: [item], projectDocs: [] },
    '@/lib/products': { FILES: { [item.code]: ['private/offline.html'] }, PRICES: { [item.code]: 220 } },
  }, { SOLLY_ADMIN_BYPASS_KEY: 'offline-sync' })
  check((await route.POST(request({}, { 'x-solly-bypass': 'wrong' }))).status, 401)
  check(dbReads, 0); check(blobReads, 0)
  result = { statusCode: 200, stream: new Response('<h2>Authenticated template</h2>').body, url: 'https://never-fetch.example.test' }
  let response = await route.POST(request({}, { 'x-solly-bypass': 'offline-sync' }))
  check(response.status, 200)
  check(response.body.summary.inserted, 1)
  check(inserted[0].html_content, '<h2>Authenticated template</h2>')
  check(inserted[0].standalone_price_cents, 220)
  for (const bad of [null, { statusCode: 304, stream: null }, { statusCode: 403, stream: new Response('access denied').body }, { statusCode: 200, stream: null }, new Error('offline read failed')]) {
    result = bad
    response = await route.POST(request({}, { 'x-solly-bypass': 'offline-sync' }))
    check(response.body.summary.inserted, 0)
    check(response.body.summary.errors, 1)
    check(inserted.length, 1)
  }
  console.log('PASS private template sync: status-200 authenticated stream only, no fetch, failures never inserted')
}

async function testBlogSafety() {
  const post = { id: 'offline-post', slug: 'offline', title: 'Offline guide', content_html: badHtml, status: 'draft', meta_description: null, created_at: '2026-01-01' }
  const db = { from() { return { select() { return { eq() { return { eq() { return { maybeSingle: async () => ({ data: post }) } } } }, order: async () => ({ data: [post] }) } } } } }
  const publicPage = load('app/blog/[slug]/page.tsx', {
    'next/navigation': { notFound() { throw new Error('not found') } },
    'next/link': 'a', '@/components/site-header': { SiteHeader: 'header' }, '@/components/site-footer': { SiteFooter: 'footer' },
    '@/lib/supabase-admin': { getSupabaseAdmin: () => db },
  })
  const publicTree = await publicPage.default({ params: Promise.resolve({ slug: 'offline' }) })
  check(htmlSinks(publicTree).length, 1)
  checkSanitized(htmlSinks(publicTree)[0].props.dangerouslySetInnerHTML.__html)
  let cookie = 'offline-admin', dbCalls = 0
  const adminPage = load('app/blog/admin/page.tsx', {
    'next/headers': { cookies: async () => ({ get: () => ({ value: cookie }) }) },
    '@/lib/supabase-admin': { getSupabaseAdmin: () => { dbCalls++; return db } },
    './blog-admin-panel': { BlogAdminPanel: 'mock-admin-panel' },
  }, { ADMIN_REVIEW_KEY: 'offline-admin' })
  const adminTree = await adminPage.default({ searchParams: Promise.resolve({}) })
  const panel = rawNodes(adminTree, (node) => node.type === 'mock-admin-panel')[0]
  okay(panel)
  check(Object.hasOwn(panel.props, 'bypassKey'), false)
  check(JSON.stringify(panel.props).includes('offline-admin'), false)
  cookie = 'wrong'
  const deniedTree = await adminPage.default({ searchParams: Promise.resolve({}) })
  check(rawNodes(deniedTree, (node) => node.type === 'mock-admin-panel').length, 0)
  check(dbCalls, 1)
  let stateIndex = 0
  const states = [ [post], 'Topic', 'keyword', false, 'offline-post', null ]
  const client = load('app/blog/admin/blog-admin-panel.tsx', {
    react: { useState(initial) { const index = stateIndex++; return [states[index] ?? initial, (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }] } },
  })
  // Request functions close over the VM's blocked fetch. Inspect their
  // source invariants and exercise rendering with the installed DOMPurify.
  const clientTree = client.BlogAdminPanel({ initialPosts: [post] })
  check(htmlSinks(clientTree).length, 1)
  checkSanitized(htmlSinks(clientTree)[0].props.dangerouslySetInnerHTML.__html)
  const source = fs.readFileSync(path.join(root, 'app/blog/admin/blog-admin-panel.tsx'), 'utf8')
  check(source.includes('bypassKey'), false)
  check(source.includes('x-solly-bypass'), false)
  check((source.match(/credentials: "same-origin"/g) || []).length, 2)
  // Related API gates must be independently verified to accept the httpOnly
  // cookie; their ownership is coordinated separately from this source slice.
  console.log('PASS blog safety: public/admin render sanitization, server auth, no secret client props/header')
}

function testCatalogue() {
  const catalogue = load('lib/catalogue.ts')
  let query = '', currentComponent = '', openPreview = false
  const hooks = { useMemo: (factory) => factory(), useState: (initial) => [
    currentComponent === 'TemplatesCatalogue' && typeof initial === 'string' ? query :
      currentComponent === 'PreviewThumbnail' ? openPreview : initial,
    () => {},
  ] }
  const component = load('components/templates-catalogue.tsx', {
    react: hooks, 'next/link': 'a', 'lucide-react': new Proxy({}, { get: () => 'svg' }),
    '@/components/ui/button': { Button: 'button' },
    '@/components/buy-button': { BuyButton: 'mock-buy' }, '@/components/add-to-cart-button': { AddToCartButton: 'mock-cart' },
    '@/lib/catalogue': catalogue,
    '@/lib/products': { getProduct: () => null, isPurchasable: () => false, formatPrice: (cents) => String(cents) },
  })
  function call(fn, props) { const previous = currentComponent; currentComponent = fn.name; const tree = fn(props); currentComponent = previous; return tree }
  const render = () => call(component.TemplatesCatalogue, {})
  const folders = (tree) => rawNodes(tree, (node) => typeof node.type === 'function' && node.type.name === 'FolderShell')
  const generic = catalogue.bundles.find((bundle) => bundle.code === 'GTBT-SSC-Bundle-001')
  for (const search of ['gtbt-ssc', generic.code.toLowerCase(), 'ready-to-run', 'pre-start', 'generic toolbox talks', ' GTBT-SSC ']) {
    query = search
    const folder = folders(render()).find((node) => node.props.id === 'generic')
    okay(folder, search)
    check(folder.props.isOpen, true)
    const preview = rawNodes(folder, (node) => typeof node.type === 'function' && node.type.name === 'PreviewThumbnail')[0]
    check(preview.props.item.code, generic.code)
  }
  query = 'no-match-offline-xyz'
  check(folders(render()).some((node) => node.props.id === 'generic'), false)
  query = 'SSC-LDR'
  const leadership = folders(render()).find((node) => node.props.id === 'leadership')
  okay(leadership)
  const featured = rawNodes(leadership, (node) => typeof node.type === 'function' && node.type.name === 'TemplateCard')
  const additional = rawNodes(leadership, (node) => typeof node.type === 'function' && node.type.name === 'CompactRow')
  okay(featured.length > 0); okay(additional.length > 0)
  for (const card of [featured[0], additional[0]]) {
    check(card.props.maxPages, 3)
    const cardTree = call(card.type, card.props)
    const thumbnail = rawNodes(cardTree, (node) => typeof node.type === 'function' && node.type.name === 'PreviewThumbnail')[0]
    check(thumbnail.props.maxPages, 3)
    openPreview = true
    const previewTree = call(thumbnail.type, thumbnail.props)
    const lightbox = rawNodes(previewTree, (node) => typeof node.type === 'function' && node.type.name === 'PreviewLightbox')[0]
    check(lightbox.props.maxPages, 3)
    const pages = rawNodes(call(lightbox.type, lightbox.props), (node) => typeof node.type === 'function' && node.type.name === 'PreviewPageImage')
    check(pages.length, 3)
    pages.forEach((page, index) => check(page.props.src, `/thumbnails/${card.props.item.code}-${index + 1}.png`))
    const page = pages[0]
    const image = call(page.type, page.props)
    okay(typeof image.props.onError === 'function')
    // Simulate the error update using this component's own handler/state.
    let failed = false
    hooks.useState = () => [failed, (value) => { failed = value }]
    const before = call(page.type, page.props)
    before.props.onError()
    check(call(page.type, page.props), null)
    hooks.useState = (initial) => [currentComponent === 'PreviewThumbnail' ? openPreview : initial, () => {}]
  }
  console.log('PASS catalogue: canonical GTBT code/description aliases, three-page featured/additional previews, missing page hidden')
}

async function testCheckoutAndRobots() {
  const env = { NEXT_PUBLIC_SITE_URL: 'https://configured.example.test/prefix/' }
  const sessions = []
  const products = {
    FORM: { code: 'FORM', name: 'Form', description: 'Offline form', category: 'whs', priceInCents: 220 },
    TIER2: { code: 'TIER2', name: 'Tier 2', description: 'Desktop', category: 'service', priceInCents: 132000, stripePriceId: 'price_offline_tier2', redirectTo: 'https://assessor.example.test/api/auth/client/from-session' },
  }
  const actions = load('app/actions/stripe.ts', {
    '@/lib/stripe': { stripe: { checkout: { sessions: { create: async (options) => { sessions.push(options); return { url: 'https://checkout.example.test' } } } } } },
    '@/lib/products': { getProduct: (code) => products[code], isPurchasable: (code) => !!products[code] },
    '@/lib/checkout': { encodeCodesToMetadata: (codes) => ({ codes: codes.join(',') }) },
    '@/lib/promo': { validatePromo: () => ({ valid: true, label: 'Offline' }), resolveCouponId: async () => 'coupon_offline' },
    'next/headers': { headers() { throw new Error('Untrusted headers must never determine checkout URLs') } },
  }, env)
  check((await actions.startCheckout('FORM')).url, 'https://checkout.example.test')
  check(sessions.at(-1).success_url, 'https://configured.example.test/download?session_id={CHECKOUT_SESSION_ID}')
  check(sessions.at(-1).line_items[0].price_data.unit_amount, 220)
  await actions.startCartCheckout(['FORM', 'FORM', 'TIER2'])
  check(sessions.at(-1).line_items.length, 1)
  check(sessions.at(-1).success_url, 'https://configured.example.test/download?session_id={CHECKOUT_SESSION_ID}')
  await actions.startCheckout('TIER2')
  check(sessions.at(-1).line_items[0].price, 'price_offline_tier2')
  check(sessions.at(-1).success_url, 'https://assessor.example.test/api/auth/client/from-session?session_id={CHECKOUT_SESSION_ID}')
  check(sessions.at(-1).cancel_url, 'https://configured.example.test/services')
  for (const badConfiguration of [undefined, '', 'not-a-url', 'javascript:alert(1)', 'https://username:password@evil.test']) {
    env.NEXT_PUBLIC_SITE_URL = badConfiguration
    await actions.startCheckout('FORM')
    check(sessions.at(-1).success_url, 'https://www.solumsafetyconsulting.com.au/download?session_id={CHECKOUT_SESSION_ID}')
  }
  const robots = load('app/robots.ts').default()
  okay(robots.rules.disallow.includes('/blog/admin'))
  okay(robots.rules.disallow.includes('/api'))
  okay(fs.readFileSync(path.join(root, 'components/hero.tsx'), 'utf8').includes('href="/services"'))
  okay(fs.existsSync(path.join(root, 'app/services/page.tsx')))
  const howItWorks = fs.readFileSync(path.join(root, 'components/how-it-works-section.tsx'), 'utf8')
  okay(howItWorks.includes('href="#services"'))
  check(howItWorks.includes('href="#what-we-do"'), false)
  console.log('PASS checkout/navigation/robots: configured origins, safe fallback, external Tier 2 destination preserved, source links')
}

function testProductInvariants() {
  const catalogue = load('lib/catalogue.ts')
  const site = load('lib/site.ts')
  const prices = load('lib/product-prices.ts')
  const files = load('lib/product-files.ts')
  const products = load('lib/products.ts', {
    './catalogue': catalogue, './site': site,
    './product-prices': prices, './product-files': files,
  })
  check(products.getProduct(site.TIER2_CODE).priceInCents, 132000)
  okay(products.getProduct(site.TIER2_CODE).stripePriceId)
  check(products.PRODUCTS.filter((product) => product.category === 'service').length, 1)
  check(products.PRODUCTS.some((product) => /tier[ -]?3/i.test(product.name)), false)
  for (const [code, cents] of Object.entries(prices.PRODUCT_PRICES)) check(products.PRICES[code], cents)
  // Flag these for the owner, but do not silently reprice or deduplicate files.
  check(products.PRICES['PM-WHS-SSC-Bundle-001'], 1650)
  const swmsFiles = products.FILES['SSC-WHS-SWMS-001']
  check(swmsFiles.length, 4)
  check(new Set(swmsFiles).size, 4)
  check(new Set(swmsFiles.map((name) => name.replaceAll(' ', '_'))).size, 2)
  console.log('PASS immutable products: all price mappings preserved, Tier 2 $1320, no Tier 3 product; PM-WHS/SWMS anomalies unchanged')
}

async function main() {
  await testRedirects()
  await testUploads()
  await testPrivateSync()
  await testBlogSafety()
  testCatalogue()
  await testCheckoutAndRobots()
  testProductInvariants()
  console.log(`PASS site-security: ${assertions} assertions (offline mocked/source-only, no live runtime claims)`)
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
