// Report the Cloudflare status of a cloak domain: zone status, nameservers,
// Pages project, custom domains, and DNS records.
//
//   npm run status -- <domain>

import './env.js'
import { Cf, slugFor } from './cf.js'

async function main() {
  const domain = (process.argv[2] || '').trim().toLowerCase()
  if (!domain) {
    console.error('usage: tsx src/status.ts <domain>')
    process.exit(1)
  }
  const cf = new Cf()
  const project = slugFor(domain)

  const zone = await cf.findZone(domain)
  console.log(`\n== ${domain} ==`)
  if (!zone) {
    console.log('  zone: NOT CREATED')
  } else {
    const full = await cf.getZone(zone.id)
    console.log(`  zone: ${full.status}  (${full.id})`)
    console.log(`  nameservers: ${(full.name_servers || []).join(', ')}`)
    const dns = await cf.listDns(zone.id)
    for (const r of dns.filter((d) => d.name === domain || d.name === `www.${domain}`)) {
      console.log(`  dns: ${r.type} ${r.name} -> ${r.content} proxied=${r.proxied}`)
    }
  }

  const proj = await cf.findPagesProject(project)
  if (!proj) {
    console.log(`  pages: project ${project} NOT CREATED`)
  } else {
    console.log(`  pages: ${project} (${project}.pages.dev)`)
    const domains = await cf.listPagesCustomDomains(project)
    for (const d of domains) console.log(`    custom domain: ${d.name} [${d.status}]`)
  }
  console.log('')
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
