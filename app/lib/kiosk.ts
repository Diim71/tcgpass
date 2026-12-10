// Kiosk settings (client-safe: used by the settings page too).

export interface KioskSettingsData {
  enabled: boolean;
  /** Secret part of the kiosk link. Changing it locks out tablets using the old link. */
  key: string;
  title: string;
  welcome: string;
  /** Only show cards with stock. */
  inStockOnly: boolean;
  /** Only show active (published) products. */
  activeOnly: boolean;
  games: string[];
  /** Pickup locations customers can choose. Empty = every active location. */
  locationIds: string[];
  /** Product tags shown as badges, e.g. "New", "Staff pick". */
  badgeTags: string[];
  /** Shown once an order is sent to the counter. */
  postPurchaseMessage: string;
  /** "Sell us your cards" button to the buylist. */
  buylistButton: boolean;
  /** Back to the start (and empty cart) after this many idle minutes. */
  idleMinutes: number;
}

export const DEFAULT_KIOSK: KioskSettingsData = {
  enabled: false,
  key: "",
  title: "Browse our singles",
  welcome: "Find a card, add it to your cart and pick it up and pay at the counter.",
  inStockOnly: true,
  activeOnly: true,
  games: ["POKEMON", "ONE_PIECE"],
  locationIds: [],
  badgeTags: [],
  postPurchaseMessage: "Thanks! Your order {{order}} was sent to the counter. Please go to the cashier to pay and pick up your cards.",
  buylistButton: true,
  idleMinutes: 3,
};

export function kioskWithDefaults(saved: unknown): KioskSettingsData {
  const s = { ...DEFAULT_KIOSK, ...((saved as Partial<KioskSettingsData>) ?? {}) };
  return {
    ...s,
    games: Array.isArray(s.games) ? s.games : DEFAULT_KIOSK.games,
    locationIds: Array.isArray(s.locationIds) ? s.locationIds : [],
    badgeTags: Array.isArray(s.badgeTags) ? s.badgeTags : [],
    idleMinutes: Math.min(60, Math.max(1, Math.round(Number(s.idleMinutes) || DEFAULT_KIOSK.idleMinutes))),
  };
}
