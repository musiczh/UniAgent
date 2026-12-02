/**
 * Serialize async work that shares a key. Operations with the same key always
 * run one after another (a rejected operation never blocks its successor);
 * different keys stay independent so unrelated projects are not coupled.
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(key: string, operation: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(key) || Promise.resolve()
    const next = previous.catch(() => undefined).then(operation)
    this.tails.set(key, next)
    next.catch(() => undefined).then(() => {
      if (this.tails.get(key) === next) this.tails.delete(key)
    })
    return next
  }
}
