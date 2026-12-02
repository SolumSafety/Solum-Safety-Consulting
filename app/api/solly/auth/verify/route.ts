import { NextRequest, NextResponse } from "next/server"
import { allowSollyOtpRequest, clearVerifiedSollyIdentity, createSollyAuthClient, getVerifiedSollyEmail, isSollySameOrigin, normalizeSollyEmail, setVerifiedSollyIdentity } from "@/lib/solly/access"

export const dynamic = "force-dynamic"

export async function GET() {
  return NextResponse.json({ email: await getVerifiedSollyEmail() }, { headers: { "Cache-Control": "private, no-store" } })
}

export async function DELETE(request: NextRequest) {
  if (!isSollySameOrigin(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403 })
  const response = NextResponse.json({ email: null }, { headers: { "Cache-Control": "private, no-store" } })
  clearVerifiedSollyIdentity(response)
  return response
}

export async function POST(request: NextRequest) {
  if (!isSollySameOrigin(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403 })
  try {
    const body = await request.json()
    const email = normalizeSollyEmail(body?.email)
    const token = typeof body?.code === "string" ? body.code.trim() : ""
    if (!email || !/^\d{6,10}$/.test(token)) return NextResponse.json({ error: "Enter your email and the code from your inbox." }, { status: 400 })
    const auth = createSollyAuthClient()
    if (!auth) return NextResponse.json({ error: "Email verification is temporarily unavailable." }, { status: 503 })
    if (!(await allowSollyOtpRequest(request, email, "verify"))) return NextResponse.json({ error: "Too many attempts. Please wait before trying again." }, { status: 429 })
    const { data, error } = await auth.auth.verifyOtp({ email, token, type: "email" })
    const user = data?.user
    const verifiedEmail = normalizeSollyEmail(user?.email)
    if (error || !user?.id || !user.email_confirmed_at || verifiedEmail !== email) {
      return NextResponse.json({ error: "That code is invalid or expired." }, { status: 403 })
    }
    const response = NextResponse.json({ email: verifiedEmail }, { headers: { "Cache-Control": "private, no-store" } })
    setVerifiedSollyIdentity(response, verifiedEmail, user.id)
    return response
  } catch {
    return NextResponse.json({ error: "Could not verify this code." }, { status: 400 })
  }
}
