import { NextRequest, NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase-admin"
import { stripe } from "@/lib/stripe"
import { isSollySameOrigin, getVerifiedSollyEmail, normalizeSollyEmail, requireSollyConversationAccess, hasActiveSollyDocumentPayment } from "@/lib/solly/access"
import { SOLLY_PACKAGE_SKU } from "@/lib/solly-entitlement"

export async function POST(request: NextRequest) {
  if (!isSollySameOrigin(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403 })
  try {
    const supabaseAdmin = getSupabaseAdmin()
    if (!supabaseAdmin) {
      return NextResponse.json({ error: "Solly is temporarily unavailable. Please try again shortly." }, { status: 503 })
    }

    const { conversationId, email } = (await request.json()) as {
      conversationId: string
      email: string
    }

    if (!conversationId) return NextResponse.json({ error: "Missing conversationId." }, { status: 400 })
    if (!(await requireSollyConversationAccess(conversationId))) return NextResponse.json({ error: "Conversation access required." }, { status: 403 })
    const verifiedEmail = await getVerifiedSollyEmail()
    const checkoutEmail = verifiedEmail ?? normalizeSollyEmail(email)

    const { data: conversation, error: convError } = await supabaseAdmin
      .from("solly_conversations")
      .select("*")
      .eq("id", conversationId)
      .single()

    if (convError || !conversation) {
      return NextResponse.json({ error: "Conversation not found." }, { status: 404 })
    }

    const confirmedCodes: string[] = conversation.confirmed_form_codes ?? []
    if (confirmedCodes.length === 0) {
      return NextResponse.json({ error: "No confirmed templates to finalize." }, { status: 400 })
    }

    const { data: sessions, error: sessionsError } = await supabaseAdmin
      .from("form_sessions")
      .select("*")
      .eq("conversation_id", conversationId)
      .in("form_code", confirmedCodes)

    if (sessionsError || !sessions || sessions.length !== confirmedCodes.length) {
      return NextResponse.json({ error: "Drafts not ready yet — run /api/solly/draft first." }, { status: 400 })
    }

    const notReady = sessions.filter((s) => s.status !== "ready_for_purchase" && s.status !== "delivered")
    if (notReady.length > 0) {
      return NextResponse.json(
        { error: `These templates aren't drafted yet: ${notReady.map((s) => s.form_code).join(", ")}` },
        { status: 400 },
      )
    }

    // ---------------------------------------------------------------
    // TRUE branch — client already holds the SolumWHS package entitlement.
    // ---------------------------------------------------------------
    if (sessions.every((session) => session.status === "delivered")) {
      const active = await Promise.all(sessions.map((session) => hasActiveSollyDocumentPayment(session)))
      if (active.every(Boolean)) return NextResponse.json({ unlocked: true, method: "existing_purchase", documents: sessions.map((session) => ({ formCode: session.form_code, sessionId: session.id })) })
    }
    const { data: entitlement, error: entError } = verifiedEmail
      ? await supabaseAdmin.from("solly_entitlements").select("id")
          .eq("email", verifiedEmail).eq("product_sku", SOLLY_PACKAGE_SKU).eq("status", "paid").limit(1).maybeSingle()
      : { data: null, error: null }
    if (entError) {
      console.log("[solly] Entitlement lookup failed:", entError.message)
      return NextResponse.json({ error: "Could not check bundle access. Please try again." }, { status: 503 })
    }

    if (entitlement) {
      const unlocked = []
      for (const session of sessions) {
        if (session.status !== "delivered" || !(await hasActiveSollyDocumentPayment(session))) {
          const { error: unlockError } = await supabaseAdmin
            .from("form_sessions")
            .update({
              status: "delivered",
              solly_entitlement_id: entitlement.id,
              updated_at: new Date().toISOString(),
            })
            .eq("id", session.id)

          if (unlockError) {
            console.log("[solly] Failed to unlock session", session.id, unlockError.message)
            return NextResponse.json({ error: "Could not unlock documents. Please try again." }, { status: 503 })
          }
        }
        unlocked.push({ formCode: session.form_code, sessionId: session.id })
      }

      const { error: completeError } = await supabaseAdmin
        .from("solly_conversations")
        .update({ status: "completed", client_email: verifiedEmail, updated_at: new Date().toISOString() })
        .eq("id", conversationId)

      if (completeError) return NextResponse.json({ error: "Could not finish document access." }, { status: 503 })
      return NextResponse.json({
        unlocked: true,
        method: "entitlement",
        documents: unlocked,
      })
    }

    // ---------------------------------------------------------------
    // FALSE branch — no bundle entitlement. Offer a one-off purchase for
    // the confirmed templates, or flag bundle-only ones for upsell.
    // ---------------------------------------------------------------
    const { data: templates, error: templatesError } = await supabaseAdmin
      .from("forms_library")
      .select("code, title, standalone_price_cents")
      .in("code", confirmedCodes)

    if (templatesError || !templates) {
      return NextResponse.json({ error: "Could not load pricing." }, { status: 500 })
    }

    const bundleOnly = templates.filter((t) => t.standalone_price_cents == null)
    const purchasable = templates.filter((t) => t.standalone_price_cents != null)

    if (bundleOnly.length > 0 && purchasable.length === 0) {
      return NextResponse.json({
        unlocked: false,
        requiresBundle: true,
        bundleOnlyCodes: bundleOnly.map((t) => t.code),
        message:
          "These templates are only available as part of the full SolumWHS package ($165, unlocks Solly for everything, forever).",
      })
    }

    const lineItems = purchasable.map((t) => ({
      price_data: {
        currency: "aud",
        product_data: { name: t.title },
        unit_amount: t.standalone_price_cents!,
      },
      quantity: 1,
    }))

    if (!checkoutEmail) return NextResponse.json({ error: "Enter a valid contact email for checkout, or verify your purchase email." }, { status: 400 })
    const origin = new URL(process.env.NEXT_PUBLIC_SITE_URL || request.nextUrl.origin).origin

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      customer_email: checkoutEmail,
      metadata: {
        conversationId,
        codes: purchasable.map((t) => t.code).join(","),
      },
      success_url: `${origin}/api/solly/verify?session_id={CHECKOUT_SESSION_ID}&conversation_id=${encodeURIComponent(conversationId)}`,
      cancel_url: `${origin}/solly?conversation=${encodeURIComponent(conversationId)}`,
    })

    if (!session.url) {
      return NextResponse.json({ error: "Could not start checkout." }, { status: 500 })
    }

    await supabaseAdmin
      .from("solly_conversations")
      .update({ status: "ready_for_purchase", client_email: checkoutEmail, updated_at: new Date().toISOString() })
      .eq("id", conversationId)
      .neq("status", "completed")

    return NextResponse.json({
      unlocked: false,
      method: "one_off_purchase",
      checkoutUrl: session.url,
      bundleOnlyCodes: bundleOnly.length > 0 ? bundleOnly.map((t) => t.code) : undefined,
      bundleUpsellMessage:
        bundleOnly.length > 0
          ? `Note: ${bundleOnly.map((t) => t.title).join(", ")} ${bundleOnly.length > 1 ? "are" : "is"} bundle-only and not included in this checkout. The full $165 package unlocks these too, forever.`
          : undefined,
    })
  } catch (err) {
    console.log("[solly] Finalize error:", err instanceof Error ? err.message : err)
    return NextResponse.json({ error: "Could not finalize documents. Please try again." }, { status: 500 })
  }
}
