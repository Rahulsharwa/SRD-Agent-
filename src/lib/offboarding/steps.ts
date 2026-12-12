/**
 * The steps of an organization's deletion, in the order of
 * docs/baserow-cloud/plan.md §3.9. Pure (no imports), so the order is one
 * list the runner, the status page and tests all read. A job stores the
 * index of its next step; never reorder or remove a step a running job may
 * be on — add new ones only where existing indexes stay valid.
 */
export const DELETION_STEPS = [
  { key: "disable_execution", label: "Stop campaigns, numbers, sync and automatic sends" },
  { key: "cancel_pending", label: "Cancel queued work" },
  { key: "fence_workers", label: "Fence claimed work and wait for it" },
  { key: "stop_sync", label: "Stop synchronization" },
  { key: "inventory", label: "List resources outside the database" },
  { key: "external", label: "Delete or disconnect outside resources" },
  { key: "verify_external", label: "Verify outside resources are gone" },
  { key: "revoke_credentials", label: "Revoke credentials" },
  { key: "delete_postgres", label: "Delete database rows" },
  { key: "remove_files_caches", label: "Remove files and caches" },
  { key: "record_evidence", label: "Record evidence" },
] as const;

export type DeletionStepKey = (typeof DELETION_STEPS)[number]["key"];

export function stepIndex(key: DeletionStepKey): number {
  return DELETION_STEPS.findIndex((s) => s.key === key);
}
