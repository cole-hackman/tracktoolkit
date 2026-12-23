import Link from "next/link";
import { cn } from "@/lib/utils";
import { connectHref } from "@/lib/tool-pages";

/**
 * "Connect with SoundCloud" on a public page: to the login page, which opens
 * `tool` (a `NAV` href) once sign-in completes. The primary button's look,
 * as a link.
 */
export function ConnectButton({ tool, className }: { tool: string; className?: string }) {
  return (
    <Link
      href={connectHref(tool)}
      className={cn(
        "inline-flex h-12 items-center justify-center whitespace-nowrap rounded-lg bg-primary px-6 text-base font-semibold text-primary-foreground shadow-elevation-1 transition-all",
        "hover:-translate-y-0.5 hover:shadow-glow-sm active:scale-[0.98]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/80 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      Connect with SoundCloud
    </Link>
  );
}
