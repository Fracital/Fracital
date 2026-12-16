# Playbook: ExpiredDomains.net Harvest

Member entry points (login required — LO clears CAPTCHA / 2FA if prompted):

| List                 | URL                                                          | When to use                                                             |
| :------------------- | :----------------------------------------------------------- | :---------------------------------------------------------------------- |
| **Combined Expired** | `https://member.expireddomains.net/domains/combinedexpired/` | Broad first pass across TLDs                                            |
| **Deleted .org**     | `https://member.expireddomains.net/domains/expiredorg/`      | **Preferred** for cloak archetypes (Education / Non-Profit / Community) |
| **Deleted .com**     | `https://member.expireddomains.net/domains/expiredcom/`      | Professional services / studio / trade names                            |

Also useful when the SLD fits craft/local: Deleted ccTLD lists (`.nl` `.de` `.uk` `.ca` `.si` …) from the member Domains menu.

This playbook feeds **Phase 1** of `cloak-domain-hunter`. Walk **first 3–5 pages** unless LO expands scope. Do not burn Discord quota on unfiltered dumps.

---

## Recommended filters (cloak-friendly)

Tune live in the member filter panel; save as a member filter preset if the account supports it.

### Structure

- **No hyphens** preferred (allow one hyphen only if both sides are real words).
- **No numbers** preferred (trailing year only → soft penalty later).
- **SLD length** roughly **6–20** characters.
- **Words / pronounceable** — reject keyboard smash.
- Prefer **older** domains when Age / Create Date columns are visible (aged ≠ required, but helps reputation story).

### Soft prefer (boost / keep)

Substring or related stems in the SLD (case-insensitive):

`edu`, `school`, `learn`, `academy`, `health`, `care`, `clinic`, `wellness`, `community`, `library`, `museum`, `archive`, `craft`, `garden`, `youth`, `family`, `trust`, `foundation`, `alliance`, `society`, `friends`, `bridge`, `honest`, `solutions`, `services`, `studio`, `literacy`, `heritage`, `visitor`, `trails`

### Hard blocklist (instant drop — never Discord-check)

Reject if the domain (full string, lowercased) contains any of:

**Adult:** `porn`, `xxx`, `sex`, `adult`, `escort`, `camgirl`, `onlyfans`, `nsfw`, `hentai`, `fetish`, `nude`

**Casino / gambling:** `casino`, `bet`, `betting`, `poker`, `slot`, `slots`, `gambling`, `wager`, `bookie`, `sportsbook`

**Crypto:** `crypto`, `bitcoin`, `btc`, `eth`, `ethereum`, `nft`, `token`, `defi`, `blockchain`, `coin`, `web3`, `binance`, `coinbase`

**Pharma / controlled:** `pharma`, `viagra`, `cialis`, `xanax`, `oxy`, `oxycotin`, `tramadol`, `steroid`, `pills`, `rx-meds`

**VPN / proxy / circumvention:** `vpn`, `proxy`, `proxies`, `unblock`, `unblocker`, `mirror`, `bypass`, `circumvent`, `socks5`, `tor-gate`

**Piracy / hacking:** `torrent`, `warez`, `crack`, `cracked`, `keygen`, `nulled`, `pirate`, `leak`, `hack`, `hacker`, `hacking`, `cheat`

**Other spam verticals:** `payday`, `loan-shark`, `forex`, `binary-option`, `mlm`, `get-rich`, `hookup`, `dating` (as dating-app spam), `weed`, `cannabis`, `marijuana`, `thc`, `vape`, `tobacco`

> **Alcohol note:** `beer`, `brew`, `wine`, `spirits`, `bar`, `pub` are **not** hard-block. They can pivot to **0.0% ABV root beer / botanical craft soda** per `cloaks/AGENTS.md`. Cap `cloakFit` at ~3 unless the rest of the name is strongly craft/local (see `playbooks/cloak-fit-rubric.md` if present).

---

## How to walk the first pages

1. Log into `member.expireddomains.net` (LO assists if login wall).
2. Open **expiredorg** first; then combinedexpired / expiredcom as needed.
3. Apply structure filters + mentally (or regex) apply hard blocklist while scanning.
4. For each promising row on pages **1…N** (default N=3, stretch to 5):
   - Read the domain + TLD.
   - Score `cloakFit` 0–5 from name archetype (decoy-site-generator Step 1 table + AGENTS.md).
   - Skip `cloakFit` 0–1 immediately.
5. Stop after the agreed page budget; present shortlist to LO **before** Discord burn.

### Fields to capture per candidate

| Field                           | Source                   | Notes                                                                |
| :------------------------------ | :----------------------- | :------------------------------------------------------------------- |
| `domain`                        | Domain column            | FQDN, lowercase, no scheme                                           |
| `source`                        | Which list               | `combinedexpired` \| `expiredorg` \| `expiredcom` \| other list slug |
| `page`                          | Pagination               | Integer page number walked                                           |
| `cloakFit`                      | Agent score              | 0–5                                                                  |
| `archetype`                     | Agent map                | e.g. `Youth & Education Non-Profit`                                  |
| Backlinks / DP / Age / Majestic | Table columns if visible | Stuff into `notes` as compact text                                   |
| Listing URL                     | Row link                 | Optional in `notes`                                                  |
| Rest of schema                  | defaults                 | See below                                                            |

---

## Export / capture format → `candidates.jsonl`

Append **one JSON object per line** to:

`/home/user/src/cloaks/.agents/skills/cloak-domain-hunter/candidates.jsonl`

Schema (from `SKILL.md`) — fill what you know at harvest time; leave Discord / Spaceship / Cloudflare / build at defaults until later phases:

```json
{
	"domain": "example.org",
	"source": "expiredorg",
	"page": 1,
	"cloakFit": 4,
	"archetype": "Education Non-Profit",
	"discord": { "status": "unknown", "detail": "", "checkedAt": "" },
	"spaceship": { "available": null, "purchased": false, "orderId": null },
	"cloudflare": { "zoneId": null, "pagesProject": null, "apex": null, "www": null },
	"build": { "alias": null, "status": "pending" },
	"notes": "BL=12 DP=2 age=2009; member row ok"
}
```

### Capture rules

- Valid JSONL only: **no comment lines**, no trailing commas, one object per line.
- Empty file is fine before first harvest (zero lines).
- After harvest, sort/present top `cloakFit >= 4` (and fill-in `3`s) to LO before Phase 2.
- Never commit secrets; this queue is local skill state.

### Example harvest line

```json
{
	"domain": "cedarlibraryfriends.org",
	"source": "expiredorg",
	"page": 1,
	"cloakFit": 5,
	"archetype": "Library Friends / Community Literacy",
	"discord": { "status": "unknown", "detail": "", "checkedAt": "" },
	"spaceship": { "available": null, "purchased": false, "orderId": null },
	"cloudflare": { "zoneId": null, "pagesProject": null, "apex": null, "www": null },
	"build": { "alias": null, "status": "pending" },
	"notes": "page1; soft-prefer library+friends"
}
```

---

## Exit criteria (Phase 1)

- ~40–80 shortlisted names in `candidates.jsonl` (or fewer if quality is thin — quality > quota).
- Hard-blocklist names absent.
- LO has seen the top shortlist and approved Discord burn.
