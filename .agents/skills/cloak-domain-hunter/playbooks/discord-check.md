# Playbook: Discord `/check` via gn-math DM

## Channel

- **The gn-math DM** — open the direct message named "gn-math" (verified app). Do not hardcode the channel id; find it by the DM name.
- This is an **external** check bot DM — not an abulxt guild slash command.
- Agent (or LO) runs checks here during **Phase 2**.

## Command shape (verified live 2026-10-09)

Slash autocomplete in the gn-math DM (gn-math app):

| Command                           | Description                                                 |
| :-------------------------------- | :---------------------------------------------------------- |
| **`/check all`**                  | Checks a url to see if it is blocked ← **default for bulk** |
| `/check aristotle`                | aristotlek12 only                                           |
| `/check barracuda`                | Barracuda only                                              |
| `/check blocksiai`                | Blocksi AI only                                             |
| (more vendor-specific `/check …`) | only when LO asks                                           |

**`/check all` options:**

- **`url`** (required) — “The URL to check”
- **+2 more** optional (expand in slash UI; document exact names in `/memories/session/cloak-domain-hunter.md` when read)

Fill `url` with bare domain (e.g. `legacyhealthfoundation.org`).

Also available: **`/check bulk`** — "Checks a list of urls (split by comma no spaces)" — use for large batches. Vendor-specific: `fortiguard`, `lightspeed`, `palo`, `securly`, `goguardian`, `cisco`, `linewize`, `blocksiweb`, `blocksiai`, `lanschool`, `iboss`, `deledao`, `dnsfilter`, `contentkeeper`, `qustodio`, `senso`.

Ignore Meal’s `/ai` in the same autocomplete list.

### CRITICAL — Playwright automation recipe (verified 2026-10-09)

The gn-math composer is a Slate editor. Synthetic input collapses the slash **pill** unless done exactly this way:

1. Target the composer by selector — **not** the search box:
   `div[data-slate-editor="true"][aria-label="Message @gn-math"]`
2. `keyboard.type('/check all')` → wait ~1.5s → **click** the `div[role="option"]` whose text matches `/check all` (keyboard Tab/Enter accept is unreliable).
3. Fill the `url` param with **`page.keyboard.insertText('<domain>')`**.
   - `insertText` KEEPS the pill. `fill` / `type_in_page` / `keyboard.type` COLLAPSE it to a plain-text message (which the bot ignores — it only answers real slash interactions).
4. `keyboard.press('End')` then `keyboard.press('Enter')` to submit.

### Result embed format

Reply: `Results for <domain>` then per-vendor lines, e.g.:
`FortiGuard (Not Rated)`, `Lightspeed (Family - Health)`, `Palo Alto (Health-and-Medicine)`,
`Blocksi Web (Unrated)`, `Blocksi AI (General Organizations)`, `Linewize (computing)`,
`Cisco Umbrella (Not rated)`, `Securly (Other)`, `GoGuardian (Uncategorized)`, `LanSchool (New URL)`.

**Scoring:** Not Rated / Unrated / Uncategorized / Health / Education / General Organizations / computing = **green**. Explicit block/proxy/adult/gaming categories on major vendors (Lightspeed, Securly, GoGuardian, FortiGuard, Palo) = **blocked**.

---

## Batching guidance

| Rule                      | Value                                                                                                |
| :------------------------ | :--------------------------------------------------------------------------------------------------- |
| Batch size                | **5–10** URLs per wave                                                                               |
| Between checks in a batch | Wait for the embed/reply to land before sending the next                                             |
| Between batches           | Pause; if healthy, 30–60s is fine                                                                    |
| On **429** / rate-limit   | **Backoff** — stop the wave, wait (start ~60–120s, escalate), then resume with smaller batches (3–5) |
| Sustained 429s            | Pause Phase 2 entirely; tell LO; do not hammer                                                       |

Never spam. Prefer fewer excellent greens over exhausting the bot.

### Suggested wave loop

1. Load shortlist from `candidates.jsonl` where `cloakFit >= 4` (then `3` if needed); skip `discord.status` already set unless re-check requested.
2. Chunk into arrays of 5–10.
3. For each URL in chunk: invoke `/check all url:` (or verified equivalent) → wait for result embed.
4. Parse status → write back into the candidate record.
5. End of chunk → short pause → next chunk.
6. On 429 → backoff protocol above.

---

## Recording results into the candidate schema

Update the same line in `candidates.jsonl` (rewrite file or surgical replace — keep valid JSONL).

`discord` object:

```json
"discord": {
  "status": "green",
  "detail": "raw category / embed summary text",
  "checkedAt": "2026-10-09T18:22:00Z"
}
```

### Status mapping

| Observed result                                  | `status` value | Action                                                 |
| :----------------------------------------------- | :------------- | :----------------------------------------------------- |
| Clear / safe / education / similar “good” signal | `green`        | Eligible for `ready-to-buy.md` if archetype still fits |
| Caution / unknown category / mixed               | `yellow`       | Hold; LO decides whether to buy                        |
| Blocked / malicious / proxy / adult / etc.       | `blocked`      | Do not buy                                             |
| Timeout / parse failure / no embed               | `unknown`      | Retry once later; leave notes                          |

Put category strings, filter names, or embed titles into `detail` (short). Optionally add message link to `notes`.

### Full record example after check

```json
{
	"domain": "cedarlibraryfriends.org",
	"source": "expiredorg",
	"page": 1,
	"cloakFit": 5,
	"archetype": "Library Friends / Community Literacy",
	"discord": {
		"status": "green",
		"detail": "Education / benign",
		"checkedAt": "2026-10-09T18:22:00Z"
	},
	"spaceship": { "available": null, "purchased": false, "orderId": null },
	"cloudflare": { "zoneId": null, "pagesProject": null, "apex": null, "www": null },
	"build": { "alias": null, "status": "pending" },
	"notes": "msg link optional"
}
```

---

## Produce `ready-to-buy.md`

After waves complete, write a short markdown list (beside the skill or in session memory) of:

- `discord.status == green`
- still cloak-archetype (`cloakFit` ≥ 3, prefer ≥ 4)
- not hard-blocklist
- Spaceship availability unchecked or tentatively available

LO uses that list for Phase 3 purchase gates.

---

## Session memory checklist

Update `/memories/session/cloak-domain-hunter.md` with:

- [ ] Exact slash command + option names observed
- [ ] Batch size that avoided 429s
- [ ] Count green / yellow / blocked
- [ ] Pointer to `ready-to-buy` shortlist

---

## Exit criteria (Phase 2)

- Shortlist checked in polite batches.
- `candidates.jsonl` discord fields populated.
- Greens extracted for LO purchase decisions.
- No sustained rate-limit abuse.
