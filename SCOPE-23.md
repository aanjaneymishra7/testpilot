# SCOPE-23: five fixes from a "smallest change" review

Owner request (2026-12-21): apply the Ponytail review approach (write only what a task needs; never cut validation,
security or error handling) to TestPilot, then "top 5 fix".

## Fix

1. **Admin one-time passwords were slightly uneven.** Each character was `random byte % 55`. 256 is not a multiple of 55,
   so the first 36 characters came up about 25% more often. That still left more than 110 bits, so it was not exploitable,
   but `crypto.randomInt` is exactly uniform and is one line.
2. **`secure-json-parse` was imported but not listed.** `src/platform/app.ts` imports it directly. It only worked because
   Fastify installs it. It is now in `dependencies` (`^4.1.1`, matching Fastify's `^4`).

## Cut

3. **`pg-boss`:** nothing imports it. The run queue is TestPilot's own Postgres code.
4. **`@fontsource-variable/bricolage-grotesque`, `@fontsource/ibm-plex-sans`, `@fontsource/ibm-plex-mono`:** the fonts
   are committed as `.woff2` files, and since SCOPE-17 Bricolage and Plex Sans are not used at all. `lucide-static` stays,
   because `scripts/build-icons.mjs` reads its SVGs to regenerate `icons.js`.
5. **Admin sign-in's private `base32Decode`:** it already imports `hotp` from `src/otp/totp.ts`, which has a stricter
   decoder (rejects bad characters instead of skipping them). It now uses that one; 5 lines deleted. Secrets here are
   always produced by `base32()`, so valid secrets decode the same.

## Tests

`test/deps-and-secrets.test.ts`:
- every package imported by `src/` and `scripts/` (including files loaded with `require.resolve`) is in `dependencies`;
- every runtime dependency is imported somewhere (tooling: `typescript`, `tsx`, `@types/node`, is exempt);
- 20,000 admin one-time passwords use all 55 characters, with max/min frequency under 1.15, and keep the 4×5 format.

**Mutation check:** each test fails with its fix undone (biased passwords back, `secure-json-parse` unlisted,
`pg-boss` back). The existing admin sign-in tests cover the shared base32 decoder.

## Not changing

The other review notes (about 40 exports used only in their own file; 18 settings missing from the deploy docs) are
left for later.
