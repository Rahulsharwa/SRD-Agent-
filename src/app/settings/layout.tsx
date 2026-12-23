import type { Metadata } from "next";
import { sectionTitle } from "@/lib/branding/active.server";
import { SettingsShell } from "@/components/settings/SettingsShell";

export async function generateMetadata(): Promise<Metadata> {
  return { title: await sectionTitle("Settings") };
}

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <SettingsShell>{children}</SettingsShell>;
}
