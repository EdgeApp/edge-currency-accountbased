export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

/** A promise that a test settles by hand. */
export function makeDeferred<T>(): Deferred<T> {
  const deferred: Partial<Deferred<T>> = {}
  deferred.promise = new Promise<T>((resolve, reject) => {
    deferred.resolve = resolve
    deferred.reject = reject
  })
  return deferred as Deferred<T>
}
