import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { apiUsageEvents } from "@/lib/api-usage/schema";
import { addDiscoveryProspectToCrm } from "@/lib/crm/records";
import { upsertPerson, type LeadTransaction } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { reserveIdentity } from "./identity";
import { keywordTarget, searchPageCeiling, targetReason } from "./keyword-target";
import type { KeywordPage } from "./keyword-provider";
import type { SerpProfile } from "../serp";
import { checkpoint } from "./store";
import type { Batch, Execution } from "./types";

type PageStatus = "queued" | "completed" | "failed" | "cancelled";

/**
 * A live run keeps what Google showed about each new profile: the Person is
 * created (name, job title, company, headline, location in raw) and queued
 * for the lead pipeline (enrich → verify → research → CRM + Baserow); a
 * fixture run puts it on the default CRM pipeline directly. In a savepoint, so one conflicting identity costs
 * only that profile. Returns the person id, or null when it could not be saved.
 */
async function savePerson(tx: LeadTransaction, run: Execution, batch: Batch, profile: SerpProfile, page: number) {
  try {
    return await tx.transaction(async (sp) => {
      const keyword = batch.candidate.keyword!.spec;
      const person = await upsertPerson(sp, {
        source: "lead_discovery", linkedinUrl: profile.profileUrl, fullName: profile.name, title: profile.jobTitle,
        company: profile.company ? { name: profile.company } : null,
        raw: {
          headline: profile.headline, location: profile.location, discoveryCampaignId: run.campaign_id, discoveryExecutionId: run.id,
          discoveryKeyword: [keyword.industry, keyword.position, keyword.countryCode].join(" | "), discoveryPage: page,
        },
      });
      if (run.mode === "live") {
        // Phases 2-5 take it from here (src/lib/discovery/pipeline/); the CRM record is phase 5's.
        await sp.execute(sql`INSERT INTO discovery_leads (organization_id, campaign_id, execution_id, person_id, linkedin_url)
          VALUES (${currentOrganizationId()}, ${run.campaign_id}, ${run.id}, ${person.id}, ${profile.profileUrl})
          ON CONFLICT (organization_id, campaign_id, person_id) DO NOTHING`);
      } else {
        await addDiscoveryProspectToCrm(sp, { personId: person.id, campaignId: run.campaign_id, executionId: run.id });
      }
      return person.id;
    });
  } catch {
    return null;
  }
}

