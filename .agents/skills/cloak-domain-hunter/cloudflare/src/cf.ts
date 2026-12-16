// Typed Cloudflare REST client (scoped Bearer token). No global key / email.
// Prefers env (dotenv: cloudflare/.env), falls back to config.json for
// accountId and to cloudflare/.cf-token for the token (back-compat).
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CF_DIR = join(HERE, '..')
const API = 'https://api.cloudflare.com/client/v4'

export interface CfConfig {
  accountId: string
  tokenFile: string
  pagesProductionBranch: string
}

function readConfigJson(): Partial<CfConfig> {
  const p = join(CF_DIR, 'config.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Partial<CfConfig>
  } catch {
    return {}
  }
}

export function loadCfConfig(): CfConfig {
  const json = readConfigJson()
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || json.accountId || ''
  if (!accountId) throw new Error('missing accountId — set CLOUDFLARE_ACCOUNT_ID in .env or accountId in config.json')
  return {
    accountId,
    tokenFile: json.tokenFile || '.cf-token',
    pagesProductionBranch: 'main',
  }
}

export function loadToken(cfg: CfConfig): string {
  const envTok = process.env.CLOUDFLARE_API_TOKEN?.trim()
  if (envTok) return envTok
  const tokFile = join(CF_DIR, cfg.tokenFile || '.cf-token')
  if (existsSync(tokFile)) {
    const tok = readFileSync(tokFile, 'utf8').trim()
    if (tok) return tok
  }
  throw new Error('no Cloudflare token — set CLOUDFLARE_API_TOKEN in cloudflare/.env (or legacy .cf-token)')
}

export interface CfResult<T> {
  success: boolean
  result: T
  errors: Array<{ code: number; message: string }>
  messages: unknown[]
}

export class Cf {
  private token: string
  readonly accountId: string

  constructor(cfg = loadCfConfig()) {
    this.token = loadToken(cfg)
    this.accountId = cfg.accountId
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = (await res.json()) as CfResult<T>
    if (!json.success) {
      const msg = (json.errors || []).map((e) => `${e.code} ${e.message}`).join('; ')
      throw new Error(`CF ${method} ${path} failed: ${msg || res.status}`)
    }
    return json.result
  }

  // --- Zones ---
  async findZone(name: string): Promise<{ id: string; name: string; status: string; name_servers?: string[] } | null> {
    const r = await this.call<Array<{ id: string; name: string; status: string; name_servers?: string[] }>>(
      'GET',
      `/zones?name=${encodeURIComponent(name)}`,
    )
    return r[0] ?? null
  }

  async createZone(name: string): Promise<{ id: string; name: string; status: string; name_servers: string[] }> {
    return this.call('POST', '/zones', {
      name,
      account: { id: this.accountId },
      type: 'full',
    })
  }

  async getZone(id: string): Promise<{ id: string; name: string; status: string; name_servers: string[] }> {
    return this.call('GET', `/zones/${id}`)
  }

  // --- DNS ---
  async listDns(zoneId: string, name?: string) {
    const q = name ? `?name=${encodeURIComponent(name)}` : ''
    return this.call<Array<{ id: string; type: string; name: string; content: string; proxied: boolean }>>(
      'GET',
      `/zones/${zoneId}/dns_records${q}`,
    )
  }

  async upsertDns(
    zoneId: string,
    rec: { type: string; name: string; content: string; proxied?: boolean; ttl?: number },
  ) {
    const existing = await this.listDns(zoneId, rec.name)
    const match = existing.find((e) => e.type === rec.type)
    const body = { ttl: 1, proxied: true, ...rec }
    if (match) {
      return this.call('PUT', `/zones/${zoneId}/dns_records/${match.id}`, body)
    }
    return this.call('POST', `/zones/${zoneId}/dns_records`, body)
  }

  // --- Pages ---
  async findPagesProject(projectName: string) {
    try {
      return await this.call<{ name: string; subdomain: string; domains: string[] }>(
        'GET',
        `/accounts/${this.accountId}/pages/projects/${projectName}`,
      )
    } catch {
      return null
    }
  }

  async createPagesProject(projectName: string, productionBranch: string) {
    return this.call('POST', `/accounts/${this.accountId}/pages/projects`, {
      name: projectName,
      production_branch: productionBranch,
    })
  }

  async addPagesCustomDomain(projectName: string, domain: string) {
    return this.call('POST', `/accounts/${this.accountId}/pages/projects/${projectName}/domains`, {
      name: domain,
    })
  }

  async listPagesCustomDomains(projectName: string) {
    return this.call<Array<{ name: string; status: string }>>(
      'GET',
      `/accounts/${this.accountId}/pages/projects/${projectName}/domains`,
    )
  }
}

export function slugFor(domain: string): string {
  return 'cloak-' + domain.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}
