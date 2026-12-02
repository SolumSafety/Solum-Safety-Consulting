import "server-only"
import { createHmac, timingSafeEqual, createHash } from "node:crypto"
import { cookies } from "next/headers"
import type { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { getSupabaseAdmin } from "@/lib/supabase-admin"
import { SOLLY_PACKAGE_SKU } from "@/lib/solly-entitlement"
import { checkRateLimit, getClientIdentifier } from "@/lib/solly/rate-limit"

const IDENTITY_COOKIE = "solly_identity"
const CONVERSATION_TTL = 30 * 24 * 60 * 60
const IDENTITY_TTL = 7 * 24 * 60 * 60

type Capability = { kind: "conversation"; conversationId: string; exp: number }
type Identity = { kind: "identity"; email: string; userId: string; exp: number }
type SignedAccess = Capability | Identity

export function hasSollySigningSecret(): boolean {
  return Boolean(process.env.SOLLY_SESSION_SECRET || process.env.STRIPE_WEBHOOK_SECRET)
}

function secret(): string {
  const value = process.env.SOLLY_SESSION_SECRET || process.env.STRIPE_WEBHOOK_SECRET
  if (!value) throw new Error("Solly access signing secret is not configured")
  return value
}

function conversationCookie(conversationId: string): string {
  return `solly_conversation_${createHash("sha256").update(conversationId).digest("hex").slice(0, 24)}`
}

function sign(payload: SignedAccess): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${encoded}.${createHmac("sha256", secret()).update(encoded).digest("base64url")}`
}

function readSigned(value: string | undefined): SignedAccess | null {
  if (!value || value.length > 2048 || !hasSollySigningSecret()) return null
  try {
    const parts = value.split(".")
    if (parts.length !== 2) return null
    const expected = createHmac("sha256", secret()).update(parts[0]).digest()
    const supplied = Buffer.from(parts[1], "base64url")
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"))
    if (!Number.isSafeInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null
    if (payload.kind === "conversation" && typeof payload.conversationId === "string") return payload
    if (payload.kind === "identity" && typeof payload.email === "string" && typeof payload.userId === "string" && payload.userId && normalizeSollyEmail(payload.email) === payload.email) return payload
  } catch {
    // Invalid, expired or tampered capabilities never grant access.
  }
  return null
}

export function normalizeSollyEmail(value: unknown): string | null {
  if (typeof value !== "string") return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}

const cookieOptions = (maxAge: number) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  maxAge,
  expires: new Date(Date.now() + maxAge * 1000),
})

// Called ONLY by the creation paths, never by checkout/verify or recovery.
export function setSollyConversationAccess(response: NextResponse, conversationId: string): void {
  response.cookies.set(conversationCookie(conversationId), sign({
    kind: "conversation", conversationId, exp: Math.floor(Date.now() / 1000) + CONVERSATION_TTL,
  }), cookieOptions(CONVERSATION_TTL))
}

// Call only after server-side Supabase verifyOtp returned a confirmed user.
export function setVerifiedSollyIdentity(response: NextResponse, email: string, userId: string): void {
  const normalized = normalizeSollyEmail(email)
  if (!normalized || !userId) throw new Error("Invalid verified Solly identity")
  response.cookies.set(IDENTITY_COOKIE, sign({
    kind: "identity", email: normalized, userId, exp: Math.floor(Date.now() / 1000) + IDENTITY_TTL,
  }), cookieOptions(IDENTITY_TTL))
}

export async function getVerifiedSollyEmail(): Promise<string | null> {
  const payload = readSigned((await cookies()).get(IDENTITY_COOKIE)?.value)
  return payload?.kind === "identity" ? payload.email : null
}

export function clearVerifiedSollyIdentity(response: NextResponse): void {
  response.cookies.set(IDENTITY_COOKIE, "", { ...cookieOptions(0), expires: new Date(0) })
}

export async function requireSollyConversationAccess(conversationId: string): Promise<boolean> {
  if (typeof conversationId !== "string" || !conversationId || !hasSollySigningSecret()) return false
  const payload = readSigned((await cookies()).get(conversationCookie(conversationId))?.value)
  if (payload?.kind === "conversation" && payload.conversationId === conversationId) return true
  // Recovery requires actual mailbox verification, not a body or Stripe email.
  const email = await getVerifiedSollyEmail()
  const db = getSupabaseAdmin()
  if (!email || !db) return false
  const { data, error } = await db.from("solly_conversations").select("client_email").eq("id", conversationId).maybeSingle()
  return !error && normalizeSollyEmail(data?.client_email) === email
}

export type SollyPaymentLinkedSession = {
  conversation_id: string
  form_code: string
  form_purchase_id?: string | null
  solly_entitlement_id?: string | null
}

export async function hasActiveSollyDocumentPayment(session: SollyPaymentLinkedSession): Promise<boolean> {
  const db = getSupabaseAdmin()
  if (!db) return false
  if (session.form_purchase_id) {
    const { data, error } = await db.from("form_purchases")
      .select("id, status, conversation_id, form_codes").eq("id", session.form_purchase_id).maybeSingle()
    if (error) return false
    if (data?.status === "paid" && data.conversation_id === session.conversation_id && Array.isArray(data.form_codes) && data.form_codes.includes(session.form_code)) return true
  }
  if (session.solly_entitlement_id) {
    const { data, error } = await db.from("solly_entitlements").select("id, status, product_sku")
      .eq("id", session.solly_entitlement_id).maybeSingle()
    if (error) return false
    if (data?.status === "paid" && data.product_sku === SOLLY_PACKAGE_SKU) return true
  }
  return false
}

export function isSollySameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin")
  return origin === request.nextUrl.origin && request.headers.get("sec-fetch-site") !== "cross-site"
}

// A fresh client per request: verifyOtp must NEVER alter the cached admin client's auth state.
export function createSollyAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key || !hasSollySigningSecret()) return null
  try {
    return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })
  } catch { return null }
}

// OTP is abuse-sensitive: deliberately fail closed, independent of free chat limits/bypass keys.
export async function allowSollyOtpRequest(request: NextRequest, email: string, action: "request" | "verify"): Promise<boolean> {
  const db = getSupabaseAdmin()
  if (!db || !hasSollySigningSecret()) return false
  const ip = getClientIdentifier(request)
  for (const [identifier, max] of [[`ip:${ip}`, action === "request" ? 5 : 20], [`email:${createHash("sha256").update(email).digest("hex")}`, action === "request" ? 3 : 10]] as const) {
    const result = await checkRateLimit({
      identifier, route: `auth_${action}`, maxRequests: max, windowMinutes: 60, failClosed: true,
    })
    if (!result.allowed) return false
  }
  return true
}
