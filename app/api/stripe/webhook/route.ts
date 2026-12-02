import { NextRequest, NextResponse } from "next/server"
import { headers } from "next/headers"
import type Stripe from "stripe"
import { stripe } from "@/lib/stripe"
import { getSupabaseAdmin } from "@/lib/supabase-admin"
import { decodeCodesFromMetadata } from "@/lib/checkout"
import { SOLLY_PACKAGE_SKU, grantSollyEntitlementIfPurchased } from "@/lib/solly-entitlement"
import { notifyPaidPurchase } from "@/lib/purchase-notifications"

export const runtime = "nodejs"

const CREDITS_PACK_SKU_HINT = "extra Solly drafts" // matches the product name set on the credits Payment Link
const CREDITS_PER_PACK = 10
const PACK_PRICE_CENTS = 1000 // $10 AUD; do not infer credits from a discounted total.

function requireDatabase() {
  const database = getSupabaseAdmin()
  if (!database) throw new Error("Fulfilment database is not configured")
  return database
}

function requireEmail(value: string | null | undefined): string {
  const email = value?.trim().toLowerCase() ?? ""
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Purchase has no valid buyer identity")
  }
  return email
}

function creditEmail(session: Stripe.Checkout.Session): string {
  // Only our server checkout writes creditOwnerEmail, from a verified identity.
  // Legacy metadata.email remains a purchase contact, never an ownership proof.
  return requireEmail(
    session.metadata?.type === "solly_credits" && session.metadata.creditOwnerEmail
      ? session.metadata.creditOwnerEmail
      : session.customer_details?.email ?? session.customer_email,
  )
}

async function grantCredits(email: string, sessionId: string, credits: number, amountCents: number, currency: string) {
  if (!Number.isSafeInteger(credits) || credits <= 0 || credits > 2147483647) {
    throw new Error("Invalid credit quantity")
  }
  const database = requireDatabase()
  // The ledger insert and increment MUST commit in the same SQL transaction.
  // A false result means a duplicate (including a refunded purchase tombstone).
  const { data, error } = await database.rpc("grant_solly_credits_purchase", {
    p_email: requireEmail(email),
    p_session_id: sessionId,
    p_credits: credits,
    p_amount_cents: amountCents,
    p_currency: currency,
  })
  if (error) throw new Error(`Could not grant credits: ${error.message}`)
  if (data !== true && data !== false) throw new Error("Credit grant RPC returned no result")
}

function documentCodes(session: Stripe.Checkout.Session): string[] {
  return [...new Set((session.metadata?.codes ?? "").split(",").map((code) => code.trim()).filter(Boolean))]
}

function purchaseRow(session: Stripe.Checkout.Session, status: "paid" | "refunded") {
  return {
    email: requireEmail(session.customer_details?.email ?? session.customer_email),
    form_codes: documentCodes(session),
    amount_cents: session.amount_total ?? 0,
    currency: session.currency ?? "aud",
    status,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null,
    conversation_id: session.metadata?.conversationId,
  }
}

async function unlockSollyDocuments(session: Stripe.Checkout.Session) {
  const database = requireDatabase()
  const codes = documentCodes(session)
  const conversationId = session.metadata?.conversationId
  if (!conversationId || !codes.length) throw new Error("Document purchase has incomplete metadata")
  const row = purchaseRow(session, "paid")
  const { data: createdPurchase, error: purchaseError } = await database
    .from("form_purchases")
    .upsert(row, { onConflict: "stripe_checkout_session_id", ignoreDuplicates: true })
    .select("id,status")
    .maybeSingle()
  if (purchaseError) throw new Error(`Could not record document purchase: ${purchaseError.message}`)

  const { data: purchase, error: existingError } = createdPurchase
    ? { data: createdPurchase, error: null }
    : await database.from("form_purchases").select("id,status").eq("stripe_checkout_session_id", session.id).maybeSingle()
  if (existingError) throw new Error(`Could not check document purchase: ${existingError.message}`)
  if (!purchase) throw new Error("Document purchase was not recorded")
  // Never restore a refunded purchase on a payment/notification retry.
  if (purchase.status !== "paid") return

  for (const code of codes) {
    const { data, error } = await database
      .from("form_sessions")
      .update({ status: "delivered", form_purchase_id: purchase.id, updated_at: new Date().toISOString() })
      .eq("conversation_id", conversationId)
      .eq("form_code", code)
      .select("id")
    if (error) throw new Error(`Could not unlock document: ${error.message}`)
    if (!data?.length) throw new Error("No matching document to unlock")
  }

  const { data, error } = await database
    .from("solly_conversations")
    .update({ status: "completed", client_email: row.email, updated_at: new Date().toISOString() })
    .eq("id", conversationId)
    .select("id")
  if (error) throw new Error(`Could not complete conversation: ${error.message}`)
  if (!data?.length) throw new Error("No matching conversation to complete")
}

