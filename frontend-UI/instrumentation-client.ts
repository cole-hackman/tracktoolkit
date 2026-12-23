import posthog from "./src/lib/analytics"

const key = process.env.NEXT_PUBLIC_POSTHOG_KEY
const host = process.env.NEXT_PUBLIC_POSTHOG_HOST

if (key && host) {
  posthog.init(key, {
    api_host: host,
    defaults: "2026-08-30",
    capture_exceptions: true,
    // No session recording, and nothing downloaded at run time (see
    // src/lib/analytics.ts). Text on the page is library content (playlist
    // and track names), so autocapture records which control, not its text.
    disable_session_recording: true,
    disable_external_dependency_loading: true,
    mask_all_text: true,
    // localStorage only: the privacy page lists every cookie we set.
    persistence: "localStorage",
    debug: process.env.NODE_ENV === "development",
    logs: {
      serviceName: "tracktoolkit-frontend",
      environment: process.env.NODE_ENV,
    },
  })
} else if (process.env.NODE_ENV === "development") {
  const missingVariable = key
    ? "NEXT_PUBLIC_POSTHOG_HOST"
    : "NEXT_PUBLIC_POSTHOG_KEY"

  console.error(
    new Error(
      `${missingVariable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missingVariable} is configured`,
    ),
  )
}
