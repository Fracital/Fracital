# Cloudflare tooling (TypeScript, scoped token)

Per-domain Cloudflare configuration for cloak domains, driven by the Cloudflare
**API** (`@e9x/cloudflare` style REST via a small typed client in `src/cf.ts`)
plus **wrangler** for the Pages static upload. No Python.

## Auth

- All credentials live in the **cloaks root `.env`** (`/home/user/src/cloaks/.env`,
  gitignored). Copy the root `.env.example` → `.env` and fill it in. The tooling
  finds the root `.env` automatically from any cwd (`src/env.ts` walks up), so you
  can run the commands from the repo root or from here.
- Keys: `CLOUDFLARE_API_TOKEN` (scopes **Account·Cloudflare Pages·Edit**,
  **Zone·DNS·Edit**, **Zone·Zone·Edit**), `CLOUDFLARE_ACCOUNT_ID`,
  `PAGES_PRODUCTION_BRANCH`.
- You may also export any of these in the environment; they override the file.

## Commands

```bash
# install once
npm install

# 1. create zone + Pages project + apex/www custom domains + DNS (idempotent)
npm run configure -- <domain>
#   prints the nameservers to set at Spaceship, the zoneId, and the pages.dev host

# 2. after the site is built, upload the static dist via wrangler
npm run deploy-pages -- <domain> /home/user/src/cloaks/<domain>/dist

# 3. check status any time (zone state, nameservers, pages, custom domains, DNS)
npm run status -- <domain>

# 4. serve the domain from the edge fleet (Fracital on terp) instead of Pages:
#    apex + www -> proxied CNAME byod.fracit.al (Fracital's half of the edge fleet;
#    --target <name> for another), SSL mode Full.
#    Dry run without --apply. The domain must be in abulxt's fracital_hosts first
#    (abulxt deploy/ansible/inventory/group_vars/all/fracital.yml).
npm run point-edge -- [--apply] <domain> [<domain> ...]
```

## What `configure` does (idempotent)

1. Ensure a **zone** exists for the domain (create if missing); print assigned
   nameservers + zoneId + status.
2. Ensure a **Pages project** `cloak-<slug>` exists (slug = domain, dots -> hyphens).
3. Attach **apex + www** as Pages custom domains.
4. Upsert **apex + www CNAME** records -> `cloak-<slug>.pages.dev` (proxied;
   apex is CNAME-flattened by Cloudflare).

Zone starts **Pending Nameserver Update** until Spaceship points NS at the
printed pair, then flips to **Active**; custom domains finish provisioning then.

## Files

| File                      | Purpose                                                     |
| :------------------------ | :---------------------------------------------------------- |
| `src/cf.ts`               | Typed Cloudflare REST client (Bearer token) + `slugFor()`   |
| `src/configure-domain.ts` | Zone + Pages + DNS for one domain                           |
| `src/deploy-pages.ts`     | `wrangler pages deploy` wrapper (token via env)             |
| `src/status.ts`           | Read-only status report                                     |
| `src/point-edge.ts`       | Repoint apex + www at the edge fleet (byod CNAME, SSL Full) |
| `src/env.ts`              | Loads the cloaks root `.env` from any cwd                   |

Credentials come from the **root `.env`** (`/home/user/src/cloaks/.env`); there is
no per-dir `.env` or `config.json`.
