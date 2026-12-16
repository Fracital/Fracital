# Cloak-Fit Scoring Rubric (0–5)

Apply this **to the bare domain NAME only**, before Discord `/check`. Goal: burn Discord quota on names that can become a believable decoy under `decoy-site-generator` Step 1 + `cloaks/AGENTS.md`.

Record the score as `cloakFit` and the mapped string as `archetype` on the candidate JSONL line.

---

## Instant reject (score = 0, do not Discord-check)

If **any** token matches (case-insensitive, substring or whole label), drop the name. Do not soft-score around these.

### Reject regex (run against full domain, lowercased)

```text
(?i)(porn|xxx|sex|adult|escort|camgirl|onlyfans|nsfw|hentai|fetish|nude)
(?i)(casino|bet(ting)?|poker|slots?|gambling|wager|bookie|sportsbook)
(?i)(crypto|bitcoin|btc|eth(ereum)?|nft|token|defi|blockchain|coinbase|binance|web3)
(?i)(pharma|viagra|cialis|xanax|oxy(contin)?|tramadol|steroid|pill(s)?|rx-?meds?)
(?i)(weed|cannabis|marijuana|thc|cbd-?shop|vape|tobacco|cigar|hookah)
(?i)(vpn|proxy|proxies|unblock(er)?|mirror|bypass|circumvent|tor-?gate|socks5?)
(?i)(warez|torrent|crack(ed)?|keygen|nulled|pirate|leak(s)?|hack(ing|er|ed)?|cheat)
(?i)(loan-?shark|payday|debt-?relief|forex|binary-?option|mlm|get-?rich)
(?i)(dating|hookup|singles?-?meet|swinger)
```

### Extra hard tokens (substring list)

`porn`, `xxx`, `sex`, `adult`, `casino`, `bet`, `poker`, `slot`, `crypto`, `coin`, `nft`, `pharma`, `viagra`, `weed`, `vpn`, `proxy`, `torrent`, `warez`, `hack`, `crack`, `nulled`, `unblock`, `bypass`, `payday`, `forex`, `hookup`

Also reject if SLD is mostly numbers, starts with digits, or is a pure brand collision with known blocked verticals (e.g. `bet365-archive.org`).

> Alcohol-adjacent names (`beer`, `brew`, `wine`, `spirits`, `bar`, `pub`) are **not** auto-reject — they can pivot to 0.0% ABV root beer / craft soda per AGENTS.md Alcohol Pivot Rule. Cap them at **3** unless the rest of the name is strongly craft/local.

---

## Positive patterns by TLD

| TLD                                               | Prefer                                                                                                                          | Soft boost                                                                     | Caution                                                     |
| :------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------- | :---------------------------------------------------------- |
| **`.org`**                                        | Non-profit, education, community, foundation, alliance, society, league, library, museum, youth, trust, research, archive       | Civic / standards / coalition language                                         | Avoid hate-org spam framing; academic/archive coalitions OK |
| **`.com`**                                        | Professional services, clinic/studio, trade alliance, insurance/broker, mechanic/diagnostic, esthetics/wellness, local business | Person+trade (`estheticsbyabby`), `solutions`, `services`, `studio`, `care`    | Generic parked-looking brands; hard sales / lead-gen vibes  |
| **ccTLD** (`.nl` `.de` `.uk` `.ca` `.si` `.fr` …) | Regional craft food (non-alc), heritage bakery/soda, local tourism, municipal-adjacent civic                                    | Foreign-looking SLD that still maps to Food & Drink (Non-Alcoholic) or Tourism | Random English spam on ccTLD with no regional story         |

**Structural positives (any TLD):**

- Length: SLD roughly **6–20** chars
- No hyphens preferred; one hyphen ok if both sides are real words
- No numbers preferred; trailing year soft-penalize (−1)
- Readable English (or plausible local language for ccTLD)
- Soft-prefer stems: `edu`, `school`, `learn`, `health`, `care`, `clinic`, `community`, `library`, `museum`, `craft`, `garden`, `youth`, `family`, `trust`, `foundation`, `alliance`, `society`, `friends`, `bridge`, `honest`, `solutions`

**Structural negatives:**

- Hyphen stacks, keyboard smash
- `best-`, `top-`, `cheap-`, `free-`, `buy-` lead-gen prefixes
- Parked SEO doorway tone

---

## Score ladder (0–5)

| Score | Meaning           | When to use                                                                                                |
| :---: | :---------------- | :--------------------------------------------------------------------------------------------------------- |
| **5** | Ideal cloak seed  | TLD + SLD scream a safe-list archetype; maps 1:1 to monorepo pattern; no reject tokens                     |
| **4** | Strong            | Clear archetype with minor ambiguity; still buy-worthy if green                                            |
| **3** | Usable with pivot | Alcohol→root-beer pivot, or stretch but still Education / Wellness / Local Business / Food(NA) / Community |
| **2** | Weak              | Vague brand, awkward compound, weak TLD fit; only check if harvest is thin                                 |
| **1** | Poor              | Spammy/parked/lead-gen; archetype forced; usually skip                                                     |
| **0** | Reject            | Hit instant-reject list or unusable structure                                                              |

### Quick additive checklist (start at 3, clamp 0–5)

- **+1** TLD matches preferred column for implied industry
- **+1** Soft-prefer stem present
- **+1** Reads as real org name (compare to live cloaks)
- **−1** Hyphen or trailing digits
- **−1** Lead-gen / doorway tone
- **−1** Alcohol-adjacent (keep ≥1 only if craft pivot is obvious)
- **−2** Soft adult/gambling/crypto adjacency that didn’t hard-match regex
- **=0** Any hard reject token

