import "server-only";

import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isPersonDoNotContact } from "@/lib/crm/policies";
import { crmConversations, crmIdentityExceptions, crmRecords } from "@/lib/crm/schema";
import { inboxContacts } from "@/lib/inbox/schema";
import { inferCompanyDomainFromEmail, linkedinLookupIdentifier, normalizeEmail, publicSlugFromSourceIdentifier } from "@/lib/leads/identity";
import { assertCompatiblePersonIdentities, findPeopleByIdentity, type LeadTransaction } from "@/lib/leads/records";
import { people } from "@/lib/leads/schema";
import { suppressionList } from "@/lib/outreach/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { profileIdentity } from "../config";
import type { Candidate } from "./provider";

type Identity = { id: string; person_id: string | null; legacy_crm_id: string | null; enrichment_job_id: string | null };
export type Disposition = "eligible" | "existing" | "duplicate" | "ambiguous" | "suppressed" | "deleted" | "insufficient";
type Reservation = { disposition: Disposition; identityId: string | null };

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const values = (list: readonly string[]) => sql.join(list.map((key) => sql`${key}`), sql`, `);
const unique = (items: (string | null | undefined)[]) => [...new Set(items.filter((item): item is string => Boolean(item)))];

function candidateEvidence(candidate: Candidate) {
  const profileIdentifier = candidate.profileUrl && profileIdentity(candidate.profileUrl)
    ? linkedinLookupIdentifier(candidate.profileUrl) : null;
  const memberId = (input: string | null | undefined) =>
    /^(?:urn:li:(?:member|fsd_profile):)?(AC[A-Za-z0-9_-]{20,})$/.exec(input?.trim() ?? "")?.[1] ??
    /^urn:li:member:(\d+)$/.exec(input?.trim() ?? "")?.[1] ?? null;
  const profileMember = memberId(profileIdentifier);
  const canonicalMember = memberId(candidate.professionalId);
  const profile = profileMember ? null : publicSlugFromSourceIdentifier(profileIdentifier);
  const canonical = !canonicalMember && /^[\p{L}\p{N}._-]+$/u.test(candidate.professionalId?.trim() ?? "")
    ? publicSlugFromSourceIdentifier(candidate.professionalId) : null;
  const address = normalizeEmail(candidate.businessEmail?.address);
  const email = candidate.businessEmail?.authorized && inferCompanyDomainFromEmail(address) ? address : null;
  const provider = candidate.providerId?.id.trim() ? candidate.providerId : null;
  const keys = unique([
    profile ? `linkedin:${profile}` : null,
    canonical ? `linkedin:${canonical}` : null,
    profileMember ? `linkedin-member:${profileMember}` : null,
    canonicalMember ? `linkedin-member:${canonicalMember}` : null,
    email ? `email:${email}` : null,
    provider ? `provider:${JSON.stringify([provider.namespace, provider.accountRef ?? null, provider.id.trim()])}` : null,
  ]).map(hash);
  return { profile, canonical, profileMember, canonicalMember, address, email, provider, keys };
}

