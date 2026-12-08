/** 稳定序列化与轻量指纹：用于旧台账原文变化检测、行指纹与确定性 id。 */

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/** FNV-1a 32bit，返回 8 位十六进制；同步、确定性、跨运行一致。 */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function fingerprint(value: unknown): string {
  return fnv1aHex(stableStringify(value))
}

export function rawHash(raw: string): string {
  return fnv1aHex(raw)
}

let uidCounter = 0

/** 进程内唯一 id（带前缀）；需要跨运行稳定的 id 请用 deriveId。 */
export function uid(prefix: string): string {
  uidCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`
}

/** 由稳定材料派生确定性 id，保证重复对账/重复迁移幂等。 */
export function deriveId(prefix: string, ...parts: Array<string | number | undefined>): string {
  return `${prefix}-${fnv1aHex(parts.map((p) => String(p ?? '')).join('|'))}`
}

export function nowIso(clock?: () => string): string {
  return clock ? clock() : new Date().toISOString()
}

export function positiveInt(value: unknown): number {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? '').trim(), 10)
  return Number.isFinite(n) ? n : NaN
}
