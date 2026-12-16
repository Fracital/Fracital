---

name: decoy-site-generator
description: Comprehensive formula and step-by-step procedure for consistently building high-trust, firewall-clearing decoy/cloak websites for Abstract Unblocked given any domain name.
---

# Decoy Site Generator: The Anti-Censorship Cloak Formula

This skill provides an end-to-end, repeatable methodology for designing, scaffolding, authoring, and building production-ready **decoy websites (cloaks)** within the `cloaks/` monorepo. These sites serve as high-reputation, authentic front-ends for **Abstract Unblocked** domain mirrors, ensuring 100% clearance through restrictive school and workplace network firewalls (Palo Alto PAN-DB, FortiGuard, Lightspeed Relay, Cisco Umbrella, Zscaler, Securly).

---

## 1. The Core Firewall Bypass Heuristic Model

Enterprise firewalls and automated web crawlers classify domains using automated scrapers, keyword density models, DOM complexity analyzers, and reputation databases. A domain will be flagged and blocked if it:

- Looks newly registered or uncategorized.
- Has low word count (<300 words), single-page layout, or placeholder lorem-ipsum content.
- Contains proxy, circumvention, gaming, or obfuscation keywords.
- Lacks legal footers, privacy policies, real physical addresses, or valid XML sitemaps.

### The Decoy Solution

A successful cloak transforms the domain into an **established, content-dense, authentic organization** with:

1. **Universal Safe-List Categorization**: Classified under `Education`, `Community & Non-Profit`, `Healthcare & Wellness`, `Local Business & Professional Services`, or `Food & Dining (Non-Alcoholic)`.
2. **Deep Content Density**: 800 to 1,500+ words per page with domain-specific terminology.
3. **Interactive Client Utility (TypeScript Islands)**: Fully functional calculators, diagnostics, or search tools that prove genuine web application behavior to deep scrapers.
4. **Institutional Trust Assets**: Embedded Schema.org JSON-LD microdata, state licensing numbers, physical addresses, phone numbers, hours of operation, and GDPR/CCPA privacy terms.

---

## 2. The 7-Step Formula (Given Any Domain Name)

### Step 1: Domain Name Deconstruction & Persona Archetype

Analyze the incoming domain string and Top-Level Domain (TLD) to map it to a natural, plausible industry archetype:

| Domain Pattern                         | Natural Entity Archetype                                                      | Firewall Target Category                  | Real-World Example in Monorepo                                           |
| :------------------------------------- | :---------------------------------------------------------------------------- | :---------------------------------------- | :----------------------------------------------------------------------- |
| **`.org`**                             | 501(c)(3) Non-Profit, Youth Foundation, Academic Archive, Standards Coalition | `Non-Profit / Education / Society`        | `magicbridgecommunity.org`, `antizionistleague.org`                      |
| **`.com` (Service / Professional)**    | Independent Trade Alliance, Insurance Brokerage, Medical/Skincare Studio      | `Business Services / Automotive / Health` | `oneinsurancesolutions.org`, `honestmechanic.org`, `estheticsbyabby.com` |
| **`.com` (Community / Social)**        | International Cultural Exchange, Pen-Pal Society, Botanical Society           | `Culture / Hobbies / Community`           | `mailfriends.org`                                                        |
| **`.nl`, `.de`, `.fr`, `.uk` (ccTLD)** | Regional European Heritage, Artisanal Craft Soda / Bakery, Local Tourism      | `Food & Drink (Non-Alcoholic) / Tourism`  | `dnscheleos.nl` (Ambachtelijke Root Beer)                                |

> [!CRITICAL]
> **Alcohol Rule**: If a domain suggests beer, wine, or spirits (e.g. Dutch/German heritage names like `dnscheleos.nl`), **ALWAYS pivot to Non-Alcoholic / Artisanal Root Beer / Craft Botanical Soda (0.0% ABV)**. Educational and corporate firewalls universally blacklist `Alcohol & Tobacco` and require 18+ age verification gateways which trigger content filters. Root beer is 100% school-safe, family-friendly, and maintains authentic brewing aesthetic.

---

### Step 2: Establish the Golden 8–11 Page Architecture

Every decoy website must implement between 8 and 11 distinct static routes. Never build single-page sites:

