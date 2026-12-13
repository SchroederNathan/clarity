/** Can the scorer still identify one different word after a skipped phrase? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { humanControls, referenceFlags } from './human-controls';
import { addGap, gapChoices, swapChoices, swapWord } from './reference-edits';

function counts() {
  const pairs = () => ({ alteredOnly: 0, cleanOnly: 0, both: 0, neither: 0 });
  return {
    trials: 0, complete: 0, withoutGap: pairs(), withGap: pairs(), lost: 0, gained: 0,
    skippedWords: 0, missedGapAlone: 0, missedTogether: 0, baselineFlags: 0, combinedFlags: 0,
    newFalseFlags: 0, onlyTogether: 0,
  };
}

function pair(clean: boolean, changed: boolean) {
  return changed ? clean ? 'both' : 'alteredOnly' : clean ? 'cleanOnly' : 'neither';
}

const { seed, recordings, controls, passageGaps, opening, replacements, wordPairsHash } =
  humanControls('probe-mixed.ts', { allowPassageGaps: true, allowOpening: true, allowWordPairs: true });
const whole = counts(), streamed = counts();
const trials = [];
for (const control of controls) {
  const { name, take, wavHash } = control;
  const passage = tokenizePassage(take.reference);
  const { matchableIndices, norms } = passage;
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const gaps = gapChoices(passage, passageGaps ? hash : undefined, opening ? 'opening' : 'interior');
  // Leave two spoken words after the gap before changing a word, and
  // at least one after the change. Punctuation cannot supply an anchor.
  const candidates = swapChoices(passage, replacements).flatMap(swap => {
    const last = matchableIndices[matchableIndices.indexOf(swap.index) - 2];
    if (last == null || swap.index === matchableIndices.at(-1)) return [];
    const choices = gaps.filter(g => g.index <= last &&
      !g.phrase.includes(norms[swap.index]) && !g.phrase.includes(swap.replacement));
    return choices.length ? [{ swap, choices }] : [];
  });
  if (!candidates.length) continue;
  const { swap, choices } = candidates[hash.readUInt32LE() % candidates.length];
  const gap = choices[hash.readUInt32LE(4) % choices.length];
  const omitted = gap.phrase.map((_, i) => gap.index + i);
  const altered = swapWord(take.reference, swap);
  const shifted = (i: number) => i < gap.index ? i : i + omitted.length;
  const score = referenceFlags(control);
  function compare(stats: ReturnType<typeof counts>, flags: (s: string) => Set<number>) {
    const original = flags(take.reference), change = flags(altered);
    const skip = flags(addGap(take.reference, gap)), both = flags(addGap(altered, gap));
    const withoutGap = pair(original.has(swap.index), change.has(swap.index));
    const withGap = pair(skip.has(shifted(swap.index)), both.has(shifted(swap.index)));
    const missedGapAlone = omitted.filter(i => !skip.has(i));
    const missedTogether = omitted.filter(i => !both.has(i));
    // Keep the four controls in the same display coordinates. A flag
    // already present on the original reading is not caused by either edit.
    const other = matchableIndices.filter(i => i !== swap.index);
    const baselineFlags = other.filter(i => original.has(i));
    const combinedFlags = other.filter(i => both.has(shifted(i)));
    const added = combinedFlags.filter(i => !original.has(i));
    const onlyTogether = added.filter(i => !change.has(i) && !skip.has(shifted(i)));
    stats.trials++;
    stats.withoutGap[withoutGap]++;
    stats.withGap[withGap]++;
    if (withoutGap === 'alteredOnly' && withGap !== 'alteredOnly') stats.lost++;
    if (withoutGap !== 'alteredOnly' && withGap === 'alteredOnly') stats.gained++;
    stats.skippedWords += omitted.length;
    stats.missedGapAlone += missedGapAlone.length;
    stats.missedTogether += missedTogether.length;
    stats.baselineFlags += baselineFlags.length;
    stats.combinedFlags += combinedFlags.length;
    stats.newFalseFlags += added.length;
    stats.onlyTogether += onlyTogether.length;
    if (withoutGap === 'alteredOnly' && withGap === 'alteredOnly' && !missedGapAlone.length &&
        !missedTogether.length && !added.length) stats.complete++;
    return { withoutGap, withGap, missedGapAlone, missedTogether, baselineFlags, combinedFlags, added, onlyTogether };
  }
  trials.push({
    name, ...swap, spoken: norms[swap.index], phrase: gap.phrase.join(' '), omitted,
    whole: compare(whole, score.whole), streamed: score.streamed && compare(streamed, score.streamed),
  });
}
if (!trials.length) throw new Error('No eligible combined edits in the supplied recordings');
console.log(JSON.stringify({
  seed, wordPairsHash, ...(passageGaps && { gapSource: 'passages' }), ...(opening && { gapPosition: 'opening' }),
  recordings, ineligible: recordings - trials.length,
  whole, streamed: streamed.trials ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.trials !== c.complete)) process.exitCode = 1;
