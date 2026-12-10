import "server-only";

import { and, arrayContains } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { createKnowledgeDocument } from "./knowledge-service";
import { crmKnowledgeDocuments } from "./schema";
import { WRITING_PLAYBOOK, WRITING_PLAYBOOK_TAG, WRITING_PLAYBOOK_TITLE } from "./writingPlaybookContent";

const seeded = new Set<string>();

/**
 * Gives the organization its writing playbook as an always-included Knowledge
 * document the first time a draft is written. Once it exists the organization
 * owns it: edits, deactivation and deletion are respected and never undone.
 */
export async function ensureWritingPlaybook(organizationId: string) {
  if (seeded.has(organizationId)) return false;
  const [existing] = await db.select({ id: crmKnowledgeDocuments.id }).from(crmKnowledgeDocuments)
    .where(and(inOrg(crmKnowledgeDocuments), arrayContains(crmKnowledgeDocuments.tags, [WRITING_PLAYBOOK_TAG]))).limit(1);
  if (!existing) {
    await createKnowledgeDocument({ title: WRITING_PLAYBOOK_TITLE, kind: "custom", tags: [WRITING_PLAYBOOK_TAG], alwaysInclude: true, content: WRITING_PLAYBOOK });
  }
  seeded.add(organizationId);
  return !existing;
}

