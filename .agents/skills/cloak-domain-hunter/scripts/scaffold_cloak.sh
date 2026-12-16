#!/usr/bin/env bash
#
# scaffold_cloak.sh — Pre-stage a consistent cloak skeleton so Phase 5 decoy
# builds go fast. Creates the exact file structure that decoy-site-generator
# expects, registers the workspace in the root package.json, and adds a
# build:<alias> script. Does NOT generate any page content — that is the
# per-domain build subagent's job.
#
# Usage: scaffold_cloak.sh <domain> <alias>
#   <domain>  e.g. example-foundation.org   (becomes the folder name + site URL)
#   <alias>   e.g. examplefoundation         (becomes the build:<alias> script)
#
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $(basename "$0") <domain> <alias>" >&2
  echo "  e.g. $(basename "$0") example-foundation.org examplefoundation" >&2
  exit 2
fi

DOMAIN="$1"
ALIAS="$2"

# Repo root = two levels up from .agents/skills/cloak-domain-hunter/scripts/
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
ROOT_PKG="$ROOT/package.json"
SITE_DIR="$ROOT/$DOMAIN"

if [[ ! -f "$ROOT_PKG" ]]; then
  echo "error: root package.json not found at $ROOT_PKG" >&2
  exit 1
fi

if [[ -e "$SITE_DIR" ]]; then
  echo "error: $SITE_DIR already exists — refusing to overwrite" >&2
  exit 1
fi

CREATED=()

# --- Directory skeleton -----------------------------------------------------
mkdir -p "$SITE_DIR/public"
mkdir -p "$SITE_DIR/src/styles" "$SITE_DIR/src/components" \
         "$SITE_DIR/src/layouts" "$SITE_DIR/src/pages"
CREATED+=("$DOMAIN/ (skeleton dirs: public/, src/{styles,components,layouts,pages})")

# --- package.json -----------------------------------------------------------
cat > "$SITE_DIR/package.json" <<EOF
{
  "name": "$DOMAIN",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "dev": "astro dev",
    "start": "astro dev",
    "build": "astro build",
    "preview": "astro preview"
  }
}
EOF
CREATED+=("$DOMAIN/package.json")

# --- astro.config.mjs -------------------------------------------------------
cat > "$SITE_DIR/astro.config.mjs" <<EOF
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://$DOMAIN',
  integrations: [sitemap()],
});
EOF
CREATED+=("$DOMAIN/astro.config.mjs")

# --- tsconfig.json ----------------------------------------------------------
cat > "$SITE_DIR/tsconfig.json" <<EOF
{
  "extends": "astro/tsconfigs/strict",
  "compilerOptions": {
    "strictNullChecks": true,
    "allowJs": true
  }
}
EOF
CREATED+=("$DOMAIN/tsconfig.json")

# --- public/robots.txt ------------------------------------------------------
cat > "$SITE_DIR/public/robots.txt" <<EOF
User-agent: *
Allow: /

Sitemap: https://$DOMAIN/sitemap-index.xml
EOF
CREATED+=("$DOMAIN/public/robots.txt")

# --- public/favicon.svg (placeholder — build subagent replaces with brand) --
cat > "$SITE_DIR/public/favicon.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48">
  <rect width="48" height="48" rx="10" fill="#0f172a"/>
  <circle cx="24" cy="24" r="12" fill="none" stroke="#ffffff" stroke-width="3"/>
</svg>
EOF
CREATED+=("$DOMAIN/public/favicon.svg (placeholder)")

# --- Keep empty src dirs tracked by git -------------------------------------
for d in styles components layouts pages; do
  touch "$SITE_DIR/src/$d/.gitkeep"
done

# --- Register in root package.json (idempotent) -----------------------------
node - "$ROOT_PKG" "$DOMAIN" "$ALIAS" <<'NODE'
const fs = require('fs');
const [pkgPath, domain, alias] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

let changed = false;
pkg.workspaces = pkg.workspaces || [];
if (!pkg.workspaces.includes(domain)) {
  pkg.workspaces.push(domain);
  changed = true;
  console.log(`  + workspaces: "${domain}"`);
} else {
  console.log(`  = workspaces already contains "${domain}" (skipped)`);
}

pkg.scripts = pkg.scripts || {};
const scriptKey = `build:${alias}`;
const scriptVal = `npm run build --workspace=${domain}`;
if (!(scriptKey in pkg.scripts)) {
  pkg.scripts[scriptKey] = scriptVal;
  changed = true;
  console.log(`  + scripts: "${scriptKey}": "${scriptVal}"`);
} else {
  console.log(`  = scripts already contains "${scriptKey}" (skipped)`);
}

if (changed) {
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
}
NODE
CREATED+=("registered workspace + build:$ALIAS in root package.json")

# --- Report -----------------------------------------------------------------
echo ""
echo "Scaffolded cloak skeleton for '$DOMAIN' (alias '$ALIAS'):"
for item in "${CREATED[@]}"; do
  echo "  - $item"
done
echo ""
echo "Next: hand off to the per-domain build subagent to author content"
echo "      (SEO.astro, Header/Footer, BaseLayout, interactive island, 8-11 pages),"
echo "      then: npm run build:$ALIAS"
