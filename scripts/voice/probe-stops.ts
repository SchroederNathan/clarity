/** Does extending the prompt give credit for speech after the reader stopped? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { humanControls, referenceFlags } from './human-controls';

const continuations = [
  'and so we went home', 'the next day we returned', 'she took her time',
  'he turned around', 'they waited for us', 'it was almost time',
  'to my surprise', 'that was all', 'you may have heard',
  'we went on', 'but no one came', 'in a quiet voice',
];

function counts() {
  return { trials: 0, complete: 0, unread: 0, credited: 0, trialsWithCredit: 0,
    baselineFlags: 0, editedFlags: 0, newFalseFlags: 0 };
}

const { seed, recordings, controls } = humanControls('probe-stops.ts');
const whole = counts(), streamed = counts();
const trials = [];
for (const control of controls) {
  const { name, take, wavHash } = control;
  const { words, matchableIndices, norms } = tokenizePassage(take.reference);
  if (matchableIndices.length < 5) continue;

  // Choose from the text alone. A repeated ending must never move the
  // earlier words into the unread section of the passage.
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const choices = continuations.filter(p => !p.startsWith(norms[matchableIndices.at(-1)!] + ' '));
  const phrase = choices[hash.readUInt32LE() % choices.length];
  const kind = (['new', 'repeat', 'nearRepeat'] as const)[hash[4] % 3];
  const width = 3 + hash[5] % Math.min(3, matchableIndices.length - 3);
  const ending = matchableIndices.slice(-width);
  const suffix = kind === 'new' ? [] : ending.map(i => words[i]);
  if (kind === 'nearRepeat') suffix[1] = norms[ending[1]] === 'and' ? 'or' : 'and';
  const extra = [...phrase.split(' '), ...suffix];
  const edited = take.reference.trimEnd() + ' ' + extra.join(' ');
  const appended = extra.map((_, i) => words.length + i);
  const score = referenceFlags(control);
  function compare(stats: ReturnType<typeof counts>, flags: (reference: string) => Set<number>) {
    const baseline = flags(take.reference), changed = flags(edited);
    const credited = appended.filter(i => !changed.has(i));
    const editedFlags = matchableIndices.filter(i => changed.has(i));
    const added = editedFlags.filter(i => !baseline.has(i));
    stats.trials++;
    if (!credited.length && !added.length) stats.complete++;
    if (credited.length) stats.trialsWithCredit++;
    stats.unread += appended.length;
    stats.credited += credited.length;
    stats.baselineFlags += baseline.size;
    stats.editedFlags += editedFlags.length;
    stats.newFalseFlags += added.length;
    return { credited, baselineFlags: [...baseline], editedFlags, added };
  }
  trials.push({
    name, kind, phrase, appended, whole: compare(whole, score.whole),
    streamed: score.streamed && compare(streamed, score.streamed),
  });
}
if (!trials.length) throw new Error('No eligible readings in the supplied recordings');
console.log(JSON.stringify({
  seed, recordings, ineligible: recordings - trials.length, whole, streamed: streamed.trials ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.trials !== c.complete)) process.exitCode = 1;
