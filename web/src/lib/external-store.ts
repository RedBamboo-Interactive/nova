/**
 * A module-level store for `useSyncExternalStore`: one snapshot, replaced (never mutated) on change,
 * so every reader of the same store sees the same value and unrelated changes keep its identity.
 */
export class ExternalStore<T> {
  private snapshot: T
  private readonly listeners = new Set<() => void>()

  constructor(initial: T) {
    this.snapshot = initial
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly getSnapshot = (): T => this.snapshot

  protected set(next: T): boolean {
    if (Object.is(next, this.snapshot)) return false
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
    return true
  }
}
