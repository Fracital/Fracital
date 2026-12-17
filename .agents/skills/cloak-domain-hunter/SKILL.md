---

name: cloak-domain-hunter
description: Phased orchestrator for hunting expired cloak-friendly domains, Discord /check greenness, Spaceship purchase (LO-authorized), Cloudflare Pages+DNS, and fanning out decoy-site-generator subagents.
---

# Cloak Domain Hunter

End-to-end pipeline to acquire ~12 cloak-ready domains and stand up a Cloudflare Pages decoy per domain, then fan out builds via `decoy-site-generator`.

**Human gates (non-negotiable):**

- LO authorizes **each** Spaceship purchase.
- LO handles any login / 2FA / CAPTCHA the agent cannot clear.
- Never commit secrets. Never deploy amph production without per-turn auth.

**Related skills:** always activate [`decoy-site-generator`](../decoy-site-generator/SKILL.md) when scaffolding a site. Obey `cloaks/AGENTS.md` (no proxy/bypass language, alcohol→0.0% ABV root beer, 8–11 pages, Schema.org, interactive islands).

---

## Phase map

| Phase | Name                   | Autonomy                | Exit criteria                                                                                                       |
| :---- | :--------------------- | :---------------------- | :------------------------------------------------------------------------------------------------------------------ |
| **0** | Explore & login map    | Agent + LO              | ExpiredDomains filters known; Discord `/check all url:` verified in gn-math DM; Spaceship + CF dashboards reachable |
| **1** | Candidate harvest      | Agent                   | First ~3–5 pages of cloak-friendly names scraped + shortlisted (~40–80)                                             |
| **2** | Discord bulk check     | Agent                   | `/check all url:` run in batches; greens / yellows / blocked scored into queue                                      |
| **3** | Purchase gate          | LO auth each            | ~12 greens bought on Spaceship; nameservers → Cloudflare                                                            |
| **4** | Cloudflare Pages + DNS | Agent (+ LO if billing) | Per-domain Pages project; `@` + `www` → Pages; HTTPS ok                                                             |
| **5** | Fan-out build          | Subagents               | Each domain scaffolded via decoy-site-generator; `npm run build:<alias>` clean                                      |

Session state lives in `/memories/session/cloak-domain-hunter.md` and the candidate queue JSON beside this skill.

---

## Phase 0 — Explore

### ExpiredDomains.net

- Entry: `https://member.expireddomains.net/domains/combinedexpired/`
- Prefer **Deleted .org** / **Deleted .com** plus cloak-friendly ccTLDs (`.nl` `.de` `.uk` `.ca` `.si` …) when the name fits craft/local.
- Default filters (tune live):
  - no hyphens / no numbers (or numbers only at end)
  - length roughly 6–20 chars in the SLD
  - hard **blocklist** tokens: `porn`, `xxx`, `sex`, `casino`, `bet`, `poker`, `crypto`, `coin`, `nft`, `pharma`, `viagra`, `weed`, `vpn`, `proxy`, `torrent`, `warez`, `hack`
  - soft prefer contains: `edu`, `school`, `learn`, `health`, `care`, `clinic`, `community`, `library`, `museum`, `craft`, `garden`, `youth`, `family`, `trust`, `foundation`, `alliance`, `society`
- Capture: domain, TLD, BL/DP/age/Majestic if columns visible, listing URL, page #.
- Playbook: [`playbooks/expireddomains.md`](playbooks/expireddomains.md)

### Discord `/check` (gn-math DM)

- Channel: the **gn-math DM** (open the direct message named "gn-math")
- Command shape LO specified: `/check all url:` then the bare domain or `https://domain/`
- Batch politely — Discord rate-limits (429s already observed). Prefer small batches, wait for embeds, parse green/blocked/category.
- Never spam; if autocomplete differs (`/check` options), document actual option names in session memory before bulk.
- Playbook: [`playbooks/discord-check.md`](playbooks/discord-check.md)

### Spaceship