/** One short transaction per workspace prevents alias races across all discovery methods. */
export async function reserveIdentity(tx: LeadTransaction, candidate: Candidate, batchId: string): Promise<Reservation> {
  const org = currentOrganizationId();
  const { profile, canonical, profileMember, canonicalMember, address, email, provider, keys } = candidateEvidence(candidate);
  if ((profile && canonical && profile !== canonical) || (profileMember && canonicalMember && profileMember !== canonicalMember)) return { disposition: "ambiguous", identityId: null };
  if (!keys.length) return { disposition: "insufficient", identityId: null };
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('discovery-identity:' || ${org}::text, 0))`);

  const aliases = await tx.execute<{ deleted: boolean; identity_id: string | null }>(sql`
    SELECT deleted, identity_id FROM discovery_identity_keys
    WHERE organization_id = ${org} AND key_hash IN (${values(keys)})`);
  if (aliases.some((alias) => alias.deleted)) return { disposition: "deleted", identityId: null };

  const slug = profile ?? canonical;
  const matches = await findPeopleByIdentity(tx, { email, linkedinUrl: slug });
  const crmMatches = provider?.namespace === "crm-linkedin" && provider.accountRef
    ? await tx.select({ personId: crmConversations.personId }).from(crmConversations)
      .innerJoin(crmRecords, and(inOrg(crmRecords), eq(crmRecords.id, crmConversations.crmRecordId)))
      .where(and(inOrg(crmConversations), eq(crmConversations.channel, "linkedin"),
        eq(crmConversations.accountRef, provider.accountRef), eq(crmConversations.providerContactId, provider.id.trim())))
    : [];
  const legacyMatches = email ? await tx.select({ id: inboxContacts.id }).from(inboxContacts)
    .where(and(inOrg(inboxContacts), sql`lower(${inboxContacts.email}) = ${email}`)) : [];
  const evidenceValues = unique([email, slug, provider?.id]);
  const exceptions = evidenceValues.length ? await tx.select({ id: crmIdentityExceptions.id }).from(crmIdentityExceptions)
    .where(and(inOrg(crmIdentityExceptions), eq(crmIdentityExceptions.status, "open"),
      inArray(crmIdentityExceptions.identityValue, evidenceValues))).limit(1) : [];
  const personIds = unique([...matches.map(({ id }) => id), ...crmMatches.map(({ personId }) => personId)]);
  const aliasIds = unique(aliases.map(({ identity_id }) => identity_id));
  const legacyId = legacyMatches[0]?.id ?? null;
  const existing = await tx.execute<Identity>(sql`
    SELECT id, person_id, legacy_crm_id, enrichment_job_id FROM discovery_identities WHERE organization_id = ${org} AND (
      ${aliasIds.length ? sql`id IN (${values(aliasIds)})` : sql`false`} OR
      ${personIds.length ? sql`person_id IN (${values(personIds)})` : sql`false`} OR legacy_crm_id = ${legacyId})`);
  const linkedPeople = unique([...personIds, ...existing.map((row) => row.person_id)]);
  const linkedLegacy = unique([...legacyMatches.map(({ id }) => id), ...existing.map((row) => row.legacy_crm_id)]);
  if (existing.length > 1 || linkedPeople.length > 1 || linkedLegacy.length > 1 || exceptions.length) {
    return { disposition: "ambiguous", identityId: null };
  }

  const personId = linkedPeople[0] ?? null;
  const [person] = personId ? await tx.select({ email: people.email, linkedinUrl: people.linkedinUrl }).from(people)
    .where(and(inOrg(people), eq(people.id, personId))) : [];
  const legacyCrmId = linkedLegacy[0] ?? null;
  const [legacy] = legacyCrmId ? await tx.select({ id: inboxContacts.id }).from(inboxContacts)
    .where(and(inOrg(inboxContacts), eq(inboxContacts.id, legacyCrmId))) : [];
  if ((personId && !person) || (legacyCrmId && !legacy)) return { disposition: "deleted", identityId: existing[0]?.id ?? null };
  if (person) {
    try {
      assertCompatiblePersonIdentities(person, { email, linkedinUrl: slug });
    } catch {
      return { disposition: "ambiguous", identityId: existing[0]?.id ?? null };
    }
  }

  const emails = unique([address, normalizeEmail(person?.email)]);
  const suppressed = emails.length ? await tx.select({ email: suppressionList.email }).from(suppressionList)
    .where(and(inOrg(suppressionList), inArray(suppressionList.email, emails))).limit(1) : [];
  const blocked = suppressed.length > 0 || (personId && await isPersonDoNotContact(tx, personId));
  const [identity] = existing;
  let identityId = identity?.id;
  if (identity) {
    await tx.execute(sql`UPDATE discovery_identities SET person_id = ${personId}, legacy_crm_id = ${legacyCrmId}
      WHERE organization_id = ${org} AND id = ${identityId}`);
  } else {
    const [created] = await tx.execute<{ id: string }>(sql`INSERT INTO discovery_identities (organization_id, person_id, legacy_crm_id)
      VALUES (${org}, ${personId}, ${legacyCrmId}) RETURNING id`);
    identityId = created.id;
  }
  await tx.execute(sql`INSERT INTO discovery_identity_keys (organization_id, key_hash, identity_id)
    VALUES ${sql.join(keys.map((key) => sql`(${org}, ${key}, ${identityId})`), sql`, `)}
    ON CONFLICT (organization_id, key_hash) DO NOTHING`);

  const disposition = blocked ? "suppressed" : personId || legacyCrmId ? "existing"
    : identity?.enrichment_job_id && identity.enrichment_job_id !== batchId ? "duplicate" : "eligible";
  return { disposition, identityId };
}
