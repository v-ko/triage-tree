/**
 * Shared HTTP response helpers for frontend integration services.
 */
export async function readErrorDetail(resp: Response): Promise<string> {
  const raw = await resp.text().catch(() => "");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { detail?: unknown };
      if (typeof parsed?.detail === "string" && parsed.detail.trim()) {
        return parsed.detail.trim();
      }
    } catch {
      // Plain text error body
    }
    return raw;
  }
  return resp.statusText || `HTTP ${resp.status}`;
}
