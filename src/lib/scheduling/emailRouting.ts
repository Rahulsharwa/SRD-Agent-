import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { mailboxes } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { schedulingSettings } from "./settings";
import { SchedulingError } from "./adapters";

export async function gmailInboundAddress(address: string) {
  const [mailbox] = await db.select({ email: mailboxes.emailAddress }).from(mailboxes).where(and(
    inOrg(mailboxes), eq(mailboxes.emailAddress, address.toLowerCase()), eq(mailboxes.provider, "gmail"), eq(mailboxes.status, "connected"),
  ));
  if (!mailbox) throw new SchedulingError("Choose a connected Gmail mailbox for inbound replies.");
  return mailbox.email;
}

export async function emailitReplyAddress(defaultAddress: string) {
  const { config } = await schedulingSettings();
  return config.inbound === "gmail" && config.gmailInbound ? gmailInboundAddress(config.gmailInbound) : defaultAddress;
}
