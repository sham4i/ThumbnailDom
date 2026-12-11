import { serve } from "https://deno.land/std@0.168.0/http/server.ts"

// Server-side service catalog. The browser may only name a service type;
// price, billing mode and order metadata are never taken from the request.
const SERVICE_CATALOG: Record<
  string,
  {
    priceId: string
    mode: "payment" | "subscription"
    metadata: Record<string, string>
  }
> = {
  "starter-audit": {
    priceId: "price_1RbGDbGjGTuZA421O6m30oGB",
    mode: "payment",
    metadata: {
      service_type: "starter-audit",
      billing_cycle: "monthly",
      service_name: "Starter Audit",
      thumbnail_count: "3",
      delivery_time: "48 hours per thumbnail",
    },
  },
  "creator-pro": {
    priceId: "price_1RawbxGjGTuZA421cdNpCO5f",
    mode: "subscription",
    metadata: {
      service_type: "creator-pro",
      billing_cycle: "monthly",
      service_name: "Creator Packaging",
      thumbnail_count: "4",
      delivery_time: "48 hours",
    },
  },
  "creator-pro-plus": {
    priceId: "price_1RawcnGjGTuZA421VS3uLVxq",
    mode: "subscription",
    metadata: {
      service_type: "creator-pro-plus",
      billing_cycle: "monthly",
      service_name: "Growth System",
      thumbnail_count: "8",
      includes_visual_system: "true",
    },
  },
}

function allowedOrigins(): string[] {
  return (Deno.env.get("ALLOWED_ORIGINS") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
}

function resolveOrigin(req: Request): string | null {
  const requestOrigin = req.headers.get("origin")
  const allowlist = allowedOrigins()

  if (allowlist.length > 0) {
    return requestOrigin && allowlist.includes(requestOrigin) ? requestOrigin : null
  }

  // No allowlist configured: accept only a well-formed http(s) origin so that
  // the success/cancel URLs can never be pointed at an arbitrary string.
  if (!requestOrigin) return null
  try {
    const parsed = new URL(requestOrigin)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    return parsed.origin
  } catch {
    return null
  }
}

function corsHeadersFor(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin ?? "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  }
}

// Only a single-slash-prefixed relative path with safe characters is accepted.
function safeReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return "/"
  if (!value.startsWith("/") || value.startsWith("//")) return "/"
  if (!/^\/[A-Za-z0-9\-._~/]*$/.test(value)) return "/"
  return value
}

serve(async (req: Request) => {
  const origin = resolveOrigin(req)
  const corsHeaders = corsHeadersFor(origin)
  const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" }

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: jsonHeaders,
    })
  }

  if (!origin) {
    return new Response(JSON.stringify({ error: "Origin not allowed" }), {
      status: 403,
      headers: jsonHeaders,
    })
  }

  try {
    const stripeSecretKey = Deno.env.get("STRIPE_SECRET_KEY")
    if (!stripeSecretKey) {
      console.error("Checkout misconfigured: STRIPE_SECRET_KEY is not set")
      return new Response(JSON.stringify({ error: "Checkout is unavailable" }), {
        status: 500,
        headers: jsonHeaders,
      })
    }

    let payload: Record<string, unknown>
    try {
      payload = await req.json()
    } catch {
      return new Response(JSON.stringify({ error: "Invalid request" }), {
        status: 400,
        headers: jsonHeaders,
      })
    }

    const serviceType = typeof payload.serviceType === "string" ? payload.serviceType : ""
    const service = SERVICE_CATALOG[serviceType]
    if (!service) {
      return new Response(JSON.stringify({ error: "Unknown service" }), {
        status: 400,
        headers: jsonHeaders,
      })
    }

    const returnPath = safeReturnPath(payload.returnPath)

    const customerEmail =
      typeof payload.customerEmail === "string" &&
      payload.customerEmail.length <= 254 &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.customerEmail)
        ? payload.customerEmail
        : undefined

    const successUrl = `${origin}/success?session_id={CHECKOUT_SESSION_ID}&return_path=${encodeURIComponent(returnPath)}`
    const cancelUrl = `${origin}${returnPath}?canceled=true`

    const params: Record<string, string> = {
      "mode": service.mode,
      "line_items[0][price]": service.priceId,
      "line_items[0][quantity]": "1",
      "success_url": successUrl,
      "cancel_url": cancelUrl,
      "payment_method_types[0]": "card",
      "billing_address_collection": "required",
    }

    if (customerEmail) params["customer_email"] = customerEmail

    for (const [key, value] of Object.entries(service.metadata)) {
      params[`metadata[${key}]`] = value
    }

    const stripeResponse = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${stripeSecretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params),
    })

    if (!stripeResponse.ok) {
      console.error("Stripe API error:", stripeResponse.status, await stripeResponse.text())
      return new Response(JSON.stringify({ error: "Unable to start checkout" }), {
        status: 502,
        headers: jsonHeaders,
      })
    }

    const session = await stripeResponse.json()

    return new Response(
      JSON.stringify({ sessionId: session.id, url: session.url }),
      { status: 200, headers: jsonHeaders },
    )
  } catch (error) {
    console.error("Error creating checkout session:", error)
    return new Response(JSON.stringify({ error: "Unable to start checkout" }), {
      status: 500,
      headers: jsonHeaders,
    })
  }
})
