/** Does a skipped phrase also cost the reader words they actually said? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { humanControls, referenceFlags } from './human-controls';

const phrases = [
  'in the morning', 'after a short break', 'before we went back home',
  'at the end of the day', 'once everyone had a chance to speak',
  'while we were waiting for the next train',
].map(text => text.split(' '));

function counts() {
  return { trials: 0, complete: 0, skippedWords: 0, detected: 0, baselineFlags: 0, editedFlags: 0,
    newBefore: 0, newAfter: 0, trialsWithNewAfter: 0, cleared: 0 };
}

const { seed, recordings, controls } = humanControls('probe-gaps.ts');
const whole = counts(), streamed = counts();
const trials = [];
for (const control of controls) {
  const { name, take, wavHash } = control;
  const { norms, matchableIndices, sentences } = tokenizePassage(take.reference);
  // Keep two words before and three after the gap. Don't split at a
  // sentence boundary, next to punctuation alone or against a repeated word.
  const candidates = matchableIndices.slice(2, -2).flatMap(index => {
    if (!norms[index - 1] || sentences.some(s => s.start === index)) return [];
    return phrases.filter(p => !p.includes(norms[index - 1]) && !p.includes(norms[index]))
      .map(phrase => ({ index, phrase }));
  });
  if (!candidates.length) continue;
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const { index, phrase } = candidates[hash.readUInt32LE() % candidates.length];
  const omitted = phrase.map((_, i) => index + i);
  let position = 0;
  const edited = take.reference.replace(/\S+/g, w => position++ === index ? phrase.join(' ') + ' ' + w : w);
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
  seed, recordings, ineligible: recordings - trials.length, whole, streamed: streamed.trials ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.trials !== c.complete)) process.exitCode = 1;
