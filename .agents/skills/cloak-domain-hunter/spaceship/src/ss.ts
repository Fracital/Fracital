// Typed Spaceship REST client (X-API-Key + X-API-Secret headers).
// Reads credentials from process.env via dotenv (load in the CLI entrypoint).
// Base URL and shapes per https://docs.spaceship.dev/ (fetched 2026-10-09).

const API = 'https://spaceship.dev/api/v1'

export interface Credentials {
  key: string
  secret: string
}

export function loadCredentials(): Credentials {
  const key = process.env.SPACESHIP_API_KEY?.trim()
  const secret = process.env.SPACESHIP_API_SECRET?.trim()
  if (!key || !secret) {
    throw new Error(
      'missing SPACESHIP_API_KEY / SPACESHIP_API_SECRET — copy .env.example to .env and fill them in',
    )
  }
  return { key, secret }
}

// --- Response shapes (only the fields this tooling reads) ---

export interface AvailabilityResult {
  domain: string
  result: string // "available" | "registered" | ...
  premiumPricing?: PremiumPricing[]
}

export interface PremiumPricing {
  // Spaceship returns premium pricing only for premium names; shape is
  // intentionally open since the public spec does not fully pin it down.
  [key: string]: unknown
}

export interface PriceInfo {
  domain: string
  available: boolean
  premium: boolean
  premiumPricing: PremiumPricing[] | null
  // Standard (non-premium) registration price is NOT quoted by the public API.
  note: string
}

export interface DomainContacts {
  registrant: string
  admin?: string
  tech?: string
  billing?: string
  attributes?: string[]
}

export interface RegisterOptions {
  years?: number // 1..10, default 1
  autoRenew?: boolean // default false
  privacyLevel?: 'high' | 'public' // default high
  contacts: DomainContacts
}

export interface AsyncAccepted {
  operationId: string | null
  status: number
}

export interface NameserversResult {
  provider: string
  hosts: string[]
}

export class ProblemError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ProblemError'
    this.status = status
  }
}

export class Spaceship {
  private readonly key: string
  private readonly secret: string

  constructor(creds: Credentials = loadCredentials()) {
    this.key = creds.key
    this.secret = creds.secret
  }

  private headers(withJson = false): Record<string, string> {
    const h: Record<string, string> = {
      'X-API-Key': this.key,
      'X-API-Secret': this.secret,
    }
    if (withJson) h['Content-Type'] = 'application/json'
    return h
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(API + path, {
      method,
      headers: this.headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`
      try {
        const problem = (await res.json()) as { detail?: string }
        if (problem?.detail) detail = `${res.status} ${problem.detail}`
      } catch {
        // non-JSON error body; keep the status line
      }
      throw new ProblemError(`Spaceship ${method} ${path} failed: ${detail}`, res.status)
    }
    return res
  }

  // --- Availability ---
  // GET /v1/domains/{domain}/available  (domains:read)
  async available(domain: string): Promise<AvailabilityResult> {
    const res = await this.request('GET', `/domains/${encodeURIComponent(domain)}/available`)
    return (await res.json()) as AvailabilityResult
  }

  // --- Pricing ---
  // The public API has no standard-registration price endpoint; surface the
  // premiumPricing from the availability call and flag standard names.
  async price(domain: string): Promise<PriceInfo> {
    const a = await this.available(domain)
    const premium = Array.isArray(a.premiumPricing) && a.premiumPricing.length > 0
    return {
      domain,
      available: a.result === 'available',
      premium,
      premiumPricing: premium ? a.premiumPricing! : null,
      note: premium
        ? 'premium domain — see premiumPricing'
        : 'standard registration price is not quoted by the Spaceship API; use the live cart / price tracker',
    }
  }

  // --- Register ---
  // POST /v1/domains/{domain}  (domains:billing). Returns 202 + async op id.
  // Charges the account's default payment method; there is no card field.
  async register(domain: string, opts: RegisterOptions): Promise<AsyncAccepted> {
    const body = {
      autoRenew: opts.autoRenew ?? false,
      years: opts.years ?? 1,
      privacyProtection: { level: opts.privacyLevel ?? 'high', userConsent: true },
      contacts: opts.contacts,
    }
    const res = await this.request('POST', `/domains/${encodeURIComponent(domain)}`, body)
    return { operationId: res.headers.get('spaceship-async-operationid'), status: res.status }
  }

  // --- Nameservers ---
  // PUT /v1/domains/{domain}/nameservers  (domains:write). Points the domain at
  // a custom NS pair (e.g. Cloudflare). Spaceship requires 2..12 hosts.
  async setNameservers(domain: string, hosts: string[]): Promise<NameserversResult> {
    if (hosts.length < 2) throw new Error('setNameservers requires at least 2 nameserver hosts')
    const res = await this.request('PUT', `/domains/${encodeURIComponent(domain)}/nameservers`, {
      provider: 'custom',
      hosts,
    })
    return (await res.json()) as NameserversResult
  }
}
