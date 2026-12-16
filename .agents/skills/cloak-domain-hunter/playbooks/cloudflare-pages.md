# Playbook: Cloudflare Pages + DNS (per cloak domain)

Phase 4 goal: each purchased domain gets a **Cloudflare Pages** face with **apex + www**, HTTPS live. This is the immediate pipeline goal.

> **Out of scope for this pipeline’s immediate goal:** amph `/opt/cloaks` promote, abulxt `cloak-routing.ts` uncloak injection, Caddy file_server to cloak HTML, `DOMAIN_APPROVAL` / `allowedAmphDomains` edits. Record hostnames in the queue for that **later** wiring — do not confuse Pages deploy with amph uncloak-ready.

Related memories: `abulxt-cloaking-architecture.md`, `abulxt-uncloak-script-serving.md`, `abulxt-domains-validator.md`.

---

## Naming

| Item               | Pattern               | Example                                             |
| :----------------- | :-------------------- | :-------------------------------------------------- |
| Pages project      | `cloak-<slug>`        | `cloak-cedarlibraryfriends-org`                     |
| Slug rule          | domain with `.` → `-` | `estheticsbyabby.com` → `cloak-estheticsbyabby-com` |
| Apex custom domain | `@` / bare domain     | `cedarlibraryfriends.org`                           |
| www                | `www.<domain>`        | `www.cedarlibraryfriends.org`                       |

Keep project names stable; store as `cloudflare.pagesProject` in JSONL.

Generate the exact name with `cd tooling && npm run slug <domain>` (dots →
hyphens, `cloak-` prefix).

---

## Exact click-path (dash.cloudflare.com, logged in)

Concrete, ordered UI steps. Do them in this order per domain.

### 1. Add the site / zone

1. Top-left account picker → select the correct **account**.
2. Left sidebar → click **Websites** (or the **+ Add** button top-right → **Existing domain** / **Connect a domain**).
3. Click **Connect a domain** (manual DNS) — do **not** pick "Purchase".
4. Type the bare apex (`example.org`, no `www`, no `https://`) → **Continue**.
5. Choose the **Free** plan → **Continue**.
6. Cloudflare scans existing DNS → **Continue** (records can be edited later).

### 2. Copy the assigned nameservers

1. The next screen shows **"Complete your nameserver setup"** with **two**
   nameservers, e.g. `ada.ns.cloudflare.com` and `bob.ns.cloudflare.com`.
2. Click the **copy** icon next to each (or select the pair). Record **exactly
   what CF shows for this zone** — the pair is assigned per-zone, do not reuse a
   pair from another zone.
3. Hand the pair to the parent for the Spaceship nameserver swap (see
   `spaceship.md` → "After purchase: nameservers → Cloudflare"). Then click
   **Continue** / **Check nameservers**.
4. Zone **Overview** will read **"Pending Nameserver Update"** until Spaceship
   propagates, then flip to **Active**. Do not proceed to custom domains until
   **Active**.
5. Grab the zone id: zone **Overview** → bottom-right **API** card → **Zone ID**
   → copy. Save to `cloudflare.zoneId`.

### 3. Create the Pages project

1. Left sidebar → **Compute (Workers)** → **Workers & Pages** (older UIs: just
   **Workers & Pages**).
2. Click **Create** → top tabs → **Pages** tab → **Upload assets** (this is the
   direct-upload path; do **not** pick "Import a Git repository").
3. **Project name** field → paste the output of `npm run slug <domain>`
   (from `tooling/`, e.g. `cloak-example-org`). CF lowercases and only allows `a-z 0-9 -`, which
   the slug already satisfies.
4. Click **Create project**.

### 4. Direct-upload the dist/ folder

1. On the upload screen, either **drag the `dist/` folder** onto the drop zone
   **or** click **select from computer** and choose the **contents of**
   `cloaks/<domain>/dist/` (upload the folder's contents so `index.html` is at
   the site root, not nested under a `dist/` path).
