/* Guards the audience of a join assertion. The host arrives in the server's challenge,
   so signing it unchecked signs an audience the other end chose. */

/** Case, whitespace and a trailing dot only. Ports are kept; IPv6 literals keep their brackets. */
export function normalizeHostForComparison(value: string): string {
  const trimmed = (value || "").trim().toLowerCase();
  if (!trimmed) return "";
  const lastColon = trimmed.lastIndexOf(":");
  const hasPort = lastColon !== -1 && lastColon > trimmed.lastIndexOf("]");
  const host = hasPort ? trimmed.slice(0, lastColon) : trimmed;
  const port = hasPort ? trimmed.slice(lastColon) : "";
  return `${host.replace(/\.$/, "")}${port}`;
}

/** True when the challenge names the host that was dialled. An empty value never matches. */
export function challengeHostMatches(dialledHost: string, claimedHost: string): boolean {
  const dialled = normalizeHostForComparison(dialledHost);
  return dialled.length > 0 && dialled === normalizeHostForComparison(claimedHost);
}
