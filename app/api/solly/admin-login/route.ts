import { NextRequest, NextResponse } from "next/server"

export async function POST(request: NextRequest) {
  const formData = await request.formData()
  const key = formData.get("key")?.toString() ?? ""
  const requestedPath = formData.get("redirect")?.toString() || "/"
  const expected = process.env.ADMIN_REVIEW_KEY
  const origin = request.nextUrl.origin

  // Never concatenate untrusted input with the origin: e.g. @evil.test
  // would turn the intended host into URL credentials and change the host.
  let destination = new URL("/", origin)
  if (requestedPath.startsWith("/") && !requestedPath.startsWith("//") && !requestedPath.includes("\\")) {
    try {
      const candidate = new URL(requestedPath, origin)
      if (candidate.origin === origin) destination = candidate
    } catch {
      // Invalid paths use the safe local fallback in every authentication branch.
    }
  }

  if (!expected) {
    destination.searchParams.set("error", "not_configured")
    return NextResponse.redirect(destination)
  }

  if (key !== expected) {
    destination.searchParams.set("error", "wrong_key")
    return NextResponse.redirect(destination)
  }

  const response = NextResponse.redirect(destination)
  response.cookies.set("solly_admin_key", key, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 60 * 60 * 12, // 12 hours
    path: "/",
  })
  return response
}
