# Playbook: Spaceship Purchase (LO-gated)

Registrar: **Spaceship** (`spaceship.com`). Used in **Phase 3** after Discord greens land in `ready-to-buy`.

## Non-negotiable human gate

**LO authorizes EACH domain purchase.** Agent may search and stage a cart, then **STOP**.

Never complete payment, confirm order, or burn payment methods without an explicit per-domain yes in the current turn.

LO also clears login / 2FA / CAPTCHA when the agent cannot.

---

## Flow: Search → Cart → STOP

For each domain in `ready-to-buy.md` (one at a time):

1. **Search** the exact FQDN on Spaceship (domain search box).
2. Confirm **available** (or note aftermarket / unavailable → set `spaceship.available: false`, skip).
3. If available: **Add to cart** only if LO already said to stage it, or ask first.
4. **STOP.** Message LO with:
   - domain
   - price / term (1y default unless LO says otherwise)
   - Discord status + archetype reminder
5. Wait for explicit authorization for **that** domain.
6. On **yes**: complete checkout (LO finishes payment/2FA if prompted).
7. On **no / veto**: leave `purchased: false`, note veto in `notes`, move on.

### Anti-patterns

- Bulk-checking out a full cart of 12 without per-domain yes.
- Assuming yesterday’s “buy greens” covers today’s specific name.
- Switching registrars silently.

---

## After purchase: nameservers → Cloudflare (preferred)

Default posture for this pipeline: **Cloudflare nameservers** (full zone setup) so Phase 4 apex + www custom domains on Pages work cleanly.

1. In Cloudflare: **Add site** / create zone for the domain → copy the assigned NS pair (e.g. `ada.ns.cloudflare.com` / `bob.ns.cloudflare.com` — use the pair CF actually shows).
2. In Spaceship: domain management → **nameservers** → replace Spaceship defaults with the Cloudflare pair → save.
3. Wait until Cloudflare zone status is **Active** (can take minutes to hours).
4. Only then proceed to Pages custom domains.

**Alternate (only if LO prefers):** keep Spaceship DNS and CNAME/ALIAS apex+www to Pages. Document that choice in `notes`. Default remains CF nameservers.

---

## Record into candidate schema

```json
"spaceship": {
  "available": true,
  "purchased": true,
  "orderId": "SP-XXXX"
}
```

| Field       | When                                                     |
| :---------- | :------------------------------------------------------- |
| `available` | After search (`true` / `false` / `null` if unknown)      |
| `purchased` | `true` only after successful checkout                    |
| `orderId`   | Spaceship order / invoice id string; `null` until bought |

Also set useful `notes` (term years, NS pair set, timestamp). Cloudflare zone id lands in `cloudflare.zoneId` during Phase 4.

### Example after buy

```json
{
	"domain": "cedarlibraryfriends.org",
	"spaceship": {
		"available": true,
		"purchased": true,
		"orderId": "SP-109284"
	},
	"notes": "LO auth 2026-10-09; NS → CF ada/bob; 1y term"
}
```

---

## Exit criteria (Phase 3)

- ~12 greens purchased **or** fewer excellent ones if greens are scarce (quality > quota).
- Every purchase has LO auth + `orderId` captured when available.
- Nameserver cutover to Cloudflare started (or LO-documented alternate).
- Queue flags: `purchased: true` for bought names only.

---

## Pricing reference (2026-10)

> **Provenance / blocked sources.** The official Spaceship pages could not be
> fetched by the agent: `spaceship.com/domains/org/` returned **HTTP 404** and
> `spaceship.com/domains/` was **blocked by CSP** (`ERR_BLOCKED_BY_CSP`). Numbers
> below come from **third-party price trackers**, not the live cart. **TODO
> (parent):** open the real Spaceship cart / domain search while logged in and
> confirm the exact figure before any LO purchase authorization. Spaceship
> includes the mandatory **$0.20 ICANN fee** in displayed prices.

### .org (USD, incl. ICANN fee)

| Source (as of)                                   | Register (1st yr) |    Renewal |       Transfer |
| :----------------------------------------------- | ----------------: | ---------: | -------------: |
| tldes.com (2026-10-09 04:20 UTC, checked hourly) | **$6.85** regular | **$11.59** | $11.29 regular |
| sidebysidedomains.com (Jan 2026)                 |        **$10.98** | **$11.48** |         $11.98 |

- **Typical .org first-year:** ~**$6.85–$11** regular (trackers disagree; the
  lower figure may reflect an active promo baseline).
- **Typical .org renewal:** ~**$11.48–$11.59/yr** — the number that actually
  matters for a long-lived cloak. Budget ~$11.50/yr/domain for renewals.
- **First-year ≠ renewal:** .org renews higher than it registers; do not assume
  the cart's year-1 price repeats.

### Promo pricing (.org)

- **Yes, .org has promos.** tldes.com listed (2026-10-09) a first-order
  registration promo **`SPSR86` → $3.44** (limit 1 per customer) and a transfer
  promo **`SPST25` → $3.44** (limit 1). Promos are **one-per-customer** and
  rotate frequently — treat as unverified until seen in the live cart.
- Over ~12 domains, promo codes help only the first order; **budget renewal
  price** for the fleet, not the promo first-year.

### ccTLDs differ (.nl / .de / .uk)

- Country-code TLDs are **priced and governed separately** from .org — different
  register/renew/transfer amounts and sometimes local-presence or registry
  rules. **Do not** reuse the .org figure for a `.nl` / `.de` / `.uk` candidate.
