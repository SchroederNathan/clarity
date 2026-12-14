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

// Expand only plain three- or four-digit quantities. Decimals, times,
// units and codes with leading zeros have different spoken forms.
export function numberReadings(raw: string): string[][] | undefined {
  if (!/^[1-9]/.test(raw)) return;
  const match = /^([1-9]\d{2}|[1-9],?\d{3})(st|nd|rd|th)?[.,!?;:]?$/i.exec(raw);
  if (!match) return;
  const n = Number(match[1].replace(',', ''));
  const suffix = match[2]?.toLowerCase();
  const thousands = Math.floor(n / 1000), hundreds = Math.floor(n / 100);
  const tail = n % 100;
  const result: string[][] = [];
  const include = (words: string[]) => {
    result.push(words);
    if (words[0] === 'one') result.push(['a', ...words.slice(1)]);
  };
  const add = (prefix: string[]) => {
    const tens = Math.floor(tail / 10), units = tail % 10;
    const base = tail < 20 ? SMALL[tail] : TENS[tens];
    const words = [...prefix];
    if (tail) words.push(base);
    if (tail > 20 && units) words.push(SMALL[units]);
    if (suffix) {
      const last = words.at(-1)!;
      const ordinal = !tail ? last + 'th' : tail < 20 ? ORDINAL[tail] ?? last + 'th'
        : units ? ORDINAL[units] : last.slice(0, -1) + 'ieth';
      if (!ordinal.endsWith(suffix)) return;
      words[words.length - 1] = ordinal;
    }
    include(words);
    // A hyphenated tens compound occupies a single display word.
    if (tail > 20 && units) include([...prefix, words.slice(-2).join('')]);
  };
  const prefix = thousands ? [SMALL[thousands], 'thousand'] : [];
  if (hundreds % 10) prefix.push(SMALL[hundreds % 10], 'hundred');
  add(prefix);
  // “Eighteen hundred forty eight” and “eighteen forty eight”.
  if (thousands && hundreds < 20) add([SMALL[hundreds], 'hundred']);
  if (thousands && hundreds <= 20 && tail >= 10 && !suffix && !match[1].includes(',')) {
    add([hundreds === 20 ? 'twenty' : SMALL[hundreds]]);
  }
  return result;
}

// Require every component in order. A partial reading must not change
// the value (for instance “eighteen forty” vs “eighteen forty eight”).
export function numberSpan(readings: string[][], words: string[], at: number) {
  nextReading: for (const reading of readings) {
    if (words[at] !== reading[0]) continue;
    let width = 1;
    let connector: number | undefined;
    for (let i = 1; i < reading.length; i++) {
      if (!connector && words[at + width] === 'and' &&
          (reading[i - 1] === 'hundred' || reading[i - 1] === 'thousand')) {
        connector = width;
        width++;
      }
      if (words[at + width] !== reading[i]) continue nextReading;
      width++;
    }
    return { width, connector };
  }
}

// Don't accept a prefix or suffix of a larger value. Without this
// check “one hundred twenty one” could satisfy both 100 and 120.
const NUMBER_WORDS = new Set([
  ...SMALL, ...TENS, ...ORDINAL, 'hundred', 'thousand', 'hundredth', 'thousandth', 'million', 'billion', 'point',
  ...SMALL.slice(13).map(w => w + 'th'), ...TENS.slice(2).map(w => w.slice(0, -1) + 'ieth'),
]);

export function continuesNumber(word: string) {
  return NUMBER_WORDS.has(word) || /^\d/.test(word) ||
    TENS.some(t => word.startsWith(t) && NUMBER_WORDS.has(word.slice(t.length)));
}
