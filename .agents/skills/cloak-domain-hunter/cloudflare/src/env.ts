// Load the cloaks ROOT .env regardless of cwd. Walk up from this file to the
// repo root (the dir containing package.json with the cloaks workspaces) and
// load its .env; also load a local .env in cwd as a fallback override.
import { config } from 'dotenv'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

function findRoot(start: string): string {
  let dir = start
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, '.env')) || existsSync(join(dir, 'package.json'))) {
      // Prefer the dir that has a .env; otherwise keep climbing for the outermost package.json
      if (existsSync(join(dir, '.env'))) return dir
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return start
}

const HERE = dirname(fileURLToPath(import.meta.url))
const root = findRoot(HERE)
config({ path: join(root, '.env') })
// local override if present (does not error when missing)
config()
