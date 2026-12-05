/**
 * Shows a warning through the session UI when one is active; otherwise (print, JSON or RPC mode
 * without a UI, or after the session ended) writes it to stderr, so that it is never dropped.
 */
export function deliverWarning(
  message: string,
  ui: ((message: string) => void) | undefined,
  writeStderr: (text: string) => void = (text) => void process.stderr.write(text),
): void {
  if (ui) ui(message);
  else writeStderr(`[subagents] ${message}\n`);
}
