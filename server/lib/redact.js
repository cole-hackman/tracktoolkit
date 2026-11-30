// Text that may hold a secret, as [pattern, replacement]. A replacement names
// its capture groups and never reuses the match itself: the old replacer kept
// "everything before the first = or :", which for "OAuth X" and "Bearer X"
// (no = or :) was the whole match, credential included.
export const SECRET_PATTERNS = [
  // "OAuth X", "Bearer X": the scheme stays, the credential goes.
  [/\b(bearer|oauth)\s+\S+/gi, '$1 ***'],
  // key=X, key: X, key = 'X', "key":"X". The value runs to the next
  // whitespace, so a password holding a comma or a quote goes whole.
  [
    // Not after a letter, so "monkey: x" and "turkey=1" keep their words;
    // after "_" or a digit it still matches ("x_token=", "sc2key=").
    /(?<![A-Za-z])(client_secret|session_secret|encryption_key|access_token|refresh_token|api_key|authorization|password|secret|token|key)["']?\s*[=:]\s*\S+/gi,
    '$1=***',
  ],
  // ?code=X in a query string: names the list above does not have.
  [/([?&](?:oauth_token|code))=[^&\s"']+/gi, '$1=***'],
];

/** `text` with every SECRET_PATTERNS match replaced. */
export function redactSecrets(text) {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
