// Deploy a built static site to its Cloudflare Pages project via wrangler.
//
//   npm run deploy-pages -- <domain> <distDir>
//   tsx src/deploy-pages.ts <domain> /home/user/src/cloaks/<domain>/dist
//
// Uses `wrangler pages deploy` with the scoped token from .cf-token.
// Token is passed via CLOUDFLARE_API_TOKEN env (never printed).

import './env.js'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { Cf, slugFor, loadCfConfig, loadToken } from './cf.js'

async function main() {
  const domain = (process.argv[2] || '').trim().toLowerCase()
  const distDir = (process.argv[3] || '').trim()
  if (!domain || !distDir) {
    console.error('usage: tsx src/deploy-pages.ts <domain> <distDir>')
    process.exit(1)
  }
  if (!existsSync(distDir)) {
    console.error(`dist dir not found: ${distDir} — build the site first`)
    process.exit(1)
  }
  const cfg = loadCfConfig()
  const token = loadToken(cfg)
  const project = slugFor(domain)

  // Ensure the project exists (configure-domain should have run first).
  const cf = new Cf(cfg)
  const proj = await cf.findPagesProject(project)
  if (!proj) {
    console.error(`Pages project ${project} not found — run: npm run configure -- ${domain}`)
    process.exit(1)
  }

  console.log(`deploying ${distDir} -> ${project} (branch main) ...`)
  const r = spawnSync(
    'npx',
    ['--yes', 'wrangler', 'pages', 'deploy', distDir, '--project-name', project, '--branch', 'main', '--commit-dirty=true'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: cfg.accountId,
      },
    },
  )
  process.exit(r.status ?? 1)
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
