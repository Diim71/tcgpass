// Small display helpers shared by admin pages.

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return "Never";
  const d = typeof value === "string" ? new Date(value) : value;
  return d.toLocaleString("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatMoney(value: string | number | null | undefined, currency = "CAD"): string {
  if (value === null || value === undefined || value === "") return "—";
  return new Intl.NumberFormat("en-CA", { style: "currency", currency }).format(Number(value));
}

type Tone = "info" | "success" | "warning" | "critical" | "neutral" | "caution";

export const JOB_STATUS_TONE: Record<string, Tone> = {
  QUEUED: "neutral",
  PROCESSING: "info",
  SUCCEEDED: "success",
  SKIPPED: "neutral",
  FAILED: "critical",
  COMPLETED_WITH_ERRORS: "warning",
};

export function humanize(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " ");
}
