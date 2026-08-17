// Prefixes every console line with an ISO-8601 UTC timestamp, so logs/router.log
// (which is just this process's stdout, redirected by scripts/claude-kku.ps1) can
// be correlated with logs/usage.jsonl. UTC — not local time — specifically because
// usageLog's `ts` is UTC and cross-referencing the two files is the whole point;
// two time bases would defeat it.
//
// Console patching rather than a logger abstraction: every existing call site
// (`[router] …`, `[fallback] …`, `[ratelimit] …`) is a bare console call, and the
// npm banner at the top of router.log is written by npm, not reachable from here.

const METHODS = ["log", "info", "warn", "error", "debug"] as const;

let installed = false;

/**
 * Console arguments with the stamp attached. Merged into the first argument when
 * that is a string, so util.format specifiers ("%s", "%d") keep lining up with
 * their values; prepended as a separate argument otherwise.
 */
export function withTimestamp(args: unknown[], now = new Date()): unknown[] {
  const stamp = `[${now.toISOString()}]`;
  if (typeof args[0] === "string") return [`${stamp} ${args[0]}`, ...args.slice(1)];
  return [stamp, ...args];
}

export function installTimestampedConsole(): void {
  if (installed) return; // idempotent: double-install would double the prefix
  installed = true;
  for (const method of METHODS) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      original(...(withTimestamp(args) as [unknown, ...unknown[]]));
    };
  }
}
