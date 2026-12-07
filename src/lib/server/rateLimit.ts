/**
 * Sliding-window counter per key (a client IP), held in memory.
 *
 * Each server instance keeps its own counts, so on a serverless host this is a
 * best-effort first line only; the host's firewall rule is the hard limit
 * (README, "Going live").
 */
export interface RateLimiter {
	/** Seconds until `key` may try again, or 0 if it is under the limit. Does not count. */
	retryAfter(key: string): number;
	/** Counts one attempt and returns 0, or returns the seconds to wait without counting. */
	take(key: string): number;
	/** Takes back the last attempt counted for `key`, e.g. when it failed on our side. */
	release(key: string): void;
}

/** Caps memory when many addresses send at once */
const MAX_KEYS = 5000;

/**
 * Rate-limit key for a client address. An IPv6 host usually controls a whole
 * /64, so a sender could rotate addresses within it; the /64 is the key.
 */
export function clientKey(address: string): string {
	const ip = address.split('%')[0].toLowerCase();
	if (!ip.includes(':')) return ip;
	const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return mapped[1];
	const [head, tail = ''] = ip.split('::');
	const headGroups = head ? head.split(':') : [];
	const tailGroups = tail ? tail.split(':') : [];
	const missing = Math.max(0, 8 - headGroups.length - tailGroups.length);
	const groups = [...headGroups, ...Array<string>(missing).fill('0'), ...tailGroups];
	return `${groups.slice(0, 4).join(':')}::/64`;
}

export function createRateLimiter({
	limit,
	windowMs
}: {
	limit: number;
	windowMs: number;
}): RateLimiter {
	// Insertion order is last-activity order (take re-inserts), so expired keys sit at the front
	const hits = new Map<string, number[]>();

	/** The key's hits still in the window, oldest first; prunes the stored list in place. */
	function recent(key: string, now: number): number[] {
		const times = hits.get(key) ?? [];
		while (times.length && now - times[0] >= windowMs) times.shift();
		return times;
	}

	function wait(times: number[], now: number): number {
		if (times.length < limit) return 0;
		// The oldest hit in the window is the next to expire
		return Math.max(1, Math.ceil((times[0] + windowMs - now) / 1000));
	}

	return {
		retryAfter(key) {
			const now = Date.now();
			return wait(recent(key, now), now);
		},
		take(key) {
			const now = Date.now();
			const times = recent(key, now);
			const seconds = wait(times, now);
			if (seconds) return seconds;
			times.push(now);
			hits.delete(key);
			for (const [oldKey, oldTimes] of hits) {
				// Empty after a release
				const last = oldTimes.at(-1);
				const expired = last === undefined || now - last >= windowMs;
				if (!expired && hits.size < MAX_KEYS) break;
				hits.delete(oldKey);
			}
			hits.set(key, times);
			return 0;
		},
		release(key) {
			hits.get(key)?.pop();
		}
	};
}
