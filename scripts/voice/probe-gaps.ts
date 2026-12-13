/** Does a skipped phrase also cost the reader words they actually said? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { humanControls, referenceFlags } from './human-controls';
import { addGap, gapChoices } from './reference-edits';

function counts() {
  return { trials: 0, complete: 0, skippedWords: 0, detected: 0, baselineFlags: 0, editedFlags: 0,
    newBefore: 0, newAfter: 0, trialsWithNewAfter: 0, cleared: 0 };
}

const { seed, recordings, controls, passageGaps, opening } = humanControls('probe-gaps.ts', {
  allowPassageGaps: true, allowOpening: true,
});
const whole = counts(), streamed = counts();
const trials = [];
for (const control of controls) {
  const { name, take, wavHash } = control;
  const passage = tokenizePassage(take.reference);
  const { matchableIndices } = passage;
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const candidates = gapChoices(passage, passageGaps ? hash : undefined, opening ? 'opening' : 'interior');
  if (!candidates.length) continue;
  const { index, phrase } = candidates[hash.readUInt32LE() % candidates.length];
  const omitted = phrase.map((_, i) => index + i);
  const edited = addGap(take.reference, { index, phrase });
  const score = referenceFlags(control);
  function compare(stats: ReturnType<typeof counts>, flags: (reference: string) => Set<number>) {
    const baseline = flags(take.reference), altered = flags(edited);
    const missed = omitted.filter(i => !altered.has(i));
    // Compare the same original display positions on both sides of the gap.
    const before: number[] = [], after: number[] = [], cleared: number[] = [];
    const editedFlags: number[] = [];
    for (const i of matchableIndices) {
      const flagged = altered.has(i < index ? i : i + phrase.length);
      if (flagged) editedFlags.push(i);
      if (flagged && !baseline.has(i)) (i < index ? before : after).push(i);
      if (!flagged && baseline.has(i)) cleared.push(i);
    }
    stats.trials++;
    if (!missed.length && !before.length && !after.length) stats.complete++;
    stats.skippedWords += omitted.length;
    stats.detected += omitted.length - missed.length;
    stats.baselineFlags += baseline.size;
    stats.editedFlags += editedFlags.length;
    stats.newBefore += before.length;
    stats.newAfter += after.length;
    if (after.length) stats.trialsWithNewAfter++;
    stats.cleared += cleared.length;
    return { missed, baselineFlags: [...baseline], editedFlags, before, after, cleared };
  }
  trials.push({
    name, phrase: phrase.join(' '), omitted, whole: compare(whole, score.whole),
    streamed: score.streamed && compare(streamed, score.streamed),
  });
}
if (!trials.length) throw new Error('No eligible gaps in the supplied recordings');
console.log(JSON.stringify({
  seed, ...(passageGaps && { gapSource: 'passages' }), ...(opening && { gapPosition: 'opening' }),
  recordings, ineligible: recordings - trials.length, whole, streamed: streamed.trials ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.trials !== c.complete)) process.exitCode = 1;
