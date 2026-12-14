import type { Metadata } from "next";
import { sectionTitle } from "@/lib/branding/active.server";

/** Social Media pages: the padded, scrolling content surface; the app shell supplies the sidebar. */
export async function generateMetadata(): Promise<Metadata> {
  return { title: await sectionTitle("Social Media"), description: "Approve, schedule and publish social content" };
}

export default function SocialLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative h-full overflow-auto bg-bg-white-0 px-4 py-5 text-text-strong-950 sm:px-6 sm:py-6 lg:px-8">
      <div className="mx-auto w-full max-w-[1200px]">{children}</div>
    </main>
  );
}