- **TODO (parent):** when a ccTLD candidate reaches Phase 3, fetch that exact
  TLD's price in the live cart; record per-domain in `spaceship.priceUSD`.

> Record each domain's real price with
> `cd tooling && npm run set-price <domain> <USD>`, or bulk-fill from a pasted
> cart with `cd tooling && npm run price-from-cart` (see below).

---

## Spaceship API (automation)

> **Provenance.** Everything below was fetched **2026-10-09** from the live
> public Spaceship OpenAPI reference at **https://docs.spaceship.dev/** (Redoc
> render of the `Spaceship.com (1.0.0)` spec). These are the real documented
> endpoints, headers, and request/response shapes — not invented. The one
> **TODO** is noted inline (no first-class "domain pricing" endpoint for
> standard registrations — see Pricing below).

### Base URL

```
https://spaceship.dev/api/v1
```

### Auth model

Two headers on **every** request (no OAuth, no Bearer, nothing to URL-encode).
Generate the key + secret pair in the **API Manager**
(`https://www.spaceship.com/application/api-manager/`, "New API key"):

| Header         | Value                                               |
| :------------- | :-------------------------------------------------- |
| `X-API-Key`    | the API key (short id, e.g. `JdIS8QYFMZpVKupJtdc3`) |
| `X-API-Secret` | the API secret (long token)                         |

Scopes are per-key; the ones this pipeline needs:

- `domains:read` — availability + domain info
- `domains:write` — nameservers, contacts, settings
- `domains:billing` — **register**, renew, restore, transfer (the money scopes)
- `contacts:write` / `contacts:read` — create/read the contact IDs registration requires
- `dnsrecords:read` / `dnsrecords:write` — if managing Spaceship DNS instead of CF

**Payment method:** registration (`domains:billing`) charges the **account's
default payment method on file** — the API has no card field. A payment method
**must already be set up in the Spaceship account** or register returns an error.
`autoRenew: true` likewise bills the default method at each expiry.

### Async model (register/renew/transfer)

Billing/registration calls return **`202 Accepted`** with a
`spaceship-async-operationid` response header — they do **not** complete inline.
Poll `GET /v1/async-operations/{operationId}` until `status` is `success` or
`failed` (`pending` while in flight).

### Endpoints used by this pipeline

#### 1. Availability — `POST /v1/domains/available` (batch) / `GET /v1/domains/{domain}/available` (single)

Required scope `domains:read`. Batch body: `{ "domains": ["a.org","b.org"] }`
(1–20 items). Single is a plain GET on the FQDN path.

Single response:

```json
{
	"domain": "spaceship.dev",
	"result": "available",
	"premiumPricing": [{ "...": "..." }]
}
```

`result` is `available` / (registered/unavailable otherwise). `premiumPricing`
is present only for **premium** names and is the closest thing to a price the
availability call returns.

#### 2. Pricing — **no dedicated standard-price endpoint (TODO)**

The public spec exposes **no** "get registration price for TLD" endpoint for
**standard** (non-premium) domains. What's available:

- `premiumPricing[]` on the availability response — **premium names only**.
- SellerHub / SafePay objects carry `amount`+`currency`, but that's the
  aftermarket marketplace, not new-registration pricing.

**TODO (parent):** for standard-registration pricing, either (a) read
`premiumPricing` when a name is premium, or (b) keep using the price trackers /
live cart figures recorded via `npm run set-price` (from `tooling/`; see Pricing
reference above). The `price()` client method below surfaces `premiumPricing` and
otherwise reports "standard — not quoted by API".

#### 3. Register — `POST /v1/domains/{domain}`

Required scope `domains:billing`. Returns **`202`** + async op id. Body:

```json
{
	"autoRenew": false,
	"years": 1,
	"privacyProtection": { "level": "high", "userConsent": true },
	"contacts": {
		"registrant": "CONTACT_ID",
		"admin": "CONTACT_ID",
		"tech": "CONTACT_ID",
		"billing": "CONTACT_ID"
	}
}
```

Contact IDs come from **`PUT /v1/contacts`** (save contact details → returns
`{ "contactId": "..." }`) or from an existing domain's "Get domain info".
`years` is 1–10. Charges the account default payment method.

#### 4. Set nameservers — `PUT /v1/domains/{domain}/nameservers`

Required scope `domains:write`. **This is the one step that points a bought
domain at Cloudflare** (replaces the Phase A manual swap). Body:

```json
{ "provider": "custom", "hosts": ["ns1.example.com", "ns2.example.com"] }
```

`provider` is `basic` (Spaceship default NS — omit `hosts`) or `custom` (supply
2–12 host FQDNs). Response echoes `{ "hosts": [...], "provider": "custom" }`.
For Cloudflare, pass the CF-assigned NS pair here.

#### Supporting endpoints

- `GET /v1/domains/{domain}` — domain info (current nameservers, contacts, status, expiry).
- `GET /v1/async-operations/{operationId}` — poll register/renew/transfer status.
- `PUT /v1/contacts` — save a contact, get a `contactId` for registration.

### TypeScript tooling

A typed client + CLIs live in `../spaceship/` (mirrors the `cloudflare/`
layout). See that README. `set-ns.ts` automates the nameserver cutover;
`buy.ts` is guarded by `SPACESHIP_CONFIRM=yes` so it never registers by accident.
