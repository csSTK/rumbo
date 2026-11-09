/** Minimal in-memory Cache for tests (jsdom has no Cache Storage). */
export class FakeCache {
  store = new Map<string, Response>()
  async match(req: string | Request) {
    return this.store.get(typeof req === 'string' ? req : req.url)?.clone()
  }
  async put(req: string | Request, res: Response) {
    this.store.set(typeof req === 'string' ? req : req.url, res)
  }
  async delete(req: string | Request) {
    return this.store.delete(typeof req === 'string' ? req : req.url)
  }
  async keys() {
    return [...this.store.keys()].map((url) => new Request(url))
  }
}
