/**
 * A phone number as the platform keeps it (2026-12-01): digits, with a leading + when the number
 * carries its country code. Spaces, dots, dashes and brackets are dropped, "00" becomes "+", and
 * the "(0)" some people write after a country code goes. No country code is ever guessed. Returns
 * null for anything that is not one number of 7 to 15 digits (two numbers in one cell, words, a
 * number Excel shortened to 2.34803E+12).
 */
export function cleanPhone(raw: string): string | null {
  // A spreadsheet's text marker, and the invisible direction marks copied from contact apps.
  let v = raw
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .trim()
    .replace(/^'/, '')
    .replace(/\p{Pd}/gu, '-');
  if (!/^\+?[\d\s().-]+$/.test(v)) return null;
  const international = /^(\+|00)/.test(v);
  if (international) v = v.replace(/\(0\)/, '');
  const digits = v.replace(/\D/g, '').slice(international && !v.startsWith('+') ? 2 : 0);
  if (digits.length < 7 || digits.length > 15) return null;
  return `${international ? '+' : ''}${digits}`;
}
