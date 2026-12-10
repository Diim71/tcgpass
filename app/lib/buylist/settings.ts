// Shop-wide buylist settings. Client-safe.

export const STATUS_LABELS: Record<string, string> = {
  SUBMITTED: "Submitted",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  RECEIVED: "Received",
  PAYING: "Paying…",
  COMPLETED: "Paid",
  CANCELLED: "Cancelled",
};

export type PaymentKind = "CREDIT" | "CASH" | "OTHER";

export interface PaymentType {
  id: string;
  label: string; // shown to customers, e.g. "Store credit"
  kind: PaymentKind; // CREDIT pays the credit offer into Shopify store credit; others pay the cash offer
  description: string;
  min: number | null; // submission total must be at least this
  max: number | null;
  /** Extra detail to ask the customer for, e.g. "Interac e-Transfer email". Empty = none. */
  customerField: string;
  isDefault: boolean;
  enabled: boolean;
}

export interface DropOffOption {
  id: string;
  label: string; // e.g. "Drop off in store"
  description: string;
  enabled: boolean;
}

export const EMAIL_EVENTS = ["SUBMITTED", "APPROVED", "REJECTED", "RECEIVED", "COMPLETED"] as const;
export type EmailEvent = (typeof EMAIL_EVENTS)[number];

export interface EmailTemplate {
  enabled: boolean;
  subject: string;
  body: string; // plain text with {placeholders}
}

export interface BuylistSettingsData {
  open: boolean;
  title: string;
  intro: string;
  closedMessage: string;
  /** Store credit pays this much more than cash, in %. */
  creditBonusPct: number;
  /** Most copies of one card (finish + condition) a customer can send. 0 = no limit. */
  maxQtyPerCard: number;
  minSubmissionTotal: number;
  cartSort: "ADDED" | "NAME" | "SET" | "VALUE";
  agreementText: string;
  requireSignature: boolean;
  /** Customers can change the payment type after submitting? (staff always can) */
  paymentTypes: PaymentType[];
  dropOffOptions: DropOffOption[];
  emails: Record<EmailEvent, EmailTemplate>;
  /** Email address the store is notified at when a submission comes in. */
  notifyEmail: string;
  /** Let customers who choose store credit take part of it in cash. */
  allowSplit: boolean;
  /** % of the value in store credit a customer can pick, e.g. [25, 50, 75]. */
  splitOptions: number[];
  /** "Can't find your card?" form. */
  requestsEnabled: boolean;
  /** Paste a decklist / list of cards and get an offer for all of them. */
  decklistEnabled: boolean;
  /** Set the Shopify cost (COGS) of cards added to inventory from what was paid, as a weighted average. */
  recordCost: boolean;
}

export const EMAIL_PLACEHOLDERS = [
  "customerName",
  "number",
  "status",
  "cashTotal",
  "creditTotal",
  "total",
  "paymentType",
  "dropOff",
  "items",
  "trackingUrl",
  "storeName",
  "staffNotes",
];

export const DEFAULT_BUYLIST_SETTINGS: BuylistSettingsData = {
  open: true,
  title: "Sell us your cards",
  intro:
    "Search for your cards, pick the condition and add them to your list. Store credit pays more than cash. We review every submission and confirm the final amount when we receive your cards.",
  closedMessage: "Our buylist is closed for now. Please check back soon.",
  recordCost: true,
  creditBonusPct: 25,
  maxQtyPerCard: 8,
  minSubmissionTotal: 0,
  cartSort: "ADDED",
  agreementText:
    "I confirm that I own these cards and that the conditions I chose are accurate. Final offers may change after inspection. Cards that don't match the condition or aren't authentic may be returned or re-priced.",
  requireSignature: true,
  paymentTypes: [
    {
      id: "credit",
      label: "Store credit",
      kind: "CREDIT",
      description: "Added to your customer account. Use it online or in store.",
      min: null,
      max: null,
      customerField: "",
      isDefault: true,
      enabled: true,
    },
    {
      id: "cash",
      label: "Cash",
      kind: "CASH",
      description: "Paid in store when we receive your cards.",
      min: null,
      max: null,
      customerField: "",
      isDefault: false,
      enabled: true,
    },
  ],
  dropOffOptions: [
    { id: "store", label: "Drop off in store", description: "Bring your cards to the store during opening hours.", enabled: true },
    { id: "mail", label: "Mail them to us", description: "We'll send you the address once your submission is approved.", enabled: false },
  ],
  emails: {
    SUBMITTED: {
      enabled: true,
      subject: "We received your trade-in #{number}",
      body: "Hi {customerName},\n\nThanks for your trade-in #{number}. Estimated total: {total} ({paymentType}).\n\n{items}\n\nWe'll review it and get back to you. Follow it here: {trackingUrl}\n\n{storeName}",
    },
    APPROVED: {
      enabled: true,
      subject: "Your trade-in #{number} is approved",
      body: "Hi {customerName},\n\nGood news: trade-in #{number} is approved for {total} ({paymentType}). Drop-off: {dropOff}.\n\n{staffNotes}\n\nDetails: {trackingUrl}\n\n{storeName}",
    },
    REJECTED: {
      enabled: true,
      subject: "About your trade-in #{number}",
      body: "Hi {customerName},\n\nUnfortunately we can't accept trade-in #{number} this time.\n\n{staffNotes}\n\n{storeName}",
    },
    RECEIVED: {
      enabled: false,
      subject: "We received the cards for trade-in #{number}",
      body: "Hi {customerName},\n\nWe received your cards for trade-in #{number} and are checking them now.\n\n{storeName}",
    },
    COMPLETED: {
      enabled: true,
      subject: "Your trade-in #{number} is paid",
      body: "Hi {customerName},\n\nTrade-in #{number} is complete: {total} paid as {paymentType}.\n\nThanks!\n{storeName}",
    },
  },
  notifyEmail: "",
  allowSplit: false,
  splitOptions: [25, 50, 75],
  requestsEnabled: true,
  decklistEnabled: true,
};

export function buylistWithDefaults(saved: unknown): BuylistSettingsData {
  const base = structuredClone(DEFAULT_BUYLIST_SETTINGS);
  if (!saved || typeof saved !== "object") return base;
  const s = saved as Partial<BuylistSettingsData>;
  return {
    ...base,
    ...s,
    paymentTypes: Array.isArray(s.paymentTypes) && s.paymentTypes.length ? s.paymentTypes : base.paymentTypes,
    dropOffOptions: Array.isArray(s.dropOffOptions) ? s.dropOffOptions : base.dropOffOptions,
    emails: { ...base.emails, ...(s.emails ?? {}) },
    splitOptions: Array.isArray(s.splitOptions) ? s.splitOptions.filter((x) => x > 0 && x < 100) : base.splitOptions,
  };
}

/** Fills {placeholders} in an email template. */
export function fillTemplate(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m));
}
