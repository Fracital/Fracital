// Point a bought domain at custom nameservers (e.g. the Cloudflare pair).
// This automates the one manual Phase A step: Spaceship -> Manage domain ->
// Nameservers -> Custom.  (domains:write)
//
//   npm run set-ns -- <domain> <ns1> <ns2> [ns3 ...]

import './env.js'
import { Spaceship } from './ss.js'

async function main() {
  const [domainArg, ...hosts] = process.argv.slice(2)
  const domain = (domainArg || '').trim().toLowerCase()
  const ns = hosts.map((h) => h.trim().toLowerCase()).filter(Boolean)

  if (!domain || ns.length < 2) {
    console.error('usage: tsx src/set-ns.ts <domain> <ns1> <ns2> [ns3 ...]')
    console.error('  (Spaceship requires at least 2 nameserver hosts)')
    process.exit(1)
  }

  const ss = new Spaceship()
  console.log(`Setting nameservers for ${domain}:`)
  for (const h of ns) console.log(`  - ${h}`)

  const result = await ss.setNameservers(domain, ns)
  console.log('\nOK. Spaceship now reports:')
  console.log(JSON.stringify(result, null, 2))
  console.log('\nWait for the Cloudflare zone to go Active before Pages custom domains.')
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
