interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 50_000;

function key(bucket: string, value: string): string {
  return `${bucket}:${value}`;
}

function entry(bucket: string, value: string, windowMs: number): Bucket {
  const id = key(bucket, value);
  const now = Date.now();
  const current = buckets.get(id);
  if (current && current.resetAt > now) return current;
  const fresh: Bucket = { count: 0, resetAt: now + Math.max(1_000, windowMs) };
  buckets.set(id, fresh);
  if (buckets.size > MAX_BUCKETS) {
    for (const [id, candidate] of buckets) {
      if (candidate.resetAt <= now) buckets.delete(id);
    }
  }
  return fresh;
}

export function checkLimit(
  bucket: string,
  value: string,
  limit: number,
  windowMs: number,
): { blocked: boolean; retryAfterSec: number; remaining: number } {
  const current = entry(bucket, value, windowMs);
  const blocked = current.count >= limit;
  const retryAfterSec = blocked
    ? Math.max(1, Math.ceil((current.resetAt - Date.now()) / 1000))
    : 0;
  return { blocked, retryAfterSec, remaining: Math.max(0, limit - current.count) };
}

export function recordFailure(bucket: string, value: string, windowMs: number): void {
  const current = entry(bucket, value, windowMs);
  current.count += 1;
}

export function clearLimit(bucket: string, value: string): void {
  buckets.delete(key(bucket, value));
}

export function resetLimits(): void {
  buckets.clear();
}
