import { NextRequest, NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase-admin"
import { stripe } from "@/lib/stripe"
import { requireSollyConversationAccess } from "@/lib/solly/access"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const sessionId = request.nextUrl.searchParams.get("session_id")
  const conversationId = request.nextUrl.searchParams.get("conversation_id")
  if (!sessionId || !conversationId) return NextResponse.json({ error: "Missing session_id or conversation_id." }, { status: 400 })
  try {
    if (!(await requireSollyConversationAccess(conversationId))) return NextResponse.json({ error: "Conversation access required. Verify your contact email to recover it." }, { status: 403 })
    const supabaseAdmin = getSupabaseAdmin()
    if (!supabaseAdmin) return NextResponse.json({ error: "Solly is temporarily unavailable. Please try again shortly." }, { status: 503 })
    let session
    try {
      // One retrieval catches full refunds even before the refund webhook arrives.
      session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] })
    } catch {
      return NextResponse.json({ error: "Invalid or unknown purchase session." }, { status: 403 })
    }
    // Exact binding BEFORE any database write.
    if (session.metadata?.conversationId !== conversationId) return NextResponse.json({ error: "Purchase does not match this conversation." }, { status: 403 })
    if (session.mode !== "payment" || session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status)) return NextResponse.json({ error: "Payment not verified." }, { status: 403 })
    const intent = typeof session.payment_intent === "object" ? session.payment_intent : null
    const charge = intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null
    if (session.payment_status === "paid" && (session.amount_total ?? 0) > 0) {
      if (!intent || intent.status !== "succeeded" || !charge || charge.refunded || charge.disputed || (charge.amount > 0 && charge.amount_refunded >= charge.amount)) return NextResponse.json({ error: "Purchase is no longer active or could not be verified." }, { status: 403 })
    }
    const codes = [...new Set((session.metadata?.codes ?? "").split(",").filter(Boolean))]
    if (codes.length === 0) return NextResponse.json({ error: "Purchase could not be matched to any templates." }, { status: 404 })
    const email = session.customer_details?.email ?? session.customer_email ?? null
    const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : intent?.id
    const lookupPurchase = () => supabaseAdmin.from("form_purchases").select("id, status, conversation_id, form_codes").eq("stripe_checkout_session_id", sessionId).maybeSingle()
    let { data: purchase, error: lookupError } = await lookupPurchase()
    if (lookupError) return NextResponse.json({ error: "Could not check purchase access." }, { status: 503 })
    if (purchase && (purchase.status !== "paid" || purchase.conversation_id !== conversationId)) return NextResponse.json({ error: "Purchase is no longer active." }, { status: 403 })
    if (!purchase) {
      const { error: insertError } = await supabaseAdmin.from("form_purchases").upsert({
        email: email ?? "unknown@solumsafetyconsulting.com.au", form_codes: codes,
        amount_cents: session.amount_total ?? 0, currency: "aud", status: "paid",
        stripe_checkout_session_id: sessionId, stripe_payment_intent: paymentIntent ?? null, conversation_id: conversationId,
      }, { onConflict: "stripe_checkout_session_id", ignoreDuplicates: true })
      if (insertError) return NextResponse.json({ error: "Could not record purchase." }, { status: 503 })
      // The insert may have matched a refunded row created concurrently.
      const result = await lookupPurchase()
      purchase = result.data
      if (result.error) return NextResponse.json({ error: "Could not check purchase access." }, { status: 503 })
    }
    if (!purchase || purchase.status !== "paid" || purchase.conversation_id !== conversationId || !Array.isArray(purchase.form_codes) || !codes.every((code) => purchase.form_codes.includes(code))) return NextResponse.json({ error: "Purchase is no longer active." }, { status: 403 })
    for (const code of codes) {
      const { data: formSession, error: fetchError } = await supabaseAdmin.from("form_sessions").select("id, final_html, status").eq("conversation_id", conversationId).eq("form_code", code).maybeSingle()
      if (fetchError || !formSession?.final_html || !["ready_for_purchase", "delivered"].includes(formSession.status)) return NextResponse.json({ error: "Matching drafts are not ready. Please try again shortly." }, { status: 503 })
      const { error: unlockError } = await supabaseAdmin.from("form_sessions").update({ status: "delivered", form_purchase_id: purchase.id, updated_at: new Date().toISOString() }).eq("id", formSession.id)
      if (unlockError) return NextResponse.json({ error: "Could not unlock documents. Please try again." }, { status: 503 })
    }
    // Checkout email is contact data; it NEVER creates a verified identity.
    const { error: completeError } = await supabaseAdmin.from("solly_conversations").update({ status: "completed", client_email: email, updated_at: new Date().toISOString() }).eq("id", conversationId)
    if (completeError) return NextResponse.json({ error: "Could not finish purchase access." }, { status: 503 })
    return NextResponse.redirect(`${request.nextUrl.origin}/solly/complete?conversation=${encodeURIComponent(conversationId)}`)
  } catch (err) {
    console.log("[solly] Verify error:", err instanceof Error ? err.message : err)
    return NextResponse.json({ error: "Could not verify purchase." }, { status: 500 })
  }
}
