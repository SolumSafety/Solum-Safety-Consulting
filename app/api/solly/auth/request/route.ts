import { NextRequest, NextResponse } from "next/server"
import { allowSollyOtpRequest, createSollyAuthClient, isSollySameOrigin, normalizeSollyEmail } from "@/lib/solly/access"

export async function POST(request: NextRequest) {
  if (!isSollySameOrigin(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403 })
  try {
    const email = normalizeSollyEmail((await request.json())?.email)
    if (!email) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 })
    const auth = createSollyAuthClient()
    if (!auth) return NextResponse.json({ error: "Email verification is temporarily unavailable." }, { status: 503 })
    if (!(await allowSollyOtpRequest(request, email, "request"))) return NextResponse.json({ error: "Please wait before requesting another code." }, { status: 429 })
    // Supabase's email template must include {{ .Token }} for the code UI.
    const { error } = await auth.auth.signInWithOtp({ email, options: { shouldCreateUser: true } })
    if (error) return NextResponse.json({ error: "Could not send a verification code. Please try again later." }, { status: 503 })
    return NextResponse.json({ message: "Check your email for a verification code." }, { headers: { "Cache-Control": "private, no-store" } })
  } catch {
    return NextResponse.json({ error: "Could not request verification." }, { status: 400 })
  }
}
