// A per-key async mutex: run(key, fn) waits for every earlier run() with the same key to settle, then runs fn.
// The service uses one key per recording, so two uploads of the same chunk, a finish racing a chunk, or a delete
// racing a job's final step never interleave their await points.

export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  get size(): number {
    return this.tails.size;
  }
}
