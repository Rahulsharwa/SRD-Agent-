import Link from "next/link";
import { RiCompass3Line } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer } from "@/components/page/PageHeader";

export const metadata = { title: "Page not found" };

/**
 * A URL with no page, or a record that isn't in this organization (fetching
 * another organization's row by id is a 404 by design). Points to the places
 * people usually meant.
 */
export default function NotFound() {
  return (
    <PageContainer>
      <Frame>
        <FramePanel>
          <EmptyState
            icon={RiCompass3Line}
            title="There's no page here"
            description="The link may be old, or the record belongs to another organization or was deleted. Check the address, or start from one of these."
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button.Root asChild variant="primary" mode="filled" size="small">
                  <Link href="/analytics">Go to Analytics</Link>
                </Button.Root>
                <Button.Root asChild variant="neutral" mode="stroke" size="small">
                  <Link href="/crm/actions">Action required</Link>
                </Button.Root>
                <Button.Root asChild variant="neutral" mode="stroke" size="small">
                  <Link href="/leads">Leads</Link>
                </Button.Root>
              </div>
            }
          />
        </FramePanel>
      </Frame>
    </PageContainer>
  );
}
