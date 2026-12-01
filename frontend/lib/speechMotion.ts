/** Frame-rate independent easing: never overshoots, including a stalled frame. */
export function damp(current: number, target: number, speed: number, delta: number) {
  return current + (target - current) * (1 - Math.exp(-speed * Math.max(0, delta)));
}

/** Soft audio gate so lips settle closed during pauses instead of snapping. */
export function articulationLevel(volume: number) {
  const value = Math.max(0, Math.min(1, (volume - 0.008) / 0.09));
  return value * value * (3 - 2 * value);
}

/** LiveKit grows partial segments under the same ID; only append new text. */
export function transcriptionSuffix(previous: string, next: string) {
  return next.startsWith(previous) ? next.slice(previous.length) : next;
}
