import type { PostHog } from "posthog-js/dist/module.no-external";

/**
 * The one import of PostHog. Every file takes `posthog` from here.
 *
 * `module.no-external` cannot download code at run time, so the CSP keeps
 * `script-src 'self'`: what runs is what we built. Error capture is bundled
 * below. The session recorder is not bundled, and `disable_session_recording`
 * is set in `instrumentation-client.ts`, so no session is ever recorded
 * (Cole, 2026-12-22). Importing "posthog-js" directly anywhere would add a
 * second copy that can load remote scripts; do not.
 *
 * What is exported is a small stand-in, because the library is about half of
 * a page's JavaScript. `init` fetches the real module once the page has
 * loaded; calls made before that wait in `queue` and are replayed in order.
 * Without `init` (no key at build time) nothing is fetched or kept.
 */

type Call = (client: PostHog) => void;
type Logger = PostHog["logger"];

/** Enough to diagnose a broken page; a loop of errors must not grow forever. */
const MAX_EARLY_ERRORS = 10;

/** The real module, once it has loaded and been initialised. */
let client: PostHog | null = null;
/** Calls waiting for the module. Null when analytics is off. */
let queue: Call[] | null = null;
/** What `get_property` answers until then. */
let earlyProps: Record<string, unknown> = {};

function run(call: Call) {
  if (client) call(client);
  else queue?.push(call);
}

/**
 * The properties PostHog stored on an earlier visit. `AuthContext` asks for
 * `$user_id` to decide whether to reset, usually before the module is here;
 * answering "none" would leave a signed-out visitor under their old identity.
 * The key is the library's own (`parseName` in its posthog-persistence.js).
 */
function readStoredProps(key: string): Record<string, unknown> {
  const token = key.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ");
  try {
    return JSON.parse(localStorage.getItem(`ph_${token}_posthog`) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** Queue uncaught errors until PostHog's own handlers exist. Returns the undo. */
function captureEarlyErrors(): () => void {
  let count = 0;
  const add = (error: unknown) => {
    if (count++ < MAX_EARLY_ERRORS) run((ph) => ph.captureException(error));
  };
  const onError = (event: ErrorEvent) => add(event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) => add(event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

function whenPageIsIdle(callback: () => void) {
  const schedule = () => {
    // Safari has no requestIdleCallback.
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(callback, { timeout: 2000 });
    } else {
      setTimeout(callback, 200);
    }
  };
  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule, { once: true });
}

const init: (...args: Parameters<PostHog["init"]>) => void = (...args) => {
  if (client || queue) return;
  queue = [];
  earlyProps = readStoredProps(args[0]);
  const stopEarlyErrors = captureEarlyErrors();

  whenPageIsIdle(async () => {
    try {
      const [{ default: posthog }] = await Promise.all([
        import("posthog-js/dist/module.no-external"),
        import("posthog-js/dist/exception-autocapture"),
      ]);
      stopEarlyErrors();
      posthog.init(...args);
      client = posthog;
      queue?.forEach((call) => call(posthog));
    } catch (error) {
      // Offline, or a deploy replaced the chunk: this page view goes uncounted.
      stopEarlyErrors();
      console.warn("Analytics did not load:", error);
    }
    queue = null;
  });
};

const logAt =
  (level: keyof Logger): Logger[keyof Logger] =>
  (...args) =>
    run((ph) => ph.logger[level](...args));

const logger: Logger = {
  trace: logAt("trace"),
  debug: logAt("debug"),
  info: logAt("info"),
  warn: logAt("warn"),
  error: logAt("error"),
  fatal: logAt("fatal"),
};

const posthog = {
  init,
  logger,
  capture(...[event, properties, options]: Parameters<PostHog["capture"]>) {
    // A replayed event keeps the time it happened, not the time it was sent.
    const sent = client ? options : { timestamp: new Date(), ...options };
    run((ph) => ph.capture(event, properties, sent));
  },
  captureException(...args: Parameters<PostHog["captureException"]>) {
    run((ph) => ph.captureException(...args));
  },
  identify(...args: Parameters<PostHog["identify"]>) {
    earlyProps = { ...earlyProps, $user_id: args[0] };
    run((ph) => ph.identify(...args));
  },
  reset(...args: Parameters<PostHog["reset"]>) {
    earlyProps = {};
    run((ph) => ph.reset(...args));
  },
  get_property(name: string) {
    return client ? client.get_property(name) : earlyProps[name];
  },
};

export default posthog;
