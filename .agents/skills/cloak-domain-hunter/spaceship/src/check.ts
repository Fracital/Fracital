// Check availability + price for one or more domains. Read-only (domains:read).
//
//   npm run check -- <domain...>
//   npm run price -- <domain...>

import './env.js'
import { Spaceship } from './ss.js'

async function main() {
  const domains = process.argv.slice(2).map((d) => d.trim().toLowerCase()).filter(Boolean)
  if (domains.length === 0) {
    console.error('usage: tsx src/check.ts <domain...>')
    process.exit(1)
  }

  const ss = new Spaceship()
  const out: unknown[] = []
  for (const domain of domains) {
    try {
      const price = await ss.price(domain)
      out.push(price)
    } catch (e) {
      out.push({ domain, error: (e as Error).message })
    }
  }
  console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2))
}

main().catch((e) => {
  console.error('ERROR:', (e as Error).message)
  process.exit(1)
})
