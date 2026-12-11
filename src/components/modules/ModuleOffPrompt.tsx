import Link from "next/link";
import { RiApps2Line } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { MODULES, type ModuleKey } from "@/lib/modules/modules";

/** Shown in place of a page whose module the organization has turned off. No database access. */
export function ModuleOffPrompt({ module }: { module: ModuleKey }) {
  const { label, description } = MODULES[module];
  return (
    <Frame className="mx-auto max-w-2xl">
      <FramePanel>
        <EmptyState
          icon={RiApps2Line}
          title={`${label} is turned off`}
          description={`${description} An owner or admin can turn it on in Settings → Modules; nothing was deleted.`}
          action={
            <Button.Root asChild variant="primary" mode="filled" size="small">
              <Link href="/settings/modules">Open Modules</Link>
            </Button.Root>
          }
        />
      </FramePanel>
    </Frame>
  );
}
