/** Text-only choices for controlled comparisons on the same recorded speech. */
import type { TokenizedPassage } from '@/lib/passage-text';
import { readingPairs } from './speakers';

const phrases = [
  'in the morning', 'after a short break', 'before we went back home',
  'at the end of the day', 'once everyone had a chance to speak',
  'while we were waiting for the next train',
].map(text => text.split(' '));

// Include common connected speech outside the synthetic drill vocabulary.
// Only the test runner sees this list. No phoneme labels are inferred.
const replacements = new Map<string, string>();
for (const [a, b] of [
  ...readingPairs, ['thing', 'sing'], ['free', 'flee'], ['they', 'day'], ['then', 'den'],
  ['like', 'bike'], ['well', 'bell'], ['just', 'dust'], ['this', 'miss'], ['can', 'tan'],
  ['could', 'good'], ['will', 'fill'], ['time', 'dime'], ['turn', 'burn'], ['see', 'tea'],
  ['now', 'how'], ['might', 'night'], ['say', 'pay'], ['more', 'door'], ['same', 'name'],
  ['talk', 'walk'], ['look', 'book'], ['get', 'pet'], ['make', 'take'],
]) {
  if (a === b || replacements.has(a) || replacements.has(b)) throw new Error('Ambiguous pair ' + a + '/' + b);
  replacements.set(a, b);
  replacements.set(b, a);
}

export function gapChoices({ norms, matchableIndices, sentences }: TokenizedPassage) {
  // Keep two words before and three after the gap. Don't split at a
  // sentence boundary, next to punctuation alone or against a repeated word.
  return matchableIndices.slice(2, -2).flatMap(index => {
    if (!norms[index - 1] || sentences.some(s => s.start === index)) return [];
    return phrases.filter(p => !p.includes(norms[index - 1]) && !p.includes(norms[index]))
      .map(phrase => ({ index, phrase }));
  });
}

export function addGap(reference: string, { index, phrase }: { index: number; phrase: string[] }) {
  let position = 0;
  return reference.replace(/\S+/g, w => position++ === index ? phrase.join(' ') + ' ' + w : w);
}

export function swapChoices({ norms, words, matchableIndices }: TokenizedPassage) {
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
