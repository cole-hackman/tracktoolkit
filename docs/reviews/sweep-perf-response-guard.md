# Review prompt: `sweep/perf-response-guard`

Review the diff of this branch against `origin/main` (`git diff origin/main...HEAD`).

## Goal of the change

`preventKeyLeakage` (`server/middleware/security.js`) removes secret-shaped
fields from every JSON response. It did that by serialising the body, parsing
it and walking the copy, then Express serialised it again. The goal is to cut
that cost by at least half on a large response **with byte-identical output
for every body**: the same response text, or the same thrown error, as before.
Nothing else is meant to change.

## What to look for

Report every finding, each with a file and line and a concrete input that
shows it. Any change in behavior that the goal did not call for is a finding.

1. A body for which the new path sends different bytes than
   `sanitizeByRoundTrip` would. Most important: a secret-shaped key that the
   round trip removes and the new path keeps. Think about `toJSON` at any
   level, class instances, `Map`/`Set`/`Buffer`, boxed primitives, `Date`,
   `BigInt` (`server/index.js` patches `BigInt.prototype.toJSON`), getters,
   non-enumerable and inherited properties, symbol keys, sparse arrays, array
   subclasses, arrays with extra properties, `__proto__` keys from
   `JSON.parse`, null-prototype objects, cycles, shared references, very deep
   bodies, and the `json replacer` / `json spaces` application settings.
2. A body the new path modifies in place. Handlers send cached objects.
3. A way the per-key cache can grow without bound, return a wrong answer for
   a key, or be poisoned by one request for the next.
4. Whether `tests/key-leakage-equivalence.test.js` would actually fail for
   the defects above, or passes for a reason unrelated to them. Name any
   shape it does not generate.
5. Anything in `.claude/rules/validation-and-errors.md`,
   `.claude/rules/security-and-session.md` or "Rules that hold everywhere" in
   `CLAUDE.md` that the diff breaks.

Start with a count of findings. If there are none, say so. At most three nits.
