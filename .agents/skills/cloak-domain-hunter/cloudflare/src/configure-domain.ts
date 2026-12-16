// Configure one cloak domain in Cloudflare end-to-end via the API.
//
//   npm run configure -- <domain>
//   tsx src/configure-domain.ts <domain>
//
// Steps (idempotent):
//   1. Ensure a zone exists for <domain> (create if missing). Print the
//      assigned nameservers so the operator can set them at Spaceship.
//   2. Ensure a Pages project `cloak-<slug>` exists.
//   3. Attach apex + www as Pages custom domains.
//   4. Ensure apex + www CNAME records point at the Pages subdomain (proxied).
//
// The actual static upload is done separately by `deploy-pages.ts` / wrangler,
// after the site is built. This script is safe to run before the zone is
// Active; custom-domain attach will finish once nameservers propagate.

import './env.js'
import { Cf, slugFor } from './cf.js'

async function main() {
  const domain = (process.argv[2] || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!domain) {
    console.error('usage: tsx src/configure-domain.ts <domain>')
    process.exit(1)
  }
  const cf = new Cf()
  const project = slugFor(domain)
  const www = `www.${domain}`

  console.log(`\n== configuring ${domain} (project ${project}) ==`)

  // 1. Zone
  let zone = await cf.findZone(domain)
  if (!zone) {
    console.log(`  creating zone ${domain} ...`)
    zone = await cf.createZone(domain)
  } else {
    console.log(`  zone exists (${zone.status})`)
  }
  const full = await cf.getZone(zone.id)
  console.log(`  zoneId: ${full.id}`)
  console.log(`  status: ${full.status}`)
  console.log(`  NAMESERVERS (set these at Spaceship):`)
  for (const ns of full.name_servers || []) console.log(`    - ${ns}`)

  // 2. Pages project
  let proj = await cf.findPagesProject(project)
  if (!proj) {
    console.log(`  creating Pages project ${project} ...`)
    proj = (await cf.createPagesProject(project, 'main')) as typeof proj
  } else {
    console.log(`  Pages project exists`)
  }
  const pagesHost = `${project}.pages.dev`

  // 3. Custom domains on the Pages project
  for (const host of [domain, www]) {
    try {
      await cf.addPagesCustomDomain(project, host)
      console.log(`  + Pages custom domain ${host}`)
    } catch (e) {
      console.log(`  = Pages custom domain ${host} (already attached or pending): ${(e as Error).message}`)
    }
  }

  // 4. DNS: apex + www -> Pages (proxied). Apex CNAME is flattened by CF.
  await cf.upsertDns(zone.id, { type: 'CNAME', name: domain, content: pagesHost, proxied: true })
  console.log(`  dns: ${domain} CNAME -> ${pagesHost} (proxied)`) // apex flattening
  await cf.upsertDns(zone.id, { type: 'CNAME', name: www, content: pagesHost, proxied: true })
  console.log(`  dns: ${www} CNAME -> ${pagesHost} (proxied)`) // www

  console.log(`\n  NEXT:`)
  console.log(`   - At Spaceship, set the domain's nameservers to the pair above (if status != active).`)
  console.log(`   - Build the site, then: npm run deploy-pages -- ${domain} <distDir>`)
  console.log(`   - Verify: npm run status -- ${domain}`)
  console.log(`\n  done.`)
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
