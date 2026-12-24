/**
 * In-memory cache with a fixed lifetime per entry and a fixed number of entries.
 *
 * All entries live equally long and a Map keeps insertion order, so the first
 * entry is always both the oldest and the next to expire.
 *
 * `get` answers `undefined` for anything it does not hold. That means "ask the
 * source again" and never stands for a value.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expires: number }>();

  constructor(private readonly ttlMs: number, private readonly maxEntries: number) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry && Date.now() < entry.expires ? entry.value : undefined;
  }

  set(key: string, value: T): void {
    const now = Date.now();
    this.entries.delete(key); // so that a renewed entry becomes the newest
    this.entries.set(key, { value, expires: now + this.ttlMs });

    for (const [oldest, { expires }] of this.entries) {
      if (now < expires && this.entries.size <= this.maxEntries) break;
      this.entries.delete(oldest);
    }
  }
}
