/** `999`, `1.5k`, `12k`, `1.0M`, `10M`: one decimal while the rounded mantissa is below 10. */
export function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (Math.round(n / 1000) < 1000) return `${scaled(n, 1000)}k`;
  return `${scaled(n, 1_000_000)}M`;
}

// Rounds the integer count at the target precision; rounding n / unit with toFixed would round binary approximations such as 9.95 down.
function scaled(n: number, unit: number): string {
  const tenths = Math.round(n / (unit / 10));
  return tenths < 100 ? (tenths / 10).toFixed(1) : String(Math.round(n / unit));
}

/** `48s`, `1m04s`, `2h05m`. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}
