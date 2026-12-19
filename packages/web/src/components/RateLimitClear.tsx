import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { Button } from "./ui";

// Per-session "clear / retry now" for a rate-limit park — mirrors the global Clear-usage-hold button but
// scoped to one session: POST /api/sessions/:id/rate-limit/clear ends the park, drops the global latch, and
// re-submits the held turn. HUMAN-only REST (no agent MCP surface). ONE button, mounted by the fleet
// attention rows and the session page's queue strip (card c0990900), so the two cannot drift. On success it
// refreshes the session rows and this session's queue so the cleared state shows promptly.
export function ClearRateLimitButton({ sessionId, size }: { sessionId: string; size?: "sm" }) {
  const qc = useQueryClient();
  const clear = useMutation({
    mutationFn: () => api.clearSessionRateLimit(sessionId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["allSessions"] });
      qc.invalidateQueries({ queryKey: ["queue", sessionId] });
    },
  });
  return (
    <Button variant="default" disabled={clear.isPending} data-testid="clear-rate-limit"
      title="Clear this session's rate-limit park and re-submit its held turn now"
      style={size === "sm" ? { padding: "1px 8px" } : undefined}
      onClick={() => clear.mutate()}>
      {clear.isPending ? "Clearing…" : "Clear / retry"}
    </Button>
  );
}
