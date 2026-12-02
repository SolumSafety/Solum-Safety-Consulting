import "server-only"
import { timingSafeEqual } from "node:crypto"
import type { NextRequest } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase-admin"

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterMinutes: number }

/** Vercel supplies the caller address; never use a request email as identity. */
export function getClientIdentifier(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for")
  return forwarded?.split(",")[0]?.trim() || "unknown"
}

function validAdminBypass(provided: string | undefined): boolean {
  const expected = process.env.SOLLY_ADMIN_BYPASS_KEY
  if (!provided || !expected) return false
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Atomically count requests. Storage errors must not authorise paid AI use. */
export async function checkRateLimit(params: {
  identifier: string
  route: string
  maxRequests: number
  windowMinutes: number
  bypassKey?: string
  failClosed?: boolean
}): Promise<RateLimitResult> {
  const { identifier, route, maxRequests, windowMinutes, bypassKey } = params
  if (validAdminBypass(bypassKey)) return { allowed: true }
  const denied: RateLimitResult = { allowed: false, retryAfterMinutes: windowMinutes }
  const supabaseAdmin = getSupabaseAdmin()
  if (!supabaseAdmin) {
    console.error("[solly] Rate limiter unavailable for", route)
    return denied
  }

  const { data, error } = await supabaseAdmin.rpc("solly_increment_rate_limit", {
    p_identifier: identifier,
    p_route: route,
    p_window_minutes: windowMinutes,
  })
  if (error || typeof data !== "number" || !Number.isFinite(data)) {
    console.error("[solly] Rate limit could not be verified:", error?.message ?? "Invalid counter")
    return denied
  }
  return data > maxRequests ? denied : { allowed: true }
}
