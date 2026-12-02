import "server-only"
import { getSupabaseAdmin } from "./supabase-admin"

export const SOLLY_PACKAGE_SKU = "SLMPKG-WHS-Bundle-001"

/**
 * Grants Solly WHS Agent access only when the SolumWHS package was purchased.
 * A session's first recorded status is preserved, including refund tombstones.
 * Database/configuration failures throw so webhook fulfilment can be retried.
 */
export async function grantSollyEntitlementIfPurchased(params: {
  codes: string[]
  email: string | null | undefined
  stripeSessionId: string
  stripePaymentIntent?: string | null
}): Promise<void> {
  const { codes, stripeSessionId, stripePaymentIntent } = params
  if (!codes.includes(SOLLY_PACKAGE_SKU)) return
  const email = params.email?.trim().toLowerCase() ?? ""
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Package purchase has no valid buyer email")
  }
  const database = getSupabaseAdmin()
  if (!database) throw new Error("Entitlement database is not configured")
  const { data: created, error } = await database.from("solly_entitlements").upsert({
    email,
    product_sku: SOLLY_PACKAGE_SKU,
    status: "paid",
    stripe_session_id: stripeSessionId,
    stripe_payment_intent: stripePaymentIntent ?? null,
  }, { onConflict: "stripe_session_id", ignoreDuplicates: true }).select("id,status").maybeSingle()
  if (error) throw new Error(`Could not grant Solly entitlement: ${error.message}`)
  if (created) return
  const { data: existing, error: lookupError } = await database.from("solly_entitlements")
    .select("id,status").eq("stripe_session_id", stripeSessionId).maybeSingle()
  if (lookupError) throw new Error(`Could not check Solly entitlement: ${lookupError.message}`)
  if (!existing) throw new Error("Entitlement was not recorded")
  // Paid duplicates and refunded/revoked purchases are all legitimate no-ops.
}