---

## Examples

### Score 4–5

| Domain                      | Score | Why                              | Archetype string                            |
| :-------------------------- | :---: | :------------------------------- | :------------------------------------------ |
| `magicbridgecommunity.org`  |   5   | `.org` + community + youth/edu   | `Youth & Education Non-Profit`              |
| `mailfriends.org`           |   5   | Cultural exchange / pen-pal      | `International Pen-Pal & Cultural Exchange` |
| `honestmechanic.org`        |   5   | Trade alliance                   | `Independent Auto Diagnostic Alliance`      |
| `oneinsurancesolutions.org` |   4   | Clear broker; slightly corporate | `Commercial & Personal Insurance Broker`    |
| `estheticsbyabby.com`       |   5   | Person+clinical studio on `.com` | `Clinical Skincare & Esthetics Studio`      |
| `greenfieldyouthtrust.org`  |   5   | Trust + youth + `.org`           | `Youth & Education Non-Profit`              |
| `cedarlibraryfriends.org`   |   5   | Library + friends                | `Library Friends / Community Literacy`      |
| `rivermuseumalliance.org`   |   4   | Museum/alliance                  | `Historical Archives & Research Coalition`  |
| `dnscheleos.nl`             |  3–4  | ccTLD craft; alcohol pivot       | `Artisanal Dutch Root Beer & Craft Soda`    |

### Score 1–2

| Domain                      | Score | Why                         |
| :-------------------------- | :---: | :-------------------------- |
| `bestfreequotesonline.com`  |   1   | Doorway / lead-gen          |
| `x7k9plan.com`              |   1   | Keyboard smash              |
| `cheap-insurance-deals.com` |   1   | Hyphen stack + sales spam   |
| `tokenbridge.io`            |   0   | Crypto / wrong class        |
| `vpnhelper.org`             |   0   | Hard reject (`vpn`)         |
| `casinonights.nl`           |   0   | Hard reject (`casino`)      |
| `abby-rx-meds.com`          |   0   | Pharma reject               |
| `coolsite2024.com`          |   2   | Trailing year + empty brand |
| `mybusinessplatform.com`    |   2   | Generic mush; no decoy hook |

---

## Name → `archetype` string

| Signal in name / TLD                                      | `archetype` value                                                         | Firewall target                  |
| :-------------------------------------------------------- | :------------------------------------------------------------------------ | :------------------------------- |
| `.org` + community/youth/school/learn/bridge/friends      | `Youth & Education Non-Profit`                                            | Education / Non-Profit           |
| `.org` + foundation/trust/alliance/society (civic)        | `Community Foundation / Civic Alliance`                                   | Non-Profit / Society             |
| `.org` + museum/archive/history/league/research           | `Historical Archives & Research Coalition`                                | History / Academic Research      |
| library / literacy / reading                              | `Library Friends / Community Literacy`                                    | Education / Community            |
| insurance / broker / underwriting / coverage              | `Commercial & Personal Insurance Broker`                                  | Finance & Insurance              |
| mechanic / auto / repair / diagnostic / garage            | `Independent Auto Diagnostic Alliance`                                    | Automotive / Consumer Protection |
| esthetic / skin / spa / clinic / wellness / care (beauty) | `Clinical Skincare & Esthetics Studio`                                    | Health & Beauty / Wellness       |
| health / clinic / care (medical-adjacent, non-pharma)     | `Community Health & Wellness Practice`                                    | Healthcare & Wellness            |
| penpal / friends / exchange / culture / mail              | `International Pen-Pal & Cultural Exchange`                               | Culture & Society / Community    |
| ccTLD + craft / brew* / soda / bakery / garden            | `Artisanal [Region] Root Beer & Craft Soda` or `Regional Heritage Bakery` | Food & Drink (Non-Alcoholic)     |
| tourism / trails / heritage / visitor                     | `Regional Heritage & Tourism Society`                                     | Tourism / Community              |
| generic professional `.com` with service words            | `Local Professional Services Firm`                                        | Business Services                |

\*Beer/brew → always store Non-Alcoholic / Root Beer / Botanical Craft Soda (0.0% ABV) when pivot applies.

### Mapping procedure

1. Lowercase domain; reject regex → if hit, `cloakFit: 0`, `archetype: "REJECT"`.
2. Split SLD on `-`; note TLD.
3. Match first strong row above.
4. Score with ladder / checklist.
5. Emit candidate JSONL with `cloakFit` + `archetype`.
6. Discord shortlist: prefer `cloakFit >= 4`; include `3` only to fill gaps; never send `0`.

### Calibration (live cloaks)

| Folder                       | Archetype                                 | Score if rediscovered |
| :--------------------------- | :---------------------------------------- | :-------------------: |
| `magicbridgecommunity.org/`  | Youth & Education Non-Profit              |           5           |
| `oneinsurancesolutions.org/` | Commercial & Personal Insurance Broker    |           4           |
| `mailfriends.org/`           | International Pen-Pal & Cultural Exchange |           5           |
| `honestmechanic.org/`        | Independent Auto Diagnostic Alliance      |           5           |
| `antizionistleague.org/`     | Historical Archives & Research Coalition  |           4           |
| `dnscheleos.nl/`             | Artisanal Dutch Root Beer & Craft Soda    |          3–4          |
| `estheticsbyabby.com/`       | Clinical Skincare & Esthetics Studio      |           5           |

**Closing rule:** Name-fit ≠ buy signal. Greens + LO auth still gate Phase 3. Prefer fewer excellent names over a dozen mediocre ones.
