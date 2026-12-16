// Point a Fracital domain at the edge fleet instead of terp / Pages.
//
//   npm run point-edge -- <domain> [<domain> ...]          (dry run)
//   npm run point-edge -- --apply <domain> [<domain> ...]
//
//   npm run point-edge -- --target <name> ...               (another CNAME target)
//
// apex + www become proxied CNAMEs to byod.fracit.al (Fracital's half of the edge
// fleet; any A/AAAA/CNAME on those names is replaced) and SSL mode becomes Full: the
// edges serve a real Let's Encrypt cert. The domain must already be in abulxt's
// fracital_hosts and the edges must carry the routes (abulxt deploy/ansible README.md
// "Fracital routes" and "Two byod names"). Before 2026-11-08 the target was
// byod.abstracteducation.loan; `--target byod.abstracteducation.loan` goes back.

import './env.js'
import { Cf } from './cf.js'

const DEFAULT_TARGET = 'byod.fracit.al'
let TARGET = DEFAULT_TARGET

async function pointDomain(cf: Cf, domain: string, apply: boolean) {
  const zone = await cf.findZone(domain)
  if (!zone) throw new Error(`no zone for ${domain}`)
  console.log(`\n== ${domain} (${zone.status}) ==`)

  for (const name of [domain, `www.${domain}`]) {
    const existing = (await cf.listDns(zone.id, name)).filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type))
    const current = existing.find((r) => r.type === 'CNAME' && r.content === TARGET && r.proxied)
    if (current && existing.length === 1) {
      console.log(`  ${name}: already CNAME -> ${TARGET} (proxied)`)
      continue
    }
    for (const r of existing) console.log(`  ${name}: ${apply ? 'delete' : 'would delete'} ${r.type} -> ${r.content}`)
    console.log(`  ${name}: ${apply ? 'create' : 'would create'} CNAME -> ${TARGET} (proxied)`)
    if (!apply) continue
    const record = { type: 'CNAME', name, content: TARGET, proxied: true, ttl: 1 }
    // Overwrite one record in place (no gap); the rest go first, since Cloudflare
    // rejects a CNAME next to an A/AAAA on the same name.
    const [keep, ...rest] = existing
    for (const r of rest) await cf.call('DELETE', `/zones/${zone.id}/dns_records/${r.id}`)
    if (keep) await cf.call('PUT', `/zones/${zone.id}/dns_records/${keep.id}`, record)
    else await cf.call('POST', `/zones/${zone.id}/dns_records`, record)
  }

  const ssl = await cf.call<{ value: string }>('GET', `/zones/${zone.id}/settings/ssl`)
  if (ssl.value === 'full' || ssl.value === 'strict') {
    console.log(`  ssl: ${ssl.value}`)
  } else {
    console.log(`  ssl: ${ssl.value} -> ${apply ? '' : 'would set '}full`)
    if (apply) await cf.call('PATCH', `/zones/${zone.id}/settings/ssl`, { value: 'full' })
  }
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const targetIdx = args.indexOf('--target')
  if (targetIdx !== -1) {
    TARGET = (args[targetIdx + 1] || '').trim().toLowerCase()
    if (!TARGET) throw new Error('--target needs a hostname')
    args.splice(targetIdx, 2)
  }
  const domains = args
    .filter((a) => a !== '--apply')
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean)
  if (domains.length === 0) {
    console.error('usage: tsx src/point-edge.ts [--apply] [--target <name>] <domain> [<domain> ...]')
    process.exit(1)
  }
  const cf = new Cf()
  for (const d of domains) await pointDomain(cf, d, apply)
  if (!apply) console.log('\n(dry run; add --apply to change DNS)')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