async function revokeByStripeSession(session: Stripe.Checkout.Session) {
  const database = requireDatabase()
  const { data: entitlements, error: entitlementError } = await database
    .from("solly_entitlements").update({ status: "refunded" }).eq("stripe_session_id", session.id).select("id")
  if (entitlementError) throw new Error(`Could not revoke entitlement: ${entitlementError.message}`)
  const { data: purchases, error: purchaseError } = await database
    .from("form_purchases").update({ status: "refunded" }).eq("stripe_checkout_session_id", session.id).select("id")
  if (purchaseError) throw new Error(`Could not revoke document purchase: ${purchaseError.message}`)
  const { data: creditPurchases, error: creditError } = await database
    .from("solly_credit_purchases").update({ credits_granted: 0 }).eq("stripe_checkout_session_id", session.id).select("id")
  if (creditError) throw new Error(`Could not flag credit refund: ${creditError.message}`)
  if (!entitlements || !purchases || !creditPurchases) throw new Error("Refund updates returned no result")

  // Out-of-order refunds: create only the applicable missing purchase marker.
  // ignoreDuplicates preserves a concurrent insert; the final update sets the
  // terminal state. No balance is changed, including for already-spent credits.
  if (session.metadata?.conversationId && session.metadata?.codes && purchases.length === 0) {
    const { error } = await database.from("form_purchases").upsert(purchaseRow(session, "refunded"), {
      onConflict: "stripe_checkout_session_id", ignoreDuplicates: true,
    })
    if (error) throw new Error(`Could not record refunded document purchase: ${error.message}`)
    const { data, error: updateError } = await database.from("form_purchases")
      .update({ status: "refunded" }).eq("stripe_checkout_session_id", session.id).select("id")
    if (updateError || !data?.length) throw new Error("Could not persist document refund tombstone")
  }
  if (decodeCodesFromMetadata(session.metadata).includes(SOLLY_PACKAGE_SKU) && entitlements.length === 0) {
    const { error } = await database.from("solly_entitlements").upsert({
      email: requireEmail(session.customer_details?.email ?? session.customer_email),
      product_sku: SOLLY_PACKAGE_SKU,
      status: "refunded",
      stripe_session_id: session.id,
      stripe_payment_intent: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null,
    }, { onConflict: "stripe_session_id", ignoreDuplicates: true })
    if (error) throw new Error(`Could not record refunded entitlement: ${error.message}`)
    const { data, error: updateError } = await database.from("solly_entitlements")
      .update({ status: "refunded" }).eq("stripe_session_id", session.id).select("id")
    if (updateError || !data?.length) throw new Error("Could not persist entitlement refund tombstone")
  }
  if (creditPurchases.length === 0 && await creditsForPurchase(session) !== null) {
    const { error } = await database.from("solly_credit_purchases").upsert({
      email: creditEmail(session), stripe_checkout_session_id: session.id,
      credits_granted: 0, amount_cents: session.amount_total ?? 0, currency: session.currency ?? "aud",
    }, { onConflict: "stripe_checkout_session_id", ignoreDuplicates: true })
    if (error) throw new Error(`Could not record credit refund tombstone: ${error.message}`)
    const { data, error: updateError } = await database.from("solly_credit_purchases")
      .update({ credits_granted: 0 }).eq("stripe_checkout_session_id", session.id).select("id")
    if (updateError || !data?.length) throw new Error("Could not persist credit refund tombstone")
  }
}

async function revokeForPaymentIntent(paymentIntentId: string | null) {
  if (!paymentIntentId) throw new Error("Refund/dispute has no payment intent")
  const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 100 })
  for (const session of sessions.data) await revokeByStripeSession(session)
  // A non-Checkout payment has no purchase in this application to revoke.
  if (sessions.has_more) throw new Error("More refund sessions require processing")
}