2. Wait for the file list to finish uploading → click **Deploy site**.
3. CF shows a build URL like `https://cloak-example-org.pages.dev`. Open it to
   confirm the placeholder/real HTML renders.
4. To update later: project → **Create deployment** (or **Deployments** →
   **Create deployment**) → re-upload the new `dist/` → **Deploy**.

### 5. Attach apex + www custom domains

1. Open the Pages project → **Custom domains** tab → **Set up a domain**.
2. Type the **apex** (`example.org`) → **Continue** → **Activate domain**. With
   the zone on this CF account, CF auto-creates/flattens the record (CNAME
   flattening at apex). Wait for status **Active**.
3. Click **Set up a domain** again → type **`www.example.org`** → **Continue** →
   **Activate domain**. CF adds the CNAME to the `*.pages.dev` target
   automatically. Wait for status **Active**.
4. Both rows should show **Active** with a valid SSL/TLS cert (issued within a
   couple of minutes). Orange-cloud (proxied) is the default and what we want.
5. Back in the zone's **DNS → Records**, confirm the apex (`@`) and `www`
   records now point to the Pages project and are **Proxied**.

---

## Per-domain procedure

### A. Zone

1. Cloudflare dashboard → Add site / zone for `domain` (if not already).
2. Ensure Spaceship NS = Cloudflare pair (see `spaceship.md`).
3. Wait **Active**.
4. Save `zoneId` into candidate `cloudflare.zoneId`.

### B. Pages project

1. Workers & Pages → Create → Pages project named `cloak-<slug>`.
2. Prefer **direct upload** for speed unless LO wants Git integration.
3. **Placeholder deploy** first is OK: minimal `index.html` (“site coming soon” institutional tone — **no** proxy/VPN/unblock language).
4. After Phase 5 build: replace with `cloaks/<domain>/dist/**` upload (full Astro static output).

### C. Custom domains

1. Open the Pages project → **Custom domains** → Set up a domain.
2. Add **apex** (`example.org`). For apex, the domain must be a zone on the same CF account; CF creates/flattens the record when NS are on CF.
3. Add **www** (`www.example.org`) the same way (CNAME to the Pages target / auto-configured when zone is on CF).
4. Both should show **Active** SSL.
5. Proxied (orange cloud) is the default we want.

### D. Verify

```bash
curl -I "https://example.org"
curl -I "https://www.example.org"
```
Expect **200** from Pages (not the amph SPA). Spot-check HTML is the placeholder or the real cloak `dist`.

### E. Queue update

```json
"cloudflare": {
  "zoneId": "abc123",
  "pagesProject": "cloak-example-org",
  "apex": "example.org",
  "www": "www.example.org"
}
```

---

## Placeholder → real dist

1. Phase 4 early: placeholder upload so apex/www/HTTPS can be proven.
2. Phase 5: subagent builds via `decoy-site-generator` → `npm run build:<alias>` → `cloaks/<domain>/dist/`.
3. Re-upload / replace production deployment with that `dist/`.
4. Purge CF cache if stale HTML sticks.

---

## Later amph wiring (DO NOT do in this Phase 4 pass)

When LO schedules it separately:

- Build artifacts promoted under `/opt/cloaks/{domain}/` (contents of `dist/` at domain root).
- abulxt middleware serves cloak HTML + injects `/8f3c1a.js`; Caddy must **not** file_server cloak HTML.
- Domains validator / CF zone presence for on-demand TLS.

Until then: Pages face only; note deferred work in `notes`.

---

## Exit criteria (Phase 4)

- [ ] Zone Active; NS correct
- [ ] Pages project `cloak-<slug>` exists
- [ ] Placeholder or real `dist` deployed
- [ ] Apex + www custom domains Active + HTTPS
- [ ] `curl -I` checks pass
- [ ] JSONL cloudflare fields filled
- [ ] Amph `/opt/cloaks` explicitly left for later
