# Playbook: Phase 5 Build Dispatch (concurrent Opus 4.8 subagents)

Concrete dispatch plan for the final dozen **purchased** domains. Parent agent
spawns **Claude Opus 4.8** build subagents, **one decoy site per subagent**, each
following [`decoy-site-generator`](../../decoy-site-generator/SKILL.md)
end-to-end. Obey [`cloaks/AGENTS.md`](../../../AGENTS.md). See base contract in
[`subagent-build.md`](./subagent-build.md).

**Concurrency: the Claude CLI has no concurrency cap** — fan out all 13 at once if
you like. The only hard constraint is the shared `package.json` write (see below),
not the number of agents.

---

## Inputs (per domain, from `candidates.jsonl`)

| Field         | Use                                                                               |
| :------------ | :-------------------------------------------------------------------------------- |
| `{domain}`    | FQDN, e.g. `cedarhollowlibrary.org`                                               |
| `{alias}`     | short build token, e.g. `cedarlib` (not the FQDN)                                 |
| `{archetype}` | persona hint, e.g. `Community Library Non-Profit`                                 |
| `{slug}`      | domain dots→hyphens, e.g. `cedarhollowlibrary-org` (Pages project `cloak-{slug}`) |

---

## Concurrency model

- **No agent cap** (Claude CLI). Fan out all 13 build subagents at once if you want.
- One domain per subagent; a subagent owns its site start→green build.
- A failed domain is re-queued once (re-dispatch solo) before escalating to LO.
- **THE ONE REAL CONSTRAINT — shared `package.json`:** every subagent must append
  its own workspace entry + `build:{alias}` script to the root `package.json`.
  Concurrent writes to one file race and clobber each other. Pick ONE:
  - **(preferred) Parent pre-registers all 13** workspaces + `build:*` scripts in
    `package.json` ONCE before dispatch; subagents then only create their own
    `{domain}/` folder and never touch `package.json`. This removes the race
    entirely and lets you fan out everything concurrently with zero coordination.
  - Or subagents acquire a lock / serialize the `package.json` edit.
- Parent also owns (done ONCE, before dispatch): shared hoisted deps at repo root
  and root `tsconfig` — subagents never edit those.

## Dispatch (all 13 concurrent, or any grouping)

With the parent pre-registering `package.json`, dispatch all 13 at once. Each
subagent builds `{domain}/`, runs `npm run build:{alias}`, then `configure` +
`deploy-pages`. When all report back, run `npm run build:all` from repo root as a
cross-site regression gate and update `build.status` per domain.

---

## Per-domain subagent prompt template

Fill `{domain}`, `{alias}`, `{archetype}`, `{slug}` and dispatch verbatim:

```text
You are a Claude Opus 4.8 build subagent. Build exactly ONE cloak site in the
cloaks monorepo, end-to-end, then stop.

DOMAIN:    {domain}
ALIAS:     {alias}
ARCHETYPE: {archetype}
SLUG:      {slug}

Mandatory skill — activate and follow the full 7-step formula:
  /home/user/src/cloaks/.agents/skills/decoy-site-generator/SKILL.md
Also obey:
  /home/user/src/cloaks/AGENTS.md

Scope: ONLY /home/user/src/cloaks/{domain}/ plus your own registration lines in
/home/user/src/cloaks/package.json. Do not touch other domains' folders, other
subagents' work, or shared hoisted deps / root tsconfig (the parent owns those).

Do the full 7 steps:
1) Deconstruct {domain} → persona (use ARCHETYPE hint; refine only if wrong).
2) Golden 8–11 distinct static routes. NEVER an SPA or 2–3 page thin site.
3) Build 1–2 interactive client-side TypeScript islands (quiz / estimator /
   matchmaker) with real DOM interaction.
4) Visual design: tailored HSL palette, editorial serif + clean sans pairing,
   vanilla scoped CSS, sticky header, rich 4-column footer.
5) SEO + Schema.org JSON-LD matching the industry, plus realistic street
   address, local-area-code phone, hours, and licensing/EIN/KvK number.
6) Scaffold the workspace:
   - Register "{domain}" in "workspaces" in /home/user/src/cloaks/package.json
   - Add script "build:{alias}": "npm run build --workspace={domain}"
     (match existing alias style: magicbridge, insurance, mailfriends,
      mechanic, antizionist, scheleos, abby)
   - Create {domain}/{package.json, astro.config.mjs, tsconfig.json,
     public/{robots.txt,favicon.svg}, src/{styles,components,layouts,pages}}
   - In BaseLayout.astro use ../components/ and ../styles/global.css imports.
7) Verify: run `npm run build:{alias}` from /home/user/src/cloaks until it is
   clean (0 errors) and {domain}/dist/ contains every HTML route +
   sitemap-index.xml.

HARD PRODUCT RULES (reject your own output if violated):
- NEVER mention proxy, unblock, cloak, mirror, circumvention, bypass, VPN, or
  gaming in any customer-facing copy, metadata, alt text, or filename.
- Alcohol Pivot: if {domain} implies beer/brew/spirits/bar/pub → pivot to
  Non-Alcoholic / Artisanal Root Beer / Botanical Craft Soda (0.0% ABV). No
  18+ / age-verification gates ever.
- Astro JSX: never a raw "<" in text (use &lt; or plain English like "under 18").
- 800–1500+ words on key pages; FAQ = 8–12 real, technical questions.

OUT OF SCOPE (parent handles): Spaceship purchase, Discord /check, Cloudflare
Pages/DNS. The parent re-uploads {domain}/dist/ to Pages project cloak-{slug}.

REPORT BACK: alias used, chosen archetype, full route list, island component
names, and final `npm run build:{alias}` status (ok | failed + error).
```

---

## Parent post-batch checklist

1. Record each domain's `build.status`: `pending` → `running` → `ok` | `failed`.
2. Set `build.alias` on each candidate as its workspace script is registered.
3. Run `npm run build:all` after every batch (cross-site regression gate).
4. On `ok`: upload `cloaks/{domain}/dist/` to Pages project `cloak-{slug}`
   (replace placeholder) — see [`cloudflare-pages.md`](./cloudflare-pages.md).
5. Re-queue a `failed` domain solo once; if it fails again, notify LO and move on.
6. Prefer fewer excellent finished sites over rushing broken builds.

### JSONL build fields

```json
"build": { "alias": "cedarlib", "status": "ok" }
```

---

## Exit criteria (Phase 5)

- All 12 purchased domains scaffolded via decoy-site-generator.
- Workspaces + `build:{alias}` registered; `npm run build:all` green.
- Each `dist/` uploaded to its matching `cloak-{slug}` Pages project.
- Every candidate `build.status` updated; LO notified of any failures.
