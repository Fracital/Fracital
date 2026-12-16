// Register (BUY) one or more domains on Spaceship.
//
//   npm run buy -- <domain...> [--registrant ID --admin ID --tech ID --billing ID]
//                               [--years N] [--auto-renew]

import './env.js'
import { Spaceship, type DomainContacts, type PriceInfo } from './ss.js'

interface Parsed {
  domains: string[]
  years: number
  autoRenew: boolean
  contacts: Partial<DomainContacts>
}

function parseArgs(argv: string[]): Parsed {
  const domains: string[] = []
  const contacts: Partial<DomainContacts> = {}
  let years = 1
  let autoRenew = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--years') years = Number(argv[++i])
    else if (a === '--auto-renew') autoRenew = true
    else if (a === '--registrant') contacts.registrant = argv[++i]
    else if (a === '--admin') contacts.admin = argv[++i]
    else if (a === '--tech') contacts.tech = argv[++i]
    else if (a === '--billing') contacts.billing = argv[++i]
    else if (a.startsWith('--')) throw new Error(`unknown flag: ${a}`)
    else domains.push(a.trim().toLowerCase())
  }
  return { domains, years, autoRenew, contacts }
}

function priceLabel(p: PriceInfo): string {
  if (p.premium) return 'PREMIUM (see premiumPricing)'
  return 'standard (price not quoted by API)'
}

async function main() {
  const { domains, years, autoRenew, contacts } = parseArgs(process.argv.slice(2))
  if (domains.length === 0) {
    console.error('usage: tsx src/buy.ts <domain...> [--years N] [--auto-renew]')
    console.error('       [--registrant ID --admin ID --tech ID --billing ID]')
    process.exit(1)
  }

  const ss = new Spaceship()

  console.log(`=== Spaceship purchase: ${domains.length} domain(s), ${years}y, autoRenew=${autoRenew} ===\n`)

  let premiumCount = 0
  let unavailable = 0
  for (const domain of domains) {
    try {
      const p = await ss.price(domain)
      if (!p.available) unavailable++
      if (p.premium) premiumCount++
      const avail = p.available ? 'available' : 'NOT available'
      console.log(`  - ${domain.padEnd(36)} ${avail.padEnd(14)} ${priceLabel(p)}`)
    } catch (e) {
      unavailable++
      console.log(`  - ${domain.padEnd(36)} ERROR: ${(e as Error).message}`)
    }
  }
  console.log(`\n  total: ${domains.length}   premium: ${premiumCount}   unavailable: ${unavailable}\n`)

  const missing = (['registrant', 'admin', 'tech', 'billing'] as const).filter((k) => !contacts[k])
  if (missing.length > 0) {
    console.error(`Missing contact IDs: ${missing.join(', ')}. Pass --registrant/--admin/--tech/--billing.`)
    process.exit(1)
  }

  const fullContacts: DomainContacts = {
    registrant: contacts.registrant!,
    admin: contacts.admin,
    tech: contacts.tech,
    billing: contacts.billing,
  }

  console.log('Registering...\n')
  for (const domain of domains) {
    try {
      const op = await ss.register(domain, { years, autoRenew, contacts: fullContacts })
      console.log(`  bought ${domain}: accepted (status ${op.status}), op ${op.operationId ?? 'n/a'}`)
    } catch (e) {
      console.log(`  FAILED ${domain}: ${(e as Error).message}`)
    }
  }
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
