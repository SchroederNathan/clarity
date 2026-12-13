/**
 * Self-tests for the anchored greedy aligner. Pure JS — run with:
 *   bun scripts/test-alignment.ts
 */

import { tokenizePassage } from '@/lib/passage-text';
import {
  PassageAligner,
  SKIP_TOLERANCE,
  tokenizeTranscript,
  type AlignerEvent,
} from '@/services/alignment';
import {
  applyRecognition,
  type LiveRecognitionHypothesis,
  buildContextualStrings,
  liveProgress,
  selectBestHypothesis,
  withBorrowedTimings,
} from '@/services/live-recognition';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: unknown) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${label}`, detail !== undefined ? JSON.stringify(detail) : '');
  }
}

function assertEq<T>(actual: T, expected: T, label: string) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
  );
}

function section(name: string) {
  console.log(`\n== ${name}`);
}

const ev = (
  transcript: string,
  isFinal: boolean,
  atActiveMs = 0,
  segments?: AlignerEvent['segments'],
): AlignerEvent => ({ transcript, isFinal, atActiveMs, segments });

// ---------------------------------------------------------------------------
section('tokenizeTranscript');
{
  const tokens = tokenizeTranscript('Hello, world —  test');
  assertEq(
    tokens.map((t) => t.norm),
    ['hello', 'world', 'test'],
    'normalizes and drops punctuation-only tokens',
  );
  assert(tokens.every((t) => t.endMs === null), 'no times without segments');

  const timed = tokenizeTranscript('ignored', [
    { startTimeMillis: 1000, endTimeMillis: 2000, segment: 'one two', confidence: 0.95 },
    { startTimeMillis: 2000, endTimeMillis: 2500, segment: 'three', confidence: 0.85 },
  ]);
  assertEq(timed.map((t) => t.norm), ['one', 'two', 'three'], 'segment-derived tokens');
  assertEq(timed.map((t) => t.endMs), [1500, 2000, 2500], 'interpolated end times');
  assertEq(timed.map(t => t.confidence), [undefined, undefined, 0.85], 'keep only per-word confidence');
}

section('adjacent iOS segment clocks');
{
  // The iOS bridge converts start and duration from seconds separately.
  // 1.71 s + 0.30 s and 2.01 s describe the very same sample boundary.
  const start = 2.01 * 1000;
  const end = 1.71 * 1000 + 0.30 * 1000;
  assert(start < end, 'fixture exercises conversion roundoff');
  function read(at: number) {
    const a = new PassageAligner(tokenizePassage('We agree'));
    a.handleEvent({ ...ev('we', true, 2100, [
      { segment: 'we', startTimeMillis: 1710, endTimeMillis: end },
    ]), hesitations: [{ index: 1, form: 'uh' }] });
    a.handleEvent(ev('agree', true, 2500, [
      { segment: 'agree', startTimeMillis: at, endTimeMillis: 2410.0625 },
    ]));
    return a;
  }
  const live = read(start);
  assert(!!live.assessmentEvidence(), 'roundoff cannot invalidate an entire sequence of final words');
  assertEq(live.forScoring().fillerCount, 1, 'the two anchors still locate the hesitation');
  assertEq(live.timeline[1]?.startMsInSegment, 2010, 'both sides resolve to the same boundary');
  assertEq(live.timeline[1]?.endMsInSegment, 2410.0625, 'preserve a single sample at 16 kHz');
  for (const at of [2009.999, 2009, 0, NaN]) {
    const overlapping = read(at);
    assert(!overlapping.assessmentEvidence(), 'overlapping or invalid clocks still disable joining');
    assertEq(overlapping.forScoring().fillerCount, 0, 'never infer a filler across overlapping clocks');
  }
}

// ---------------------------------------------------------------------------
section('sequential interim/final progression');
{
  const tokenized = tokenizePassage('You ship your app to production. Congrats!');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('you', false, 500));
  assertEq(a.currentWordIndex, 0, 'interim: last matched word is partial (frontier at it)');
  assertEq(a.matchedCount, 1, 'one match');

  a.handleEvent(ev('you ship your', false, 1200));
  assertEq(a.currentWordIndex, 2, 'frontier at "your" (partial)');
  assertEq(a.matchedCount, 3, 'three matches');

  a.handleEvent(ev('you ship your app to', true, 2000));
  assertEq(a.currentWordIndex, 5, 'final: frontier one past last match');
  assertEq(a.matchedCount, 5, 'five matches committed');
  assertEq(a.refWordStatuses().slice(0, 6), ['matched', 'matched', 'matched', 'matched', 'matched', 'unspoken'], 'committed statuses');
  assert(a.timeline[0] !== null && a.timeline[4] !== null, 'timeline populated for committed words');
  assertEq(a.timeline[5], null, 'unspoken word has no commit');
}

// ---------------------------------------------------------------------------
section('retroactive interim mutation');
{
  const tokenized = tokenizePassage('The quick brown fox jumps.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('the quick round', false, 500)); // "round" mis-heard: prefix/no match
  a.handleEvent(ev('the quick brown fox', false, 900)); // recognizer corrects itself
  assertEq(a.currentWordIndex, 3, 'corrected interim re-aligns from anchor');
  a.handleEvent(ev('the quick brown fox jumps', true, 1500));
  assertEq(a.matchedCount, 5, 'all five committed after correction');
  assertEq(a.committedInsertions.length, 0, 'no lingering insertion from the mutated interim');
}

// ---------------------------------------------------------------------------
section('skipped words within tolerance');
{
  const tokenized = tokenizePassage('one two three four five six seven');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('one four five', true, 1000)); // skipped two & three
  const statuses = a.refWordStatuses();
  assertEq(statuses.slice(0, 5), ['matched', 'skipped', 'skipped', 'matched', 'matched'], 'skip marking');
  assertEq(a.currentWordIndex, 5, 'frontier past skipped words');
  assertEq(a.matchedCount, 3, 'skips do not count as matches');
}

// ---------------------------------------------------------------------------
section('successive replacements retain separate passage positions');
{
  const a = new PassageAligner(tokenizePassage('We begin. Red — green blue lights.'));
  a.handleEvent(ev('we begin', true, 1000));
  a.beginSegment(1);
  a.handleEvent(ev('pink gold blue lights um', true, 4000));
  assertEq(a.committedInsertions.map(i => [i.norm, i.afterMatchableIndex, i.substitutionMatchableIndex]),
    [['pink', 1, 2], ['gold', 1, 3], ['um', 5, undefined]],
    'absolute matchable indices count neither punctuation nor inserted words');
}

section('beyond skip tolerance -> insertion');
{
  const tokenized = tokenizePassage('alpha beta gamma delta epsilon zeta eta theta');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  // "theta" is 7 words ahead of the frontier (> SKIP_TOLERANCE=4) after alpha.
  assert(SKIP_TOLERANCE === 4, 'skip tolerance is 4 per plan');
  a.handleEvent(ev('alpha theta', true, 1000));
  assertEq(a.matchedCount, 1, 'far-ahead word does not match');
  assertEq(a.committedInsertions.length, 1, 'it becomes a committed insertion');
  assertEq(a.committedInsertions[0].norm, 'theta', 'insertion token recorded');
  assertEq(a.committedInsertions[0].afterMatchableIndex, 0, 'insertion anchored after alpha');
}

// ---------------------------------------------------------------------------
section('a repeated phrase after a recognition dropout');
{
  const a = new PassageAligner(tokenizePassage(
    'Red kite. Red kite. Four words disappeared here. Red kite lands.',
  ));
  a.handleEvent(ev('red kite red kite red kite lands', true, 4600, [
    { segment: 'red kite red kite', startTimeMillis: 0, endTimeMillis: 1600 },
    { segment: 'red kite lands', startTimeMillis: 3400, endTimeMillis: 4600 },
  ]));
  assertEq(a.refWordStatuses(), [
    'matched', 'matched', 'matched', 'matched', 'skipped', 'skipped', 'skipped', 'skipped',
    'matched', 'matched', 'matched',
  ], 'later anchors recover without giving credit for any missing words');
  assertEq(a.timeline[10]?.endMsInSegment, 4600, 'the final sentence keeps its own assessment timing');
  assertEq(a.committedInsertions.length, 0, 'the repeated clause was part of the passage');

  const b = new PassageAligner(tokenizePassage('Good morning. Walk north then run home.'));
  b.handleEvent(ev('good morning sorry we then', true, 2100));
  assertEq(b.currentWordIndex, 2, 'one coincidental word in a trailing aside cannot start a new sentence');
  assertEq(b.committedInsertions.map(i => i.norm), ['sorry', 'we', 'then'], 'the aside remains extra speech');
}

section('a final phrase can corroborate a longer recognition gap');
{
  const gap = 'I have a quiet little house near the lake where my children play every summer.';
  const ending = 'Wind stirs the trees. Daylight returns at dawn.';
  const read = (reference: string, spoken: string, isFinal = true) => {
    const a = new PassageAligner(tokenizePassage('We begin. ' + reference));
    a.handleEvent(ev('we begin', true, 500));
    a.beginSegment(1);
    a.handleEvent(ev(spoken, isFinal, 3900));
    return a;
  };
  const full = gap + ' ' + ending;
  const a = read(full, ending);
  assert(a.isComplete, 'a unique ending supported by a second phrase bridges a long dropout');
  assertEq(a.matchedCount, 10, 'only the two heard portions count');
  assert(a.refWordStatuses().slice(2, 17).every(s => s === 'skipped'), 'all fifteen missing positions stay skipped');
  assert(!read(full, ending, false).isComplete, 'an interim does not trigger the longer lookahead');
  assertEq(read(full, 'returns at dawn').currentWordIndex, 2, 'a lone ending is insufficient');
  assertEq(read(full, 'Wind stirs the trees daylight and the').currentWordIndex, 2, 'common words do not extend the search');
  assertEq(read(ending + ' ' + full, ending).currentWordIndex, 10, 'a repeated ending stays at its first occurrence');
  assertEq(read(gap + ' ' + full, ending).currentWordIndex, 2, 'the extended search is bounded');
}

section('a spelling variant after one skipped word at the very end');
{
  const read = (spoken: string, reference = 'We reached the harbour.', final = true) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(spoken, final));
    return a;
  };
  const ending = read('we reached harbor');
  assertEq(ending.refWordStatuses(), ['matched', 'matched', 'skipped', 'matched'],
    'a single missing word does not discard the final spelling variant');
  assertEq(ending.timeline[3]?.matchKind, 'fuzzy', 'this is still approximate evidence');
  assertEq(ending.committedInsertions.length, 0, 'the ending is not also an insertion');
  assert(!read('we reached harbor', undefined, false).isComplete, 'wait for the final result');
  assert(!read('we reached barber').isComplete, 'unrelated trailing speech stays outside the passage');
  assert(!read('we reached tighter', 'We reached the fighter.').isComplete, 'a consonant change is insufficient');
  assert(!read('we reached harbor', 'We reached for the harbour.').isComplete, 'do not bridge two skips');
  assert(!read('reached harbor', 'Reached the harbour.').isComplete, 'require two actual anchors');
  assert(!read('we reached harbor', 'We reached the harbour first.').timeline[3], 'no mid-passage jump');
  assert(!read('we harbor harbor', 'We harbor a harbour.').isComplete, 'a repeat cannot finish the passage');
  const split = read('we reached');
  split.handleEvent(ev('harbor', true));
  assertEq(split.refWordStatuses(), ending.refWordStatuses(), 'committed words can corroborate a separate final');
  for (const start of [0, 3000]) {
    const a = new PassageAligner(tokenizePassage('We reached the harbour.'));
    a.handleEvent(ev('we reached', true, 1000, [
      { segment: 'we reached', startTimeMillis: 0, endTimeMillis: 1000 },
    ]));
    a.handleEvent(ev('harbor', true, 4000, [
      { segment: 'harbor', startTimeMillis: start, endTimeMillis: start + 500 },
    ]));
    assert(!a.isComplete, 'a restarted clock or a long pause cannot corroborate the ending');
  }
}

section('a noisy repeated clause without any late exact bigram');
{
  const first = 'Peter Piper picked a peck of pickled peppers. A peck of pickled peppers Peter Piper picked.';
  const reference = tokenizePassage(first +
    ' If Peter Piper picked a peck of pickled peppers, where is the peck of pickled peppers Peter Piper picked?');
  const read = (transcript: string) => {
    const a = new PassageAligner(reference);
    a.handleEvent(ev(transcript, true, 14000));
    return a;
  };
  const noisy = read('Peter Piper pickle pickle pickle peppers oh pickle pickle pepper feeder piper cake ' +
    'and fever piper pickle pickle pickle peppers wears a pack of pickle pepper feeder piper fish');
  assertEq(noisy.timeline[33]?.heardNorm, 'piper', 'later matched words stay with the final clause');
  assertEq(noisy.timeline[28]?.matchKind, 'fuzzy', 'pack is approximate evidence for peck');
  assertEq(noisy.refWordStatuses()[32], 'skipped', 'feeder is still a replacement');
  assert(!noisy.isComplete, 'the unmatched last word cannot complete the passage');
  assertEq(read(first).currentWordIndex, 16, 'a real stop leaves the final sentence unread');
  assertEq(read(first + ' My volume is not working well today.').currentWordIndex, 16,
    'unrelated speech cannot supply the missing sentence');
}

section('repeated words');
{
  const tokenized = tokenizePassage('Peter Piper picked a peck of pickled peppers. A peck of pickled peppers Peter Piper picked.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('peter piper picked a peck of pickled peppers', true, 3000));
  assertEq(a.matchedCount, 8, 'first clause fully matched');
  a.handleEvent(ev('peter piper picked a peck of pickled peppers a peck of pickled peppers peter piper picked', true, 7000));
  assertEq(a.matchedCount, 16, 'repeated words match in order');
  assert(a.isComplete, 'passage complete');
}

// ---------------------------------------------------------------------------
section('fillers: finals only, unigrams + bigrams');
{
  const tokenized = tokenizePassage('We should focus on the plan today.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  // Interim insertions never count.
  a.handleEvent(ev('um we should', false, 500));
  assertEq(a.fillerCount, 0, 'interim insertion not counted');

  a.handleEvent(ev('um we should you know focus on like the plan today', true, 4000));
  // um (unigram) + you know (bigram = 1) = 2. `like` is a DISCOURSE MARKER, not
  // a scored filler: counting it without syntax made "I like coffee" a
  // disfluency, and fillerScore hits zero at ten per minute.
  assertEq(a.fillerCount, 2, 'unigram + bigram = 2, ambiguous marker excluded');
  const fillers = a.committedInsertions.filter((i) => i.filler);
  assertEq(fillers.length, 3, 'three insertion tokens flagged (bigram flags both)');
  const markers = a.committedInsertions.filter((i) => i.discourseMarker);
  assertEq(markers.map((i) => i.norm), ['like'], 'ambiguous marker tracked separately');
  assertEq(a.discourseMarkerCount, 1, 'marker counted, never scored');
  const nonFillerWords = a.refWordStatuses().filter((s) => s === 'matched').length;
  assertEq(nonFillerWords, 7, 'reference words still matched around fillers');

  // "so" that MATCHES the reference is not a filler.
  const t2 = tokenizePassage('So we begin.');
  const b = new PassageAligner(t2);
  b.beginSegment(0);
  b.handleEvent(ev('so we begin', true, 1000));
  assertEq(b.fillerCount, 0, 'reference-matching "so" is not a filler');
}

// ---------------------------------------------------------------------------
section('a skipped phrase followed by individual final words');
{
  function read(parts: string[], pauseAt = -1, resetAt = -1) {
    const a = new PassageAligner(tokenizePassage('We should now set the deadline here.'));
    let clock = 0;
    for (const [i, text] of parts.entries()) {
      if (i === pauseAt) clock += 1800;
      if (i === resetAt) a.beginSegment(1);
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 300, confidence: 0.97,
      }));
      a.handleEvent(ev(text, true, clock, segments));
    }
    return a;
  }
  const words = ['we', 'the', 'deadline', 'here'];
  const live = read(words);
  const old = live.refWordStatuses();
  const scored = live.forScoring();
  assertEq(scored.refWordStatuses(), ['matched', 'skipped', 'skipped', 'skipped', 'matched', 'matched', 'matched'],
    'keep the three actual omissions and recover the complete trailing phrase');
  assertEq(scored.timeline[5]?.startMsInSegment, 600, 'the original clock locates the recovered word');
  assertEq(scored.committedInsertions, [], 'do not also call the ending extra speech');
  assertEq(live.refWordStatuses(), old, 'scoring leaves the live cursor alone');
  for (const a of [
    read(['we', 'the']), read(['we', 'the', 'deadlines', 'here']),
    read(['we', 'the', 'deadline'], 2), read(words, -1, 2),
  ]) assert(a.forScoring() === a, 'no new credit for isolated, approximate or interrupted speech');
}

section('the first words after a skip can look like replacements until the next callback');
{
  const passage = 'The morning fog sits low over the valley, softening every edge it touches.';
  function premature(confidence: number, cumulative = false) {
    const a = new PassageAligner(tokenizePassage(passage));
    const words = 'The morning fog sits low every edge it touches'.split(' ');
    const segments = words.map((segment, i) => ({
      segment, startTimeMillis: i * 300, endTimeMillis: (i + 1) * 300, confidence: i === 5 ? confidence : 0.95,
    }));
    a.handleEvent(ev(words.slice(0, 6).join(' '), true, 1800, segments.slice(0, 6)));
    const start = cumulative ? 0 : 6;
    a.handleEvent(ev(words.slice(start).join(' '), true, 2700, segments.slice(start)));
    return a;
  }
  for (const cumulative of [false, true]) {
    const live = premature(0.75, cumulative);
    const scored = live.forScoring();
    assertEq(live.timeline[5]?.matchKind, 'fuzzy', 'the short first result aligned every with over');
    assertEq(scored.timeline[5], null, 'put the omission on over');
    assertEq(scored.timeline[9]?.matchKind, 'exact', 'the next result locates every');
    assertEq(scored.timeline[9]?.startMsInSegment, 1500, 'keep the original time of every');
    assertEq(scored.matchedCount, live.matchedCount, 'the move cannot increase credit');
    assertEq(scored.timeline.slice(10).map(t => t?.startMsInSegment), [1800, 2100, 2400],
      'keep all surrounding anchors in place');
  }
  const weak = premature(0.749);
  assert(weak.forScoring() === weak, 'a weak reading cannot relocate a match');

  function read(options: {
    cumulative?: boolean; pause?: boolean; reranked?: boolean; repeated?: boolean; change?: boolean;
  } = {}) {
    const a = new PassageAligner(tokenizePassage(options.repeated ? passage.replace('valley', 'sits') : passage));
    const parts = ['The morning fog sits', 'softening every', options.change ? 'hedge it touches' : 'edge it touches'];
    let clock = 0;
    let segments: NonNullable<AlignerEvent['segments']> = [];
    for (const [i, text] of parts.entries()) {
      if (options.pause && i === 1) clock += 1500;
      const fresh = text.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 280, confidence: 0.95,
      }));
      segments = options.cumulative ? segments.concat(fresh) : fresh;
      a.handleEvent({
        ...ev(segments.map(s => s.segment).join(' '), true, clock, segments),
        ...(i === 1 && options.reranked ? { nativeTop: { transcript: 'something else' } } : {}),
      });
    }
    return a;
  }
  for (const cumulative of [false, true]) {
    const live = read({ cumulative });
    const scored = live.forScoring();
    assertEq(live.committedInsertions.map(t => t.substitutionMatchableIndex), [4],
      'the two-word update alone looked like a replacement for low');
    assertEq(scored.committedInsertions, [], 'the complete literal reading has no replacements');
    assertEq(scored.refWordStatuses(), [
      'matched', 'matched', 'matched', 'matched', 'skipped', 'skipped', 'skipped', 'skipped',
      'matched', 'matched', 'matched', 'matched', 'matched',
    ], 'locate exactly the four skipped words');
    assertEq(scored.timeline[8]?.startMsInSegment, 1120, 'retain the original clock after the skip');
    assertEq(live.matchedCount, 8, 'the live state is unchanged');
  }
  for (const a of [read({ pause: true }), read({ repeated: true }), read({ reranked: true }), read({ change: true })]) {
    assert(a.forScoring() === a, 'preserve the prior decision without one unique, uninterrupted first-choice reading');
  }
}

section('locate a displaced word after a skip without clearing a separate mistake');
{
  function read({
    start = 'we checked', gap = 'at the end of the day', weak = '', pause = false, resumed = false,
    rerank = false, replacement = 'fruit', last = 'or medicine was taken',
  } = {}) {
    const a = new PassageAligner(tokenizePassage(start + ' ' + gap + ' time at which food or medicine was taken'));
    let time = 0;
    for (const [i, text] of [start, 'time at which', replacement, last].entries()) {
      if (i === 1 && pause) time += 1500;
      if (i === 1 && resumed) a.beginSegment(1);
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 300, confidence: segment === weak ? 0.749 : 0.75,
      }));
      a.handleEvent({ ...ev(text, true, time, segments),
        ...(rerank && i === 2 ? { nativeTop: { transcript: 'food' } } : {}) });
    }
    return a;
  }
  const live = read();
  const result = live.forScoring();
  assertEq(live.timeline[2]?.startMsInSegment, 900, 'the short callback put at inside the skip');
  assertEq(result.timeline.map(t => t?.startMsInSegment ?? null),
    [0, 300, ...Array(6).fill(null), 600, 900, 1200, null, 1800, 2100, 2400, 2700],
    'restore the literal phrase and keep all six omissions and the changed word');
  assertEq(result.committedInsertions.map(t => [t.norm, t.substitutionMatchableIndex, t.startMsInSegment]),
    [['fruit', 11, 1500]], 'keep the separate word attempt in its spoken position');
  assertEq(live.forScoring().timeline, result.timeline, 'repeatable scoring with no change to the live anchor');
  for (const options of [
    { weak: 'time' }, { weak: 'at' }, { pause: true }, { resumed: true }, { rerank: true },
    { replacement: 'um fruit' }, { start: 'time at our station' }, { gap: 'at the end we checked' },
    { last: 'or before' },
  ]) {
    const a = read(options);
    const firstAt = a.timeline.findIndex(t => t?.heardNorm === 'at' &&
      t.startMsInSegment! >= (options.start ?? 'we checked').split(' ').length * 300);
    assert(firstAt >= 0 && a.forScoring().timeline[firstAt]?.startMsInSegment === a.timeline[firstAt]?.startMsInSegment,
      'keep the live match without two independent phrases and a single uninterrupted reading');
  }
}

section('one changed word between two phrases after a skip');
{
  function read({
    lead = 'we had', gap = 'in the morning', last = 'carried it|across the garden', heard = 'look',
    weak = '', pause = false, resumed = false, rerank = false, attemptConfidence = 0.95,
  } = {}) {
    const passage = lead + ' ' + gap + ' caught the book and carried it across the garden';
    const a = new PassageAligner(tokenizePassage(passage));
    let time = 0;
    for (const [i, text] of [lead + ' caught the', heard + ' and', ...last.split('|')].entries()) {
      if (pause && i === 1) time += 1500;
      if (resumed && i === 1) a.beginSegment(1);
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 280,
        confidence: segment === weak ? 0.74 : segment === heard ? attemptConfidence : 0.95,
      }));
      a.handleEvent({ ...ev(text, true, time, segments),
        ...(rerank && i === 1 ? { nativeTop: { transcript: 'book and' } } : {}) });
    }
    return a;
  }
  for (const heard of ['look', 'fish']) {
    const a = read({ heard });
    const live = a.timeline.slice();
    const s = a.forScoring();
    assertEq(s.timeline.map(t => t?.startMsInSegment ?? null),
      [0, 280, null, null, null, 560, 840, null, 1400, 1680, 1960, 2240, 2520, 2800],
      'the complete reading locates both copies of “the”');
    assertEq(s.committedInsertions.map(t => [t.norm, t.substitution, t.substitutionMatchableIndex, t.startMsInSegment]),
      [[heard, true, 7, 1120]], 'an approximate spelling still leaves the disputed word uncredited');
    assertEq(s.matchedCount, 10, 'count only the words heard at their own times');
    assertEq(liveProgress(s, 5500).paceWpm, 120, 'count the separate attempt exactly once for pace');
    assertEq(a.forScoring().timeline, s.timeline, 'scoring is repeatable');
    assertEq(a.timeline, live, 'the live cursor keeps its original matches');
  }
  const uncertain = { gap: 'run to the door', attemptConfidence: 0.44 };
  for (const heard of ['look', 'fish']) {
    const a = read({ heard, ...uncertain });
    const original = a.timeline.slice();
    const s = a.forScoring();
    assertEq(s.timeline.map(t => t?.startMsInSegment ?? null),
      [0, 280, null, null, null, null, 560, 840, null, 1400, 1680, 1960, 2240, 2520, 2800],
      'two confirmed phrases locate the literal words on either side of an uncertain attempt');
    assertEq(s.committedInsertions.map(t => [t.norm, t.afterMatchableIndex, t.startMsInSegment,
      !!t.substitution, t.substitutionMatchableIndex, t.firstChoiceReplacement]),
      [[heard, 7, 1120, false, undefined, undefined]], 'the weak word stays unassigned at its own time');
    const progress = liveProgress(s, 5500, undefined, a.assessmentEvidence());
    assertEq(progress.statuses[8], 'skipped', 'the uncertain word gets no credit in final feedback');
    assertEq(progress.paceWpm, 120, 'the completed reading counts the attempt once for pace');
    assertEq(a.forScoring().timeline, s.timeline, 'rechecking the two phrases is repeatable');
    assertEq(a.timeline, original, 'no change to the cursor’s committed words');
  }
  for (const options of [
    { weak: 'caught' }, { weak: 'the' }, { weak: 'and' }, { weak: 'carried' },
    { attemptConfidence: 0 }, { attemptConfidence: -1 }, { attemptConfidence: NaN },
    { pause: true }, { resumed: true }, { rerank: true }, { last: 'carried it|across the forest' },
  ]) {
    const a = read({ ...uncertain, ...options });
    assert(!a.forScoring().timeline[6], 'an uncertain attempt needs both timed phrases to resume after a gap');
  }
  const ambiguous = read({ attemptConfidence: 0.44 });
  assertEq(ambiguous.forScoring().timeline[3], ambiguous.timeline[3],
    'keep the earlier “the” when the uncertain word alone would distinguish the two gaps');
  for (const options of [
    { weak: 'caught' }, { weak: 'look' }, { weak: 'the' }, { pause: true }, { resumed: true },
    { rerank: true }, { lead: 'we caught the ball' }, { gap: 'before we had' }, { gap: 'saw the look' },
    { last: 'carried it' }, { last: 'carried it|across the forest' }, { heard: 'um look' },
  ]) {
    const live = read(options);
    const scored = live.forScoring();
    assert(!scored.committedInsertions.some(t => t.norm === 'look' && t.substitution &&
      t.substitutionMatchableIndex === (options.lead ?? 'we had').split(' ').length + 5),
      'an interruption, ambiguous skip or incomplete ending cannot relocate the disputed word');
  }
}

section('a cumulative final repeats the same reading after a skip and a word change');
{
  function read(mode: 'stable' | 'ambiguous' | 'revision' | 'timing' | 'confidence' | 'partial') {
    const gap = mode === 'ambiguous' ? 'in the shade and waited' : 'in the shade for lunch';
    const live = new PassageAligner(tokenizePassage(
      'We rested ' + gap + ' and watched the birds near the river before closing the garden gate again.',
    ));
    let clock = 0;
    const all: NonNullable<AlignerEvent['segments']> = [];
    const phrases = ['we rested', 'and watched', 'the birds near', 'the river', 'before opening', 'the garden gate', 'again'];
    for (const [i, phrase] of phrases.entries()) {
      const next = phrase.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 280, confidence: 0.95,
      }));
      all.push(...next);
      const segments = all.slice();
      if (i === phrases.length - 1) {
        if (mode === 'partial') segments.splice(0, segments.length - next.length);
        if (mode === 'revision') segments[0] = { ...segments[0], segment: 'they' };
        if (mode === 'timing') segments[0] = { ...segments[0], endTimeMillis: 270 };
        if (mode === 'confidence') segments[0] = { ...segments[0], confidence: 0.94 };
      }
      live.handleEvent(ev(segments.map(t => t.segment).join(' '), true, clock, segments));
    }
    return live;
  }
  const live = read('stable');
  const initial = live.timeline.slice();
  const scored = live.forScoring();
  assertEq(scored.refWordStatuses(), [
    'matched', 'matched', ...Array(5).fill('skipped'), ...Array(8).fill('matched'),
    'skipped', ...Array(4).fill('matched'),
  ], 'keep the gap and the separate changed word visible in a cumulative final');
  assertEq(scored.timeline[7]?.startMsInSegment, 560, 'restore the first resumed word at its own time');
  assertEq(scored.committedInsertions.map(t => [t.norm, t.substitutionMatchableIndex, t.startMsInSegment]),
    [['opening', 15, 2800]], 'count the attempt once without accepting it as closing');
  assertEq(live.forScoring().timeline, scored.timeline, 'repeated scoring preserves the same times');
  assertEq(live.timeline, initial, 'only the final feedback changes');
  for (const mode of ['ambiguous', 'revision', 'timing', 'confidence', 'partial'] as const) {
    const a = read(mode);
    assert(a.forScoring() === a, 'keep the original placement for an ambiguous or unstable reading, ' + mode);
  }
}

section('the last live match belongs to a later occurrence of the same word');
{
  const prompt = 'We decided before the meeting began everyone must draw a coat before leaving for lunch.';
  const words = ['we decided', 'everyone should draw', 'a coat before', 'leaving for lunch'];
  function read({ reference = prompt, parts = words, weak = '', pause = false, rerank = false } = {}) {
    const a = new PassageAligner(tokenizePassage(reference));
    let time = 0;
    for (const [i, text] of parts.entries()) {
      if (pause && i === 2) time += 1500;
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 300, confidence: segment === weak ? 0.42 : 0.95,
      }));
      a.handleEvent({ ...ev(text, true, time, segments),
        ...(rerank && i === 2 ? { nativeTop: { transcript: 'a goat before' } } : {}) });
    }
    return a;
  }
  const a = read();
  const live = a.timeline.slice();
  const b = a.forScoring();
  assertEq(live[2]?.startMsInSegment, 2100, 'the live cursor placed “before” at the first occurrence');
  assertEq(b.timeline.map(t => t?.startMsInSegment ?? null),
    [0, 300, ...Array(6).fill(null), 1200, 1500, 1800, 2100, 2400, 2700, 3000],
    '“draw a coat” locates the later “before” without assigning the two preceding attempts');
  assertEq(b.committedInsertions.map(t => [t.norm, t.afterMatchableIndex]), [['everyone', 1], ['should', 1]],
    'the uncertain location and the disputed word get no new credit');
  assertEq(b.matchedCount, 9, 'count the displaced match only once');
  assertEq(a.timeline, live, 'scoring leaves the live times untouched');
  assertEq(a.forScoring().timeline, b.timeline, 'stopping again preserves the same matches');
  for (const c of [
    read({ weak: 'before' }), read({ weak: 'a' }), read({ pause: true }), read({ rerank: true }),
    read({ parts: words.slice(0, 3) }), read({ parts: [...words, 'um'] }),
    read({ reference: prompt.replace('the meeting began', 'we decided') }),
  ]) assertEq(c.forScoring().timeline[2], c.timeline[2], 'keep the original match without independent timed speech');
  const early = read({ parts: ['we decided', 'before the meeting began', 'everyone should draw', 'a coat', 'leaving for lunch'] });
  assertEq(early.forScoring().timeline[11], null, 'a real skip of the second occurrence stays visible');

  const date = read({
    reference: 'We met on the ninth of April eighteen sixty five and visited the local museum with our friends.',
    parts: ['we met', 'on 9 April', '1865 and', 'visited the local museum', 'with our friends'],
  });
  assert(date.timeline[3] != null, 'the first “the” matched before resolving the date');
  assertEq(date.forScoring().timeline[3], date.timeline[3], 'a formatted date can absorb spoken words before a repeated article');

  const twice = read({
    reference: 'We agreed before work started on Monday the children should finish their homework before the sun set in winter.',
    parts: ['we agreed', 'the children', 'should finish their', 'homework before sun', 'sat in', 'winter'],
  }).forScoring();
  assertEq(twice.timeline.map(t => t?.startMsInSegment ?? null),
    [0, 300, ...Array(5).fill(null), 600, 900, 1200, 1500, 1800, 2100, 2400, null, 2700, null, 3300, 3600],
    'restore the earlier phrase without losing “sun”, filling either skip or approving “sat” for “set”');
  assertEq(twice.committedInsertions.map(t => [t.norm, t.afterMatchableIndex]), [['sat', 15]],
    'preserve the separate attempt after the second skip');
}

section('short words before a distinctive phrase after a skip');
{
  function read({ weak = '', pause = false, reranked = false, gap = 'at the end of the day' } = {}) {
    const a = new PassageAligner(tokenizePassage(
      'How on earth ' + gap + ' are we to know where the last bus turns into our street?',
    ));
    let time = 0;
    for (const [i, text] of ['how on earth are we to', 'know where', 'the last buzz', 'turns into our street'].entries()) {
      if (pause && i === 2) time += 1500;
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 300, confidence: segment === weak ? 0.6 : 0.93,
      }));
      a.handleEvent({ ...ev(text, true, time, segments),
        ...(reranked && i === 1 ? { nativeTop: { transcript: 'no where' } } : {}) });
    }
    return a;
  }
  const a = read();
  const live = a.timeline.slice();
  const scored = a.forScoring();
  assertEq(scored.timeline.map(t => t?.startMsInSegment ?? null),
    [0, 300, 600, ...Array(6).fill(null), 900, 1200, 1500, 1800, 2100, 2400, 2700, null, 3300, 3600, 3900, 4200],
    'the later phrase locates “are we to” without crediting the gap or the wrong word');
  assertEq(scored.committedInsertions.map(t => [t.norm, t.substitutionMatchableIndex, t.startMsInSegment]),
    [['buzz', 16, 3000]], 'keep the separate attempt at bus');
  assertEq(liveProgress(scored, 6000).paceWpm, 150, 'count all fifteen attempts once');
  assertEq(a.timeline, live, 'scoring leaves the live cursor in place');
  for (const b of [
    ...['are', 'we', 'to', 'know', 'buzz'].map(weak => read({ weak })),
    read({ pause: true }), read({ reranked: true }), read({ gap: 'just we to know where the last bus' }),
  ]) assert(!b.forScoring().committedInsertions.some(t => t.norm === 'buzz' && t.substitution),
    'an uncertain start, interrupted phrase or ambiguous gap cannot place the attempt');
}

section('an earlier alternative stays separate from a skipped phrase');
{
  function read({ choice = 0, weak = '', pause = false, timed = true, gap = 'before the start of the race' } = {}) {
    const a = new PassageAligner(tokenizePassage(
      'Ava told her friends ' + gap + ' how we found the route through the woods.',
    ));
    let time = 0;
    for (const [i, text] of ['ava', 'told her friends', 'how we found', 'the route', 'through the woods'].entries()) {
      if (pause && i === 2) time += 1600;
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 300, confidence: segment === weak ? 0.45 : 0.95,
      }));
      const top = segments.map((t, j) => j ? t : { ...t, segment: i === 0 ? 'eva' : 'go' });
      a.handleEvent({ ...ev(text, true, time, segments), ...(choice === i ? { nativeTop: {
        transcript: top.map(t => t.segment).join(' '), segments: timed ? top : undefined,
      } } : {}) });
    }
    return a;
  }
  const a = read();
  const live = a.timeline.slice();
  const scored = a.forScoring();
  assertEq(scored.timeline.map(t => t?.startMsInSegment ?? null),
    [0, 300, 600, 900, ...Array(6).fill(null), 1200, 1500, 1800, 2100, 2400, 2700, 3000, 3300],
    'both instances of “the” belong to the literal ending, outside the skipped phrase');
  assert(live.slice(0, 4).every((t, i) => t === scored.timeline[i]), 'preserve each earlier selection and its timing');
  assert(scored.timeline[0]?.alternativeOnly === true && scored.timeline[0].firstChoiceNorm === 'eva',
    'keep Eva as the original first choice');
  assertEq(scored.committedInsertions.length, 0, 'the recovered ending leaves no extra words');
  assertEq(a.timeline, live, 'the live cursor stays unchanged');
  for (const b of [
    ...[1, 2, 3].map(choice => read({ choice })),
    ...['her', 'friends', 'how', 'woods'].map(weak => read({ weak })),
    read({ pause: true }), read({ timed: false }), read({ gap: 'before the start of the friends' }),
  ]) assertEq(b.forScoring().timeline, b.timeline,
    'require a timed original, two strong first choices before the gap and a clear uninterrupted ending');
}

section('a spoken hesitation stays between two phrases after a skip');
{
  function read({ hesitation = 'um', weak = '', pause = false, rerank = false } = {}) {
    const passage = 'We turned behind the large wooden gate in the garden onto the narrow road before taking another path.';
    const a = new PassageAligner(tokenizePassage(passage));
    let time = 0;
    for (const part of ['we turned', 'onto the', 'narrow road', hesitation, 'before taking', 'another path']) {
      if (pause && part === hesitation) time += 1500;
      const segments = part.split(' ').map(segment => ({
        segment, startTimeMillis: time, endTimeMillis: time += 250, confidence: segment === weak ? 0.749 : 0.95,
      }));
      a.handleEvent({ ...ev(part, true, time, segments),
        ...(rerank && part === hesitation ? { nativeTop: { transcript: 'a' } } : {}) });
    }
    return a;
  }
  for (const form of ['um', 'uh']) {
    const live = read({ hesitation: form });
    const stopped = live.forScoring();
    assertEq(stopped.timeline.map(w => w?.heardNorm ?? null),
      ['we', 'turned', ...Array(8).fill(null), 'onto', 'the', 'narrow', 'road', 'before', 'taking', 'another', 'path'],
      'the short update matched the wrong copy of the, but the whole phrase locates it after the skip');
    assertEq(stopped.fillerCount, 1, 'keep the hesitation exactly once');
    assertEq(stopped.committedInsertions.map(t => [t.norm, t.afterMatchableIndex, t.startMsInSegment, t.endMsInSegment]),
      [[form, 13, 1500, 1750]], 'keep the hesitation between road and before, with its own original clock');
    assertEq(live.timeline[3]?.startMsInSegment, 750, 'final feedback never rewrites the live position');
  }
  for (const options of [{ pause: true }, { rerank: true }, { weak: 'before' }, { weak: 'road' }]) {
    const live = read(options);
    const result = live.forScoring();
    assertEq(result.timeline[3], live.timeline[3], 'do not move the anchor across uncertain or disconnected speech');
    assertEq(result.fillerCount, live.fillerCount, 'do not infer a second hesitation');
  }
}

section('short words at either edge of a phrase after a skip');
{
  function read(phrase: string, weak = '', repeat = false) {
    const lead = repeat ? 'the narrow river wound' : 'we turned';
    const ref = lead + ' behind the large wooden gate in the garden ' + phrase + ' river before taking another path';
    const live = new PassageAligner(tokenizePassage(ref));
    let ms = 0;
    for (const segment of (lead + ' ' + phrase + ' forest before taking another path').split(' ')) {
      const startTimeMillis = ms;
      const endTimeMillis = ms += 270;
      live.handleEvent(ev(segment, true, ms, [{
        segment, startTimeMillis, endTimeMillis, confidence: segment === weak ? 0.749 : 0.92,
      }]));
    }
    return live;
  }
  for (const phrase of ['on the narrow road', 'later at the']) {
    const live = read(phrase);
    const joined = live.forScoring();
    const words = phrase.split(' ');
    assertEq(joined.timeline.map(t => t?.heardNorm ?? null), [
      'we', 'turned', ...Array(8).fill(null), ...words, null, 'before', 'taking', 'another', 'path',
    ], 'one longer word locates the adjacent short words at their own times');
    assertEq(joined.committedInsertions.map(t => [t.norm, t.substitutionMatchableIndex]),
      [['forest', 10 + words.length]], 'the changed word remains a separate attempt');
    assertEq(live.timeline[3]?.heardNorm, 'the', 'the premature match stays in the live transcript');
  }
  for (const live of [
    read('on the narrow road', 'on'), read('on the narrow road', 'narrow'), read('later at the', 'at'),
    read('on the narrow road', '', true), read('on the old'),
  ]) {
    const original = live.timeline.find(t => t?.heardNorm === 'the' && t.startMsInSegment! > 0);
    assert(!!original && live.forScoring().timeline[original.matchableIndex] === original,
      'keep the earlier match when a word is weak or the longer pair is ambiguous');
  }
}

section('a short ending after a long skip');
{
  function read({
    start = 'we walk', gap = 'through the park past the little bridge towards',
    ending = 'hidden caves tonight', spoken = ending, scores = [0.5, 0.75, 0.75],
    split = false, pause = 0, resume = false, reranked = false, cumulative = false, untimed = false,
  }: {
    start?: string; gap?: string; ending?: string; spoken?: string; scores?: (number | undefined)[];
    split?: boolean; pause?: number; resume?: boolean; reranked?: boolean; cumulative?: boolean; untimed?: boolean;
  } = {}) {
    const live = new PassageAligner(tokenizePassage([start, gap, ending].join(' ')));
    const first = start.split(' ').length;
    let clock = 0;
    const segments = (start + ' ' + spoken).split(' ').map((segment, i) => {
      if (i === first) clock += pause;
      return { segment, startTimeMillis: clock, endTimeMillis: clock += 300,
        confidence: i < first ? 0.97 : scores[i - first] };
    });
    const parts = split ? [segments.slice(0, first), ...segments.slice(first).map(t => [t])] : [segments];
    for (const [i, fresh] of parts.entries()) {
      if (resume && i === 1) live.beginSegment(1);
      const part = cumulative ? segments.slice(0, first + i) : fresh;
      live.handleEvent({
        ...ev(part.map(t => t.segment).join(' '), true, part.at(-1)!.endTimeMillis, untimed ? undefined : part),
        ...(reranked && i === 0 ? { nativeTop: { transcript: 'another reading' } } : {}),
      });
    }
    return live;
  }
  for (const split of [false, true]) {
    const live = read({ split });
    const scored = live.forScoring();
    assertEq(scored.refWordStatuses(), ['matched', 'matched', ...Array(8).fill('skipped'),
      'matched', 'matched', 'matched'], 'all and only the skipped words remain flagged');
    assertEq(scored.timeline[10]?.startMsInSegment, 600, 'the ending keeps its original clock');
    assertEq(scored.committedInsertions, [], 'the ending cannot count as extra speech as well');
    assertEq(live.matchedCount, 2, 'do not advance the live cursor before Stop');
  }
  for (const ending of ['side by side', 'of a bay']) {
    assertEq(read({ ending, scores: [0.9, 0.9, 0.9] }).forScoring().matchedCount, 5,
      'short and repeated words require strong support throughout the ending');
  }
  const strong = [0.75, 0.75, 0.75, 0.75];
  for (const ending of ['swim like a fish', 'do you know better']) {
    const live = read({ ending, scores: strong });
    const counts = [live.fillerCount, live.discourseMarkerCount];
    assertEq(counts, ending.includes('like') ? [0, 1] : [1, 0], 'the live aside blocks the ending');
    const result = live.forScoring();
    assertEq(result.timeline.slice(2).map(t => t?.startMsInSegment ?? null),
      [...Array(8).fill(null), 600, 900, 1200, 1500], 'keep the skip and place the entire literal ending');
    assertEq([result.fillerCount, result.discourseMarkerCount, result.committedInsertions.length],
      [0, 0, 0], 'the written phrase is neither a hesitation nor an aside');
    assertEq([live.fillerCount, live.discourseMarkerCount], counts, 'only Stop can revise the count');
  }
  for (const options of [
    { ending: 'like another story' }, { ending: 'take my word well' },
    { scores: [0.749, 1, 1, 1] }, { scores: [1, 0.749, 1, 1] }, { scores: [1, 1, 0.749, 1] },
    { spoken: 'swim um like a fish' }, { pause: 1500 }, { reranked: true },
  ]) {
    const live = read({ ending: 'swim like a fish', scores: strong, ...options });
    assert(live.forScoring() === live, 'keep genuine extras and require strong first choices around a marker');
  }
  assertEq(read({ ending: 'swim like a fish', scores: strong, split: true }).forScoring().matchedCount, 6,
    'the surrounding words can arrive in different callbacks');
  for (const split of [false, true]) {
    for (const [written, heard] of [['nineteenth', '19th'], ['19th', 'nineteenth'], ['second', '2nd']]) {
      const live = read({ ending: 'the ' + written + ' century', spoken: 'the ' + heard + ' century', split });
      const scored = live.forScoring();
      assertEq(scored.refWordStatuses().slice(2), [...Array(8).fill('skipped'), 'matched', 'matched', 'matched'],
        'an ordinal written either way locates the ending after a skip');
      assertEq(scored.timeline[11]?.heardNorm, heard, 'keep the actual recognizer spelling');
      assertEq(scored.timeline[11]?.startMsInSegment, 900, 'keep the original ordinal timing');
    }
    for (const [written, heard] of [
      ['nineteenth', '19'], ['nineteenth', '90th'], ['twenty', '20%'], ['twenty', '2.0'], ['20%', '20'],
    ]) {
      const stopped = read({ ending: 'the ' + written + ' entry', spoken: 'the ' + heard + ' entry', split });
      assertEq(stopped.forScoring().timeline[11], null, 'a different value or unit cannot fill the gap');
    }
  }
  for (const live of [
    read({ scores: [0.499, 0.75, 0.75] }), read({ scores: [0.5, 0.75, 0.749] }),
    read({ scores: [1.1, 0.95, 0.95] }), read({ scores: [undefined, 0.95, 0.95] }),
    read({ ending: 'side by side', scores: [0.9, 0.9, 0.899] }),
    read({ pause: 1500 }), read({ split: true, resume: true }), read({ reranked: true }),
    read({ spoken: 'hidden caves later' }), read({ spoken: 'hidden caves' }),
    read({ start: 'we walk hidden caves tonight and go' }),
    read({ gap: 'through the park past the little bridge walk' }),
  ]) assert(live.forScoring() === live, 'do not force an uncertain ending or an ambiguous skip');

  const changed = { ending: 'smooth gray stones', spoken: 'smooth green stones', scores: [0.75, 0.99, 0.75] };
  for (const split of [false, true]) {
    const live = read({ ...changed, split });
    const scored = live.forScoring();
    assertEq(scored.refWordStatuses().slice(2), [...Array(8).fill('skipped'), 'matched', 'skipped', 'matched'],
      'recover the two exact anchors and leave the disputed word unmatched');
    assertEq(scored.timeline.slice(-3).map(t => t?.startMsInSegment ?? null), [600, null, 1200],
      'only the literal words get timestamps');
    assertEq(scored.committedInsertions.map(t => [t.norm, t.afterMatchableIndex]), [['green', 10]],
      'keep the different word at its actual position');
    assertEq(live.committedInsertions.length, 3, 'the cursor still has its original extras');
    assertEq(live.matchedCount, 2, 'scoring leaves earlier progress alone');
  }
  for (const options of [
    { scores: [0.749, 1, 0.8] }, { scores: [undefined, 1, 1] }, { scores: [1, 1, 1.01] },
    { pause: 1500 }, { untimed: true }, { reranked: true }, { split: true, resume: true },
    { split: true, cumulative: true }, { spoken: 'smooth um stones' }, { spoken: 'smooth green hills' },
    { start: 'smooth blue stones we walk' }, { ending: 'smooth gray smooth', spoken: 'smooth green smooth' },
  ]) {
    const live = read({ ...changed, ...options });
    assert(live.forScoring() === live, 'two distinct, reliable first choices must locate one uninterrupted ending');
  }
}

section('locate speech when short final updates never reached the first anchor');
{
  const passage = 'The small team met just after six. Write down goats before you say goodbye.';
  function read(options: {
    reference?: string; speech?: string; weak?: string; pause?: boolean; resume?: boolean;
    rerank?: boolean; cumulative?: boolean; pending?: boolean;
  } = {}) {
    const live = new PassageAligner(tokenizePassage(options.reference ?? passage));
    let clock = 0;
    const segments = (options.speech ?? 'write down coats before you say').split(' ').map(segment => {
      if (options.pause && segment === 'before') clock += 1500;
      return { segment, startTimeMillis: clock, endTimeMillis: clock += 300,
        confidence: segment === options.weak ? 0.749 : 0.75 };
    });
    for (const [i, part] of segments.entries()) {
      if (options.resume && i === 3) live.beginSegment(1);
      const words = options.cumulative ? segments.slice(0, i + 1) : [part];
      live.handleEvent({
        ...ev(words.map(w => w.segment).join(' '), true, part.endTimeMillis, words),
        ...(options.rerank && !i ? { nativeTop: { transcript: 'ride' } } : {}),
      });
    }
    if (options.pending) live.handleEvent(ev('goodbye', false, clock + 300));
    return live;
  }
  for (const cumulative of [false, true]) {
    const live = read({ cumulative });
    const scored = live.forScoring();
    assertEq(live.matchedCount, 0, 'the live cursor never acquired a position');
    assertEq(scored.timeline.flatMap(t => t ? [[t.matchableIndex, t.startMsInSegment]] : []),
      [[7, 0], [8, 300], [10, 900], [11, 1200]], 'only two independent timed pairs restore the reading');
    assertEq(scored.committedInsertions.map(t => [t.norm, t.afterMatchableIndex]), [['coats', 8], ['say', 11]],
      'keep the disputed word and a lone ending out of the two pairs');
    assertEq(scored.refWordStatuses().slice(0, 7), Array(7).fill('skipped'), 'no credit for the unread opening');
    assertEq(scored.refWordStatuses()[9], 'skipped', 'a fuzzy swap between the pairs earns no credit');
    assertEq(live.committedInsertions.length, 6, 'scoring never rewrites the live events');
    assertEq(live.forScoring().timeline, scored.timeline, 'the correction can be replayed');
  }
  for (const live of [
    read({ weak: 'you' }), read({ pause: true }), read({ resume: true }),
    read({ pending: true }), read({ rerank: true }), read({ reference: passage + ' Write down.' }),
    read({ speech: 'write down coats before' }), read({ speech: 'write down coats before you say um' }),
  ]) assert(live.forScoring() === live, 'one reliable pair or an interrupted reading cannot establish a position');
}

section('a skipped opening followed by the complete literal ending');
{
  const opening = 'We passed an empty office near the pier.';
  const ending = 'Several lamps shone brightly.';
  function read({
    start = opening, tail = ending, weak = false, pause = 0, words = 'several lamps shone brightly',
    reranked = false, together = false, middle = 0.75, last = 0.75,
  } = {}) {
    const live = new PassageAligner(tokenizePassage(start + ' ' + tail));
    let ms = 0;
    const segments = words.split(' ').map((segment, i, all) => {
      if (i === 2) ms += pause;
      let confidence = weak && i === 1 ? 0.749 : 0.75;
      if (i === 2) confidence = middle;
      if (i === all.length - 1) confidence = last;
      return { segment, startTimeMillis: ms, endTimeMillis: ms += 320, confidence };
    });
    if (together) live.handleEvent(ev(words, true, ms + 80, segments));
    else for (const [i, word] of segments.entries()) {
      live.handleEvent({
        ...ev(word.segment, true, word.endTimeMillis + 80, [word]),
        ...(i === 1 && reranked ? { nativeTop: { transcript: 'lambs', segments: [{ ...word, segment: 'lambs' }] } } : {}),
      });
    }
    return live;
  }
  const live = read();
  const scored = live.forScoring();
  assertEq(live.matchedCount, 0, 'the live cursor did not reach the ending');
  assertEq(scored.refWordStatuses(), [...Array(8).fill('skipped'), ...Array(4).fill('matched')],
    'only the words actually heard receive credit');
  assertEq(scored.timeline.slice(-4).map(t => [t?.startMsInSegment, t?.endMsInSegment]),
    [[0, 320], [320, 640], [640, 960], [960, 1280]], 'retain each first-choice interval');
  assertEq(scored.committedInsertions, [], 'the ending is not also extra speech');
  assertEq(scored.timeline, live.forScoring().timeline, 'repeatable correction');
  for (const uncertain of [
    read({ weak: true }), read({ pause: 1500 }), read({ reranked: true }),
    read({ words: 'several lamps shone' }), read({ words: 'several stamps shone brightly' }),
    read({ tail: ending + ' It was late.' }),
  ]) assertEq(uncertain.forScoring().matchedCount, 0, 'an uncertain or incomplete ending cannot force a match');
  const repeated = read({ start: ending });
  assertEq(repeated.forScoring().refWordStatuses().slice(-4), Array(4).fill('unspoken'),
    'the same words at the start can explain an early stop');
  const aligned = read({ start: 'By then.', together: true });
  assertEq(aligned.matchedCount, 4, 'these words already have their own positions');
  assert(aligned.forScoring() === aligned, 'keep an already aligned final and its arrival time');

  const uncertain = {
    start: 'The three boys sat still.', tail: 'Bright lamps kept the streets safe.',
    words: 'bright lamps kept the streets safe', last: 0.333,
  };
  const shifted = read(uncertain);
  const recovered = shifted.forScoring();
  assertEq(shifted.matchedCount, 1, 'the live cursor placed “the” in the opening');
  assertEq(recovered.refWordStatuses(), [...Array(5).fill('skipped'), ...Array(5).fill('matched'), 'unspoken'],
    'locate the strong phrase without approving the weak final word');
  assertEq(recovered.currentWordIndex, 10, 'the uncertain ending stays incomplete');
  assert(!recovered.isComplete, 'the preceding words cannot finish the reading');
  assertEq(recovered.committedInsertions.map(t => [t.norm, t.afterMatchableIndex, t.startMsInSegment, t.endMsInSegment]),
    [['safe', 9, 1600, 1920]], 'preserve the last attempt at the corrected position');
  assertEq(shifted.forScoring().timeline, recovered.timeline, 'checking the timing again is stable');
  for (const options of [{ weak: true }, { last: 0 }, { last: -1 }, { last: 1.1 }, { pause: 1500 }]) {
    assertEq(read({ ...uncertain, ...options }).forScoring().matchedCount, 1,
      'an uncertain opening pair, invalid score or break cannot locate this phrase');
  }
  const present = read({ words: 'several lamps shone brightly tonight', tail: 'Several lamps shone brightly tonight.', last: 0.333 });
  assertEq(present.matchedCount, 0, 'no individual callback located the ending');
  assertEq(present.forScoring().matchedCount, 5, 'preserve a final word the usual replay already recognized');

  const twoPairs = { ...uncertain, middle: 0.5 };
  const delayed = read(twoPairs);
  const earlier = JSON.stringify([delayed.timeline, delayed.committedInsertions]);
  const pairs = delayed.forScoring();
  assertEq(pairs.timeline.flatMap(t => t ? [[t.matchableIndex, t.startMsInSegment]] : []),
    [[5, 0], [6, 320], [8, 960], [9, 1280]], 'locate bright lamps and the streets independently');
  assertEq(pairs.committedInsertions.map(t => [t.norm, t.afterMatchableIndex, t.startMsInSegment, t.endMsInSegment]),
    [['kept', 6, 640, 960], ['safe', 9, 1600, 1920]], 'keep both uncertain attempts in time order');
  const progress = liveProgress(pairs, 1920, undefined, delayed.assessmentEvidence());
  assertEq(progress.statuses, [...Array(5).fill('skipped'), 'matched', 'matched', 'skipped', 'matched', 'matched', 'unspoken'],
    'pace recovery does not give the uncertain word credit or complete the reading');
  assertEq(pairs.matchedCount, 4, 'exactly four words restored');
  assertEq(delayed.forScoring().timeline, pairs.timeline, 'the same pairs are found on replay');
  assertEq(JSON.stringify([delayed.timeline, delayed.committedInsertions]), earlier, 'leave live timing and cursor intact');
  assertEq(read({ ...twoPairs, last: 0.75 }).forScoring().timeline.at(-1)?.startMsInSegment,
    1600, 'preserve an independently confirmed last word');
  for (const options of [{ middle: 0.499 }, { weak: true }, { pause: 1500 }, { reranked: true }]) {
    assertEq(read({ ...twoPairs, ...options }).forScoring().matchedCount, 1,
      'a missing or unreliable anchor cannot place both phrases');
  }
  const repeatedPair = read({ ...twoPairs, start: 'The streets were dark.' });
  assertEq(repeatedPair.forScoring().matchedCount, 2, 'a repeated second pair cannot locate the ending');
  const connector = read({ ...twoPairs, tail: 'Bright lamps and the streets glowed.', words: 'bright lamps and the streets glowed' });
  assertEq(liveProgress(connector.forScoring(), 1920, undefined, connector.assessmentEvidence()).statuses[7],
    'unspoken', 'do not create neighbours that would approve a weak connector');
  const incomplete = read({ ...twoPairs, last: 0.75, tail: 'Four tiny puppies ran behind the house.',
    words: 'four tiny puppies ran behind the house' });
  assertEq(incomplete.forScoring().refWordStatuses().at(-1), 'unspoken',
    'an uncertain middle word cannot promote an unplaced final word');
}

section('recover first-choice phrases after a dropout without replacing other final decisions');
{
  const reference = 'Every morning we walk to the office and meet our friends there.';
  function read(parts: string[], options: {
    passage?: string; pause?: number; interrupt?: number; rerank?: number; confidence?: number | null;
    weakAt?: number[];
  } = {}) {
    const live = new PassageAligner(tokenizePassage(options.passage ?? reference));
    let clock = 0;
    for (const [i, text] of ['every morning', ...parts].entries()) {
      if (i === options.pause) clock += 1500;
      if (i === options.interrupt) live.beginSegment(1);
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 250,
        confidence: !(options.weakAt ?? [1]).includes(i) ? 0.98 :
          options.confidence === null ? undefined : options.confidence ?? 0.75,
      }));
      const reranked = i === 0 || i === options.rerank;
      live.handleEvent({ ...ev(text, true, clock, segments),
        ...(reranked ? { nativeTop: { transcript: i ? 'often' : 'heavy morning' } } : {}) });
    }
    return live;
  }
  const live = read(['office', 'and', 'meet', 'her', 'friends', 'there']);
  const before = JSON.stringify([live.timeline, live.committedInsertions, live.refWordStatuses()]);
  const result = live.forScoring();
  assertEq(result.refWordStatuses(), ['matched', 'matched', 'skipped', 'skipped', 'skipped', 'skipped',
    'matched', 'matched', 'matched', 'skipped', 'matched', 'matched'], 'only literal pairs earn credit');
  assertEq(result.timeline.slice(0, 2), live.timeline.slice(0, 2), 'earlier alternative evidence stays intact');
  assertEq(result.matchedCount, 7, 'overlapping pairs count the shared word once');
  assertEq(result.timeline[6]?.confidence, 0.75, 'keep the native confidence at the threshold');
  assertEq(result.timeline[6]?.startMsInSegment, 500, 'keep the native start time');
  assertEq(result.timeline[6]?.atActiveMs, 750, 'keep the original event time');
  assertEq(result.committedInsertions.map(i => [i.norm, i.afterMatchableIndex]), [['her', 8]],
    'the remaining extra follows the restored phrase');
  assertEq(JSON.stringify([live.timeline, live.committedInsertions, live.refWordStatuses()]), before,
    'stopping does not change the live state');
  assertEq(live.forScoring().timeline, result.timeline, 'repeated scoring is stable');
  const pair = ['office', 'and'];
  const number = read(['2', 'visitors'], { passage: 'Every morning we walk to the two visitors.' });
  assertEq(number.forScoring().timeline.slice(-2).map(w => w?.heardNorm), ['2', 'visitors'],
    'the same number can also anchor an isolated first-choice pair');
  for (const a of [
    read(['office']), read(['offices', 'and']), read(['to', 'the']), read(['friends', 'there', ...pair]),
    read([...pair, ...pair]), read([...pair, 'um']), read([...pair, 'well']),
    read(pair, { confidence: 0.749 }), read(pair, { confidence: null }), read(pair, { confidence: 2 }),
    read(pair, { pause: 1 }), read(pair, { pause: 2 }), read(pair, { interrupt: 2 }), read(pair, { rerank: 1 }),
    read(pair, { passage: reference + ' The office and street are empty.' }),
  ]) assert(a.forScoring() === a, 'require an unambiguous first-choice phrase inside a single uninterrupted gap');

  const clause = ['office', 'and', 'meet'];
  const weakLink = { weakAt: [2], confidence: 0.42 };
  const resumed = read(clause, weakLink);
  const scored = resumed.forScoring();
  assertEq(scored.refWordStatuses().slice(2, 9), [
    'skipped', 'skipped', 'skipped', 'skipped', 'matched', 'matched', 'matched',
  ], 'two confident words locate a weaker literal connector without filling in the skipped clause');
  assertEq(scored.timeline[7]?.confidence, 0.42, 'preserve the lower native confidence');
  assertEq(scored.timeline[7]?.endMsInSegment, 1000, 'the connector keeps its timestamp');
  assertEq(resumed.matchedCount, 2, 'the live cursor does not jump when scoring restores a phrase');
  const long = read(['office', 'and', 'our', 'friends'], {
    passage: reference.replace('meet ', ''), weakAt: [2, 3], confidence: 0.55,
  }).forScoring();
  assertEq(long.matchedCount, 6, 'a four-word first choice can locate two weaker words');
  const repetition = read(['office', 'meet', 'us', 'at', 'school'], {
    passage: 'Every morning we walk to the office, meet us at at school.',
  }).forScoring();
  assertEq(repetition.refWordStatuses().slice(6), ['matched', 'matched', 'matched', 'skipped', 'matched', 'matched'],
    'keep unambiguous pairs on both sides of a repeated word without counting it twice');
  const passage = 'Every morning we walk across town and stop at the little shop near the old station before heading home.';
  const tail = ['before', 'heading', 'home'];
  const extended = read(['zebra', 'cactus', ...tail], { passage }).forScoring();
  assertEq(extended.matchedCount, 5, 'two more timed words extend the search by exactly two positions');
  assertEq(extended.committedInsertions.map(t => t.norm), ['zebra', 'cactus'],
    'unrelated speech supplies distance but cannot fill the gap');
  assertEq(extended.timeline[16]?.startMsInSegment, 1000, 'the recovered phrase keeps the actual audio location');
  const competing = read(['zebra', 'cactus', 'office', 'at', 'school', 'today'], {
    passage: 'Every morning we walk across town and stop at the little shop office at noon at school today.',
  }).forScoring();
  assertEq(competing.timeline[12]?.heardNorm, 'office', 'distant competing phrases keep the earlier local match');
  assertEq(competing.timeline[13]?.heardNorm, 'at', 'the first copy retains its evidence');
  assertEq(competing.timeline[15], null, 'do not assign that same token to the second copy');
  for (const a of [
    read(['zebra', ...tail], { passage }),
    read(['zebra', 'cactus', 'before', 'heading'], { passage }),
    read(['zebra', 'cactus', ...tail], { passage, pause: 3 }),
    read(['zebra', 'cactus', ...tail], { passage: passage + ' Before heading home.' }),
  ]) assert(a.forScoring() === a, 'a distant phrase needs sufficient uninterrupted speech and one unique location');
  for (const extra of ['um', 'well']) {
    const stopped = read([extra, ...clause], { weakAt: [3], confidence: 0.4 });
    const restored = stopped.forScoring();
    assertEq(restored.matchedCount, 5, 'resume after a separately recognized ' + extra);
    assertEq(restored.committedInsertions, stopped.committedInsertions.slice(0, 1),
      'restore only later speech without relocating ' + extra);
    assertEq([restored.fillerCount, restored.discourseMarkerCount], [stopped.fillerCount, stopped.discourseMarkerCount],
      'keep event classification and totals');
  }
  for (const a of [
    read(clause, { ...weakLink, confidence: null }), read(clause, { ...weakLink, confidence: -1 }),
    read(clause, { ...weakLink, confidence: 2 }), read(clause, { ...weakLink, weakAt: [1, 2] }),
    ...['bag', 'back', 'not'].map(word => read(['office', word, 'meet'], {
      ...weakLink, passage: reference.replace('and', word),
    })),
    read(clause, { ...weakLink, rerank: 2 }), read(clause, { ...weakLink, pause: 2 }),
    read(clause, { ...weakLink, interrupt: 3 }), read(['office', 'or', 'meet'], weakLink),
    read(clause, { ...weakLink, passage: reference + ' We pass the office and meet again.' }),
    read([...clause, 'um'], weakLink), read([...clause, 'well'], weakLink),
    read(['office', 'and', 'meet', 'office', 'and', 'meet'], { weakAt: [2, 5], confidence: 0.42 }),
  ]) assert(a.forScoring() === a, 'do not use uncertain, repeated, interrupted or relabeled evidence');

  const route = 'Every morning we walk to the station past blue gates.';
  const ending = ['station', 'past', 'blue', 'gates'];
  const partial = { passage: route, weakAt: [2, 4], confidence: 0.45 };
  const stranded = read(ending, partial);
  const found = stranded.forScoring();
  assertEq(found.refWordStatuses().slice(2), [
    'skipped', 'skipped', 'skipped', 'skipped', 'matched', 'skipped', 'matched', 'unspoken',
  ], 'a unique four-word phrase locates its two confident words without approving either weak word');
  assertEq(found.committedInsertions.map(t => [t.norm, t.afterMatchableIndex]),
    [['past', 6], ['gates', 8]], 'uncertain words keep their order and remain available to assessment');
  assertEq(found.timeline[8]?.startMsInSegment, 1000, 'keep the timestamp of the second confident word');
  assertEq(found.matchedCount, 4, 'context alone does not increase the matched count');
  assertEq(stranded.currentWordIndex, 2, 'the last weak word does not advance the live cursor');
  assertEq(stranded.forScoring().timeline, found.timeline, 'partial recovery is idempotent');
  for (const a of [
    read(ending.slice(0, 3), partial), read(ending, { ...partial, weakAt: [1, 2, 4] }),
    read(ending, { ...partial, confidence: null }), read(ending, { ...partial, rerank: 2 }),
    read(ending, { ...partial, pause: 3 }), read(ending, { ...partial, interrupt: 4 }),
    read(ending, { ...partial, passage: route + ' Station past blue gates.' }),
    read([...ending, 'um'], partial), read([...ending, 'well'], partial),
    read(['station', 'in', 'town', 'now'], {
      passage: 'Every morning we walk to the station in town now.', weakAt: [1, 3], confidence: 0.45,
    }),
  ]) assert(a.forScoring() === a, 'partial credit needs four unique timed first choices and a confident distinctive word');
}

section('a timed filler at a final phrase boundary');
{
  const passage = tokenizePassage('We need the check you know we should run.');
  const times = (text: string, offset: number) => text.split(' ').map((segment, i) => ({
    segment, confidence: 0.97, startTimeMillis: (offset + i) * 250, endTimeMillis: (offset + i + 1) * 250,
  }));
  const left = 'we need you know';
  const right = 'the check you know we should run';
  const read = (first: string, rest: string, cumulative = false) => {
    const a = new PassageAligner(passage);
    const head = times(first, 0);
    a.handleEvent(ev(first, true, head.length * 250, head));
    a.handleEvent(ev('the wrong', false, 1520));
    const tail = cumulative ? first + ' ' + rest : rest;
    a.handleEvent(ev(tail, true, 3000, times(tail, cumulative ? 0 : head.length)));
    return a;
  };
  for (const cumulative of [true, false]) {
    for (const [first, rest] of [[left, right], ['we need you', 'know ' + right]]) {
      const live = read(first, rest, cumulative);
      const old = live.refWordStatuses();
      const scored = live.forScoring();
      assertEq(scored.matchedCount, 9, 'the completed reading accounts for each word');
      assertEq(scored.fillerCount, 1, 'only the extra copy is a hesitation');
      assertEq(scored.committedInsertions.map(i => [i.norm, i.afterMatchableIndex]),
        [['you', 1], ['know', 1]], 'the earlier copy is the extra phrase');
      assertEq(scored.timeline[2]?.startMsInSegment, 1000, 'the first word after the hesitation keeps its timing');
      assertEq(scored.timeline[2]?.confidence, 0.97, 'the original confidence stays with its word');
      assertEq(live.refWordStatuses(), old, 'scoring leaves the live frontier alone');
    }
  }
  const literal = read('we need the check you', 'know we should run');
  assertEq(literal.forScoring().fillerCount, 0, 'a literal phrase is never charged');
  const missing = read(left, 'the check you know we run');
  assert(missing.forScoring() === missing, 'a real omission prevents reinterpreting the passage');
  const interim = read(left, right);
  interim.handleEvent(ev('more', false, 4000));
  assert(interim.forScoring() === interim, 'a pending interim is not discarded');
  const paused = read(left, right);
  paused.beginSegment(1);
  assert(paused.forScoring() === paused, 'never join across recordings');
  for (const event of [
    ev(right, true, 3000), ev(right, true, 3000, times(right, 0)),
    ev(right + ' twice', true, 3000, times(right, 4)),
    ev(right.replace('should', 'cannot'), true, 3000, times(right, 4)),
    ev(left + ' ' + right, true, 3000, times(left + ' ' + right, 0).map(t => ({ ...t, confidence: 0.3 }))),
    { ...ev(right, true, 3000, times(right, 4)), nativeTop: { transcript: 'the check we know we should run' } },
  ]) {
    const live = new PassageAligner(passage);
    live.handleEvent(ev(left, true, 1000, times(left, 0)));
    live.handleEvent(event);
    assert(live.forScoring() === live, 'require complete matching timestamps, a single clock and first choices');
    live.reset();
    assertEq(live.forScoring().matchedCount, 0, 'reset forgets the previous take');
  }
}

section('an isolated filler can be split even when a later word is missing');
{
  const reference = 'The morning fog sits low beneath the trees.';
  function split(parts: string[], options: { gap?: number; rerank?: number; reference?: string } = {}) {
    const live = new PassageAligner(tokenizePassage(options.reference ?? reference));
    let clock = 0;
    for (const [i, text] of parts.entries()) {
      if (i) clock += options.gap ?? 0;
      const segments = text.split(' ').map(segment => ({
        segment, confidence: 0.9, startTimeMillis: clock, endTimeMillis: clock += 260,
      }));
      live.handleEvent({ ...ev(text, true, clock, segments),
        nativeTop: i === options.rerank ? { transcript: 'other words' } : undefined });
    }
    return live;
  }
  for (const phrase of ['you know', 'you no', 'i mean', 'kind of', 'sort of']) {
    const [a, b] = phrase.split(' ');
    const live = split(['the morning fog ' + a, b + ' sits low the trees']);
    const scored = live.forScoring();
    assertEq(scored.fillerCount, 1, 'count both halves as one event for ' + phrase);
    assertEq(scored.committedInsertions.map(t => [t.norm, t.afterMatchableIndex, t.filler]),
      [[a, 2, true], [b, 2, true]], 'the two extras retain their location');
    assertEq(scored.timeline, live.timeline, 'keep all word times including the gap');
    assertEq(scored.refWordStatuses()[5], 'skipped', 'do not clear the later omission');
    assertEq(live.fillerCount, 0, 'the live count is unchanged');
    assert(live.committedInsertions.every(t => !t.filler), 'do not mutate the original extras');
    assertEq(live.forScoring().fillerCount, 1, 'repeatable Stop calculation');
  }
  const parts = ['the morning fog you', 'know sits low the trees'];
  const multiple = split(['the morning fog you', 'know sits low you', 'know beneath trees']);
  assertEq(multiple.forScoring().fillerCount, 2, 'two independent pairs have separate anchors');
  const interrupted = split(parts);
  interrupted.beginSegment(1);
  const interim = split(parts);
  interim.handleEvent(ev('and', false, 3000));
  for (const live of [
    interrupted, interim, split(parts, { gap: 1500 }), split(parts, { gap: -10 }),
    split(parts, { rerank: 0 }), split(parts, { rerank: 1 }),
    split(parts, { reference: 'The morning fog you know sits low beneath the trees.' }),
    split([parts[0], 'know more sits low the trees']), split([parts[0], 'know']),
    split([parts[0], 'know runs low the trees']),
  ]) assertEq(live.forScoring().fillerCount, 0, 'require two isolated first choices between exact neighbours');
}

// ---------------------------------------------------------------------------
section('repeated words at a timed phrase boundary');
{
  function read(rest: string) {
    const a = new PassageAligner(tokenizePassage('We gazed and gazed together.'));
    let tick = 0;
    for (const text of ['we gazed gazed', rest]) {
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: 250 * tick, endTimeMillis: 250 * ++tick,
      }));
      a.handleEvent(ev(text, true, tick * 250, segments));
    }
    return a;
  }
  const live = read('and gazed together');
  const complete = live.forScoring();
  assertEq(complete.matchedCount, 5, 'a repeated gazed does not skip the connector that followed');
  assertEq(complete.timeline[2]?.startMsInSegment, 750, 'use the actual connector time');
  assertEq(complete.committedInsertions.map(i => i.norm), ['gazed'], 'keep the extra word');
  assertEq(complete.fillerCount, 0, 'a repeat is not a filler');
  const skip = read('together');
  assertEq(skip.forScoring().refWordStatuses()[2], 'skipped', 'the missing connector stays skipped');
  for (const rest of ['we gazed together', 'and grazed together', 'another and gazed together']) {
    const different = read(rest);
    assert(different.forScoring() === different, 'an unrelated insertion or fuzzy word blocks reassignment');
  }
}

// ---------------------------------------------------------------------------
section('a complete pair split across recognition updates');
{
  function split(first: string, second: string, confidence = 0.96, pause = 0, reference = 'Coat and goat.') {
    const a = new PassageAligner(tokenizePassage(reference));
    let clock = 0;
    for (const text of [first, second]) {
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 300, confidence,
      }));
      a.handleEvent(ev(text, true, clock, segments));
      clock += pause;
    }
    return a;
  }
  for (const [first, second, missed] of [
    ['goat', 'and goat', 0], ['goat and', 'goat', 0], ['coat', 'and coat', 2], ['coat and', 'coat', 2],
  ] as const) {
    const a = split(first, second);
    const b = a.forScoring();
    assertEq(b.refWordStatuses()[missed], 'skipped', 'a repeated drill word is not the other word');
    assertEq(b.committedInsertions.map(i => i.substitutionMatchableIndex), [missed],
      'the spoken replacement keeps its correct reference position');
    assertEq(b.committedInsertions[0]?.startMsInSegment, 300 * missed, 'time of the actual attempt');
    assertEq(b.timeline[2 - missed]?.heardNorm, missed ? 'coat' : 'goat', 'the correct side stays matched');
  }
  for (const a of [
    split('coat and', 'goat'), split('goat and', 'goat', 0.3), split('goat', 'and goat', 0.96, 1600),
    split('goat', 'and goat again', 0.96, 0, 'Coat and goat again.'),
    split('goat', 'or goat'), split('goat', 'goat'),
  ]) assert(a.forScoring() === a, 'leave clean, uncertain, paused and incomplete pairs alone');
}

// ---------------------------------------------------------------------------
section('a hesitation fused to the next word');
{
  const a = new PassageAligner(tokenizePassage('An important decision'));
  a.beginSegment(0);
  a.handleEvent(ev('An umimportant decision', false, 1000));
  assertEq(a.fillerCount, 0, 'interims do not create extra speech');
  a.handleEvent(ev('An umimportant decision', true, 1500));
  assertEq(a.matchedCount, 3, 'retain the full reference');
  assertEq(a.fillerCount, 1, 'the literal extra prefix is a hesitation');
  assertEq(a.committedInsertions[0]?.afterMatchableIndex, 0, 'place the hesitation before the word');
  for (const text of ['An umbrella opens', 'An important decision', 'The stadium opens']) {
    const clean = new PassageAligner(tokenizePassage(text));
    clean.beginSegment(0);
    clean.handleEvent(ev(text, true, 1500));
    assertEq(clean.fillerCount, 0, 'ordinary vocabulary stays clear');
  }
}

section('an injected filler shares a word with the reference');
{
  const a = new PassageAligner(tokenizePassage('You draft a fix you know will work.'));
  a.handleEvent(ev('you you know draft a fix you know will work', true, 4000));
  assertEq(a.fillerCount, 1, 'only the extra phrase counts');
  assertEq(a.committedInsertions.map(i => [i.norm, i.afterMatchableIndex]),
    [['you', 0], ['know', 0]], 'both tokens belong after the first You');
  assertEq(a.matchedCount, 8, 'the reference phrase still matches');

  // The first "you" forms a strong phrase with "state". Only "built"
  // in a subsequent final gives the second "you" enough right context.
  for (const end of ['you', 'you know', 'you know you', 'you know you had']) {
    const live = new PassageAligner(tokenizePassage('State you had built up.'));
    const words = 'state you know you had built up'.split(' ');
    const cut = end.split(' ').length + 1;
    let i = 0;
    for (const phrase of [words.slice(0, cut), words.slice(cut)]) {
      const segments = phrase.map(segment => ({
        segment, startTimeMillis: 250 * i, endTimeMillis: 250 * ++i,
      }));
      live.handleEvent(ev(phrase.join(' '), true, 250 * i, segments));
    }
    const complete = live.forScoring();
    assertEq(complete.fillerCount, 1, 'the extra pair counts once before "you had"');
    assertEq(complete.timeline[1]?.startMsInSegment, 750, 'the second "you" belongs to the passage');
  }
}

section('prefix partial match on trailing interim token');
{
  const tokenized = tokenizePassage('The wonderful machine works.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('the wonde', false, 500));
  assertEq(a.currentWordIndex, 1, 'prefix match points frontier at the in-progress word');
  assertEq(a.matchedCount, 1, 'prefix guess not counted as a full match');
  assert(
    a.currentWordFraction > 0.2 && a.currentWordFraction < 0.9,
    'prefix exposes recognizer-derived word progress',
  );
  a.handleEvent(ev('the wonderful', false, 800));
  assertEq(a.matchedCount, 2, 'full match once complete');
}

// ---------------------------------------------------------------------------
section('basic word credit when a later final locates an earlier attempt');
{
  const reference = 'we walk past many streets before you finish';
  function read({
    ref = reference, phrases = ['we walk', 'ah', 'before', 'you', 'stop'],
    target = 0.75, neighbour = 0.5, rerank = '', pause = 0,
  }: {
    ref?: string; phrases?: string[]; target?: number | null; neighbour?: number;
    rerank?: string; pause?: number;
  } = {}) {
    const live = new PassageAligner(tokenizePassage(ref));
    let ms = 0;
    for (const transcript of phrases) {
      if (transcript === 'before') ms += pause;
      const segments = transcript.split(' ').map(segment => ({
        segment, startTimeMillis: ms, endTimeMillis: ms += 250,
        confidence: segment === 'before' ? target ?? undefined :
          segment === 'you' || segment === 'the' ? neighbour : 0.96,
      }));
      const nativeTop = rerank === transcript
        ? { transcript: 'something', segments: [{ ...segments[0], segment: 'something' }] } : undefined;
      live.handleEvent({ transcript, segments, nativeTop, isFinal: true, atActiveMs: ms });
    }
    const scored = live.forScoring();
    const before = scored.refWordStatuses();
    const evidence = live.assessmentEvidence();
    const result = liveProgress(scored, 4000, undefined, evidence);
    assertEq(scored.refWordStatuses(), before, 'the scoring alignment stays intact');
    assertEq(live.refWordStatuses(), before, 'the live cursor stays intact');
    assertEq(liveProgress(scored, 4000, undefined, evidence), result, 'repeatable final judgment');
    return { ...result, gained: result.statuses.flatMap((s, i) => s !== before[i] ? [i] : []) };
  }
  const result = read();
  assertEq(result.gained, [5], 'a weaker neighbour places the confident word only');
  assertEq(result.statuses[5], 'matched', 'the timed first choice earns credit');
  assertEq(result.paceWpm, 60, 'four attempts still count once each');
  assertEq(read({ neighbour: 0.75 }).gained, [5, 6], 'both words have independent support');
  for (const uncertain of [
    { target: 0.749 }, { target: null }, { target: 1.01 }, { neighbour: 0.499 },
    { rerank: 'before' }, { rerank: 'you' }, { pause: 1500 },
    { ref: reference + ' before you go' }, { ref: reference.replace('you finish', 'you you finish') },
    { phrases: ['we walk', 'ah', 'before', 'you', 'you', 'stop'] },
    { phrases: ['we walk', 'ah', 'before', 'you', 'before', 'you', 'stop'] },
    { phrases: ['we walk', 'ah', 'before', 'he', 'stop'] },
    { ref: 'we past many streets before you finish', phrases: ['we', 'ah', 'before', 'you', 'stop'] },
  ]) assertEq(read(uncertain).gained, [], 'uncertain, repeated or interrupted speech gets no credit');

  const triple = {
    ref: 'we walk past many streets before you go home',
    phrases: ['we walk', 'ah', 'before', 'you', 'go', 'stop'],
  };
  assertEq(read(triple).gained, [5, 7], 'a unique phrase locates two short words but only the strong one earns credit');
  assertEq(read({ ...triple, neighbour: 0.75 }).gained, [5, 6, 7], 'all three choices are confident');
  assertEq(read({ ...triple, target: 0.749 }).gained, [], 'one strong word cannot establish the phrase');
  assertEq(read({ ...triple, neighbour: 0.499 }).gained, [], 'the middle word must have usable confidence');
  assertEq(read({ ...triple, rerank: 'go' }).gained, [5], 'a reranked ending leaves just the original pair');
  assertEq(read({ ...triple, pause: 1500 }).gained, [], 'a pause breaks the phrase');
  assertEq(read({ ...triple, ref: triple.ref + ' before you go' }).gained, [], 'two possible placements');
  assertEq(read({ ...triple, phrases: [...triple.phrases.slice(0, -1), 'go', 'stop'] }).gained, [5],
    'a repeat cannot establish which ending was read');

  const connector = {
    ref: 'we walk past many streets before the end marker',
    phrases: ['we walk', 'ah', 'before', 'the', 'end', 'stop'],
  };
  assertEq(read(connector).gained, [5, 6, 7], 'two strong words locate the short connector between them');
  assertEq(read({ ...connector, target: 0.749 }).gained, [], 'the connector needs both sides');
  assertEq(read(connector).paceWpm, 75, 'five spoken attempts count once each');
}

section('a weak practice word inside a long recovered phrase');
{
  // In a synthetic read of “seal”, the first choice was “zeal” at 0.61.
  // Even a unique sequence of confident neighbours only locates the attempt.
  function read(confidence: number) {
    const live = new PassageAligner(tokenizePassage('We practice several short words starting with zeal and ending with ship.'));
    let ms = 0;
    for (const text of ['we practice', 'ah', 'starting', 'with', 'zeal', 'and', 'ending', 'with', 'stop']) {
      const segments = text.split(' ').map(segment => ({
        segment, startTimeMillis: ms, endTimeMillis: ms += 250,
        confidence: segment === 'zeal' ? confidence : 0.96,
      }));
      live.handleEvent(ev(text, true, ms, segments));
    }
    return liveProgress(live.forScoring(), 4000, undefined, live.assessmentEvidence());
  }
  const weak = read(0.61);
  const strong = read(0.96);
  assertEq(weak.statuses.slice(5, 10), ['matched', 'matched', 'skipped', 'matched', 'matched'],
    'the surrounding words recover without supplying confidence for zeal');
  assertEq(strong.statuses[7], 'matched', 'the same word with independent support earns credit');
  assertEq(weak.paceWpm, strong.paceWpm, 'both readings contain the same number of attempts');
}

section('fuzzy substitution recovery');
{
  const tokenized = tokenizePassage('A bright light shines through the quiet night.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  a.handleEvent(ev('a brite lite shines through the quiet nite', false, 1800));
  assertEq(a.currentWordIndex, 7, 'phonetic/edit-distance variants keep the live frontier');
  assert(a.matchedCount >= 7, 'fuzzy variants count as provisional passage matches');
}

// ---------------------------------------------------------------------------
section('committed evidence distinguishes hearing a word from tracking a near match');
{
  const a = new PassageAligner(tokenizePassage('The quiet night fell.'));
  a.handleEvent(ev('the quiet nite fell', false, 1300));
  assert(a.timeline.every(t => t === null), 'no evidence is committed for an interim');
  a.handleEvent(ev('The quiet nite fell.', true, 1500));
  assertEq(a.timeline.map(t => [t?.matchKind, t?.heardNorm]), [
    ['exact', 'the'], ['exact', 'quiet'], ['fuzzy', 'nite'], ['exact', 'fell'],
  ], 'the timeline preserves the normalized words that actually matched');
}

section('expanded pronoun contractions in speech recognition');
{
  const a = new PassageAligner(tokenizePassage("If I'd been delayed, we'd have missed it."));
  a.handleEvent({
    transcript: 'if i had been delayed we would have missed it', isFinal: true, atActiveMs: 4000,
    segments: [{ segment: 'if i had been delayed we would have missed it', startTimeMillis: 0, endTimeMillis: 4000 }],
  });
  assertEq(a.matchedCount, 8, 'expansions each match one reference word');
  assertEq(a.committedInsertions.length, 0, 'auxiliaries are part of their contractions');
  assertEq(a.timeline[1]?.startMsInSegment, 400, 'onset from the first token');
  assertEq(a.timeline[1]?.endMsInSegment, 1200, 'release from the second token');

  const b = new PassageAligner(tokenizePassage("I'd been delayed."));
  b.handleEvent(ev('i am been delayed', true, 2000));
  assertEq(b.refWordStatuses()[0], 'skipped', 'a different auxiliary cannot satisfy the contraction');

  for (const [compact, full] of [
    ['we’re', 'we are'], ["it's", 'it is'], ["there's", 'there is'], ["they'll", 'they will'],
    ["could've", 'could have'], ["mustn't", 'must not'], ["won't", 'will not'], ["can't", 'can not'],
    ['gonna', 'going to'], ['wanna', 'want to'], ['gotta', 'got to'], ['dunno', "don't know"],
  ]) {
    for (const [reference, transcript] of [[compact, full], [full, compact]]) {
      const c = new PassageAligner(tokenizePassage('Say ' + reference + ' again.'));
      c.handleEvent(ev('say ' + transcript + ' again', true, 2000));
      assertEq(c.matchedCount, c.totalMatchable, reference + ' matches ' + transcript);
      assertEq(c.committedInsertions.length, 0, 'no extra words in ' + transcript);
    }
  }
  for (const [a, b] of [['okay', 'OK'], ['O.K.', 'okay'], ["can't", 'cannot'], ['cannot', 'can not']]) {
    for (const [reference, transcript] of [[a, b], [b, a]]) {
      const c = new PassageAligner(tokenizePassage('Say ' + reference + ' again.'));
      c.handleEvent(ev('say ' + transcript + ' again', true, 2000));
      assert(c.timeline.every(w => w?.matchKind === 'exact'), reference + ' is an exact spelling of ' + transcript);
      assertEq(c.committedInsertions, [], 'the spelling change adds no words');
    }
  }
  assertEq(tokenizePassage('‘We’re’ here').norms, ["we're", 'here'], 'preserve only the internal apostrophe');
  const compact = new PassageAligner(tokenizePassage('We are ready'));
  compact.handleEvent(ev("we're ready", true, 1600, [
    { segment: "we're", startTimeMillis: 0, endTimeMillis: 800 },
    { segment: 'ready', startTimeMillis: 800, endTimeMillis: 1600 },
  ]));
  assertEq(compact.timeline.map(w => w?.endMsInSegment), [400, 800, 1600], 'contracted timing spans both words');
  for (const [reference, transcript] of [
    ['We are ready', "we've ready"], ['We do not agree', 'we do agree'],
    ['They could have waited', 'they could wait'], ['We are here', "we'd here"],
    ['going. To hear', 'gonna hear'], ['going — to hear', 'gonna hear'],
  ]) {
    const c = new PassageAligner(tokenizePassage(reference));
    c.handleEvent(ev(transcript, true, 2500));
    assert(c.matchedCount < c.totalMatchable, 'preserve the missing word in ' + reference);
  }
  const separated = new PassageAligner(tokenizePassage('Gonna stay.'));
  separated.handleEvent(ev('going to stay', true, 3000, [
    { segment: 'going', startTimeMillis: 0, endTimeMillis: 500 },
    { segment: 'to stay', startTimeMillis: 2100, endTimeMillis: 3000 },
  ]));
  assertEq(separated.refWordStatuses()[0], 'skipped', 'do not cross a pause to make a contraction');
}

section('a contracted word cannot hide a skip or reverse a negative');
{
  const read = (reference: string, transcript: string) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, true, 2000));
    return a.refWordStatuses();
  };
  assertEq(read('We really are ready.', "We're ready."), ['matched', 'skipped', 'matched', 'matched'],
    'preserve both spoken words around one omitted word');
  assertEq(read('Yes they still are.', "Yes they're."), ['matched', 'matched', 'skipped', 'matched'],
    'a preceding anchor can locate the contraction');
  assertEq(read('We are are ready.', "We're ready."), ['matched', 'matched', 'skipped', 'matched'],
    'an adjacent contraction keeps its original position');
  for (const reference of ['We stopped. Are they ready?', 'We still — are ready.', 'We still truly are ready.']) {
    const states = read(reference, "We're ready.");
    assert(states[0] !== 'matched' || states[2] !== 'matched', 'no unsafe jump across ' + reference);
  }
  for (const [first, second] of [
    ["shouldn't", 'should'], ["wouldn't", 'would'], ["can't", 'can'], ['cannot', 'can'],
    ["should've", 'should'], ["would've", 'would'], ['not', 'now'],
  ]) {
    for (const [written, heard] of [[first, second], [second, first]]) {
      assertEq(read('We ' + written + ' wait.', 'we ' + heard + ' wait')[1], 'skipped',
        'do not accept ' + heard + ' for ' + written);
    }
  }
}

section('joined and separated initials');
{
  const a = new PassageAligner(tokenizePassage('Check the L. C. D. screen.'));
  const intervals = [
    { segment: 'Check the', startTimeMillis: 0, endTimeMillis: 500 },
    { segment: 'LCD', startTimeMillis: 500, endTimeMillis: 1400, confidence: 0.96 },
    { segment: 'screen.', startTimeMillis: 1400, endTimeMillis: 1900 },
  ];
  a.handleEvent(ev('Check the LCD screen.', true, 1900, intervals));
  assertEq(a.matchedCount, 6, 'each letter receives credit');
  assertEq(a.timeline.slice(2, 5).map(t => [t?.startMsInSegment, t?.endMsInSegment]),
    [[500, 800], [800, 1100], [1100, 1400]], 'one span split across the initials');
  assert(a.timeline.slice(2, 5).every(t => t?.confidence == null), 'one confidence cannot rate individual letters');
  assertEq(a.committedInsertions, [], 'the abbreviation is part of the passage');

  const joined = new PassageAligner(tokenizePassage('Use X M L, then pause.'));
  joined.handleEvent(ev('use XML then pause', true, 1800));
  assertEq(joined.matchedCount, 6, 'punctuation can follow the last letter');
  assertEq(joined.timeline[2]?.endMsInSegment, null, 'no timings invented for untimed recognition');
  for (const [reference, gap] of [['Check the L. and C. D. screen.', 3], ['Check the L. C. and D. screen.', 4]] as const) {
    const missing = new PassageAligner(tokenizePassage(reference));
    missing.handleEvent(ev('Check the LCD screen.', true, 1900, intervals));
    assertEq(missing.refWordStatuses().map((s, i) => s === 'skipped' ? i : -1).filter(i => i >= 0),
      [gap], 'only the missing connector was skipped');
    assertEq(missing.timeline[gap], null, 'the skipped word gets no time');
    assertEq(missing.timeline.filter(Boolean).map(t => t?.endMsInSegment),
      a.timeline.map(t => t?.endMsInSegment), 'the initials keep their original timings');
  }
  const followed = new PassageAligner(tokenizePassage('A B C and D'));
  followed.handleEvent(ev('ABC and D', true, 1800));
  assertEq(followed.matchedCount, 5, 'a connector after the joined span remains spoken');

  const b = new PassageAligner(tokenizePassage('Use HTML today.'));
  b.handleEvent(ev('use h t m l today', true, 1800, [
    { segment: 'use h t m l today', startTimeMillis: 0, endTimeMillis: 1800 },
  ]));
  assertEq(b.matchedCount, 3, 'spelled letters can cover one written initialism');
  assertEq([b.timeline[1]?.startMsInSegment, b.timeline[1]?.endMsInSegment], [300, 1500],
    'the full letter sequence shares one passage position');
  for (const [passage, transcript] of [
    ['Try L. E. D. today', 'try led today'],
    ['Try L. C. D. today', 'try LXD today'],
    ['Try L. C. D. today', 'try LD today'],
    ['Try L. and the D. today', 'try LD today'],
    ['Try L. — C. D. today', 'try LCD today'],
    ['Try L, C D today', 'try LCD today'],
    ['Use HTML today', 'use h t l today'],
    ['Use HTML today', 'use h m t l today'],
  ]) {
    const attempt = new PassageAligner(tokenizePassage(passage));
    attempt.handleEvent(ev(transcript, true, 2000));
    assert(attempt.matchedCount < attempt.totalMatchable, 'do not infer a spelling from ' + transcript);
  }
  const paused = new PassageAligner(tokenizePassage('Use HTML today.'));
  paused.handleEvent(ev('use h t m l today', true, 3500, [
    { segment: 'use h t', startTimeMillis: 0, endTimeMillis: 900 },
    { segment: 'm l today', startTimeMillis: 2500, endTimeMillis: 3500 },
  ]));
  assertEq(paused.refWordStatuses()[1], 'skipped', 'a long pause breaks the spelling');
}

section('digit sequences in a single recognizer token');
{
  const read = (reference: string, transcript: string, segments?: AlignerEvent['segments']) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, true, 3000, segments));
    return a;
  };
  for (const [words, compact] of [
    ['zero three five one', '0351'], ['two two eight seven', '2287'],
    ['eight zero zero', '800'], ['1 2 0 6', '1206'], ['one zero two three four five six seven eight nine', '1023456789'],
  ]) {
    for (const [written, spoken] of [[words, compact], [compact, words]]) {
      const a = read('Code ' + written + '.', 'code ' + spoken + '.');
      assertEq(a.matchedCount, a.totalMatchable, written + ' matches ' + spoken);
      assertEq(a.committedInsertions.length, 0, 'a formatted number adds no extra speech');
    }
  }
  const digits = read('Zero three five one.', '0351.', [
    { segment: '0351.', startTimeMillis: 50, endTimeMillis: 1250, confidence: 0.99 },
  ]);
  assertEq(digits.timeline.map(w => w?.endMsInSegment), [350, 650, 950, 1250], 'split the original span in order');
  assert(digits.timeline.every(w => w?.confidence == null), 'no per-digit confidence from the whole sequence');
  const code = read('0351', 'zero three five one', [
    { segment: 'zero three', startTimeMillis: 200, endTimeMillis: 700 },
    { segment: 'five one', startTimeMillis: 800, endTimeMillis: 1500 },
  ]);
  assertEq([code.timeline[0]?.startMsInSegment, code.timeline[0]?.endMsInSegment], [200, 1500], 'one complete span');
  for (const [written, spoken] of [
    ['0351', 'three five one'], ['zero three five one', '0352'], ['one two three', '132'],
    ['one two three', '1.23'], ['one two three', '$123'], ['123%', 'one two three'],
    ['one two three', '-123'], ['one two three', '123rd'], ['1,234', 'one two three four'],
    ['one two. Three', '123'], ['one — two three', '123'], ['123', 'one two. Three'],
    ['one two three', '12.3%'], ['one two three', '12 30'], ['123', 'one $2 three'],
  ]) {
    const a = read('Code ' + written + ' ends.', 'code ' + spoken + ' ends');
    assert(a.matchedCount < a.totalMatchable, spoken + ' must not satisfy ' + written);
  }
  const pause = read('123', 'one two three', [
    { segment: 'one', startTimeMillis: 0, endTimeMillis: 500 },
    { segment: 'two three', startTimeMillis: 2100, endTimeMillis: 3000 },
  ]);
  assertEq(pause.matchedCount, 0, 'do not join separate attempts across a long pause');
}

section('spoken percentages keep both the value and the unit');
{
  const read = (reference: string, transcript: string, segments?: AlignerEvent['segments']) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, true, 3000, segments));
    return a;
  };
  for (const [symbol, words] of [
    ['0%', 'zero percent'], ['5%', 'five percent'], ['11%', '11 percent'],
    ['34%', 'thirty-four percent'], ['75%', 'seventy five percent'], ['100%', 'one hundred percent'],
  ]) {
    for (const [written, spoken] of [[symbol, words], [words, symbol]]) {
      const a = read(`We saved ${written} today.`, `we saved ${spoken} today`);
      assertEq(a.matchedCount, a.totalMatchable, written + ' matches ' + spoken);
      assertEq(a.committedInsertions, [], 'no extra words for ' + spoken);
    }
  }
  const expanded = read('Seventy five percent passed.', '75% passed', [
    { segment: '75%', startTimeMillis: 0, endTimeMillis: 900, confidence: 0.9 },
    { segment: 'passed', startTimeMillis: 900, endTimeMillis: 1500 },
  ]);
  assertEq(expanded.timeline.map(w => w?.endMsInSegment), [300, 600, 900, 1500], 'one time span for the percentage');
  assert(expanded.timeline.slice(0, 3).every(w => w?.confidence == null), 'no invented word confidences');
  const joined = read('We saved 75%.', 'we saved seventy five percent', [
    { segment: 'we saved seventy five percent', startTimeMillis: 0, endTimeMillis: 2000 },
  ]);
  assertEq(joined.timeline.map(w => w?.endMsInSegment), [400, 800, 2000], 'include the spoken unit');
  for (const [written, spoken] of [
    ['75%', 'seventy five'], ['seventy five percent', '75'], ['75%', 'seventy six percent'],
    ['75%', '7.5%'], ['50%', '50'], ['75%', 'seventy five. Percent'],
    ['75%', '70% five'], ['70% five', '75%'],
    ['seventy — five percent', '75%'], ['seventy five. Percent', '75%'],
  ]) {
    const a = read(`Read ${written} aloud.`, `read ${spoken} aloud`);
    assert(a.matchedCount < a.totalMatchable, spoken + ' must not satisfy ' + written);
  }
  const paused = read('75% passed', 'seventy five percent passed', [
    { segment: 'seventy five', startTimeMillis: 0, endTimeMillis: 600 },
    { segment: 'percent passed', startTimeMillis: 2200, endTimeMillis: 3000 },
  ]);
  assertEq(paused.timeline[0], null, 'do not combine spoken words across a pause');
}

section('recognizer formatting preserves passage positions and timing');
{
  const a = new PassageAligner(tokenizePassage('Ten thousand high-speed trains.'));
  a.handleEvent(ev('10,000 um high speed trains', true, 1800, [
    { segment: '10,000', startTimeMillis: 0, endTimeMillis: 600 },
    { segment: 'um', startTimeMillis: 600, endTimeMillis: 900 },
    { segment: 'high speed trains', startTimeMillis: 900, endTimeMillis: 1800 },
  ]));
  assertEq(a.matchedCount, 4, 'a merged number and split compound cover four passage positions');
  assertEq(a.timeline.map(t => [t?.startMsInSegment, t?.endMsInSegment]),
    [[0, 300], [300, 600], [900, 1500], [1500, 1800]], 'timing is continuous through splits and joins');
  assertEq(a.fillerCount, 1, 'insertions remain visible');
  assertEq(a.committedInsertions[0]?.afterMatchableIndex, 1, 'extra word anchored after both positions');

  const b = new PassageAligner(tokenizePassage('Two weeks after the twenty-first, temperatures hit the low-sixties.'));
  b.handleEvent(ev('2 weeks after the 21st temperatures hit the low 60s', true));
  assertEq(b.matchedCount, b.totalMatchable, 'cardinals, ordinals and decades align by spelling');

  const c = new PassageAligner(tokenizePassage('The 19th flight carried 1,000 passengers.'));
  c.handleEvent(ev('the nineteenth flight carried one thousand passengers', true));
  assertEq(c.matchedCount, c.totalMatchable, 'digits in the reference also accept written numbers');

  const wrapped = new PassageAligner(tokenizePassage('Read (3) aloud. I paid $5 today.'));
  wrapped.handleEvent(ev('read 3 aloud i paid 5 today', true));
  assertEq(wrapped.matchedCount, 7, 'parentheses and a currency symbol keep equal digits matched');

  for (const [written, spoken] of [
    ['42', '43'], ['two', '2nd'], ['nineteenth', '19'], ['twenty', '2.0'], ['twenty', '020'],
    ['(3)', '03'], ['$5', '0.5'], ['2001', '20.01'], ['(20)', '$2.0'],
  ]) {
    const d = new PassageAligner(tokenizePassage(`read ${written} aloud`));
    d.handleEvent(ev(`read ${spoken} aloud`, true));
    assertEq(d.refWordStatuses(), ['matched', 'skipped', 'matched'],
      `a different value or form (${spoken}) does not satisfy ${written}`);
  }

  const e = new PassageAligner(tokenizePassage('High-speed trains.'));
  e.handleEvent(ev('high speed trains', true, 3500, [
    { segment: 'high', startTimeMillis: 0, endTimeMillis: 500 },
    { segment: 'speed trains', startTimeMillis: 2500, endTimeMillis: 3500 },
  ]));
  assertEq(e.timeline[0], null, 'a long silence prevents joining unrelated spans');
}

section('multiword quantities keep their value and position');
{
  function read(written: string, spoken: string, pauseAt?: number) {
    const live = new PassageAligner(tokenizePassage('read ' + written + ' aloud'));
    const transcript = 'read ' + spoken + ' aloud';
    let clock = 0;
    const segments = transcript.split(' ').map((segment, i) => {
      if (i === pauseAt) clock += 1500;
      return { segment, startTimeMillis: clock, endTimeMillis: clock += 300, confidence: 0.97 };
    });
    live.handleEvent(ev(transcript, true, clock, segments));
    return live;
  }
  for (const [number, phrase] of [
    ['105', 'a hundred five'], ['250', 'two hundred fifty'], ['162', 'one hundred sixty-two'],
    ['1848', 'eighteen forty eight'], ['2025', 'twenty twenty-five'], ['4,600', 'four thousand six hundred'],
    ['2004', 'two thousand four'], ['1150', 'eleven hundred fifty'], ['101st', 'a hundred first'],
    ['559th', 'five hundred fifty-ninth'], ['252nd', 'two hundred fifty second'],
    ['763rd', 'seven hundred sixty third'], ['9,999', 'nine thousand nine hundred ninety nine'],
  ]) {
    for (const [written, spoken] of [[number, phrase], [phrase, number]]) {
      const live = read(written, spoken);
      assertEq(live.matchedCount, live.totalMatchable, written + ' matches ' + spoken);
      assertEq(live.committedInsertions, [], 'one attempt at ' + written);
    }
  }
  for (const [expected, heard] of [
    ['1840', 'eighteen forty eight'], ['1848', 'eighteen forty'], ['1848', 'eighteen forty nine'],
    ['100', 'one hundred and six'], ['240', 'two hundred forty one'], ['250', 'two thousand two hundred fifty'],
    ['1150', 'eleven hundred sixty'], ['559', 'five hundred fifty ninth'], ['559th', 'five hundred fifty nine'],
    ['559st', 'five hundred fifty ninth'], ['0250', 'two hundred fifty'], ['2.50', 'two hundred fifty'],
    ['250%', 'two hundred fifty'], ['1848', 'eighteen. Forty eight'],
  ]) assertEq(read(expected, heard).timeline[1], null, heard + ' cannot satisfy ' + expected);
  assertEq(read('1848', 'eighteen forty eight', 2).timeline[1], null, 'do not join words across a pause');
  const compact = read('417', 'four hundred and seventeen');
  assertEq(compact.timeline[1]?.endMsInSegment, 1500, 'one attempt includes the optional connector');
  assertEq(compact.timeline[1]?.confidence, undefined, 'no per-number confidence from the first word');
  const expanded = read('four hundred and seventeen', '417');
  assertEq(expanded.refWordStatuses(), ['matched', 'matched', 'matched', 'skipped', 'matched', 'matched'],
    'a compact value alone cannot establish whether the reader said and');
  assertEq(expanded.timeline.map(w => w?.endMsInSegment ?? null), [300, 400, 500, null, 600, 900],
    'divide the original span among the confirmed words only');
  assert(expanded.timeline.slice(1, 5).every(w => w?.confidence == null), 'no fabricated per-word confidence');
}

section('a number can span more than one final update');
{
  function split(number: string, parts: string[], options: {
    pause?: number; resume?: boolean; alternative?: boolean; cumulative?: boolean;
  } = {}) {
    const live = new PassageAligner(tokenizePassage('i read ' + number + ' aloud now'));
    let clock = 0;
    const all: NonNullable<AlignerEvent['segments']> = [];
    for (const [i, phrase] of parts.entries()) {
      if (i === 1) {
        clock += options.pause ?? 0;
        if (options.resume) live.beginSegment(1);
      }
      const fresh = phrase.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 300, confidence: 0.95,
      }));
      all.push(...fresh);
      const segments = options.cumulative ? [...all] : fresh;
      live.handleEvent({
        ...ev(segments.map(s => s.segment).join(' '), true, clock, segments),
        ...(i === 1 && options.alternative ? { nativeTop: { transcript: 'other words' } } : {}),
      });
    }
    return live;
  }
  const parts = ['i read eighteen', 'forty', 'eight aloud now'];
  for (const cumulative of [false, true]) {
    const live = split('1848', parts, { cumulative });
    const scored = live.forScoring();
    assertEq(scored.matchedCount, 5, 'the split year earns exactly one match');
    assertEq(scored.committedInsertions, [], 'no duplicate attempts');
    assertEq([scored.timeline[2]?.startMsInSegment, scored.timeline[2]?.endMsInSegment],
      [600, 1500], 'the year spans all three words');
    assertEq(live.timeline[2], null, 'the live cursor still has the original decision');
    const changed = split('1840', ['i read eighteen forty', 'eight aloud now'], { cumulative });
    assertEq(changed.refWordStatuses()[2], 'matched', 'the first update alone matched 1840');
    assertEq(changed.forScoring().refWordStatuses(), ['matched', 'matched', 'skipped', 'matched', 'matched'],
      'a later final digit can change the value');
  }
  assertEq(split('120', ['i read one hundred', 'and twenty aloud now']).forScoring().matchedCount, 5,
    'allow a connector in the spoken number');
  for (const options of [{ pause: 1500 }, { resume: true }, { alternative: true }]) {
    assertEq(split('1848', parts, options).forScoring().timeline[2], null,
      'only uninterrupted first choices establish a number across updates');
  }
}

section('a recognizer can join the two words around a real omission');
{
  const read = (reference: string, transcript: string) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, true, 1800, [
      { segment: transcript, startTimeMillis: 0, endTimeMillis: 1800 },
    ]));
    return a;
  };
  const joined = read('This book on shelves fits.', 'this bookshelves fits');
  assertEq(joined.refWordStatuses(), ['matched', 'matched', 'skipped', 'matched', 'matched'],
    'exact joined spelling recovers both words but preserves the missing preposition');
  assertEq(joined.timeline.map(w => w && [w.startMsInSegment, w.endMsInSegment]),
    [[0, 600], [600, 900], null, [900, 1200], [1200, 1800]], 'one acoustic span stays with the attempt');
  assertEq(joined.committedInsertions, [], 'the compound is consumed only once');
  const negative = [
    read('This book on shelves fits.', 'this bookshelf fits'),
    read('This book on those shelves fits.', 'this bookshelves fits'),
    read('This book. On shelves fits.', 'this bookshelves fits'),
    read('This book on shelves fits.', 'more bookshelves now'),
  ];
  for (const a of negative) assert(!(a.timeline[1] && a.timeline[3]), 'do not invent a split without exact context');
}

section('reference-aware hypothesis reranking');
{
  const tokenized = tokenizePassage('The quick brown fox jumps over the fence.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  const best = selectBestHypothesis(
    [
      { transcript: 'the slick round box', confidence: 0.91 },
      { transcript: 'the quick brown fox', confidence: 0.35 },
    ],
    a,
    false,
    1000,
  );
  assertEq(best?.transcript, 'the quick brown fox', 'passage fit beats generic ASR confidence');
}

// ---------------------------------------------------------------------------
section('contextual string construction');
{
  const tokenized = tokenizePassage(
    'Praggnanandhaa studies an unusual zugzwang before the championship match.',
  );
  const context = buildContextualStrings(tokenized, 0, 100);
  assert(context.includes('praggnanandhaa'), 'includes unusual passage vocabulary');
  assert(context.includes('unusual zugzwang'), 'includes short passage bigrams');
  assert(new Set(context).size === context.length, 'deduplicates recognizer context');
  assert(context.length <= 100, 'respects native contextual phrase limit');
}

// ---------------------------------------------------------------------------
section('segments: pause/resume keeps the anchor');
{
  const tokenized = tokenizePassage('First sentence here. Second sentence there.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent(ev('first sentence here', true, 2000, [
    { startTimeMillis: 100, endTimeMillis: 1900, segment: 'first sentence here' },
  ]));
  assertEq(a.currentWordIndex, 3, 'frontier after first sentence');

  a.beginSegment(1); // resume: new recognition session, transcript resets
  a.handleEvent(ev('second sentence there', true, 6000, [
    { startTimeMillis: 200, endTimeMillis: 1800, segment: 'second sentence there' },
  ]));
  assert(a.isComplete, 'aligner persists across segments');
  assertEq(a.timeline[3]?.segmentIndex, 1, 'second-segment commits tagged with segment 1');
  assert((a.timeline[3]?.endMsInSegment ?? 0) > 0, 'segment-relative time recorded');
  assertEq(a.timeline[5]?.endMsInSegment, 1800, 'last word time = segment end');
}

// ---------------------------------------------------------------------------
section('Android-style transcript reset without beginSegment');
{
  const tokenized = tokenizePassage('one two three four five six');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent(ev('one two three', true, 1500));
  // Android continuous: next utterance transcript starts fresh.
  a.handleEvent(ev('four five', false, 2500));
  assertEq(a.matchedCount, 5, 'shrunken transcript treated as new utterance');
  a.handleEvent(ev('four five six', true, 3500));
  assert(a.isComplete, 'complete across utterance reset');
}

// ---------------------------------------------------------------------------
section('cumulative recognition revises a committed alternative');
{
  const timed = (transcript: string, startTimeMillis: number, endTimeMillis: number, confidence = 0.7) => ({
    transcript, confidence, segments: [{ segment: transcript, startTimeMillis, endTimeMillis }],
  });
  const a = new PassageAligner(tokenizePassage('We agree. We agree. We agree.'));
  applyRecognition(a, [timed('we um agree', 0, 1500, 0.94), timed('we agree', 0, 1500)], true, 1500);
  assertEq(a.fillerCount, 1, 'the first alternative includes a hesitation');
  const revised = timed('we agree we agree', 0, 3000);
  const addition = timed('we agree', 1500, 3000);
  const score = (h: typeof revised) => a.scoreEvent({ ...h, isFinal: true, atActiveMs: 3000 });
  assertEq(score(revised), score(addition), 'reranking only scores new audio');
  applyRecognition(a, [revised], false, 3000);
  assertEq(a.matchedCount, 4, 'interim cannot replay a committed phrase');
  applyRecognition(a, [revised], true, 3000);
  assertEq(a.matchedCount, 4, 'the final only advances through the second line');
  assertEq(a.timeline[2]?.startMsInSegment, 1500, 'the second line has its own timing');
  assertEq(a.fillerCount, 1, 'revision preserves the original filler count');
  assert(!a.isComplete, 'the third line is still unread');
  applyRecognition(a, [timed('we agree', 3100, 4500)], true, 4500);
  assert(a.isComplete, 'a real repetition in a new timed utterance counts');

  const b = new PassageAligner(tokenizePassage('We agree. We understand now.'));
  applyRecognition(b, [timed('we agree', 0, 1200)], true, 1200);
  applyRecognition(b, [timed('we understand now', 0, 1700)], true, 2900);
  assertEq(b.matchedCount, 5, 'a reset clock and a shared first word do not imply repeated audio');
}

section('WPM trailing window');
{
  const tokenized = tokenizePassage(Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ') + '.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  assertEq(a.getLiveWpm(3000), 0, 'zero before 5s of data');

  // Speak 2 words per second: finals each second.
  let transcript = '';
  for (let s = 1; s <= 20; s++) {
    transcript += `${transcript ? ' ' : ''}word${(s - 1) * 2} word${(s - 1) * 2 + 1}`;
    a.handleEvent(ev(transcript, true, s * 1000));
    a.recordWpmSample(s * 1000);
  }
  const wpm = a.getLiveWpm(20_000);
  assert(Math.abs(wpm - 120) <= 8, `steady 2 words/s reads ~120wpm (got ${wpm})`);

  // Stop speaking: trailing window decays.
  for (let s = 21; s <= 33; s++) a.recordWpmSample(s * 1000);
  const decayed = a.getLiveWpm(33_000);
  assert(decayed < 30, `wpm decays after silence (got ${decayed})`);
}

// ---------------------------------------------------------------------------
section('restart resets everything');
{
  const tokenized = tokenizePassage('Say something here. Then more.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent(ev('say something um here', true, 2000));
  assert(a.matchedCount > 0 && a.fillerCount === 1, 'pre-reset state present');
  a.reset();
  a.beginSegment(0);
  assertEq(a.matchedCount, 0, 'matches cleared');
  assertEq(a.fillerCount, 0, 'fillers cleared');
  assertEq(a.committedInsertions.length, 0, 'insertions cleared');
  assertEq(a.currentWordIndex, 0, 'frontier reset');
  assertEq(a.getLiveWpm(20_000), 0, 'wpm samples cleared');
  a.handleEvent(ev('say something here then more', true, 2500));
  assert(a.isComplete, 'fresh session works after reset');
}

// ---------------------------------------------------------------------------
section('stop before trailing final: pending interim counts');
{
  const tokenized = tokenizePassage('alpha beta gamma delta');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent(ev('alpha beta', true, 1000));
  a.handleEvent(ev('alpha beta gamma', false, 1500));
  const statuses = a.refWordStatuses();
  assertEq(statuses, ['matched', 'matched', 'matched', 'unspoken'], 'pending interim overlaid at stop');
}

// ---------------------------------------------------------------------------
section('contextual strings: phrase-first, near the frontier');
{
  const long = tokenizePassage(
    Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ') + '.',
  );
  const hints = buildContextualStrings(long, 0);
  assert(
    hints.some((h) => h.includes(' ')),
    'a 200-word passage gets phrase hints at the start (it used to get none)',
  );
  assertEq(hints[0], 'word0 word1', 'first hint is the phrase at the frontier');
  assert(hints.length <= 100, 'budget respected');

  // Hints track the frontier rather than restarting from the passage top.
  const later = buildContextualStrings(long, 120);
  assertEq(later[0], 'word120 word121', 'hints follow the frontier');
  assert(
    !later.includes('word0'),
    'words already read are not hinted while ones ahead are missing',
  );

  // Function words are not worth a slot.
  const common = tokenizePassage('The zebra and the xylophone were in the aardvark house.');
  const commonHints = buildContextualStrings(common, 0);
  assert(commonHints.includes('zebra'), 'distinctive word hinted');
  assert(!commonHints.includes('the'), 'function word not hinted as a unigram');
}

// ---------------------------------------------------------------------------
section('hypothesis selection: word timings survive reranking');
{
  const tokenized = tokenizePassage('alpha beta gamma delta.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);

  // The first alternative carries the timings, as both platforms do. A rescored
  // alternative that is only marginally better must not throw them away: the
  // Azure audio window is cut from these timestamps.
  const timed = {
    transcript: 'alpha beta gamma delta',
    confidence: 0.4,
    segments: [
      { startTimeMillis: 0, endTimeMillis: 1800, segment: 'alpha beta gamma delta' },
    ],
  };
  const untimedNearTie = { transcript: 'alpha beta gamma delta', confidence: 0.9 };
  const chosen = selectBestHypothesis([timed, untimedNearTie], a, true, 2000);
  assert(chosen?.segments != null, 'near-tie keeps the timed hypothesis');

  // A clearly better transcript still wins, and then borrows the timings back
  // because the two tokenize identically.
  const better = { transcript: 'Alpha, beta gamma delta!', confidence: 0.95 };
  const winner = selectBestHypothesis([timed, better], a, true, 2000);
  assert(winner != null, 'a winner is selected');
  const restored = withBorrowedTimings(winner!, [timed, better]);
  assert(restored.segments != null, 'identical tokenization borrows the timings back');

  // Different words must NOT borrow: pinning one utterance's timestamps onto
  // another's words is worse than having none.
  const different = { transcript: 'omega beta gamma delta', confidence: 0.99 };
  const notRestored = withBorrowedTimings(different, [timed, different]);
  assertEq(notRestored.segments, undefined, 'different words do not borrow timings');
}

section('native hesitation evidence survives hypothesis selection');
{
  const aligner = new PassageAligner(tokenizePassage('we agree'));
  const timed = (transcript: string, confidence: number) => ({
    transcript, confidence, segments: [{ segment: transcript, startTimeMillis: 0, endTimeMillis: 1500 }],
  });
  for (const filler of ['um', 'you know', 'uh you know']) {
    const full = timed(`we ${filler} agree`, 0.92);
    const plain = timed('we agree', 0.65);
    assertEq(selectBestHypothesis([full, plain], aligner, true, 1500), full, 'keep confident hesitation');
    const weak = { ...full, confidence: 0.2 };
    assertEq(selectBestHypothesis([plain, weak], aligner, true, 1500), plain, 'ignore weak alternative');
  }
  for (const wrong of ['we disagree agree', 'we um', 'we like agree']) {
    const plain = timed('we agree', 0.4);
    assertEq(selectBestHypothesis([timed(wrong, 0.99), plain], aligner, true, 1500), plain,
      'replacement, unrelated extra word or ambiguous marker keeps its penalty');
  }
  assertEq(aligner.fillerCount, 0, 'reranking is read-only');
  aligner.handleEvent(ev('we you know agree', true, 3000, [
    { segment: 'we you', startTimeMillis: 0, endTimeMillis: 500 },
    { segment: 'know agree', startTimeMillis: 2000, endTimeMillis: 3000 },
  ]));
  assertEq(aligner.fillerCount, 0, 'a long silence splits possible filler phrases');
}

section('an otherwise identical alternative can locate one extra hesitation');
{
  const options = (text: string, ...others: string[]): LiveRecognitionHypothesis[] => [
    { transcript: text, confidence: 0.98, segments: [
      { segment: text, startTimeMillis: 0, endTimeMillis: 900 },
    ] },
    ...others.map(transcript => ({ transcript, confidence: 0.4 })),
  ];
  const read = (reference: string, plain: string, ...others: string[]) => {
    const a = new PassageAligner(tokenizePassage(reference));
    applyRecognition(a, options(plain, ...others), true, 4000);
    return a;
  };
  const a = new PassageAligner(tokenizePassage('We agree today'));
  const choices = options('we agree', 'We, UMM agree.', 'we uhm agree');
  applyRecognition(a, choices, false, 900);
  assertEq(a.fillerCount, 0, 'interim alternatives stay provisional');
  applyRecognition(a, choices, true, 4000);
  assertEq(a.fillerCount, 1, 'one event across spelling variants');
  assertEq(a.committedInsertions.map(i => [i.norm, i.afterMatchableIndex, i.alternativeOnly]),
    [['um', 0, true]], 'anchor an alternative between matched tokens');
  assertEq(a.timeline, read('We agree today', 'we agree').timeline, 'preserve the selected word timings');
  applyRecognition(a, options('we agree today', 'we um agree today'), true, 4500);
  assertEq(a.fillerCount, 1, 'a cumulative callback cannot count an earlier boundary twice');
  assertEq(a.matchedCount, 3, 'the selected transcript still advances');
  const b = read('we agree', 'we agree', 'we uhh agree');
  assertEq(b.committedInsertions[0]?.norm, 'uh', 'keep vowel and nasal hesitations distinct');
  for (const variants of [
    ['we uh agree', 'we um agree'], ['uh we agree'], ['we agree um'], ['we um agreed'],
    ['we um uh agree'], ['we like agree'], ['we a agree'], ['we you know agree'],
  ]) {
    assertEq(read('we agree', 'we agree', ...variants).fillerCount, 0, 'ambiguous or unsupported evidence');
  }
  assertEq(read('we agree we agree', 'we agree', 'we um agree').fillerCount, 0, 'repeated reference pair');
  const repeated = read('but they they want', 'but they they want', 'but they uh they want');
  assertEq(repeated.committedInsertions.map(i => [i.norm, i.afterMatchableIndex]), [['uh', 1]],
    'an exact word outside each copy locates a unique hesitation');
  assertEq(repeated.matchedCount, 4, 'both spoken copies keep their credit');
  for (const [written, plain, other] of [
    ['they they want', 'they they want', 'they uh they want'],
    ['but they they', 'but they they', 'but they um they'],
    ['but they they want', 'but they they wants', 'but they uh they wants'],
    ['but they they both want', 'but they they want', 'but they uh they want'],
    ['but they they they want', 'but they they they want', 'but they uh they they want'],
    ['but they they want and they they go', 'but they they want', 'but they uh they want'],
  ]) {
    assertEq(read(written, plain, other).fillerCount, 0, 'two copies need a unique, fully anchored boundary');
  }
  assertEq(read('we have three choices', 'we have 3 choices', 'we have um 3 choices').fillerCount, 1,
    'a formatted numeral is still an exact anchor');
  assertEq(read('we have three and have 3', 'we have 3', 'we have um 3').fillerCount, 0,
    'other numeric spellings of the same reference pair still make the slot ambiguous');
  assertEq(read('we have three choices', 'we have 4 choices', 'we have um 4 choices').fillerCount, 0,
    'a different number cannot anchor a hesitation');
  assertEq(read('we agree', 'we agreed', 'we uh agreed').fillerCount, 0, 'fuzzy second anchor');
  assertEq(read('we both agree', 'we agree', 'we um agree').fillerCount, 0, 'do not fill a skipped word');
  assertEq(read('we agree now', 'we um agree now', 'we um agree uh now').fillerCount, 1,
    'do not double count a nearby selected filler');
  assertEq(read('we agree now please', 'we agree now please',
    'we um agree now please', 'we agree now um please').fillerCount, 0, 'incompatible locations');
  const multiple = read('we agree now please', 'we agree now um please', 'we uh agree now um please');
  assertEq(multiple.committedInsertions.map(i => [i.norm, i.afterMatchableIndex]),
    [['uh', 0], ['um', 2]], 'insert the alternative in passage order');
  const truncated = options('we agree now', 'we um agree now');
  truncated[0].segments![0].segment = 'we agree';
  const c = new PassageAligner(tokenizePassage('we agree'));
  assertEq(selectBestHypothesis(truncated, c, true, 4000), truncated[0], 'partial timed choice wins');
  applyRecognition(c, truncated, true, 4000);
  assertEq(c.fillerCount, 0, 'unsafe offsets from partial segment text');
}

section('a hesitation alternative that needs the next final word');
{
  function split(first: string[], second: string[], gap = 0, reference = 'We agree today.') {
    const a = new PassageAligner(tokenizePassage(reference));
    let clock = 0;
    for (const [top, ...others] of [first, second]) {
      const segments = top.split(' ').map(segment => ({
        segment, startTimeMillis: clock, endTimeMillis: clock += 250, confidence: 0.96,
      }));
      const options = others.map(transcript => ({ transcript, confidence: 0.3 }));
      applyRecognition(a, [{ transcript: top, segments, confidence: 0.96 }, ...options], true, clock);
      clock += gap;
    }
    return a;
  }
  for (const live of [
    split(['we', 'we uh'], ['agree today']),
    split(['we'], ['agree today', 'uh agree today']),
    split(['we', 'we uh'], ['agree today', 'uh agree today']),
  ]) {
    const b = live.forScoring();
    assertEq(b.fillerCount, 1, 'count the boundary once');
    assertEq(b.committedInsertions.map(i => [i.norm, i.afterMatchableIndex, i.alternativeOnly, i.endMsInSegment]),
      [['uh', 0, true, null]], 'no invented timing for a supporting alternative');
    assertEq(b.timeline.map(t => t?.startMsInSegment), [0, 250, 500], 'all matched words keep their times');
    assertEq(live.fillerCount, 0, 'the original live count stays independent');
  }
  for (const a of [
    split(['we', 'we uh'], ['agree today', 'um agree today']),
    split(['we', 'we uh'], ['agree today', 'agree um today']),
    split(['we', 'we uh'], ['agree today'], 1600),
    split(['we', 'we uh'], ['agreed today']),
    split(['we', 'we uh'], ['agree today'], 0, 'We both agree today.'),
    split(['we', 'we uh'], ['agree today'], 0, 'We agree today. We agree later.'),
  ]) assert(a.forScoring() === a, 'do not invent evidence across a conflict, pause, fuzzy word or gap');
  const mixed = split(['we', 'we uh'], ['agree say best again', 'agree say vest again'], 0,
    'We agree. Say west again.');
  assertEq(mixed.forScoring().fillerCount, 1, 'a separate word alternative does not hide a boundary event');
  assertEq(mixed.forScoring().timeline[3]?.alternatives, ['vest'], 'keep the word alternative on its original token');
  const cumulative = split(['we', 'we uh'], ['agree today']);
  cumulative.handleEvent(ev('agree today again', true, 1000, ['agree', 'today', 'again'].map((segment, i) => ({
    segment, startTimeMillis: 250 + i * 250, endTimeMillis: 500 + i * 250, confidence: 0.96,
  }))));
  assert(cumulative.forScoring() === cumulative, 'do not reuse alternative offsets after a cumulative revision');
  const reset = split(['we', 'we uh'], ['agree today']);
  reset.reset();
  reset.handleEvent(ev('we agree today', true));
  assertEq(reset.forScoring().fillerCount, 0, 'no alternatives from an earlier reading');
}

section('local hesitation evidence across finals after an unrelated reranking');
{
  const segment = (segment: string, startTimeMillis: number, endTimeMillis: number, confidence = 0.95) =>
    ({ segment, startTimeMillis, endTimeMillis, confidence });
  const point = (word: string, start: number, end: number) =>
    ev(word, true, end, [segment(word, start, end)]);
  const option = (sound = 'um', confidence = 0.3, start = 2010, cut = 2250, end = 2550) => ({
    transcript: sound + ' agree', confidence: 0.3,
    segments: [segment(sound, start, cut, confidence), segment('agree', cut, end)],
  });
  function read(choices: LiveRecognitionHypothesis[], options: {
    before?: boolean; after?: boolean; gap?: boolean; pause?: boolean; resume?: boolean; already?: boolean;
    suffix?: boolean;
  } = {}) {
    const ref = options.gap ? 'Here we both agree now' : 'Here we agree now';
    const a = new PassageAligner(tokenizePassage(ref));
    // The passage helped choose an earlier phrase, so a global replay
    // cannot independently confirm the whole transcript.
    a.handleEvent({ ...point('here', 1200, 1450), nativeTop: point('hear', 1200, 1450) });
    if (options.already) a.handleEvent(point('um', 1450, 1660));
    const left = point('we', 1710, 2010);
    if (options.before) left.nativeTop = point('wee', 1710, 2010);
    if (options.suffix) {
      applyRecognition(a, [{ ...left, confidence: 0.98 }, {
        transcript: 'we uh', confidence: 0.3, segments: [
          segment('we', 1710, 1870), segment('uh', 1870, 2010, 0.3),
        ],
      }], true, 2010);
    } else {
      a.handleEvent(left);
    }
    if (options.resume) a.beginSegment(1);
    const start = options.pause ? 3510 : 2.01 * 1000;
    const right = { ...point('agree', start, start + 540), confidence: 0.98,
      ...(options.after ? { nativeTop: point('agreed', start, start + 540) } : {}) };
    applyRecognition(a, [right, ...choices], true, start + 540);
    return a;
  }
  const a = read([option('uhm', 0.15), option('umm')]);
  const scored = a.forScoring();
  assertEq(scored.committedInsertions.map(i => [i.norm, i.afterMatchableIndex, i.alternativeOnly, i.endMsInSegment]),
    [['um', 1, true, null]], 'count the supported hesitation once without borrowing an alternative timestamp');
  assertEq(scored.timeline, a.timeline, 'preserve all selected words and timings');
  assertEq(a.forScoring().fillerCount, 1, 'repeated Stop does not accumulate events');
  assertEq(a.fillerCount, 0, 'the live counter stays independent');
  assertEq(read([], { suffix: true }).forScoring().fillerCount, 1, 'also check a split on the earlier phrase');
  assertEq(read([option('uhh')]).forScoring().committedInsertions[0]?.norm, 'uh', 'normalize a vowel hesitation');
  assertEq(read([option()], { already: true }).forScoring().fillerCount, 1, 'keep a nearby real filler only');
  const overlap = option();
  overlap.segments[1].startTimeMillis--;
  for (const live of [
    read([option()], { suffix: true }), read([option('uh'), option('um')]),
    read([option('um', 0.149)]), read([option('um', 2)]),
    read([option('um', 0.3, 2010, 2129)]), read([option('um', 0.3, 2011)]), read([overlap]),
    read([{ ...option(), segments: [segment('um agree', 2010, 2550)] }]),
    read([{ ...option(), segments: [] }]), read([{ ...option(), transcript: 'uh agree' }]),
    read([option()], { before: true }), read([option()], { after: true }),
    read([option()], { gap: true }), read([option()], { resume: true }),
    read([option('um', 0.3, 3510, 3750, 4050)], { pause: true }),
  ]) assert(live.forScoring() === live, 'decline a weak, misplaced, conflicting or interrupted split');
}

section('single-word alternatives stay anchored to the selected transcript');
{
  const transcript = 'Say best again';
  const timed = {
    transcript, confidence: 0.7, segments: transcript.split(' ').map((segment, i) => ({
      segment, confidence: 0.4, startTimeMillis: i * 400, endTimeMillis: (i + 1) * 400,
    })),
  };
  const options = ['Say vest again', 'Say VEST, again!', 'They rest again'].map(transcript =>
    ({ transcript, confidence: 0.2 }));
  const read = () => new PassageAligner(tokenizePassage('Say west again.'));
  const a = read();
  const control = read();
  applyRecognition(a, [timed, ...options], false, 1000);
  assertEq(a.timeline[1], null, 'an interim cannot attach permanent evidence');
  applyRecognition(a, [timed, ...options], true, 1200);
  applyRecognition(control, [timed], true, 1200);
  const { alternatives, ...commit } = a.timeline[1]!;
  assertEq(alternatives, ['vest'], 'deduplicate spelling and reject a second changed word');
  assertEq(a.refWordStatuses(), control.refWordStatuses(), 'no change to basic progress');
  assertEq(commit, control.timeline[1], 'keep the timing and confidence of the selected word');
  const partial = read();
  applyRecognition(partial, [{ ...timed, transcript: transcript + ' later' },
    { transcript: 'Say vest again later', confidence: 0.2 }], true, 1200);
  assertEq(partial.timeline[1]?.alternatives, undefined, 'incomplete timings cannot anchor text offsets');
  const fuzzy = new PassageAligner(tokenizePassage('Say west against.'));
  applyRecognition(fuzzy, [timed, ...options], true, 1200);
  assertEq(fuzzy.timeline[1]?.alternatives, undefined, 'a fuzzy neighbour cannot anchor a reading');
  const exact = read();
  applyRecognition(exact, [timed, ...options, { transcript: 'Say west again', confidence: 0.2 }], true, 1200);
  assertEq(exact.timeline[1]?.heardNorm, 'best', 'a near tie keeps the timed reading');
  assertEq(exact.timeline[1]?.alternatives, undefined, 'an available reference reading vetoes an alternate');
}

section('a later final word can locate an earlier attempt for detailed assessment');
{
  const timed = (text: string, start: number, confidence = 0.93) => {
    const segments = text.split(' ').map(segment => ({
      segment, startTimeMillis: start, endTimeMillis: start += 300, confidence,
    }));
    return ev(text, true, start, segments);
  };
  const read = (events: AlignerEvent[], target = 'chest') => {
    const a = new PassageAligner(tokenizePassage(`now say ${target} again`));
    for (const event of events) a.handleEvent(event);
    return a;
  };
  const first = timed('now say', 0);
  const last = timed('again', 900);
  const attempt = timed('jest', 600);
  const live = read([timed('now', 0), timed('say', 300), attempt, last]);
  const captured = live.assessmentEvidence()!;
  const joined = captured();
  assertEq(joined.insertions.map(i => [i.norm, i.substitutionMatchableIndex, i.startMsInSegment, i.confidence]),
    [['jest', 2, 600, 0.93]], 'both neighbours identify the attempted word and preserve its timing');
  assertEq(live.committedInsertions[0].afterMatchableIndex, 1, 'leave the live cursor and insertions alone');
  assertEq(live.committedInsertions[0].substitutionMatchableIndex, undefined, 'live insertion remains an extra');
  live.reset();
  live.handleEvent(timed('now say chest again', 0));
  assertEq(captured(), joined, 'assessment still belongs to the saved take after a restart');
  assert(captured().timeline !== joined.timeline, 'reassessment does not share mutable results');

  const fuzzy = read([first, { ...timed('best', 600, 0.4), wordAlternatives: new Map([[0, ['vest']]]) },
    last], 'west');
  assertEq(fuzzy.assessmentEvidence()!().timeline[2]?.alternatives, ['vest'], 'anchor an isolated alternative');
  const reranked = read([first, { ...timed('back', 600), nativeTop: timed('bag', 600) }, last], 'back');
  const match = reranked.assessmentEvidence()!().timeline[2];
  assertEq([match?.heardNorm, match?.alternativeOnly, match?.firstChoiceNorm], ['back', true, 'bag'],
    'passage-aware selection cannot supply its own confirmation');

  const cumulative = timed('now say jest again', 0);
  const repeated = read([first, first, cumulative]);
  assertEq(repeated.assessmentEvidence()!().insertions.map(i => i.norm), ['jest'], 'exact repeated prefix counts once');
  const resumed = read([first, attempt]);
  resumed.beginSegment(1);
  resumed.handleEvent(timed('again', 0));
  assert(!resumed.assessmentEvidence(), 'never join across recording segments');
  for (const events of [
    [cumulative], [first, attempt, ev('again', false)], [first, attempt, timed('again', 2400)],
    [first, ev('jest', true), last], [first, timed('jest', 599), last],
    [first, { ...attempt, transcript: 'jest and' }, last],
    [first, ev('jest', true, 600, [{ segment: 'jest', startTimeMillis: 600, endTimeMillis: 600 }]), last],
    [first, timed('now say jest again', 1)], [first, timed('now say jest again', 0, 0.82)],
    [first, timed('one '.repeat(255).trim(), 600)],
  ]) assert(!read(events).assessmentEvidence(), 'require a bounded, complete, continuous sequence of finals');
  for (const nativeTop of [
    ev('bag', true), ev('', true), timed('bag', 900), { ...timed('bag', 600), transcript: 'bag here' },
  ]) {
    const invalid = read([first, { ...timed('back', 600), nativeTop }, last], 'back');
    assert(!invalid.assessmentEvidence(), 'require a timed first choice over the same audio');
  }
}

section('detailed assessment can undo a locally preferred word fusion');
{
  function read(reference: string, native: string, chosen: string, end: string) {
    const live = new PassageAligner(tokenizePassage(reference));
    const timed = (text: string, start: number, width = 300) => ev(text, true,
      start + text.split(' ').length * width, text.split(' ').map(segment => ({
        segment, startTimeMillis: start, endTimeMillis: start += width, confidence: 0.91,
      })));
    live.handleEvent(timed('try now', 0));
    live.handleEvent({ ...timed(chosen, 600, 600), nativeTop: timed(native, 600),
      wordAlternatives: new Map([[0, ['old']]]) });
    live.handleEvent({ ...timed(end, 1200), wordAlternatives: new Map([[1, ['vest']]]) });
    return live;
  }
  const live = read('Try now then sip please west again.', 'zen zip', 'zenzip', 'please best again');
  const settled = live.assessmentEvidence()!;
  const before = JSON.stringify([live.timeline, live.committedInsertions]);
  const detailed = settled();
  assertEq(detailed.timeline[3]?.heardNorm, 'zip', 'restore a first-choice word with better complete alignment');
  assertEq(detailed.timeline[3]?.startMsInSegment, 900, 'use the independent timing of the restored word');
  assertEq(detailed.timeline[3]?.matchKind, 'fuzzy', 'do not approve the swap as an exact match');
  assertEq(detailed.timeline[3]?.alternatives, undefined, 'the joined spelling supplies no evidence for the split');
  assertEq(detailed.timeline[5]?.alternatives, ['vest'], 'move later alternatives with their timed words');
  assertEq(settled({ checkPhrases: true }).timeline[3], null, 'basic credit still uses the live wording');
  assertEq(JSON.stringify([live.timeline, live.committedInsertions]), before, 'leave the cursor and events untouched');
  const tie = read('Try now along here.', 'a long', 'along', 'here');
  assertEq(tie.assessmentEvidence()!().timeline[2]?.heardNorm, 'along', 'keep a valid compound on a tie');
}

section('hesitations need evidence of extra speech');
{
  const read = (reference: string, transcript: string) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, true, 2000));
    return a;
  };
  const extra = read('Evening brings rain.', 'evening you, no brings rain');
  assertEq(extra.fillerCount, 1, 'recognize an isolated extra homophone of you know');
  assertEq(extra.committedInsertions.map(t => t.norm), ['you', 'no'], 'preserve the raw evidence');
  assertEq(read('We gave you no warning', 'we gave you no warning').fillerCount, 0, 'lexical you no');
  assertEq(read('We gave warning', 'we gave you no extra warning').fillerCount, 0, 'longer aside');
  assertEq(read('We gave them fair warning', 'we gave you no warning').fillerCount, 0, 'replacement phrase');
  const article = read('Visit the library', 'visit ah library');
  assertEq(article.fillerCount, 0, 'article substitution alone gives no evidence of extra speech');
  assertEq(article.refWordStatuses()[1], 'skipped', 'retain the word discrepancy');
  assertEq(read('Visit the library', 'visit ah the library').fillerCount, 1, 'extra hesitation still counts');
}

section('minimal pairs preserve the contrast between nearby words');
{
  const read = (reference: string, transcript: string, confidence?: number, final = true) => {
    const a = new PassageAligner(tokenizePassage(reference));
    a.handleEvent(ev(transcript, final, 2000, transcript.split(' ').map((segment, i) => ({
      segment, startTimeMillis: i * 300, endTimeMillis: (i + 1) * 300, confidence,
    }))));
    return a;
  };
  const repeated = read('Coat and goat.', 'coat and coat', 0.95);
  assertEq(repeated.refWordStatuses(), ['matched', 'matched', 'skipped'], 'repeating the first word');
  assertEq(repeated.committedInsertions[0]?.substitutionMatchableIndex, 2, 'replacement stays anchored');
  assert(repeated.isComplete, 'attempted final word advances the read');
  assertEq(read('Coat or goat.', 'goat or coat', 0.95).matchedCount, 1, 'swapping both words');
  assertEq(read('Coat and goat.', 'coat and goat', 0.95).matchedCount, 3, 'accurate pair');
  for (const confidence of [undefined, -1, 0, 0.4]) {
    assertEq(read('Coat and goat.', 'coat and coat', confidence).matchedCount, 3,
      'insufficient evidence to override ordinary alignment');
  }
  assertEq(read('Coat and goat.', 'goat and goat', 0.95, false).matchedCount, 3, 'wait for a final');
  assertEq(read('I saw a coat and goat.', 'i saw a coat and coat', 0.95).matchedCount, 6,
    'the strict contrast rule is limited to standalone pairs');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
