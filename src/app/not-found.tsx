import Link from "next/link";
import { headers } from "next/headers";
import { RiCompass3Line } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer } from "@/components/page/PageHeader";
import { auth } from "@/lib/auth/server";

export const metadata = { title: "Page not found" };

/**
 * A URL with no page, or a record that isn't in this organization (fetching
 * another organization's row by id is a 404 by design). Points to the places
 * people usually meant.
 */
export default async function NotFound() {
  // Public paths (invitation, unsubscribe and reset links) can 404 for
  // someone who isn't signed in: the app's own pages would only bounce them.
  const session = await auth.api.getSession({ headers: await headers() }).catch(() => null);
  if (!session) {
    return (
      <PageContainer>
        <Frame>
          <FramePanel>
            <EmptyState
              icon={RiCompass3Line}
              title="There's no page here"
              description="The link may be incomplete or out of date. Check the address, or ask whoever sent it for a new one."
              action={
                <Button.Root asChild variant="primary" mode="filled" size="small">
                  <Link href="/sign-in">Sign in</Link>
                </Button.Root>
              }
            />
          </FramePanel>
        </Frame>
      </PageContainer>
    );
  }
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
