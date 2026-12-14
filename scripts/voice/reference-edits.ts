/** Text-only choices for controlled comparisons on the same recorded speech. */
import { PASSAGES } from '@/constants/passages';
import { tokenizePassage, type TokenizedPassage } from '@/lib/passage-text';
import { readingPairs } from './speakers';

const phrases = [
  'in the morning', 'after a short break', 'before we went back home',
  'at the end of the day', 'once everyone had a chance to speak',
  'while we were waiting for the next train',
].map(text => text.split(' '));

// Draw one candidate per length so that long sentences and common
// phrases don't crowd out the other lengths. Stay inside one sentence.
function passagePhrases() {
  const byLength = Array.from({ length: 6 }, () => new Set<string>());
  for (const { text } of PASSAGES) {
    const { words, norms, sentences } = tokenizePassage(text);
    for (const { start, end } of sentences) {
      for (let i = start; i < end; i++) {
        for (let j = i; j < Math.min(i + 8, end); j++) {
          if (!/^[a-z]+[.,!?;:]*$/i.test(words[j])) break;
          if (j >= i + 2) byLength[j - i - 2].add(norms.slice(i, j + 1).join(' '));
        }
      }
    }
  }
  return byLength.filter(group => group.size).map(group => [...group].sort());
}

let pool: string[][] | undefined;

/** One unambiguous replacement per word, independent of pair order or case. */
export function wordReplacements(pairs: unknown): ReadonlyMap<string, string> {
  if (!Array.isArray(pairs) || !pairs.length || pairs.some(pair => !Array.isArray(pair) ||
      pair.length !== 2 || pair.some(word => typeof word !== 'string' || !/^[a-z]+$/i.test(word)))) {
    throw new Error('Expected a nonempty JSON array of word pairs using only English letters');
  }
  const replacements = new Map<string, string>();
  for (const pair of pairs) {
    const a = pair[0].toLowerCase(), b = pair[1].toLowerCase();
    if (a === b || replacements.has(a) || replacements.has(b)) throw new Error('Ambiguous pair ' + a + '/' + b);
    replacements.set(a, b);
    replacements.set(b, a);
  }
  return replacements;
}

// Include common connected speech outside the synthetic drill vocabulary.
// Only the test runner sees this list. No phoneme labels are inferred.
const defaults = wordReplacements([
  ...readingPairs, ['thing', 'sing'], ['free', 'flee'], ['they', 'day'], ['then', 'den'],
  ['like', 'bike'], ['well', 'bell'], ['just', 'dust'], ['this', 'miss'], ['can', 'tan'],
  ['could', 'good'], ['will', 'fill'], ['time', 'dime'], ['turn', 'burn'], ['see', 'tea'],
  ['now', 'how'], ['might', 'night'], ['say', 'pay'], ['more', 'door'], ['same', 'name'],
  ['talk', 'walk'], ['look', 'book'], ['get', 'pet'], ['make', 'take'],
]);

export function gapChoices(
  { norms, matchableIndices, sentences }: TokenizedPassage, draw?: Buffer, position: 'opening' | 'interior' = 'interior',
) {
  // The first eight hash bytes already select the substitution and gap.
  const choices = draw ? (pool ??= passagePhrases()).map((group, i) =>
    group[draw.readUInt32LE(8 + i * 4) % group.length].split(' ')) : phrases;
  if (position === 'opening') {
    // Insert ahead of leading punctuation too. The first spoken word
    // must not also be a plausible match inside the skipped phrase.
    const first = norms[matchableIndices[0]];
    return first ? choices.filter(p => !p.includes(first)).map(phrase => ({ index: 0, phrase })) : [];
  }
  // Keep two words before and three after the gap. Don't split at a
  // sentence boundary, next to punctuation alone or against a repeated word.
  return matchableIndices.slice(2, -2).flatMap(index => {
    if (!norms[index - 1] || sentences.some(s => s.start === index)) return [];
    return choices.filter(p => !p.includes(norms[index - 1]) && !p.includes(norms[index]))
      .map(phrase => ({ index, phrase }));
  });
}

export function addGap(reference: string, { index, phrase }: { index: number; phrase: string[] }) {
  let position = 0;
  return reference.replace(/\S+/g, w => position++ === index ? phrase.join(' ') + ' ' + w : w);
}

export function swapChoices({ norms, words, matchableIndices }: TokenizedPassage, replacements = defaults) {
  // Avoid immediate repetitions where a skipped copy is ambiguous.
  return matchableIndices.filter((index, i) => {
    const other = replacements.get(norms[index]);
    if (!other || !/^[a-z]+[.,!?;:]*$/i.test(words[index])) return false;
    return [i - 1, i + 1].every(j => {
      const adjacent = norms[matchableIndices[j]];
      return adjacent !== other && adjacent !== norms[index];
    });
  }).map(index => ({ index, replacement: replacements.get(norms[index])! }));
}

export function swapWord(reference: string, { index, replacement }: { index: number; replacement: string }) {
  let position = 0;
  return reference.replace(/\S+/g, raw => position++ !== index ? raw :
    raw.replace(/^[a-z]+/i, word => {
      if (word === word.toUpperCase()) return replacement.toUpperCase();
      return /^[A-Z]/.test(word) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
    }));
}
