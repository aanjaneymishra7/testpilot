/**
 * Pulls an OTP code out of an email/SMS body.
 * Prefers digits near words like "OTP", "code", "verification"; ignores years, phone numbers, prices.
 */
export function extractOtp(text: string, opts: { length?: number } = {}): string | null {
  const clean = text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const len = opts.length ? `{${opts.length}}` : '{4,8}';
  const keyword = /(otp|one[- ]time|passcode|pass code|verification|verify|security code|login code|code|pin)/i;

  // 1. Code right after a keyword: "Your OTP is 482913", "code: 4829-13"
  const near = new RegExp(`${keyword.source}[^0-9A-Za-z]{0,30}?(?:is|:|-)?\\s*([0-9]${len}|[0-9]{3}[ -][0-9]{3})\\b`, 'i');
  const m = clean.match(near);
  if (m) return m[2].replace(/[ -]/g, '');

  // 1b. Spaced in pairs ("12 34 56") or letters+digits ("A1B2C3", "x7k9q2") right after a keyword
  const kw = clean.search(keyword);
  if (kw >= 0) {
    const after = clean.slice(kw, kw + 60);
    const pairs = after.match(/\b(\d{2})[ -](\d{2})[ -](\d{2})(?:[ -](\d{2}))?\b/);
    if (pairs) return pairs.slice(1).filter(Boolean).join('');
    const alnum = after.match(/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{4,8}\b/);
    if (alnum && (!opts.length || alnum[0].length === opts.length)) return alnum[0];
  }

  // 2. Code right before a keyword: "482913 is your verification code"
  const before = new RegExp(`\\b([0-9]${len})\\b[^0-9]{0,20}${keyword.source}`, 'i');
  const b = clean.match(before);
  if (b) return b[1];

  // 3. Any standalone 4-8 digit number that isn't a year or part of a phone/price
  const candidates = [...clean.matchAll(new RegExp(`(?<![\\d+₹$.,])\\b([0-9]${len})\\b(?![\\d.,])`, 'g'))]
    .map(x => x[1]).filter(c => !/^(19|20)\d\d$/.test(c));
  return candidates[0] ?? null;
}

/** Finds the first verification / magic link in an email body. */
export function extractLink(html: string, pattern?: RegExp): string | null {
  const links = [...html.matchAll(/https?:\/\/[^\s"'<>]+/g)].map(m => m[0].replace(/&amp;/g, '&'));
  if (pattern) return links.find(l => pattern.test(l)) ?? null;
  return links.find(l => /verify|confirm|magic|login|token|auth|activate/i.test(l)) ?? links[0] ?? null;
}
