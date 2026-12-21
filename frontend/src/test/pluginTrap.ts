/**
 * Wraps a plain-object plugin mock the way @capacitor/core's registerPlugin proxy behaves: reading `then` yields a
 * function that never settles, so any code that resolves a promise with the plugin (async return, Promise.all,
 * .then(m => m.Plugin)) hangs in tests too instead of passing silently.
 */
export function trapPlugin<T extends object>(plugin: T): T {
  return new Proxy(plugin, {
    get(target, prop, receiver) {
      if (prop === 'then') return () => new Promise<never>(() => undefined)
      return Reflect.get(target, prop, receiver)
    },
  })
}
