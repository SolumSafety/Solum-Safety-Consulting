import { NextRequest, NextResponse } from "next/server"
import { stripe } from "@/lib/stripe"
import { getVerifiedSollyEmail } from "@/lib/solly/access"

const CREDITS_PER_PACK = 10
const PACK_PRICE_CENTS = 1000 // $10 AUD

function getSiteUrl() {
  const url = new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://www.solumsafetyconsulting.com.au")
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Invalid site URL configuration")
  }
  return url.origin
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "A valid email is required to purchase extra drafts." }, { status: 400 })
    }

    const verifiedEmail = await getVerifiedSollyEmail()
    const origin = getSiteUrl()
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: "aud",
            product_data: {
              name: `${CREDITS_PER_PACK} extra Solly drafts`,
              description: "Top-up pack for the Solly WHS Agent draft limit.",
            },
            unit_amount: PACK_PRICE_CENTS,
          },
          quantity: 1,
        },
      ],
      // The submitted email is a purchase contact only. When signed in, bind
      // the credit owner independently to the server-verified account email.
      customer_email: email,
      metadata: {
        type: "solly_credits", email, credits: String(CREDITS_PER_PACK),
        ...(verifiedEmail ? { creditOwnerEmail: verifiedEmail.trim().toLowerCase() } : {}),
      },
      success_url: `${origin}/api/solly/credits/verify?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/solly`,
    })
    if (!session.url) return NextResponse.json({ error: "Could not start checkout." }, { status: 500 })
    return NextResponse.json({ checkoutUrl: session.url })
  } catch {
    return NextResponse.json({ error: "Could not start checkout. Please try again." }, { status: 500 })
  }
}
