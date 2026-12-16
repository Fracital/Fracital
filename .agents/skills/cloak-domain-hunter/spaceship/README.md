# Spaceship domain tooling

Typed TypeScript client + CLIs for the Spaceship API
(https://docs.spaceship.dev/, base `https://spaceship.dev/api/v1`). Mirrors the
`cloudflare/` layout. Used in Phase 3 of the cloak-domain-hunter pipeline to
check availability/price, (guarded) register, and point a bought domain at
Cloudflare nameservers.

## Setup

```bash
cd spaceship && npm install
# credentials come from the cloaks ROOT .env (/home/user/src/cloaks/.env).
# Copy the root .env.example -> .env and fill in SPACESHIP_API_KEY / SPACESHIP_API_SECRET.
```

The tooling loads the root `.env` from any cwd (`src/env.ts` walks up); there is
no per-dir `.env`.

Generate the key + secret in the API Manager:
<https://www.spaceship.com/application/api-manager/> → "New API key". Give the
key the scopes `domains:read`, `domains:write`, `domains:billing`,
`contacts:read`, `contacts:write`. A **default payment method must be on file**
in the Spaceship account for registration to succeed.

## Commands

```bash
npm run check  -- <domain...>            # availability + price JSON (read-only)
npm run price  -- <domain...>            # alias of check
npm run set-ns -- <domain> <ns1> <ns2>   # point domain at custom (CF) nameservers
npm run buy    -- <domain...>            # GUARDED register (see below)
```

## buy.ts guardrail

`buy.ts` spends real money, so it is gated:

- It **always** echoes each domain + its price and a running total **first**.
- It **refuses to call register** unless `SPACESHIP_CONFIRM=yes` is set in the
  environment. Without the flag it is a **dry run** and stops after the plan.
- Even when armed, it then requires the four contact IDs the register endpoint
  mandates (`SPACESHIP_CONTACT_*` or `--registrant/--admin/--tech/--billing`).

```bash
# dry run (default) — prints plan, buys nothing:
npm run buy -- cedarlibraryfriends.org

# real purchase (authorized) — note the inline env flag:
SPACESHIP_CONFIRM=yes npm run buy -- cedarlibraryfriends.org --years 1
```

Registration is **async**: a 202 with a `spaceship-async-operationid` header;
poll `GET /v1/async-operations/{operationId}` for `success`/`failed`.

## Pricing note

The public Spaceship API has **no standard-registration price endpoint**. Only
**premium** names carry `premiumPricing` on the availability response. For
standard `.org` etc., use the price trackers / live cart (see
`../playbooks/spaceship.md`). `check`/`price` reports this explicitly.

## Nameserver cutover

`set-ns` automates the one manual step from Phase A — the Spaceship nameserver
swap to Cloudflare. After `cloudflare` → `npm run configure -- <domain>` prints
the CF NS pair, run:

```bash
npm run set-ns -- <domain> <cf-ns-1> <cf-ns-2>
```

then wait for the Cloudflare zone to go **Active**.
