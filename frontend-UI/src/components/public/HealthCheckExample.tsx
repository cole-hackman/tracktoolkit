import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { AnimatedList } from "@/components/ui/AnimatedList";

const STATUS = {
  Playable: { icon: CheckCircle2, tone: "text-success-text" },
  "Preview Only": { icon: AlertTriangle, tone: "text-warning-text" },
  Blocked: { icon: XCircle, tone: "text-destructive-text" },
} as const;

const TRACKS: Array<{ name: string; status: keyof typeof STATUS }> = [
  { name: "Warm-up track", status: "Playable" },
  { name: "Label preview", status: "Preview Only" },
  { name: "Peak-time remix", status: "Playable" },
  { name: "Taken-down bootleg", status: "Blocked" },
  { name: "Closing track", status: "Playable" },
];

/**
 * What a Health Check scan tells you, for the tool's public page, which has
 * no screenshot. Labelled as an example and drawn unlike the tool, so it is
 * not a mock-up passed off as the product. The three statuses and the button
 * name are the tool's own (app/(app)/playlist-health-check/page.tsx).
 */
export function HealthCheckExample() {
  const issues = TRACKS.filter((track) => track.status !== "Playable").length;

  return (
    <figure className="mt-10 max-w-2xl rounded-xl border bg-card p-4 shadow-sm sm:p-6">
      <h2 className="mb-1 text-lg font-semibold text-foreground">What a scan tells you</h2>
      <AnimatedList className="divide-y divide-border">
        {TRACKS.map(({ name, status }) => {
          const { icon: Icon, tone } = STATUS[status];
          return (
            <div key={name} className="flex items-center justify-between gap-3 py-3 text-sm sm:text-base">
              <span className="min-w-0 truncate text-foreground">{name}</span>
              <span className={`inline-flex shrink-0 items-center gap-1.5 text-sm font-medium ${tone}`}>
                <Icon aria-hidden="true" className="h-4 w-4" />
                {status}
              </span>
            </div>
          );
        })}
      </AnimatedList>
      <figcaption className="mt-3 border-t pt-4 text-sm text-muted-foreground">
        An example, not real tracks. Remove Dead Tracks would take out {issues} of these {TRACKS.length}.
      </figcaption>
    </figure>
  );
}