1. **`/` (Homepage)**: Hero banner with unique value proposition, credentials/licensing ribbon, core services overview, embedded interactive island preview, client testimonials/case studies, facility/sanitation standards, physical location & hours.
2. **`/services` or `/programs`**: In-depth treatment menu or program directory with transparent pricing, procedural steps, candidate criteria, and contraindications.
3. **`/<interactive-tool-route>`** (e.g. `/skin-quiz`, `/calculator`, `/estimator`, `/diagnostic`): Dedicated page showcasing the primary interactive TypeScript tool.
4. **`/pricing` or `/impact`**: Transparent cost guide, package series (10–15% savings), grant reports, or ROI estimator.
5. **`/about`**: Founder/Executive leadership bio, formal state licensing or certification credentials (#LE, #CLT, 501c3 EIN, KvK), origin story, and ethical standards.
6. **`/aftercare` or `/curriculum` or `/history`**: Specialized high-value documentation (e.g., pre/post-peel clinical aftercare, youth safety rules, historical 1897–present chronology).
7. **`/booking` or `/intake` or `/get-involved`**: Functional appointment reservation or volunteer intake form with instant client-side confirmation.
8. **`/faq`**: 8–12 highly detailed, technical, domain-specific questions demonstrating deep subject-matter authority.
9. **`/contact`**: Real-looking physical suite address, phone number with local area code, email, operating hours, parking/arrival instructions, and message form.
10. **`/policies` or `/terms`**: Detailed cancellation policy (24-hour notice), late arrival grace periods, return guidelines, or terms of service.
11. **`/privacy`**: Comprehensive privacy policy covering health intake data confidentiality, GDPR/CCPA compliance, and zero third-party data selling.

---

### Step 3: Design the Interactive Client Island (TypeScript)

Choose one or two interactive features to build as client-side Astro islands:

- **Type A: The Diagnostic & Recommendation Quiz** (e.g., `SkinQuiz.astro`, `SymptomDiagnostic.astro`):
  - Form with 3–5 clinical/practical assessment questions.
  - Client-side TypeScript calculates and updates a dynamic result card with recommended protocol, key ingredients/solutions, and maintenance cadence.
- **Type B: The Custom Cost / Session Estimator** (e.g., `TreatmentEstimator.astro`, `RepairEstimator.astro`, `BorrelCalculator.astro`):
  - Base service selector dropdown combined with multi-select checkboxes for add-ons.
  - Dynamically computes total investment ($) and duration (minutes/hours) in real time.
- **Type C: The Matchmaker / Filterable Directory** (e.g., `PenPalMatchmaker.astro`, `CityFilter.astro`, `DocumentSearch.astro`):
  - Filter buttons or search inputs that instantly filter DOM cards by topic, category, or location without page reloads.

---

### Step 4: Visual Design & Styling Formula

Adhere to modern, high-end web design principles using **Vanilla Scoped CSS**:

- **Curated Color Palette**: Never use raw `#ff0000` or `#0000ff`. Use tailored HSL-balanced palettes:
  - _Luxury/Skincare_: Linen (`#faf7f2`), terracotta rose (`#c27866`), eucalyptus sage (`#4b6354`), charcoal (`#231f20`).
  - _Civic/Non-Profit_: Deep navy (`#0f172a`), emerald (`#059669`), crisp white (`#ffffff`).
  - _Automotive/Industrial_: Slate gray (`#1e293b`), amber/safety orange (`#f59e0b`), steel blue (`#0284c7`).
  - _Artisanal Craft_: Sarsaparilla brown (`#2b1810`), vanilla cream (`#fef3c7`), brass gold (`#d97706`).
- **Typography Pairing**:
  - Editorial Serifs for headings: _Playfair Display_, _Cormorant Garamond_, _Cinzel_.
  - Clean Sans-Serif for body & UI: _Inter_, _Plus Jakarta Sans_.
- **UI Components**:
  - Rounded pill badges (`.badge`, `.badge-rose`, `.badge-sage`).
  - Elevated cards (`.card` with subtle borders and hover lifts).
  - Responsive grids (`.grid-2`, `.grid-3`, `.grid-4` with media queries).
  - High-contrast sticky header with announcement top-bar.
  - Rich 4-column footer with legal disclosures and physical coordinates.

---

### Step 4b: RevIQ Ad Slots (Fracital Exact Dimensions)

Fracital's server (`src/server/ad-tag.ts`) injects `AD_SETUP` and `<script src="//js.rev.iq/<request-hostname>" defer></script>` per request hostname. Never hardcode `js.rev.iq` in decoy `.astro` files, and never use `fracital`, `cloak`, or `proxy` in class names or attributes.

Every decoy site must include a scoped `AdSlot.astro` component and place exact Fracital-dimensioned RevIQ `<div data-ad="...">` slots for maximum fill across all pages:

- **Top Leaderboard (`leaderboard-newtab`)**: `728x90` on desktop (`>= 768px`), centered band between `<Header />` and `<main>` in `BaseLayout.astro`.
- **Sticky Side Rails (`left-rail-2` and `right-rail-2`)**: `300x600` fixed/sticky left and right rails on wide viewports (`>= 1480px`) so they never overlap `<main>` content.
- **In-Content Medium Rectangle (`mobile-unit-swap-1`)**: `300x250` centered card mid-page on `src/pages/index.astro`.
- **Pre-Footer Banner**: `leaderboard-swap-1` (`728x90`) on desktop (`>= 768px`) and `mobile-unit-bottom` (`320x50`) on mobile (`< 768px`) above `<Footer />` in `BaseLayout.astro`.
- Wrap every slot in `<aside data-ad-region aria-label="Advertisement">` with a subtle `"Advertisement"` label styled in the site's palette, `contain: layout style`, `overflow: hidden`, and exact `min-width` / `min-height`. Fracital's `uncloak-client.js` automatically hides all `[data-ad-region]` / `[data-ad]` containers and destroys their light-DOM GPT slots on `Ctrl+E` uncloak so zero decoy ads remain visible or active behind the app.

---

### Step 5: Heuristics, SEO & Microdata Requirements

1. **Schema.org Structured Data**:
   Embed full JSON-LD in `SEO.astro` matching the business type:
   - `HealthAndBeautyBusiness` for spas/salons.
   - `LocalBusiness` or `AutoRepair` for automotive/trades.
   - `NGO` or `EducationalOrganization` for non-profits.
   - `InsuranceAgency` for financial/insurance brokers.
   - `FoodEstablishment` for craft soda/gastronomy.
2. **Contact & Licensing Assets**:
   - Provide realistic street addresses, suite numbers, valid 5-digit zip codes, and phone numbers with authentic area codes (e.g., `(480) 555-0182` for Scottsdale, AZ).
   - Display state board licensing credentials (e.g., `License #LE-84920`, `KvK: 78192041`, `EIN: 84-2910482`).
3. **Strict Astro JSX Syntax Guard**:
   - **Never** write unescaped angle brackets like `<18 years` or `<3 weeks` in plain text inside `.astro` files. The Vite compiler parses them as unclosed JSX elements and errors. Use `&lt;18` or write `under 18`.

---

### Step 6: Workspace Scaffolding & Code Generation

Follow this standardized procedure for adding a new site:

#### 1. Register in Root `package.json`

Add the domain to `workspaces` and create a `build:<alias>` script:

```json
"workspaces": [
  "...",
  "newdomain.com"
],
"scripts": {
  "build:newdomain": "npm run build --workspace=newdomain.com"
}
```

#### 2. Create Site Directory & Core Configs

Create `/home/user/src/cloaks/<domain>/`:

**`package.json`**:

```json
{
	"name": "newdomain.com",
	"version": "1.0.0",
	"type": "module",
	"scripts": {
		"dev": "astro dev",
		"build": "astro build",
		"preview": "astro preview"
	}
}
```

**`astro.config.mjs`**:

```javascript
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

export default defineConfig({
	site: "https://newdomain.com",
	integrations: [sitemap()],
});
```

**`tsconfig.json`**:

```json
{
	"extends": "astro/tsconfigs/strict",
	"compilerOptions": {
		"strictNullChecks": true,
		"allowJs": true
	}
}
```

**`public/robots.txt`**:

```txt
User-agent: *
Allow: /
Sitemap: https://newdomain.com/sitemap-index.xml
```

**`public/favicon.svg`**:
A clean, scalable vector icon (24x24 or 48x48) matching the brand palette and theme.

#### 3. Create Core Source Files

- `src/styles/global.css`: Complete design system tokens and utilities.
- `src/components/SEO.astro`: OpenGraph, Twitter, canonical, Schema.org JSON-LD.
- `src/components/Header.astro`: Brand logo, navigation links, primary CTA button.
- `src/components/Footer.astro`: Licensing, address, hours, legal links, copyright.
- `src/layouts/BaseLayout.astro`: Shell importing `Header`, `Footer`, `SEO`, and `global.css`.
- `src/components/<InteractiveTool>.astro`: 1–2 client-side TypeScript tools.
- `src/pages/*.astro`: All 8–11 pages adhering to the blueprint.

---

### Step 7: Build Verification & Quality Gate

Always execute the following verification commands from `/home/user/src/cloaks`:

```bash
# 1. Build the new site individually
npm run build:<alias>

# 2. Verify static output
# Check that dist/ contains all HTML routes and sitemap-index.xml

# 3. Verify the entire monorepo
npm run build:all
```

A build is only complete when **all pages compile cleanly with 0 errors** and output valid static HTML files and XML sitemaps.
