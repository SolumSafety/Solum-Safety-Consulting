import Link from "next/link"
import { Home } from "lucide-react"
import SollyChat from "@/components/solly/solly-chat"
import { getVerifiedSollyEmail, requireSollyConversationAccess } from "@/lib/solly/access"
import { getSupabaseAdmin } from "@/lib/supabase-admin"

export const dynamic = "force-dynamic"

export const metadata = {
  title: "Solly — WHS Agent | Solum Safety Consulting",
  description: "Chat with Solly to identify and complete the WHS templates and forms your site needs.",
}

export default async function SollyPage({ searchParams }: { searchParams: Promise<{ conversation?: string }> }) {
  const { conversation: conversationId } = await searchParams
  const verifiedEmail = await getVerifiedSollyEmail()
  let initialConversation
  if (conversationId && await requireSollyConversationAccess(conversationId)) {
    const db = getSupabaseAdmin()
    if (db) {
      const { data, error } = await db.from("solly_conversations").select("id, conversation, recommended_form_codes").eq("id", conversationId).maybeSingle()
      if (!error && data) initialConversation = data
    }
  }
  return (
    <main className="flex min-h-screen flex-col items-center bg-[#F6F4EF] px-4 py-10">
      <div className="mb-4 w-full max-w-3xl">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-[#5A6472] transition hover:text-[#18707F]"
        >
          <Home className="h-4 w-4" />
          Back to website
        </Link>
      </div>
      <div className="mb-6 text-center">
        <h1 className="text-2xl font-semibold text-[#16294D]">Talk to Solly</h1>
        <p className="mt-1 text-sm text-[#5A6472]">Your WHS Agent — find the right form, draft it, done.</p>
      </div>
      {conversationId && !initialConversation && <p className="mb-4 max-w-3xl text-sm text-[#5A6472]">Verify the contact email for this conversation below to recover access, or start a new conversation.</p>}
      <SollyChat clientEmail={verifiedEmail ?? undefined} initialConversation={initialConversation} />
    </main>
  )
}

