// Buylist emails. Sent through Resend (https://resend.com, free tier) when
// RESEND_API_KEY and BUYLIST_FROM_EMAIL are set; otherwise each email is logged
// on the submission as "not sent" so staff can see what the customer missed.
import type { BuylistItem, BuylistSubmission } from "@prisma/client";
import prisma from "../../db.server";
import { finishLabel } from "../catalog/templates";
import { submissionSummary } from "./offers";
import { fillTemplate, type BuylistSettingsData, type EmailEvent } from "./settings";

export function trackingUrl(shop: string, token: string): string {
  const base = (process.env.SHOPIFY_APP_URL ?? "").replace(/\/$/, "");
  return `${base}/buylist/${shop.replace(".myshopify.com", "")}/s/${token}`;
}

const money = (v: number) => `${v.toFixed(2)} $`;

export function emailValues(
  submission: BuylistSubmission & { items: BuylistItem[] },
  settings: BuylistSettingsData,
  storeName: string,
): Record<string, string> {
  const kind = submission.paymentKind;
  const items = submission.items
    .filter((i) => (i.acceptedQty ?? i.quantity) > 0)
    .map((i) => {
      const qty = i.acceptedQty ?? i.quantity;
      const each = kind === "CREDIT" ? Number(i.creditOffer) : Number(i.cashOffer);
      const finish = finishLabel(i.finish);
      return `${qty} × ${i.name}${i.number ? ` (${i.number})` : ""}, ${i.setName}${finish ? `, ${finish}` : ""}${i.condition ? `, ${i.condition}` : ""}: ${money(each * qty)}`;
    })
    .join("\n");
  const summary = submissionSummary(submission);
  const total = summary.total;
  return {
    customerName: submission.customerName,
    number: String(submission.number),
    status: submission.status,
    cashTotal: money(Number(submission.cashTotal)),
    creditTotal: money(Number(submission.creditTotal)),
    total: money(total),
    paymentType: summary.label,
    dropOff: submission.dropOffLabel ?? "",
    items,
    trackingUrl: trackingUrl(submission.shop, submission.token),
    storeName,
    staffNotes: submission.staffNotes ?? "",
  };
}

export function renderEmail(settings: BuylistSettingsData, event: EmailEvent, values: Record<string, string>) {
  const t = settings.emails[event];
  return { subject: fillTemplate(t.subject, values), body: fillTemplate(t.body, values).replace(/\n{3,}/g, "\n\n").trim() };
}

async function deliver(to: string, subject: string, text: string): Promise<{ sent: boolean; reason?: string }> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.BUYLIST_FROM_EMAIL;
  if (!key || !from) return { sent: false, reason: "No email service set up (RESEND_API_KEY / BUYLIST_FROM_EMAIL)" };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text }),
  });
  if (!res.ok) return { sent: false, reason: `Email service answered ${res.status}: ${(await res.text()).slice(0, 200)}` };
  return { sent: true };
}

/** Sends the customer email for an event (if that email is turned on) and records it on the submission. */
export async function sendBuylistEmail(
  submissionId: string,
  event: EmailEvent,
  settings: BuylistSettingsData,
  storeName: string,
): Promise<void> {
  if (!settings.emails[event]?.enabled) return;
  const submission = await prisma.buylistSubmission.findUniqueOrThrow({ where: { id: submissionId }, include: { items: true } });
  if (!submission.customerEmail) return; // walk-in trade-in at the counter without an email
  const { subject, body } = renderEmail(settings, event, emailValues(submission, settings, storeName));
  let result: { sent: boolean; reason?: string };
  try {
    result = await deliver(submission.customerEmail, subject, body);
  } catch (err) {
    result = { sent: false, reason: err instanceof Error ? err.message : String(err) };
  }
  await prisma.buylistEvent.create({
    data: {
      submissionId,
      actor: "system",
      type: result.sent ? "EMAIL_SENT" : "EMAIL_NOT_SENT",
      message: result.sent ? `Email sent: ${subject}` : `Email not sent (${result.reason}): ${subject}`,
      data: { to: submission.customerEmail, subject, body },
    },
  });
  // The store's own notification when a submission comes in.
  if (event === "SUBMITTED" && settings.notifyEmail) {
    await deliver(settings.notifyEmail, `New trade-in #${submission.number} from ${submission.customerName}`, body).catch(() => undefined);
  }
}
