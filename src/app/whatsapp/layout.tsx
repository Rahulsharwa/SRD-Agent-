import type { Metadata } from "next";
import { sectionTitle } from "@/lib/branding/active.server";
import { RequiresModule } from "@/components/modules/RequiresModule";
import { RequiresPlatform } from "@/components/settings/RequiresPlatform";
import { docsPageUrl } from "@/lib/support";

/** WhatsApp message campaigns share the padded, scrolling surface of the calling pages. */
export async function generateMetadata(): Promise<Metadata> {
  return { title: await sectionTitle("WhatsApp"), description: "Message leads over WhatsApp and follow up" };
}

// Reads the database (is Unipile connected?), so the segment renders per request.
export const dynamic = "force-dynamic";

export default function WhatsappLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative h-full overflow-auto bg-bg-white-0 px-4 py-5 text-text-strong-950 sm:px-6 sm:py-6 lg:px-8">
      <RequiresModule module="whatsapp">
        <RequiresPlatform platform="unipile" settingsHref="/settings/whatsapp-connection" guideHref={docsPageUrl("whatsapp/accounts")}>
          {children}
        </RequiresPlatform>
      </RequiresModule>
    </main>
  );
}
