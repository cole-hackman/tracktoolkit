/**
 * The one import of PostHog. Every file takes `posthog` from here.
 *
 * `module.no-external` cannot download code at run time, so the CSP keeps
 * `script-src 'self'`: what runs is what we built. Error capture is bundled
 * below. The session recorder is not bundled, and `disable_session_recording`
 * is set in `instrumentation-client.ts`, so no session is ever recorded
 * (Cole, 2026-12-22). Importing "posthog-js" directly anywhere would add a
 * second copy that can load remote scripts; do not.
 */
import "posthog-js/dist/exception-autocapture";
import posthog from "posthog-js/dist/module.no-external";

export default posthog;
