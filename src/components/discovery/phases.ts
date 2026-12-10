// Client-safe wording for the five phases of a keyword discovery campaign.
import { STOP_REASON_LABEL, type PipelineLead, type PipelinePhase, type PipelineView } from "@/lib/discovery/pipeline/types";

export type PhaseKey = "discover" | PipelinePhase;
export type Tone = "gray" | "blue" | "orange" | "red" | "green";

export const PHASES: { key: PhaseKey; label: string; short: string; description: string }[] = [
  { key: "discover", label: "Find profiles", short: "Find", description: "Google search for LinkedIn profiles that match each keyword." },
  { key: "enrich", label: "Enrich", short: "Enrich", description: "Each LinkedIn profile goes to SignalHire, one at a time, for the current role, emails and phone numbers. About one credit per profile found." },
  { key: "verify", label: "Verify email", short: "Verify", description: "EmailVerify checks the first email, and the second only if the first is not valid. Valid or role-based addresses pass; a lead with no valid address stops here." },
  { key: "research", label: "Research", short: "Research", description: "The research agent studies each verified lead and their company, using the SignalHire profile it already has." },
  { key: "sync", label: "CRM & Baserow", short: "Sync", description: "Each lead is added to the CRM pipeline and written to the Baserow CRM table, with the verified email and the research." },
];

/** The headline number of a phase in the stepper. */
export function phaseCount(key: PhaseKey, view: PipelineView | null, found: number) {
  if (key === "discover") return { value: found, label: "found" };
  if (!view) return { value: 0, label: "" };
  const p = view.phases;
  switch (key) {
    case "enrich": return { value: p.enrich.done, label: "enriched" };
    case "verify": return { value: p.verify.valid, label: "valid" };
    case "research": return { value: p.research.done, label: "researched" };
    case "sync": return { value: p.sync.done, label: "synced" };
  }
}

export function phaseWaiting(key: PhaseKey, view: PipelineView | null) {
  return key === "discover" || !view ? 0 : view.phases[key].waiting;
}

/** How one lead stands in one phase. */
export function leadStatus(lead: PipelineLead, phase: PipelinePhase): { label: string; tone: Tone; moving?: boolean } {
  const stoppedHere = lead.stage === "stopped" && lead.stopReason && phaseOfStop[lead.stopReason] === phase;
  if (stoppedHere) return { label: STOP_REASON_LABEL[lead.stopReason!], tone: lead.stopReason === "no_match" || lead.stopReason === "no_email" ? "gray" : "red" };
  const status = { enrich: lead.enrichStatus, verify: lead.verifyStatus, research: lead.researchStatus, sync: lead.syncStatus }[phase];
  if (status === "running") return { label: runningLabel[phase], tone: "blue", moving: true };
  if (status === "done") return { label: doneLabel[phase], tone: "green" };
  if (status === "invalid") return { label: "Invalid", tone: "red" };
  if (status === "failed") return phase === "research"
    ? { label: "Research failed", tone: "orange" }
    : { label: lead.stage === phase ? "Retrying" : "Failed", tone: lead.stage === phase ? "orange" : "red" };
  if (status === "skipped") return { label: "Skipped", tone: "gray" };
  return { label: lead.stage === phase ? "Waiting" : "Not reached", tone: "gray" };
}

const phaseOfStop: Record<NonNullable<PipelineLead["stopReason"]>, PipelinePhase> = {
  no_match: "enrich", no_email: "enrich", enrich_failed: "enrich", invalid_email: "verify", verify_failed: "verify", sync_failed: "sync", removed: "enrich",
};
const runningLabel: Record<PipelinePhase, string> = { enrich: "Enriching", verify: "Checking", research: "Researching", sync: "Syncing" };
const doneLabel: Record<PipelinePhase, string> = { enrich: "Enriched", verify: "Valid", research: "Researched", sync: "Synced" };

/** "2 emails · 1 phone" */
export function contactsLabel(lead: PipelineLead) {
  const parts = [lead.totalEmails && `${lead.totalEmails} ${lead.totalEmails === 1 ? "email" : "emails"}`,
    lead.totalMobiles && `${lead.totalMobiles} ${lead.totalMobiles === 1 ? "phone" : "phones"}`].filter(Boolean);
  return parts.join(" · ") || "No contacts";
}

export const verdictTone = (status: string): Tone => status === "valid" ? "green" : status === "role_based" ? "blue" : status === "invalid" ? "red" : "orange";
export const verdictLabel = (status: string) => status === "role_based" ? "role-based" : status.replace(/_/g, " ");