export async function saveKeywordPage(tx: LeadTransaction, run: Execution, batch: Batch, page: KeywordPage | undefined,
  status: Exclude<PageStatus, "queued">, actual: number, providerRef: string | null) {
  const org = currentOrganizationId();
  const live = run.mode === "live";
  const work = batch.candidate.keyword!;
  const profileCap = work.maxProfilesPerKeyword ?? work.maxProfiles;
  // N pages = N × 10 NEW people; repeats make the run search further pages (keyword-target.ts).
  const cap = keywordTarget(work.maxPages, profileCap);
  const ceiling = searchPageCeiling(work.maxPages);
  const prefix = batch.source_ref + ":";
  let next: number | null = null;
  let reason: string = status === "cancelled" ? "cancelled" : "provider_failed";
  let saved = 0;
  let duplicates = 0;
  if (status === "completed" && page?.state === "covered") {
    const [repeated] = page.returned > 0 ? await tx.execute(sql`SELECT 1 FROM discovery_checkpoints
      WHERE organization_id = ${org} AND execution_id = ${run.id} AND batch_id = ${batch.id}
        AND event = 'keyword_page_saved' AND details->>'signature' = ${page.signature} LIMIT 1`) : [];
    if (repeated) {
      status = "failed";
      reason = "repeated_page";
    } else {
      const [count] = await tx.execute<{ total: number }>(sql`SELECT count(*)::int AS total FROM discovery_attributions
        WHERE organization_id = ${org} AND execution_id = ${run.id} AND starts_with(source_ref, ${prefix}) AND disposition = 'profile_saved'`);
      const uniqueProfiles = [...new Set(page.profiles)];
      duplicates = page.profiles.length - uniqueProfiles.length;
      const chunkSize = work.resultsPerPage;
      for (let offset = 0; offset < uniqueProfiles.length; offset += chunkSize) {
        for (const profileUrl of uniqueProfiles.slice(offset, offset + chunkSize)) {
          if (count.total + saved >= cap) break;

          const reservation = await reserveIdentity(tx, { profileUrl }, batch.id);
          let disposition: string = reservation.disposition;
          if (disposition === "eligible") {
            const [previous] = await tx.execute(sql`SELECT 1 FROM discovery_attributions
              WHERE organization_id = ${org} AND identity_id = ${reservation.identityId} AND disposition = 'profile_saved' LIMIT 1`);
            disposition = previous ? "duplicate" : "profile_saved";
          }
          if (disposition === "profile_saved" && live) {
            const details = page.people?.find((person) => person.profileUrl === profileUrl) ?? { profileUrl, name: null, headline: null, jobTitle: null, company: null, location: null };
            const personId = await savePerson(tx, run, batch, details, work.page);
            if (personId) {
              await tx.execute(sql`UPDATE discovery_identities SET person_id = ${personId}
                WHERE organization_id = ${org} AND id = ${reservation.identityId}`);
            } else disposition = "ambiguous";
          }
          if (disposition === "duplicate" || disposition === "existing") duplicates++;
          const profileKey = createHash("sha256").update(profileUrl).digest("hex");
          const reference = disposition === "deleted" || disposition === "suppressed" ? null : profileUrl;
          const [inserted] = await tx.execute(sql`INSERT INTO discovery_attributions
            (organization_id, execution_id, source_ref, reference, identity_id, disposition)
            VALUES (${org}, ${run.id}, ${batch.source_ref + ":" + work.page + ":" + profileKey}, ${reference},
              ${reservation.identityId}, ${disposition}) ON CONFLICT (organization_id, execution_id, source_ref) DO NOTHING RETURNING 1`);
          if (inserted && disposition === "profile_saved") saved++;
        }
      }
      if (count.total + saved >= cap) {
        reason = targetReason(work.maxPages, profileCap);
      } else if (live && page.returned === 0 && page.next === null && !work.emptyRetried) {
        // Google now and then answers a page with nothing at all (the same search gave results
        // minutes earlier). Search it once more before taking it as the end of this keyword.
        next = work.page;
        reason = "empty_page_retry";
      } else if (!live && page.next === null && work.page < ceiling && saved === 0 && duplicates > 0) {
        // A duplicate-only fixture response is insufficient evidence of a terminal page. Live, the actor
        // itself says there is no next page, and failing here would halt every keyword after this one.
        status = "failed";
        reason = "exhaustion_unconfirmed";
      } else if (work.page >= ceiling) reason = "page_limit";
      else if (page.next === null) reason = "actor_exhausted";
      else { next = page.next; reason = "next_page"; }
      if (status === "completed") {
        await checkpoint(tx, run.id, "keyword_page_saved", { batchId: batch.id,
          details: { page: work.page, providerRef, signature: page.signature, returned: page.returned, saved, duplicates, invalid: page.invalid, sponsored: page.sponsored, reason, next, simulated: !live } });
      }
    }
  } else if (status === "completed") {
    status = "failed";
    reason = page?.state === "hold" ? page.reason : "missing_results";
  }

  const finalStatus: PageStatus = next === null ? status : "queued";
  const candidate = next === null ? batch.candidate
    : { keyword: { ...work, page: next, emptyRetried: next === work.page ? true : undefined } };
  await tx.execute(sql`UPDATE discovery_batches SET status = ${finalStatus}, disposition = ${reason},
    provider_ref = ${next === null ? providerRef : null}, candidate = ${JSON.stringify(candidate)}::jsonb,
    operation_version = operation_version + ${next === null ? 0 : 1}, attempt = ${next === null ? batch.attempt : 0},
    normalized_result = ${JSON.stringify({ page: work.page, saved, duplicates, reason })}::jsonb,
    held_micros = 0, settled_micros = coalesce(settled_micros, 0) + ${actual},
    released_micros = released_micros + ${Number(batch.held_micros) - actual}, lease_token = NULL, lease_until = NULL
    WHERE organization_id = ${org} AND id = ${batch.id}`);
  await tx.insert(apiUsageEvents).values({
    organizationId: org, provider: "apify", action: "discovery_keyword_page", executionId: run.id,
    campaignId: run.campaign_id, requestId: `${batch.id}:${batch.operation_version}`,
    status: live ? status : `fixture_${status}`, latencyMs: 0, retryCount: Math.max(0, batch.attempt - 1),
    // Live pages carry the real Apify charge; fixture costs stay out of the billable columns.
    ...(live ? { actualCost: String(actual / 1_000_000), estimatedCost: String(Number(batch.estimate_micros) / 1_000_000) } : {}),
    pricingSnapshot: { simulated: !live, actualUsdMicros: actual, estimatedUsdMicros: Number(batch.estimate_micros) },
  });
  await checkpoint(tx, run.id, "budget_settled", { batchId: batch.id, details: { status, reason, page: work.page, actualMicros: actual } });
  return finalStatus;
}
