export const operatingModes = {
  independent: { outbound: "emailit", inbound: "emailit", conferencing: "zoom", crm: "baserow" },
  workspace: { outbound: "gmail", inbound: "gmail", conferencing: "meet", crm: "baserow" },
  hybrid: { outbound: "emailit", inbound: "gmail", conferencing: "zoom", crm: "internal" },
} as const;

export type SchedulingProvider = "calendly" | "google";

export function resolveProvider(calendlyConnected: boolean, googleAuthorized: boolean): SchedulingProvider | null {
  if (calendlyConnected) return "calendly";
  return googleAuthorized ? "google" : null;
}

export function canOfferBookingLink(provider: SchedulingProvider | null, pending: boolean) {
  return provider === "calendly" && !pending;
}

export function availableGoogleSlots(start: number, end: number, duration: number, busy: { start: string; end: string }[]) {
  const occupied = busy.map((item) => [Date.parse(item.start), Date.parse(item.end)]);
  if (occupied.some(([from, to]) => !Number.isFinite(from) || !Number.isFinite(to) || from >= to)) {
    throw new Error("Google returned an invalid availability window.");
  }
  const slots = [];
  for (let time = start; time + duration <= end && slots.length < 30; time += duration) {
    if (!occupied.some(([from, to]) => time < to && time + duration > from)) {
      slots.push({ start: new Date(time).toISOString(), end: new Date(time + duration).toISOString() });
    }
  }
  return slots;
}


export type CampaignScheduling = {
  bookingMode?: "manual" | "automatic" | "link";
  conferencing?: "provider" | "zoom" | "meet" | "teams";
  calendly?: { uri: string; name: string; duration: number; bookingUrl: string };
};
