import Link from "next/link";
import { cn } from "@/utils/cn";

const TABS = [
  { href: "/social/posts", label: "Posts" },
  { href: "/social/schedule", label: "Schedule & Auto Post" },
  { href: "/analytics/social", label: "Analytics" },
  { href: "/settings/social-media", label: "Settings" },
];

/** Title row and the section's tabs, shared by the Social Media pages. */
export function SocialHeader({ title, description, active }: { title: string; description: string; active: string }) {
  return (
    <header className="mb-5 flex flex-col gap-3">
      <div>
        <h1 className="text-title-h5 text-text-strong-950">{title}</h1>
        <p className="mt-1 max-w-2xl text-paragraph-sm text-text-sub-600">{description}</p>
      </div>
      <nav aria-label="Social Media" className="flex flex-wrap gap-1 border-b border-stroke-soft-200">
        {TABS.map((tab) => (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={tab.href === active ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-label-sm",
              tab.href === active ? "border-primary-base text-text-strong-950" : "border-transparent text-text-sub-600 hover:text-text-strong-950",
            )}
          >
            {tab.label}
          </Link>
        ))}
      </nav>
    </header>
  );
}
