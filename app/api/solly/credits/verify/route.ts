import { NextRequest, NextResponse } from "next/server"
import { stripe } from "@/lib/stripe"

export async function GET(request: NextRequest) {
  const sessionId = request.nextUrl.searchParams.get("session_id")
  let status = "error"
  if (sessionId) {
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId)
      if (session.mode === "payment" && session.status === "complete" &&
          (session.payment_status === "paid" || session.payment_status === "no_payment_required") &&
          session.metadata?.type === "solly_credits") {
        status = "success"
      }
    } catch {
      // The landing page conveys payment state only; webhook grants credits.
    }
  }
  return NextResponse.redirect(new URL(`/solly?credits=${status}`, request.url))
}