- Buy only after LO says yes for that exact domain.
- After purchase: set nameservers to the Cloudflare pair for the new zone (or use Spaceship DNS → CNAME/ALIAS only if LO prefers; default = CF nameservers).
- Playbook: [`playbooks/spaceship.md`](playbooks/spaceship.md)

### Cloudflare

- Create **zone** for the domain (if NS cutover).
- Create **Pages** project `cloak-<slug>` (slug = domain with dots → hyphens).
- Production branch deploy from built `cloaks/<domain>/dist` (direct upload or Git — prefer direct upload for speed unless LO wants Git).
- DNS: `@` → Pages (CNAME flattened / ALIAS equivalent), `www` → same Pages target. Proxied (orange cloud).
- Playbook: [`playbooks/cloudflare-pages.md`](playbooks/cloudflare-pages.md)

---

## Phase 1 — Harvest

1. Apply Phase 0 filters on combinedexpired (and/or expiredorg + expiredcom).
2. Walk **first few pages** only unless LO expands scope.
3. Score cloak-fit 0–5 from name archetype (see decoy-site-generator Step 1 table).
4. Write candidates into `candidates.jsonl` (one JSON object per line).
5. Present top shortlist to LO before Discord burn.

---

## Phase 2 — Discord checks

1. Load shortlist; chunk into batches of ~5–10 URLs.
2. In gn-math DM: invoke `/check all url:` per LO’s exact UX (slash UI vs typed).
3. Record: `status` (`green` | `yellow` | `blocked` | `unknown`), raw category text, timestamp, message link if available.
4. Pause on sustained 429s; backoff.
5. Produce `ready-to-buy.md` = greens that still look cloak-archetype + Spaceship-available.

---

## Phase 3 — Purchase (LO gate)

For each domain in `ready-to-buy.md`:

1. Agent opens Spaceship search/cart for that domain.
2. **Stop and ask LO** to authorize.
3. On yes: complete checkout (LO completes payment/2FA if prompted).
4. Capture order id + expiry + NS instructions into queue (`purchased: true`).

---

## Phase 4 — Cloudflare Pages + DNS

Per purchased domain:

1. Add site / zone on Cloudflare; copy NS → set at Spaceship; wait active.
2. Create Pages project; upload or CI the static cloak (placeholder index ok until Phase 5 finishes).
3. Custom domains: `example.org` and `www.example.org`.
4. Verify HTTPS + that apex/www serve the Pages deployment.
5. Note: amph `/opt/cloaks` + abulxt uncloak injection is a **later** wiring step; this pipeline’s immediate goal is CF Pages cloak face per LO request. Record both hostnames in queue for later `DOMAIN_APPROVAL` / cloaksDir sync.

---

## Phase 5 — Fan-out builds

1. For each purchased domain, spawn a subagent with:
   - domain name
   - archetype hint from Phase 1
   - instruction to follow **decoy-site-generator** 7-step formula end-to-end
   - register workspace + `build:<alias>` in root `package.json`
2. Parent agent tracks build status; fixes shared monorepo issues once.
3. Re-upload `dist/` to the matching Pages project when green.

Subagent prompt template: [`playbooks/subagent-build.md`](playbooks/subagent-build.md)

---

## Candidate record schema

```json
{
	"domain": "example.org",
	"source": "combinedexpired",
	"page": 1,
	"cloakFit": 4,
	"archetype": "Education Non-Profit",
	"discord": { "status": "green", "detail": "", "checkedAt": "" },
	"spaceship": { "available": null, "purchased": false, "orderId": null },
	"cloudflare": { "zoneId": null, "pagesProject": null, "apex": null, "www": null },
	"build": { "alias": null, "status": "pending" },
	"notes": ""
}
```

---

## Safety / product rules

- Cloak copy must never mention proxy, unblock, VPN, gaming bypass, etc.
- Avoid adult / casino / crypto / pharma names even if Discord-green.
- LO veto always wins.
- Prefer fewer excellent domains over a full dozen mediocre ones if greens are scarce.
