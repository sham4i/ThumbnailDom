import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, stripe-signature",
}

const SIGNATURE_TOLERANCE_SECONDS = 300

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

async function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
): Promise<boolean> {
  // Header format: t=<unix timestamp>,v1=<hex hmac>[,v1=<hex hmac>...]
  let timestamp: string | null = null
  const signatures: string[] = []

  for (const part of signatureHeader.split(",")) {
    const [key, value] = part.split("=", 2).map((segment) => segment?.trim())
    if (key === "t" && value) timestamp = value
    if (key === "v1" && value) signatures.push(value)
  }

  if (!timestamp || signatures.length === 0) return false

  const timestampSeconds = Number(timestamp)
  if (!Number.isFinite(timestampSeconds)) return false

  const nowSeconds = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestampSeconds) > SIGNATURE_TOLERANCE_SECONDS) return false

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )

  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  )
  const expected = toHex(digest)

  return signatures.some((candidate) => timingSafeEqualHex(candidate, expected))
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: corsHeaders })
  }

  const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" }

  try {
    const stripeWebhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET")
    const supabaseUrl = Deno.env.get("SUPABASE_URL")
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")

    if (!stripeWebhookSecret || !supabaseUrl || !supabaseServiceKey) {
      console.error("Webhook misconfigured: missing required environment variables")
      return new Response(JSON.stringify({ error: "Webhook not configured" }), {
        status: 500,
        headers: jsonHeaders,
      })
    }

    const signature = req.headers.get("stripe-signature")
    const body = await req.text()

    if (!signature || !(await verifyStripeSignature(body, signature, stripeWebhookSecret))) {
      console.error("Rejected webhook with invalid or missing signature")
      return new Response(JSON.stringify({ error: "Invalid signature" }), {
        status: 400,
        headers: jsonHeaders,
      })
    }

    let event: any
    try {
      event = JSON.parse(body)
    } catch {
      return new Response(JSON.stringify({ error: "Invalid payload" }), {
        status: 400,
        headers: jsonHeaders,
      })
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data?.object ?? {}

        const orderData = {
          stripe_session_id: session.id,
          customer_email: session.customer_details?.email,
          amount_total: session.amount_total,
          currency: session.currency,
          payment_status: session.payment_status,
          metadata: session.metadata ?? {},
          created_at: new Date().toISOString(),
        }

        if (!orderData.stripe_session_id) {
          return new Response(JSON.stringify({ error: "Invalid payload" }), {
            status: 400,
            headers: jsonHeaders,
          })
        }

        const { error: insertError } = await supabase.from("orders").insert(orderData)

        if (insertError) {
          console.error("Error inserting order:", insertError)
          return new Response(JSON.stringify({ error: "Unable to process event" }), {
            status: 500,
            headers: jsonHeaders,
          })
        }
        break
      }

      case "payment_intent.succeeded": {
        const paymentIntent = event.data?.object ?? {}
        const sessionId = paymentIntent.metadata?.session_id
        if (sessionId) {
          const { error: updateError } = await supabase
            .from("orders")
            .update({ payment_status: "paid" })
            .eq("stripe_session_id", sessionId)
          if (updateError) console.error("Error updating order:", updateError)
        }
        break
      }

      case "payment_intent.payment_failed": {
        const failedPayment = event.data?.object ?? {}
        const sessionId = failedPayment.metadata?.session_id
        if (sessionId) {
          const { error: failError } = await supabase
            .from("orders")
            .update({ payment_status: "failed" })
            .eq("stripe_session_id", sessionId)
          if (failError) console.error("Error updating failed order:", failError)
        }
        break
      }

      default:
        console.log(`Unhandled event type: ${event.type}`)
    }

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: jsonHeaders,
    })
  } catch (error) {
    console.error("Webhook error:", error)
    return new Response(JSON.stringify({ error: "Webhook processing failed" }), {
      status: 400,
      headers: jsonHeaders,
    })
  }
})
