"use client"

import { useEffect, useState } from "react"

export default function SollyAccess({ onVerified }: { onVerified: (email: string | null) => void }) {
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [verifiedEmail, setVerifiedEmail] = useState<string | null>(null)
  const [requested, setRequested] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch("/api/solly/auth/verify", { cache: "no-store" }).then((response) => response.json()).then((data) => {
      if (!cancelled && typeof data.email === "string") {
        setVerifiedEmail(data.email)
        onVerified(data.email)
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, []) // Initial server identity check only; never trust this result on the server.

  async function submit(action: "request" | "verify") {
    setBusy(true)
    setMessage(null)
    try {
      const response = await fetch(`/api/solly/auth/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, ...(action === "verify" ? { code } : {}) }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error ?? "Email verification is unavailable.")
      if (action === "request") {
        setRequested(true)
        setMessage("Check your inbox for the code. It expires; use the most recent code.")
      } else {
        setVerifiedEmail(data.email)
        onVerified(data.email)
        setCode("")
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not verify email.")
    } finally { setBusy(false) }
  }

  async function signOut() {
    setBusy(true)
    try {
      const response = await fetch("/api/solly/auth/verify", { method: "DELETE" })
      if (!response.ok) throw new Error("Could not sign out.")
      setVerifiedEmail(null)
      onVerified(null)
      setEmail("")
      setRequested(false)
      setMessage(null)
    } catch { setMessage("Could not sign out. Please try again.") }
    finally { setBusy(false) }
  }

  return (
    <section className="rounded-xl border border-[#E4DFD3] bg-white p-4 text-sm text-[#5A6472]" aria-label="Verify Solly purchase email">
      <h2 className="font-semibold text-[#16294D]">Verify purchase email to use credits or bundle access</h2>
      <p className="mt-1 text-xs">Use the email on your purchase. Verification is optional for chatting and one-off document checkout.</p>
      {verifiedEmail ? (
        <div className="mt-3 flex items-center justify-between gap-2">
          <p className="break-all text-[#18707F]">Verified: {verifiedEmail}</p>
          <button type="button" onClick={signOut} disabled={busy} className="shrink-0 underline underline-offset-4 disabled:opacity-40">Sign out</button>
        </div>
      ) : (
        <form className="mt-3 space-y-2" onSubmit={(event) => { event.preventDefault(); void submit(requested ? "verify" : "request") }}>
          <div className="flex flex-wrap gap-2">
            <input type="email" autoComplete="email" aria-label="Purchase email" required value={email} onChange={(event) => { setEmail(event.target.value); setRequested(false); setCode("") }} placeholder="you@company.com.au" className="min-w-0 flex-1 rounded-lg border border-[#E4DFD3] px-3 py-2 outline-none focus:border-[#18707F]" />
            {requested && <input type="text" inputMode="numeric" autoComplete="one-time-code" aria-label="Email verification code" pattern="[0-9]{6,10}" maxLength={10} required value={code} onChange={(event) => setCode(event.target.value)} placeholder="Email code" className="w-32 rounded-lg border border-[#E4DFD3] px-3 py-2 outline-none focus:border-[#18707F]" />}
            <button disabled={busy} className="rounded-full bg-[#16294D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#18707F] disabled:opacity-40">{busy ? "Please wait…" : requested ? "Verify email" : "Send code"}</button>
          </div>
          {requested && <button type="button" disabled={busy} onClick={() => void submit("request")} className="text-xs text-[#18707F] underline underline-offset-4">Send a new code</button>}
        </form>
      )}
      {message && <p role="status" className="mt-2 text-xs">{message}</p>}
    </section>
  )
}
