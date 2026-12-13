// Recognizers apply inverse text normalization, including to numbers in
// ordinary sentences. Compare exact English spellings in the DP, leaving the
// original token boundaries, insertions and committed transcript unchanged.
const SMALL = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const ORDINAL = 'zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth'.split(' ');

export function numberForm(raw: string, norm: string): string {
  if (!/^\d/.test(norm)) return norm;
  // Strip only wrappers. Falling back to normalizeToken here would also
  // erase decimal points (20.01 and 2001 would become identical).
  const literal = raw.replace(/^[([{"“‘$£€¥]+|[)\]}"”’.!?,:;]+$/g, '').toLowerCase();
  const match = /^(0|[1-9]\d{0,4}|[1-9]\d?,000)(st|nd|rd|th|s|%)?$/.exec(literal);
  if (!match) return literal;
  const value = Number(match[1].replace(',', ''));
  const suffix = match[2];
  const scale = value && value % 1000 === 0 ? 1000 : value && value % 100 === 0 ? 100 : 1;
  const n = value / scale;
  if (n >= 100) return suffix === '%' ? literal : norm;
  if (scale > 1 && suffix && suffix !== '%') return norm;
  const units = n % 10;
  const tens = TENS[Math.floor(n / 10)];
  const cardinal = SMALL[n] ?? tens + (units ? SMALL[units] : '');
  if (!suffix || suffix === '%') {
    const number = cardinal + (scale === 1000 ? 'thousand' : scale === 100 ? 'hundred' : '');
    return suffix === '%' ? '%' + number : number;
  }
  if (suffix === 's') return n >= 20 && !units ? tens.slice(0, -1) + 'ies' : norm;
  const ordinal = ORDINAL[n] ?? (n < 20 ? cardinal + 'th'
    : units ? tens + ORDINAL[units] : tens.slice(0, -1) + 'ieth');
  return ordinal.endsWith(suffix) ? ordinal : norm;
}

// A percentage can occupy one token on one side and up to three on the
// other. Require the entire number and the unit, even for a short digit.
export function percentWidth(symbol: string, words: string[], at: number) {
  if (words[at + 1] === 'percent' && symbol === '%' + words[at]) return 2;
  if (words[at + 2] === 'percent' && symbol === '%' + words[at] + words[at + 1] &&
      (TENS.includes(words[at]) || words[at + 1] === 'hundred' || words[at + 1] === 'thousand')) return 3;
  return 0;
}

// A recognizer can return "0351" for four separately read digits. Only
// use plain digit runs, preserving leading zeros. Short cardinals, prices,
// decimals and percentages must keep their usual interpretation.
export function digitCode(raw: string): string {
  return /^(\d{3,12})[.!?,:;]?$/.exec(raw)?.[1] ?? '';
}

export function matchesDigit(raw: string, digit: string, last: boolean): boolean {
  const word = last ? raw.replace(/[.!?,:;]$/, '') : raw;
  return word === digit || word.toLowerCase() === SMALL[Number(digit)];
}
