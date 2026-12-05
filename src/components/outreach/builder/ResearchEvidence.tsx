"use client";

import Link from "next/link";
import { useState } from "react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { useResource } from "@/components/system/useResource";
import type { CampaignResearchView } from "@/lib/research/campaign";
import { api, ApiError } from "./api";

function safeLink(value?: string) {
  try {
    const url = new URL(value ?? "");
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function ResearchEvidence({ campaignId, leadId, importedRowId, canEdit, onChanged }: {
  campaignId: string; leadId: string; importedRowId?: number; canEdit: boolean; onChanged: () => void;
}) {
  const endpoint = `/api/outreach/campaigns/${campaignId}/leads/${leadId}/research`;
  const { data, loading, error, reload } = useResource<CampaignResearchView>(endpoint);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [reason, setReason] = useState("");
  const research = data?.research;

  async function mutate(action: "run" | "approve" | "reject") {
    setBusy(true);
    setFailure("");
    try {
      await api(endpoint, { body: { action, ...(action !== "run" && { digest: research?.digest }),
        ...(action === "reject" && { reason: reason.trim() }) } });
      setReason("");
      reload();
      onChanged();
    } catch (cause) {
      setFailure(cause instanceof ApiError ? cause.message : "Research could not be updated.");
      reload();
    } finally { setBusy(false); }
  }

  return <div className="mt-3 space-y-2 border-t border-stroke-soft-200 pt-3 text-paragraph-xs">
    {loading && !data && <p role="status">Loading research sources…</p>}
    {research && <>
      <p>Research {research.verification.replaceAll("_", " ")} · {research.freshness}
        {research.confidence ? ` · ${research.confidence} confidence` : ""} · Email {research.emailStatus ?? "unchecked"}</p>
      {research.summary && <p className="whitespace-pre-wrap">{research.summary}</p>}
      {research.notes.length > 0 && <ul className="list-disc space-y-1 pl-4">{research.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
      {research.sources.length > 0 && <details>
        <summary className="cursor-pointer">Sources ({research.sources.length})</summary>
        <ul className="mt-2 space-y-1">{research.sources.map((source) => {
          const url = safeLink(source.url);
          return <li key={source.id}>{url ? <a className="underline" href={url} target="_blank" rel="noreferrer">{source.label}</a> : source.label}</li>;
        })}</ul>
      </details>}
    </>}
    {!loading && !error && !research && <p>No saved source report for this lead.</p>}
    {data && <div className="flex flex-wrap items-center gap-2">
      {canEdit && <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={busy} onClick={() => void mutate("run")}>
        {busy ? "Working…" : research ? "Refresh research" : "Research lead"}
      </Button.Root>}
      {importedRowId && <Link className="underline" href={`/imported-leads/${importedRowId}#lead-research`}>Review in Imported Leads</Link>}
      {canEdit && !data.imported && research && research.status !== "failed" && research.freshness !== "expired" && research.verification === "needs_review"
        && <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={busy} onClick={() => void mutate("approve")}>Approve research</Button.Root>}
    </div>}
    {canEdit && data && !data.imported && research && research.status !== "failed" && research.verification !== "rejected" && <details>
      <summary className="cursor-pointer">Reject research</summary>
      <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void mutate("reject"); }}>
        <label className="flex flex-col gap-1">Rejection reason
          <Input.Root size="small" className="w-64">
            <Input.Wrapper><Input.Input value={reason} maxLength={300}
              onChange={(event) => setReason(event.target.value)} required disabled={busy} /></Input.Wrapper>
          </Input.Root>
        </label>
        <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={busy || !reason.trim()} type="submit">Reject research</Button.Root>
      </form>
    </details>}
    {(failure || error) && <p role="alert" className="text-error-base">{failure || error}</p>}
  </div>;
}
