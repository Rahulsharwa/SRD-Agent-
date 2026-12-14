import { AppIcon } from "@/components/brand/Logo";
import { AuthShowcase } from "./AuthShowcase";

/**
 * The frame every auth page shares: the form centred on the left — app
 * icon, title, the page's fields, a footer line — and AuthShowcase on the
 * right from the lg breakpoint. Auth pages are always dark; they do not follow
 * the app theme, and carry the neutral identity, never an organization's.
 */
export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <div className="dark flex min-h-screen bg-bg-white-0 text-text-strong-950 scheme-dark">
      <main className="flex flex-1 items-center justify-center px-4 py-12 sm:px-6">
        <div className="w-full max-w-100">
          <div className="group mb-7 flex justify-center">
            <AppIcon neutral className="size-12" />
          </div>
          <h1 className="text-center text-[26px] font-semibold leading-tight tracking-[-0.02em] text-white">{title}</h1>
          {subtitle && <p className="mt-2 text-center text-paragraph-sm text-text-sub-600">{subtitle}</p>}
          <div className="mt-8">{children}</div>
          {footer && <div className="mt-8 text-center text-paragraph-sm text-text-sub-600">{footer}</div>}
        </div>
      </main>
      <aside className="hidden flex-1 p-3 lg:block">
        <AuthShowcase />
      </aside>
    </div>
  );
}
