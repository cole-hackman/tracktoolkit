import cors from 'cors';

/**
 * The CORS policy for every request. An Origin header that is present and not
 * allowed gets 403 `{ error: 'Origin not allowed' }` here, before any route
 * runs. It used to be an Error passed to `cors`, which reached the global
 * error handler and answered 500 with an "Unhandled error" log line for every
 * foreign probe. Which origins are allowed is unchanged: none (no Origin
 * header), any localhost, the CHROME_EXTENSION_IDS origins, the APP_URLS list
 * and any origin whose hostname is in it.
 *
 * Read from the environment once, when the middleware is built.
 */
export function createCorsPolicy(env = process.env) {
  const allowedOrigins = (
    env.APP_URLS ||
    [env.APP_URL, 'http://localhost:5173', 'http://localhost:4173']
      .filter(Boolean)
      .join(',')
  )
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  // Also allow by hostname to be resilient to protocol/canonical differences
  const allowedHostnames = allowedOrigins
    .map((o) => {
      try { return new URL(o).hostname; } catch { return null; }
    })
    .filter(Boolean);

  // Chrome extension credentialed fetches send Origin: chrome-extension://<id>
  const chromeExtensionOrigins = (env.CHROME_EXTENSION_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => `chrome-extension://${id}`);

  /** `true` / the origin string to allow, `null` to refuse. */
  function decide(origin) {
    if (!origin) return true;
    if (chromeExtensionOrigins.includes(origin)) return origin;
    try {
      const host = new URL(origin).hostname;
      if (host === 'localhost') return true;
      if (allowedOrigins.includes(origin)) return true;
      if (allowedHostnames.includes(host)) return true;
    } catch {
      // An Origin that is not a URL is refused.
    }
    return null;
  }

  const corsMiddleware = cors({
    origin: (origin, callback) => callback(null, decide(origin) ?? false),
    credentials: true,
  });

  return function corsPolicy(req, res, next) {
    if (decide(req.headers.origin) === null) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    return corsMiddleware(req, res, next);
  };
}
