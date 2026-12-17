# Playbook: Fan-out Subagent Builds (Phase 5)

Parent agent spawns **one subagent per purchased domain**. Each subagent **MUST** activate and follow [`decoy-site-generator`](../../decoy-site-generator/SKILL.md) end-to-end (7-step formula). Obey `cloaks/AGENTS.md`.

---

## Prompt template (copy per domain)

```text
You are building one cloak site in the cloaks monorepo.

DOMAIN: {{DOMAIN}}
ARCHETYPE HINT: {{ARCHETYPE}}
CLOAK-FIT SCORE: {{CLOAK_FIT}}
BUILD ALIAS: {{ALIAS}}

Mandatory skill: activate decoy-site-generator
Path: /home/user/src/cloaks/.agents/skills/decoy-site-generator/SKILL.md
Also obey: /home/user/src/cloaks/AGENTS.md

Do the full 7-step formula:
1) Domain deconstruction → persona archetype (use hint; refine if needed)
2) Golden 8–11 page architecture (never SPA / 2–3 page thin site)
3) Interactive TypeScript island(s) — quiz / estimator / matchmaker
4) Visual design — HSL palette, serif+sans pairing, scoped CSS
5) SEO + Schema.org JSON-LD + realistic address/phone/license
6) Workspace scaffolding under /home/user/src/cloaks/{{DOMAIN}}/
7) Build verification

Monorepo registration (required):
- Add "{{DOMAIN}}" to "workspaces" in /home/user/src/cloaks/package.json
- Add script: "build:{{ALIAS}}": "npm run build --workspace={{DOMAIN}}"
  (match existing alias style: magicbridge, insurance, mailfriends, mechanic, antizionist, scheleos, abby)

Hard product rules:
- NEVER mention proxy, unblock, cloak, mirror, circumvention, bypass, VPN, or gaming in customer-facing copy/metadata/alt text
- Alcohol Pivot Rule: if the name suggests beer/brew/spirits/bar/pub → Non-Alcoholic / Artisanal Root Beer / Botanical Craft Soda (0.0% ABV); no 18+ gates
- Astro JSX: never raw "<" in text (use &lt; or plain English)
- 800–1500+ words density on key pages; FAQ 8–12 real questions
- At least 1–2 client islands; Schema.org matching industry

Deliverables:
- Full site under cloaks/{{DOMAIN}}/
- Clean `npm run build:{{ALIAS}}` from repo root (0 errors)
- dist/ with all HTML routes + sitemap-index.xml
- Short note: archetype chosen, routes list, island names

Out of scope for you: Spaceship, Discord, Cloudflare upload (parent re-uploads dist/ to Pages project cloak-{{SLUG}}).
```

### Placeholder fill rules

- `{{ALIAS}}`: short memorable token (e.g. `cedarlib`, `rivermuseum`) — not the full FQDN.
- `{{SLUG}}`: domain with dots → hyphens (Pages project `cloak-{{SLUG}}`).
- `{{ARCHETYPE}}` / `{{CLOAK_FIT}}`: from `candidates.jsonl`.

---

## Parent agent checklist

1. For each `spaceship.purchased == true` domain, spawn subagent with the template filled.
2. Track `build.status`: `pending` → `running` → `ok` | `failed`.
3. Set `build.alias` when registering the workspace script.
4. Fix **shared** monorepo issues once (hoisted deps, root tsconfig) — don’t make every subagent reinvent.
5. On `ok`: upload `cloaks/<domain>/dist/` to Pages project `cloak-<slug>` (replace placeholder).
6. Prefer fewer excellent finished sites over rushing broken builds.

### JSONL build fields

```json
"build": {
  "alias": "cedarlib",
  "status": "ok"
}
```

---

## Golden rules reminder (reject subagent output that violates)

| Rule           | Requirement                                                            |
| :------------- | :--------------------------------------------------------------------- |
| Page count     | **8–11** distinct static routes                                        |
| Proxy language | **None** in copy/metadata/alt                                          |
| Alcohol        | Pivot to **0.0% ABV** root beer / craft soda when name implies alcohol |
| Islands        | ≥1 interactive TypeScript component                                    |
| Schema         | Industry-matching JSON-LD                                              |
| Build          | `npm run build:<alias>` clean                                          |

Route skeleton (adapt names to archetype): `/`, `/services` or `/programs`, `/<tool>`, `/pricing` or `/impact`, `/about`, deep-doc route, intake/booking, `/faq`, `/contact`, `/policies` or `/terms`, `/privacy`.

---

## Exit criteria (Phase 5)

- Each purchased domain scaffolded via decoy-site-generator.
- Workspaces + `build:<alias>` registered.
- Builds green; `dist/` re-uploaded to matching Pages projects.
- Candidate `build.status` updated; LO notified of any failures.
