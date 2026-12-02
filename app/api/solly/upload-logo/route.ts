import { NextRequest, NextResponse } from "next/server"
import { put } from "@vercel/blob"
import { getSupabaseAdmin } from "@/lib/supabase-admin"
import { checkRateLimit, getClientIdentifier } from "@/lib/solly/rate-limit"
import { requireSollyConversationAccess } from "@/lib/solly/access"

// Preserve the existing encoded request limit and also cap decoded bytes.
const MAX_BASE64_LENGTH = 5_000_000
const MAX_LOGO_BYTES = 3_750_000

function detectRaster(buffer: Buffer): { mime: string; extension: string } | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: "image/png", extension: "png" }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", extension: "jpg" }
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return { mime: "image/webp", extension: "webp" }
  }
  return null
}

export async function POST(request: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin()
    if (!supabaseAdmin) {
      return NextResponse.json({ error: "Solly is temporarily unavailable." }, { status: 503 })
    }

    const identifier = getClientIdentifier(request)
    const rateLimit = await checkRateLimit({
      identifier,
      route: "logo-upload",
      maxRequests: 10,
      windowMinutes: 60,
      bypassKey: request.headers.get("x-solly-bypass") ?? undefined,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json({ error: "Please wait a bit before uploading another logo." }, { status: 429 })
    }

    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid upload request." }, { status: 400 })
    }
    if (!payload || typeof payload !== "object") {
      return NextResponse.json({ error: "Missing conversationId or image." }, { status: 400 })
    }
    const { conversationId, imageBase64, mediaType } = payload as Record<string, unknown>
    if (typeof conversationId !== "string" || !conversationId || typeof imageBase64 !== "string" || !imageBase64 || typeof mediaType !== "string") {
      return NextResponse.json({ error: "Missing conversationId or image." }, { status: 400 })
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(mediaType)) {
      return NextResponse.json({ error: "Unsupported image type. Please use PNG, JPG, or WEBP." }, { status: 400 })
    }
    if (imageBase64.length > MAX_BASE64_LENGTH) {
      return NextResponse.json({ error: "Logo file is too large. Please use a smaller image." }, { status: 400 })
    }
    // Buffer.from otherwise tolerates malformed base64 and discards invalid bytes.
    if (imageBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) {
      return NextResponse.json({ error: "Invalid image data." }, { status: 400 })
    }
    const buffer = Buffer.from(imageBase64, "base64")
    if (!buffer.length || buffer.length > MAX_LOGO_BYTES) {
      return NextResponse.json({ error: "Logo file is too large or empty. Please use a smaller image." }, { status: 400 })
    }
    const format = detectRaster(buffer)
    if (!format || format.mime !== mediaType || buffer.toString("base64") !== imageBase64) {
      return NextResponse.json({ error: "Invalid image type. Please use a valid PNG, JPG, or WEBP." }, { status: 400 })
    }

    // A conversation ID alone is not authority to publish or replace its logo.
    if (!(await requireSollyConversationAccess(conversationId))) {
      return NextResponse.json({ error: "Not authorized for this conversation." }, { status: 403 })
    }
    const { data: conversation, error: conversationError } = await supabaseAdmin
      .from("solly_conversations")
      .select("id")
      .eq("id", conversationId)
      .maybeSingle()
    if (conversationError) {
      return NextResponse.json({ error: "Could not load conversation." }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: "Conversation not found." }, { status: 404 })
    }

    const blob = await put(`solly-logos/${conversationId}-${Date.now()}.${format.extension}`, buffer, {
      access: "public",
      contentType: format.mime,
    })

    const { error: updateError } = await supabaseAdmin
      .from("solly_conversations")
      .update({ client_logo_url: blob.url, updated_at: new Date().toISOString() })
      .eq("id", conversationId)
    if (updateError) {
      return NextResponse.json({ error: "Could not save logo. Please try again." }, { status: 500 })
    }

    return NextResponse.json({ logoUrl: blob.url })
  } catch (err) {
    console.log("[solly] Logo upload error:", err instanceof Error ? err.message : err)
    return NextResponse.json({ error: "Could not upload logo. Please try again." }, { status: 500 })
  }
}