export async function POST(request: NextRequest) {
  const signature = (await headers()).get("stripe-signature")
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
  if (!signature || !webhookSecret) {
    return NextResponse.json({ error: "Webhook not configured." }, { status: 500 })
  }
  const rawBody = await request.text()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret)
  } catch {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 })
  }

  const isCheckout = event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded"
  let fulfilmentFailed = false
  try {
    if (isCheckout) {
      const session = event.data.object as Stripe.Checkout.Session
      if (session.mode !== "payment" || session.status !== "complete" ||
          (session.payment_status !== "paid" && session.payment_status !== "no_payment_required")) {
        return NextResponse.json({ received: true })
      }
      if (session.metadata?.conversationId || session.metadata?.codes) {
        await unlockSollyDocuments(session)
      } else {
        // Webhook payloads omit line_items. Always fetch for metadata-free links.
        const credits = await creditsForPurchase(session)
        if (credits !== null) {
          await grantCredits(creditEmail(session), session.id, credits, session.amount_total ?? 0, session.currency ?? "aud")
        }
      }
      await grantSollyEntitlementIfPurchased({
        codes: decodeCodesFromMetadata(session.metadata),
        email: session.customer_details?.email ?? session.customer_email,
        stripeSessionId: session.id,
        stripePaymentIntent: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null,
      })
    }
    if (event.type === "charge.refunded") {
      const charge = event.data.object as Stripe.Charge
      // A partial refund must not revoke the entire purchase.
      if (charge.amount > 0 && charge.amount_refunded >= charge.amount) {
        await revokeForPaymentIntent(typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id ?? null)
      }
    }
    if (event.type === "charge.dispute.created") {
      // This event contains a Dispute, not a Charge. Resolve its charge first.
      const dispute = event.data.object as Stripe.Dispute
      const charge = typeof dispute.charge === "string" ? await stripe.charges.retrieve(dispute.charge) : dispute.charge
      const intent = charge?.payment_intent ?? dispute.payment_intent
      await revokeForPaymentIntent(typeof intent === "string" ? intent : intent?.id ?? null)
    }
  } catch (err) {
    fulfilmentFailed = true
    console.error("[webhook] Fulfilment failed:", err instanceof Error ? err.message : "Unknown fulfilment error")
  }

  // Owner notification is independent of fulfilment, and retains its durable
  // session marker plus provider idempotency key across Stripe retries.
  let notificationFailed = false
  if (isCheckout) {
    try {
      await notifyPaidPurchase(event.data.object as Stripe.Checkout.Session)
    } catch (err) {
      notificationFailed = true
      console.error("[webhook] Purchase notification failed:", err instanceof Error ? err.message : "Unknown notification error")
    }
  }
  if (fulfilmentFailed) return NextResponse.json({ error: "Fulfilment failed; retry required." }, { status: 500 })
  if (notificationFailed) return NextResponse.json({ error: "Purchase notification failed; retry required." }, { status: 500 })
  return NextResponse.json({ received: true })
}

async function creditsForPurchase(session: Stripe.Checkout.Session): Promise<number | null> {
  if (session.metadata?.type === "solly_credits") {
    const value = session.metadata.credits ?? String(CREDITS_PER_PACK)
    if (!/^[1-9]\d*$/.test(value)) throw new Error("Invalid credit pack metadata")
    const credits = Number(value)
    if (!Number.isSafeInteger(credits) || credits > 2147483647) throw new Error("Invalid credit pack quantity")
    return credits
  }
  const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100, expand: ["data.price.product"] })
  let credits = 0
  for (const item of items.data) {
    const product = item.price?.product
    const productName = product && typeof product !== "string" && "name" in product ? product.name : ""
    // No stable credit Price/Product IDs exist in the local catalogue. Prefer
    // the locally known pack's price/product data, retaining the exact legacy
    // hint for existing static links. Never derive quantity from amount_total.
    const namedPack = productName === `${CREDITS_PER_PACK} ${CREDITS_PACK_SKU_HINT}`
    const knownPack = namedPack && item.price?.currency === "aud" && item.price.unit_amount === PACK_PRICE_CENTS
    if (knownPack || (item.description ?? "").includes(CREDITS_PACK_SKU_HINT) || productName.includes(CREDITS_PACK_SKU_HINT)) {
      const quantity = item.quantity ?? 1
      if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Invalid credit line-item quantity")
      credits += CREDITS_PER_PACK * quantity
    }
  }
  if (items.has_more) throw new Error("Credit classification requires all line items")
  // Retrieval errors intentionally propagate: Stripe must retry, not skip grants.
  if (!Number.isSafeInteger(credits) || credits > 2147483647) throw new Error("Invalid credit quantity")
  return credits > 0 ? credits : null
}
