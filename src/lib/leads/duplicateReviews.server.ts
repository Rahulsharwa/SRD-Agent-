import "server-only";

import { and, desc, eq, inArray } from "drizzle-orm";
import { recordAudit } from "@/lib/audit/events";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { leadDuplicateReviews, people, type DuplicateReviewStatus } from "./schema";

/**
 * Duplicate reviews (plan §5.1). The identity triggers open one when a person
 * shares a case-variant email or LinkedIn URL with another, or an older person
 * has the same name at the same company. Nothing is merged automatically: a
 * person marks the review "duplicate" or "not a duplicate", and it is audited.
 */

export class DuplicateReviewError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "DuplicateReviewError";
  }
}

type PersonSummary = { id: string; name: string | null; email: string | null; linkedinUrl: string | null };

export async function listDuplicateReviews(status: DuplicateReviewStatus = "open", limit = 50) {
  const reviews = await db.select().from(leadDuplicateReviews)
    .where(and(inOrg(leadDuplicateReviews), eq(leadDuplicateReviews.status, status)))
    .orderBy(desc(leadDuplicateReviews.createdAt)).limit(Math.min(Math.max(limit, 1), 200));
  const ids = [...new Set(reviews.flatMap((review) => [review.personId, ...review.matchedPersonIds]))];
  const rows = ids.length ? await db.select({ id: people.id, name: people.fullName, email: people.email, linkedinUrl: people.linkedinUrl })
    .from(people).where(and(inOrg(people), inArray(people.id, ids))) : [];
  const byId = new Map<string, PersonSummary>(rows.map((row) => [row.id, row]));
  return reviews.map((review) => ({
    id: review.id, reason: review.reason, status: review.status, createdAt: review.createdAt,
    resolvedBy: review.resolvedBy, resolvedAt: review.resolvedAt,
    person: byId.get(review.personId) ?? null,
    matches: review.matchedPersonIds.map((id) => byId.get(id)).filter((p): p is PersonSummary => Boolean(p)),
  }));
}

export async function resolveDuplicateReview(id: string, status: "duplicate" | "not_duplicate", actor: string) {
  return db.transaction(async (tx) => {
    const [review] = await tx.select().from(leadDuplicateReviews)
      .where(and(inOrg(leadDuplicateReviews), eq(leadDuplicateReviews.id, id))).for("update");
    if (!review) throw new DuplicateReviewError("Review not found.", 404);
    if (review.status !== "open") throw new DuplicateReviewError("This review is already resolved.", 409);
    const now = new Date();
    const [updated] = await tx.update(leadDuplicateReviews).set({ status, resolvedBy: actor, resolvedAt: now, updatedAt: now })
      .where(and(inOrg(leadDuplicateReviews), eq(leadDuplicateReviews.id, id))).returning();
    await recordAudit(tx, {
      actor, action: `duplicate_review.${status}`, targetType: "person", targetId: review.personId,
      details: { reviewId: id, reason: review.reason, matchedPersonIds: review.matchedPersonIds },
    });
    return updated;
  });
}
