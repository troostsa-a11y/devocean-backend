/**
 * Quote one CSV field (RFC 4180) and stop spreadsheets evaluating it as a
 * formula. Line breaks and other control characters are removed first, so they
 * can neither split the row nor hide a leading formula character.
 */
export function csvField(value: unknown): string {
  const text = String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  // Full-width variants are treated as formula triggers by some locales.
  // Also look behind leading quotes and spaces, which some importers strip.
  const safe = /^["'\s]*[=+\-@＝＋－＠]/.test(text) ? `\t${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export const csvRow = (values: unknown[]): string => values.map(csvField).join(',');
