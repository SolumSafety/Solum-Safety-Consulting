import "server-only"
import { timingSafeEqual } from "node:crypto"
import type { NextRequest } from "next/server"

function matchesAdminKey(value: string | undefined | null): boolean {
  const expected = process.env.ADMIN_REVIEW_KEY
  if (!expected || !value) return false
  const supplied = Buffer.from(value)
  const trusted = Buffer.from(expected)
  return supplied.length === trusted.length && timingSafeEqual(supplied, trusted)
}

export function hasBlogAdminAccess(request: NextRequest): boolean {
  // Preserve explicitly authenticated server integrations; no key is sent to client components.
  if (matchesAdminKey(request.headers.get("x-solly-bypass"))) return true
  if (request.headers.get("origin") !== request.nextUrl.origin || request.headers.get("sec-fetch-site") === "cross-site") return false
  return matchesAdminKey(request.cookies.get("solly_admin_key")?.value)
}
