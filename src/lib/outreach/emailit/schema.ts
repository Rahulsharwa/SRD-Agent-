import { boolean, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { mailboxes } from "../schema";

export const emailitConnections = pgTable("outreach_emailit_connections", {
  mailboxId: uuid("mailbox_id").primaryKey().references(() => mailboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  workspaceId: text("workspace_id"),
  inboundDomain: text("inbound_domain").notNull(),
  replyTo: text("reply_to"),
  encryptedCredentials: text("encrypted_credentials").notNull(),
  webhookId: text("webhook_id"),
  apiVerified: boolean("api_verified").notNull().default(false),
  sendingVerified: boolean("sending_verified").notNull().default(false),
  dnsVerified: boolean("dns_verified").notNull().default(false),
  receivedAt: timestamp("received_at", { withTimezone: true }),
  webhookAt: timestamp("webhook_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
});
