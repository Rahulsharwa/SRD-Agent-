"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useDialogs } from "@/components/DialogProvider";

export default function DeleteCampaignButton({ campaignId }: { campaignId: string }) {
  const dialogs = useDialogs();
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);

  async function handleDelete() {
    if (deleting) return;
    const confirmed = await dialogs.confirm({
      title: "Delete campaign?",
      description:
        "All targeted domains, including linked parent domains, will be deleted with it. This cannot be undone.",
      confirmLabel: "Delete campaign",
      variant: "error",
    });
    if (!confirmed) return;

    setDeleting(true);
    const res = await fetch(`/api/campaigns/${campaignId}`, { method: "DELETE" });
    if (!res.ok) {
      setDeleting(false);
      await dialogs.alert({
        title: "Could not delete campaign",
        description: "Something went wrong. Please try again.",
        variant: "error",
      });
      return;
    }
    router.refresh();
  }

  return (
    <button
      type="button"
      onClick={handleDelete}
      disabled={deleting}
      className="h-8 px-3 text-xs font-semibold text-error-dark border border-error-light bg-error-lighter rounded-lg hover:bg-error-lighter disabled:opacity-60"
    >
      {deleting ? "Deleting..." : "Delete"}
    </button>
  );
}
