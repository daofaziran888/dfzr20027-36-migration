import type { KVStorage } from './types'

/** 内存键值存储：Node/vitest 与无 localStorage 环境使用。 */
export class MemoryKV implements KVStorage {
  private map = new Map<string, string>()

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  /** 测试辅助：直接查看底层键。 */
  keys(): string[] {
    return [...this.map.keys()]
  }

  dump(): Record<string, string> {
    return Object.fromEntries(this.map.entries())
  }
}

/** 浏览器 localStorage 适配器；不可用时返回 null。 */
export function browserKV(): KVStorage | null {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null
  }
  return window.localStorage
}

/** 优先浏览器 localStorage，否则用进程内内存（保证 Node 测试与 SSR 式调用可用）。 */
export function defaultKV(): KVStorage {
  return browserKV() ?? new MemoryKV()
}
