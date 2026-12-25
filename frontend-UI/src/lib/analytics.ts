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
 * a page's JavaScript. `init` fetches the real module in its own chunk, at
 * once and not when the page is idle, to keep short the time in which a
 * visit can end uncounted (until the chunk is here, a visitor who leaves, or
 * the first path of one who navigates, is not recorded). Calls made before
 * it arrives wait in `queue` and are replayed in order. Without `init` (no
 * key at build time) nothing is fetched or kept.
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

type EarlyError =
  | { kind: "error"; event: ErrorEvent }
  | { kind: "rejection"; event: PromiseRejectionEvent };

/** True for the handler PostHog's error capture installs on `window`. */
function isPostHogHandler(handler: unknown): boolean {
  return typeof handler === "function" && Boolean((handler as { __POSTHOG_INSTRUMENTED__?: boolean }).__POSTHOG_INSTRUMENTED__);
}

/**
 * Hand an early error to the handler PostHog installs on `window`, which
 * files it as unhandled and keeps where it was thrown. `captureException`
 * would mark it handled; it is the fallback if that handler is not there.
 */
function replayEarlyError(ph: PostHog, early: EarlyError) {
  if (early.kind === "error") {
    const { message, filename, lineno, colno, error } = early.event;
    if (isPostHogHandler(window.onerror)) window.onerror?.(message, filename, lineno, colno, error);
    else ph.captureException(error ?? message);
  } else if (isPostHogHandler(window.onunhandledrejection)) {
    window.onunhandledrejection?.call(window, early.event);
  } else {
    ph.captureException(early.event.reason);
  }
}

/**
 * Keep uncaught errors until PostHog's own handlers exist. They wait in the
 * same queue as every other call, so an error thrown after a queued reset is
 * still reported after it. Returns the undo.
 */
function queueEarlyErrors(): () => void {
  let count = 0;
  const add = (early: EarlyError) => {
    if (count++ < MAX_EARLY_ERRORS) run((ph) => replayEarlyError(ph, early));
  };
  const onError = (event: ErrorEvent) => add({ kind: "error", event });
  const onRejection = (event: PromiseRejectionEvent) => add({ kind: "rejection", event });
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

const init: (...args: Parameters<PostHog["init"]>) => void = (...args) => {
  if (client || queue) return;
  queue = [];
  earlyProps = readStoredProps(args[0]);
  const stopEarlyErrors = queueEarlyErrors();

  Promise.all([
    import("posthog-js/dist/module.no-external"),
    import("posthog-js/dist/exception-autocapture"),
  ])
    .then(([{ default: posthog }]) => {
      stopEarlyErrors();
      posthog.init(...args);
      // `init` sends the first page view from a 1 ms timer. Replaying from a
      // later one keeps the order there was when the library was loaded up
      // front: the page view, then whatever identify or reset was waiting.
      setTimeout(() => {
        client = posthog;
        const calls = queue ?? [];
        queue = null;
        for (const call of calls) {
          try {
            call(posthog);
          } catch (error) {
            // One call that fails must not drop the rest.
            console.warn("Analytics call failed:", error);
          }
        }
      }, 1);
    })
    .catch((error) => {
      // Offline, or a deploy replaced the chunk: this page view goes uncounted.
      stopEarlyErrors();
      queue = null;
      console.warn("Analytics did not load:", error);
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
    // A replayed capture keeps the time it happened, not the time it was sent.
    // (Exceptions and log lines have no such option and take the replay time.)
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
