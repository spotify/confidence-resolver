// Test helper: an in-memory stand-in for Workers KV.

/** The part of KVNamespace the store uses, in memory. */
export class FakeKv {
  readonly data = new Map<string, string>();
  readonly puts: { key: string; value: string; options?: KVNamespacePutOptions }[] = [];
  failReads = false;
  failPuts = false;

  async get(key: string): Promise<string | null> {
    if (this.failReads) throw new Error('kv read failed');
    return this.data.get(key) ?? null;
  }
  async list({ prefix = '', limit = 1000 }: KVNamespaceListOptions = {}) {
    if (this.failReads) throw new Error('kv list failed');
    const keys = [...this.data.keys()].filter(k => k.startsWith(prefix ?? '')).slice(0, limit);
    return { keys: keys.map(name => ({ name })), list_complete: true, cacheStatus: null };
  }
  async put(key: string, value: string, options?: KVNamespacePutOptions): Promise<void> {
    this.puts.push({ key, value, options });
    if (this.failPuts) throw new Error('kv put failed');
    this.data.set(key, value);
  }
  asNamespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}
