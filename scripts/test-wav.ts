/**
 * Self-tests for WAV parsing/slicing/concat/downsampling and the scoring
 * chunker + aggregation. Pure JS — run with:
 *   bun scripts/test-wav.ts
 */

import { PREVIEW_MS, wavDuration } from '@/convex/proPolicy';
import { tokenizePassage } from '@/lib/passage-text';
import { PassageAligner, type CommittedInsertion } from '@/services/alignment';
import { previewChunks } from '@/services/preview-chunks';
import type { ChunkAssessment } from '@/services/azure-assessment';
import { sessionSkills, speakingScore } from '@/lib/score';
import {
  buildAzureResult,
  buildChunks,
  buildLiveFallbackResult,
  fillerScore,
  MAX_CHUNK_MS,
  paceScore,
} from '@/services/scoring';
import {
  buildWavHeader,
  concatWavs,
  downsampleWaveform,
  parseWavHeader,
  sliceWav,
  wavDurationMs,
} from '@/services/wav';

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

/** Synthesize a 16kHz/16-bit/mono WAV: sine of the given amplitude profile. */
function makeWav(durationMs: number, amplitude: (tMs: number) => number): Uint8Array {
  const sampleRate = 16_000;
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const data = new Uint8Array(samples * 2);
  const view = new DataView(data.buffer);
  for (let i = 0; i < samples; i++) {
    const tMs = (i / sampleRate) * 1000;
    const value = Math.round(amplitude(tMs) * 32767 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    view.setInt16(i * 2, value, true);
  }
  const out = new Uint8Array(44 + data.length);
  out.set(buildWavHeader({ channels: 1, sampleRate, bitsPerSample: 16 }, data.length), 0);
  out.set(data, 44);
  return out;
}

// ---------------------------------------------------------------------------
section('parseWavHeader roundtrip');
{
  const wav = makeWav(2000, () => 0.5);
  const f = parseWavHeader(wav);
  assertEq(f.sampleRate, 16_000, 'sample rate');
  assertEq(f.channels, 1, 'channels');
  assertEq(f.bitsPerSample, 16, 'bits');
  assertEq(f.blockAlign, 2, 'block align');
  assertEq(f.byteRate, 32_000, 'byte rate');
  assertEq(f.dataOffset, 44, 'data offset');
  assertEq(f.dataByteLength, 64_000, 'data length');
  assertEq(wavDurationMs(wav), 2000, 'duration');
}

section('parseWavHeader walks extra chunks');
{
  // Insert a LIST chunk between fmt and data.
  const base = makeWav(100, () => 0.2);
  const f = parseWavHeader(base);
  const listBody = new Uint8Array(10).fill(0x20);
  const out = new Uint8Array(base.length + 8 + listBody.length);
  out.set(base.subarray(0, 36), 0); // RIFF..fmt chunk
  let pos = 36;
  out.set([0x4c, 0x49, 0x53, 0x54], pos); // "LIST"
  new DataView(out.buffer).setUint32(pos + 4, listBody.length, true);
  out.set(listBody, pos + 8);
  pos += 8 + listBody.length;
  out.set(base.subarray(36), pos); // data chunk onwards
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  const parsed = parseWavHeader(out);
  assertEq(parsed.dataByteLength, f.dataByteLength, 'data found after LIST chunk');
  assertEq(parsed.dataOffset, f.dataOffset + 8 + listBody.length, 'offset shifted');
}

section('sliceWav');
{
  const wav = makeWav(10_000, () => 0.5);
  const slice = sliceWav(wav, 1000, 3500);
  const f = parseWavHeader(slice);
  assertEq(wavDurationMs(slice), 2500, 'slice duration');
  assertEq(f.dataOffset, 44, 'fresh canonical header');
  assertEq(f.dataByteLength % f.blockAlign, 0, 'block aligned');
  assertEq(slice.length, 44 + f.dataByteLength, 'no trailing junk');

  // Odd millisecond boundaries stay block-aligned.
  const odd = sliceWav(wav, 333.33, 777.77);
  const fo = parseWavHeader(odd);
  assertEq(fo.dataByteLength % fo.blockAlign, 0, 'odd-ms slice block aligned');

  // Clamping.
  const clamped = sliceWav(wav, 8000, 20_000);
  assertEq(wavDurationMs(clamped), 2000, 'end clamped to file');
  const empty = sliceWav(wav, 5000, 5000);
  assertEq(parseWavHeader(empty).dataByteLength, 0, 'zero-length slice');
}

section('concatWavs');
{
  const a = makeWav(1000, () => 0.3);
  const b = makeWav(2000, () => 0.6);
  const merged = concatWavs([a, b]);
  assertEq(wavDurationMs(merged), 3000, 'concat duration adds');
  const f = parseWavHeader(merged);
  assertEq(f.sampleRate, 16_000, 'format preserved');

  const single = concatWavs([a]);
  assertEq(wavDurationMs(single), 1000, 'single concat is identity-shaped');

  // Mismatched formats throw.
  const other = new Uint8Array(44 + 4);
  other.set(buildWavHeader({ channels: 2, sampleRate: 44_100, bitsPerSample: 16 }, 4), 0);
  let threw = false;
  try {
    concatWavs([a, other]);
  } catch {
    threw = true;
  }
  assert(threw, 'mismatched formats throw');
}

section('downsampleWaveform');
{
  // Quiet first half, loud second half.
  const wav = makeWav(3000, (t) => (t < 1500 ? 0.05 : 0.9));
  const buckets = downsampleWaveform(wav, 30);
  assertEq(buckets.length, 30, '30 buckets');
  assert(buckets.every((v) => v >= 0 && v <= 1), 'normalized 0..1');
  const firstHalf = buckets.slice(0, 14).reduce((a2, b2) => a2 + b2, 0) / 14;
  const secondHalf = buckets.slice(16).reduce((a2, b2) => a2 + b2, 0) / 14;
  assert(secondHalf > firstHalf * 3, 'loud half reads louder', { firstHalf, secondHalf });
  assert(Math.max(...buckets) === 1, 'peak-normalized');
}

// ---------------------------------------------------------------------------
section('scoring: paceScore / fillerScore');
{
  assertEq(paceScore(150, 150), 100, 'on target');
  assertEq(paceScore(160, 150), 100, 'within +10%');
  assertEq(paceScore(189, 179), 100, '+5.6% still inside the ±10% score band');
  // Callers exclude pace entirely when it wasn't measured, so 0 is never averaged
  // in as a real reading.
  assertEq(paceScore(0, 150), 0, 'unmeasured pace scores 0');
  assert(paceScore(100, 150) < paceScore(140, 150), 'slower is worse');
  // No floor any more: the old floor of 30 on pace and fillers together meant the
  // speaking score could never realistically drop below ~45.
  assertEq(paceScore(90, 150), 40, '0.6x ratio → 40');
  assertEq(paceScore(45, 150), 0, '0.3x ratio bottoms out');
  assertEq(paceScore(300, 150), 0, 'racing at 2x target bottoms out');
  assertEq(paceScore(165, 150), 100, 'still inside the +10% band');

  assertEq(fillerScore(0, 60_000), 100, 'no fillers');
  assertEq(fillerScore(3, 60_000), 70, '3/min → 70');
  assertEq(fillerScore(10, 60_000), 0, '10/min bottoms out');
  assertEq(fillerScore(20, 60_000), 0, 'and stays there');

  // Equal weighting across the five skills, so each moves the score by 1/5.
  const flat = {
    accuracy: 80, fluency: 80, intonation: 80,
    paceWpm: 150, targetWpm: 150, fillerCount: 0, durationMs: 60_000,
    source: 'azure' as const,
  };
  assertEq(speakingScore(flat), 88, 'mean of 80/80/100/100/80');
  assertEq(speakingScore({ ...flat, accuracy: 60 }), 84, 'a 20pt skill drop moves the score 4pt');
}

section('scoring: buildChunks packs sentences <=28s and respects segments');
{
  // 3 sentences; speak s1+s2 in segment 0, s3 in segment 1 (after a pause).
  const text = 'One two three. Four five six. Seven eight nine.';
  const tokenized = tokenizePassage(text);
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'one two three four five six',
    isFinal: true,
    atActiveMs: 5000,
    segments: [{ startTimeMillis: 200, endTimeMillis: 4800, segment: 'one two three four five six' }],
  });
  a.beginSegment(1);
  a.handleEvent({
    transcript: 'seven eight nine',
    isFinal: true,
    atActiveMs: 9000,
    segments: [{ startTimeMillis: 100, endTimeMillis: 2400, segment: 'seven eight nine' }],
  });

  const chunks = buildChunks(tokenized, a.timeline, [6000, 3000], [0, 5000]);
  assertEq(chunks.length, 2, 'two chunks (segment boundary forces split)');
  assertEq(chunks[0].segmentIndex, 0, 'chunk 0 in segment 0');
  assertEq(chunks[1].segmentIndex, 1, 'chunk 1 in segment 1');
  assertEq(chunks[0].referenceText, 'One two three. Four five six.', 'reference text spans packed sentences');
  assertEq(chunks[1].referenceText, 'Seven eight nine.', 'segment-1 reference');
  assert(chunks[0].startMs === 0 && chunks[0].endMs <= 6000, 'chunk 0 audio span within segment');
  assert(chunks[1].endMs <= 3000, 'chunk 1 clamped to segment duration');
  assert(chunks.every((c) => c.endMs - c.startMs <= MAX_CHUNK_MS), 'under 28s cap');
}

section('scoring: long readings split into multiple <=28s chunks');
{
  const sentences = Array.from({ length: 10 }, (_, s) =>
    Array.from({ length: 8 }, (_, w) => `w${s}x${w}`).join(' ') + '.',
  );
  const tokenized = tokenizePassage(sentences.join(' '));
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  // Each sentence takes 8s: total 80s in one segment. Android-style: each
  // final result is its own utterance (transcript resets between finals).
  for (let s = 0; s < 10; s++) {
    const words = Array.from({ length: 8 }, (_, w) => `w${s}x${w}`).join(' ');
    a.handleEvent({
      transcript: words,
      isFinal: true,
      atActiveMs: (s + 1) * 8000,
      segments: [{ startTimeMillis: s * 8000, endTimeMillis: (s + 1) * 8000, segment: words }],
    });
  }
  assertEq(a.matchedCount, 80, 'equal-length utterance resets detected (all 80 words matched)');
  const chunks = buildChunks(tokenized, a.timeline, [81_000], [0]);
  assert(chunks.length >= 3, `80s of audio → >=3 chunks (got ${chunks.length})`);
  assert(chunks.every((c) => c.endMs - c.startMs <= MAX_CHUNK_MS), 'every chunk under cap');
  // Chunks tile the sentence list without gaps.
  assertEq(chunks[0].displayStart, 0, 'first chunk starts at word 0');
  for (let i = 1; i < chunks.length; i++) {
    assertEq(chunks[i].displayStart, chunks[i - 1].displayEnd, `chunk ${i} contiguous`);
  }
  assertEq(chunks[chunks.length - 1].displayEnd, tokenized.words.length, 'covers all read words');
}

section('scoring: unread trailing sentences excluded');
{
  const tokenized = tokenizePassage('First one here. Second two there. Third three gone.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'first one here second two there',
    isFinal: true,
    atActiveMs: 4000,
    segments: [{ startTimeMillis: 0, endTimeMillis: 3800, segment: 'first one here second two there' }],
  });
  const chunks = buildChunks(tokenized, a.timeline, [5000], [0]);
  assertEq(chunks.length, 1, 'one chunk');
  assertEq(chunks[0].displayEnd, 6, 'unread trailing sentence excluded');
}

section('scoring: pausing mid-sentence keeps the words in each recording');
{
  const tokenized = tokenizePassage('Fresh green — apples taste sweet. Next sentence.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'fresh green',
    isFinal: true,
    atActiveMs: 2000,
    segments: [{ startTimeMillis: 0, endTimeMillis: 1800, segment: 'fresh green' }],
  });
  a.beginSegment(1);
  a.handleEvent({
    transcript: 'apples sweet',
    isFinal: true,
    atActiveMs: 4700,
    segments: [{ startTimeMillis: 0, endTimeMillis: 2500, segment: 'apples sweet' }],
  });
  const chunks = buildChunks(tokenized, a.timeline, [2000, 2700], [0, 2000]);
  assertEq(chunks.map(c => [c.segmentIndex, c.startMs, c.endMs, c.referenceText]), [
    [0, 0, 2000, 'Fresh green —'],
    [1, 0, 2700, 'apples taste sweet.'],
  ], 'audio and reference stay together across a pause');
  assertEq(chunks.map(c => [c.matchableStart, c.matchableEnd]), [[0, 2], [2, 5]],
    'punctuation excluded, real omission retained, unread sentence excluded');
}

section('scoring: resumed speech can begin with a replacement');
{
  for (const text of ['Fresh apples taste sweet.', 'Fresh apples. Taste sweet.']) {
    const tokenized = tokenizePassage(text);
    const a = new PassageAligner(tokenized);
    for (const [segmentIndex, transcript] of ['fresh', 'oranges taste sweet'].entries()) {
      a.beginSegment(segmentIndex);
      a.handleEvent({
        transcript, isFinal: true, atActiveMs: segmentIndex ? 3500 : 1000,
        segments: [{ startTimeMillis: 0, endTimeMillis: segmentIndex ? 2500 : 1000, segment: transcript }],
      });
    }
    const chunks = buildChunks(tokenized, a.timeline, [1000, 2500], [0, 1000], a.committedInsertions);
    assertEq(chunks.map(c => [c.segmentIndex, c.referenceText]), [
      [0, 'Fresh'], [1, tokenized.words.slice(1).join(' ')],
    ], 'the reference for the replacement accompanies the recording that contains it');
    assertEq(chunks.map(c => [c.matchableStart, c.matchableEnd]), [[0, 1], [1, 4]],
      'a replacement has exactly one reference position');
    assertEq(a.timeline[1], null, 'chunking does not turn an attempt into a match');
  }
}

section('scoring: a long unpunctuated sentence is assessed through its last word');
{
  const words = Array.from({ length: 65 }, (_, i) => 'word' + i);
  const text = words.join(' ');
  const tokenized = tokenizePassage(text);
  for (const timing of ['timed', 'missing', 'zero']) {
    const a = new PassageAligner(tokenized);
    a.beginSegment(0);
    a.handleEvent({
      transcript: text, isFinal: true, atActiveMs: 65_000,
      segments: timing === 'missing' ? undefined : [
        { startTimeMillis: 0, endTimeMillis: timing === 'zero' ? 0 : 65_000, segment: text },
      ],
    });
    const chunks = buildChunks(tokenized, a.timeline, [65_000], [0]);
    assertEq(chunks.map(c => c.referenceText).join(' '), text, 'reference covered exactly once');
    assert(chunks.length >= 3, 'a sentence can span several chunks');
    assert(chunks.every(c => c.endMs - c.startMs <= MAX_CHUNK_MS), 'no chunk over the cap');
    assert(chunks.every(c => c.startMs <= c.matchableStart * 1000 && c.endMs >= c.matchableEnd * 1000),
      'each chunk contains the speech it asks Azure to judge');
    assertEq(chunks.at(-1)?.endMs, 65_000, 'final words are never truncated');
  }
}

section('scoring: a long initial silence cannot displace the first word');
{
  const tokenized = tokenizePassage('Hello there.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'hello there', isFinal: true, atActiveMs: 42_000,
    segments: [{ startTimeMillis: 40_000, endTimeMillis: 41_900, segment: 'hello there' }],
  });
  const chunks = buildChunks(tokenized, a.timeline, [42_000], [0]);
  assertEq(chunks.length, 1, 'silence needs no separate assessment');
  assert(chunks[0].startMs <= 40_000 && chunks[0].endMs >= 41_900, 'both words in audio');
  assert(chunks[0].endMs - chunks[0].startMs <= MAX_CHUNK_MS, 'pause cannot break cap');
}

section('scoring: preview trims duplicate padding before unique speech');
{
  const words = Array.from({ length: 40 }, (_, i) => 'word' + i + (i % 10 === 9 ? '.' : ''));
  const text = words.join(' ');
  const tokenized = tokenizePassage(text);
  const wav = makeWav(PREVIEW_MS + 5000, () => 0.2);
  for (const duration of [60_000, PREVIEW_MS - 500, PREVIEW_MS, PREVIEW_MS + 5000]) {
    const a = new PassageAligner(tokenized);
    a.beginSegment(0);
    a.handleEvent({
      transcript: text, isFinal: true, atActiveMs: duration,
      segments: [{ startTimeMillis: 0, endTimeMillis: duration, segment: text }],
    });
    const full = buildChunks(tokenized, a.timeline, [duration], [0]);
    const untouched = JSON.stringify(full);
    const clips = previewChunks(full, tokenized, a.timeline, [0]);
    const charged = clips.reduce((sum, c) => sum + wavDuration(sliceWav(wav, c.startMs, c.endMs), true), 0);
    assert(charged <= PREVIEW_MS, 'actual PCM slices fit the grant', charged);
    assertEq(JSON.stringify(full), untouched, 'preview leaves full assessment windows intact');
    assertEq(clips.at(-1)?.endMs, Math.min(duration, PREVIEW_MS), 'all available preview audio retained');
    const covered = Math.floor(words.length * Math.min(1, PREVIEW_MS / duration));
    assertEq(clips.map(c => c.referenceText).join(' '), words.slice(0, covered).join(' '),
      'a delayed stop never submits reference words outside the recording limit');
    assertEq(clips.at(-1)?.matchableEnd, covered, 'mapping ends at the last fully recorded word');
    for (const clip of clips) {
      assert(clip.startMs <= a.timeline[clip.matchableStart]!.startMsInSegment! &&
        clip.endMs >= a.timeline[clip.matchableEnd - 1]!.endMsInSegment!,
        'padding reduction keeps both boundary words');
    }
    if (duration === 60_000) assertEq(clips, full, 'short sessions keep all overlap');
  }
}

section('scoring: preview boundaries use active time across recordings');
{
  const tokenized = tokenizePassage('One two. Three four.');
  const a = new PassageAligner(tokenized);
  for (const [segmentIndex, transcript] of ['one two', 'three four'].entries()) {
    a.beginSegment(segmentIndex);
    a.handleEvent({
      transcript, isFinal: true, atActiveMs: 4000,
      segments: [{ startTimeMillis: 0, endTimeMillis: 4000, segment: transcript }],
    });
  }
  const starts = [0, PREVIEW_MS - 2500];
  const chunks = buildChunks(tokenized, a.timeline, [4200, 4200], starts);
  const clips = previewChunks(chunks, tokenized, a.timeline, starts);
  assertEq(clips.map(c => [c.segmentIndex, c.startMs, c.endMs, c.referenceText]), [
    [0, 0, 4200, 'One two.'],
    [1, 0, 2500, 'Three'],
  ], 'separate recordings do not overlap and omitted audio cannot extend the grant');
  assertEq(previewChunks(chunks, tokenized, a.timeline, [0, PREVIEW_MS - 1200]).length, 1,
    'a clip containing no complete word is excluded');
}

section('scoring: retain timed speech at the end of an uncertain sentence');
{
  const tokenized = tokenizePassage('We saw stars above us. Then we left.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'we saw stars braid tune',
    isFinal: true,
    atActiveMs: 4200,
    segments: [
      { startTimeMillis: 0, endTimeMillis: 1700, segment: 'we saw stars' },
      { startTimeMillis: 1700, endTimeMillis: 3900, segment: 'braid tune' },
    ],
  });
  const chunks = buildChunks(tokenized, a.timeline, [4100], [0], a.committedInsertions);
  assertEq(chunks.length, 1, 'one attempted sentence');
  assertEq(chunks[0].endMs, 4100, 'timed replacements reach the recording end');
  assertEq(chunks[0].referenceText, 'We saw stars above us.', 'no extra sentence inferred');
  assertEq(a.matchedCount, 3, 'audio coverage gives no credit for uncertain words');

  const stop = buildChunks(tokenized, a.timeline, [8000], [0])[0].endMs;
  const tail = a.committedInsertions.at(-1)!;
  const point = { ...tail, startMsInSegment: 2800, endMsInSegment: 2800 };
  const [android] = buildChunks(tokenized, a.timeline, [8000], [0], [point]);
  assert(android.endMs > 2800, 'Android onset-only final token gets tail padding');
  for (const [reason, change] of [
    ['filler', { filler: true }],
    ['discourse marker', { discourseMarker: true }],
    ['another segment', { segmentIndex: 1 }],
    ['missing timing', { endMsInSegment: null }],
    ['invalid timing', { endMsInSegment: NaN }],
    ['separate speech after a pause', { startMsInSegment: 3500 }],
    ['different anchor', { afterMatchableIndex: 0 }],
  ] as const) {
    const [chunk] = buildChunks(tokenized, a.timeline, [8000, 5000], [0, 8000], [{ ...tail, ...change }]);
    assertEq(chunk.endMs, stop, reason + ' cannot extend an attempt');
  }
  const done = tokenizePassage('We saw stars. Above us.');
  const [complete] = buildChunks(done, a.timeline, [8000], [0], a.committedInsertions);
  assertEq(complete.endMs, stop, 'no extra audio after a completed sentence');
  assertEq(complete.displayEnd, 3, 'no new reference without a match');
}

section('scoring: a compressed last phrase can support a bounded assessment');
{
  const read = (heard: string, gapMs = 0, next = 'Bridge and stone.', timed = true) => {
    const tokenized = tokenizePassage('Ready now. ' + next + ' Keep walking.');
    const a = new PassageAligner(tokenized);
    a.beginSegment(0);
    a.handleEvent({
      transcript: 'ready now ' + heard, isFinal: true, atActiveMs: 4000 + gapMs,
      segments: timed ? [
        { startTimeMillis: 0, endTimeMillis: 1800, segment: 'ready now' },
        { startTimeMillis: 1800 + gapMs, endTimeMillis: 3900 + gapMs, segment: heard },
      ] : undefined,
    });
    const chunks = buildChunks(tokenized, a.timeline, [4000 + gapMs], [0], a.committedInsertions);
    return { a, chunk: chunks[0] };
  };
  const { a, chunk } = read('bristol stone');
  assertEq(chunk.referenceText, 'Ready now. Bridge and stone.', 'one supported sentence only');
  assertEq(chunk.matchableEnd, 5, 'reference extends through the final lexical anchor');
  assertEq(chunk.endMs, 4000, 'the added sentence includes its own recording');
  assertEq(a.matchedCount, 2, 'only the detailed judge can award credit');
  assertEq(a.timeline.filter(Boolean).length, 2, 'no invented word timings in the live alignment');
  for (const test of [
    read('stone'), read('wrong stone'), read('bristol today'), read('bristol stone', 2000),
    read('bristol stone', 0, 'Bridge where the river flows over stone.'),
    read('bristol it', 0, 'Bridge and it.'),
    read('bristol stone', 0, 'Bridge and stone.', false),
  ]) {
    assertEq(test.chunk.referenceText, 'Ready now.', 'weak or unrelated speech cannot extend a stopped read');
  }
}

section('scoring: a joined connector can support a closing pair without awarding credit');
{
  const read = (ending: string, words: string, gap = 0, extra = 0) => {
    const tokenized = tokenizePassage('Fly and fry. ' + ending);
    const transcript = 'Fly and fry ' + words;
    const a = new PassageAligner(tokenized);
    const segments = transcript.split(' ').map((segment, i) => {
      const startTimeMillis = i * 400 + (i < 3 ? 0 : gap);
      return { segment, startTimeMillis, endTimeMillis: startTimeMillis + 400 };
    });
    const duration = segments.at(-1)!.endTimeMillis + extra;
    a.handleEvent({ transcript, segments, isFinal: true, atActiveMs: duration });
    const chunks = (tail = a.committedInsertions, timeline = a.timeline) =>
      buildChunks(tokenized, timeline, [duration], [0], tail)[0];
    return { a, chunks };
  };
  const { a, chunks } = read('Play and pray.', 'Plain prey.');
  const before = JSON.stringify([a.timeline, a.committedInsertions, a.refWordStatuses()]);
  assertEq(chunks().referenceText, 'Fly and fry. Play and pray.', 'both stems, nasal and closing vowel agree');
  assertEq(chunks().endMs, 2000, 'include the entire final word');
  assertEq(a.matchedCount, 3, 'live alignment gives no extra credit');
  assertEq(JSON.stringify([a.timeline, a.committedInsertions, a.refWordStatuses()]), before, 'live evidence unchanged');
  assertEq(read('Stay and grey.', 'Stain gray.').chunks().matchableEnd, 6, 'another pair with reversed spelling');
  for (const attempt of [
    read('Play and pray.', 'Plain'), read('Play and pray.', 'Plum prey.'),
    read('Play and pray.', 'Plain grey.'), read('Play and pray.', 'Plain. Prey.'),
    read('Play and pray.', 'Plain prey.', 2000), read('Play and pray.', 'Plain prey.', 0, 2000),
    read('Play and pray. More words.', 'Plain prey.'), read('Play or pray.', 'Plain prey.'),
  ]) {
    assertEq(attempt.chunks().referenceText, 'Fly and fry.', 'incomplete or unrelated speech stays outside the clip');
  }
  const [first, last] = a.committedInsertions;
  for (const change of [
    { segmentIndex: 1 }, { endMsInSegment: null }, { startMsInSegment: last.endMsInSegment },
    { endMsInSegment: 2100 }, { filler: true }, { substitution: true },
  ]) {
    assertEq(chunks([first, { ...last, ...change }]).matchableEnd, 3, 'require two independent in-range spans');
  }
  const uncertain = a.timeline.map((t, i) => t && i === 1 ? { ...t, alternativeOnly: true as const } : t);
  assertEq(chunks(undefined, uncertain).matchableEnd, 3, 'both preceding words need independent support');
}

section('scoring: a replacement can precede a compressed closing sentence');
{
  const tokenized = tokenizePassage('Ready for school. Bridge and stone. Keep walking.');
  const a = new PassageAligner(tokenized);
  a.handleEvent({
    transcript: 'ready for bike bristol stone', isFinal: true, atActiveMs: 4000,
    segments: [
      { segment: 'ready for', startTimeMillis: 0, endTimeMillis: 1400 },
      { segment: 'bike', startTimeMillis: 1400, endTimeMillis: 1900 },
      { segment: 'bristol stone', startTimeMillis: 1900, endTimeMillis: 3900 },
    ],
  });
  const before = JSON.stringify([a.timeline, a.committedInsertions, a.refWordStatuses()]);
  const tail = a.committedInsertions;
  const read = (words = tail, passage = tokenized, duration = 4000) =>
    buildChunks(passage, a.timeline, [duration], [0], words);
  const [chunk] = read();
  assertEq(chunk.referenceText, 'Ready for school. Bridge and stone.', 'reserve one trailing replacement');
  assertEq(chunk.matchableEnd, 6, 'replacement counts toward the reference range');
  assertEq(chunk.endMs, 4000, 'the final phrase retains its audio');
  assertEq(JSON.stringify([a.timeline, a.committedInsertions, a.refWordStatuses()]), before,
    'assessment does not change live judgments');
  for (const change of [
    { norm: 'unrelated' }, { startMsInSegment: null }, { segmentIndex: 1 },
    { startMsInSegment: 1500 }, { startMsInSegment: 3500, endMsInSegment: 3600 },
  ]) {
    const [stopped] = read([tail[0], { ...tail[1], ...change }, tail[2]]);
    assertEq(stopped.referenceText, 'Ready for school.', 'require a continuous, separately timed phrase');
  }
  assertEq(read(tail.slice(1))[0].displayEnd, 3, 'two words alone cannot fill both sentences');
  assertEq(read(tail, tokenizePassage('Ready for school today. Bridge and stone.'))[0].displayEnd, 4,
    'do not jump across multiple uncertain words');
  assertEq(read(tail, tokenized, 1800)[0].displayEnd, 3, 'no recovery after the recording ends');
  const shifted = tail.map(t => ({ ...t, startMsInSegment: t.startMsInSegment! + 25_000,
    endMsInSegment: t.endMsInSegment! + 25_000 }));
  const timeline = a.timeline.map(t => t && ({ ...t, startMsInSegment: t.startMsInSegment! + 25_000,
    endMsInSegment: t.endMsInSegment! + 25_000 }));
  const split = buildChunks(tokenized, timeline, [29_000], [0], shifted);
  assertEq(split.map(c => c.referenceText), ['Ready for school.', 'Bridge and stone.'],
    'a clip splits at the replacement boundary');
  assertEq(split[0].endMs, 27_500, 'first clip ends after the replacement and padding');
  assertEq(split.at(-1)?.startMs, 26_500, 'next clip retains lead-in');
}

section('scoring: noisy final clauses need separate, timed evidence');
{
  const target = 'On Monday morning, gather the bright blue shells, then return home.';
  const heard = 'By early evening, gathering a few shiny bells, then travel south.';
  const read = (text: string, options: { extra?: string; gap?: number; step?: number; weak?: boolean } = {}) => {
    const tokenized = tokenizePassage('All set. ' + target + (options.extra ?? ''));
    const a = new PassageAligner(tokenized);
    a.handleEvent({ transcript: 'all set', isFinal: true, atActiveMs: 1000,
      segments: [{ segment: 'all set', startTimeMillis: 0, endTimeMillis: 1000 }] });
    // Supply a continuous unmatched run, as after a recognition dropout.
    const step = options.step ?? 400;
    const tail: CommittedInsertion[] = text.split(' ').map((raw, i) => ({
      raw, norm: raw.replace(/[,.]/g, '').toLowerCase(), confidence: options.weak ? 0.2 : 0.9,
      afterMatchableIndex: 1, segmentIndex: 0, filler: false, discourseMarker: false,
      startMsInSegment: 1200 + i * step + (options.gap ?? 0),
      endMsInSegment: 1200 + (i + 1) * step + (options.gap ?? 0), atActiveMs: 8000,
    }));
    const [chunk] = buildChunks(tokenized, a.timeline, [8000], [0], tail);
    return chunk;
  };
  assertEq(read(heard).referenceText, 'All set. ' + target, 'two distinct clauses support assessment');
  assertEq(read(heard).endMs, 6200, 'use the end of the recorded phrase');
  for (const attempt of [
    read(heard.replace('gathering', 'painting')), read(heard.replace('then', 'you')),
    read(heard.replace('bells', 'rocks')), read(heard.replace('evening,', 'evening')),
    read(heard.replace('shiny bells,', 'shiny bells.')), read(heard.replace('south.', 'south for the winter.')),
    read(heard, { extra: ' More to read.' }), read(heard, { gap: 2000 }),
    read(heard, { step: 50 }), read(heard, { weak: true }),
  ]) {
    assertEq(attempt.referenceText, 'All set.', 'insufficient evidence for an entire final sentence');
  }
}

section('scoring: a long ambiguous word needs independent evidence of the next phrase');
{
  const read = (word: string, span: number, tail: string, gap = 0, start = 1500, middle = 'Near the hill.') => {
    const tokenized = tokenizePassage('We saw the hall. ' + middle + ' Bridge and stone. Keep walking.');
    const a = new PassageAligner(tokenized);
    const end = start + span;
    const segments = [
      { segment: 'we saw the', startTimeMillis: 0, endTimeMillis: start },
      { segment: word, startTimeMillis: start, endTimeMillis: end },
    ];
    if (tail) segments.push({ segment: tail, startTimeMillis: end + gap, endTimeMillis: end + gap + 1800 });
    const duration = segments.at(-1)!.endTimeMillis + 200;
    a.handleEvent({ transcript: segments.map(s => s.segment).join(' '), isFinal: true, atActiveMs: duration, segments });
    const chunks = buildChunks(tokenized, a.timeline, [duration], [0], a.committedInsertions);
    return { a, chunks, text: chunks.map(c => c.referenceText).join(' ') };
  };
  const expected = 'We saw the hall. Near the hill. Bridge and stone.';
  const recovered = read('hill', 2400, 'bristol stone');
  assertEq(recovered.text, expected, 'include only the two corroborated phrases');
  assertEq(recovered.a.matchedCount, 4, 'no new live matches');
  assertEq(recovered.a.timeline.filter(Boolean).length, 4, 'no invented timeline entries');
  const split = read('hill', 2400, 'bristol stone', 0, 24_000);
  assertEq(split.text, expected, 'the reference remains contiguous across clips');
  assertEq(split.chunks[0].referenceText, 'We saw the hall. Near the hill.', 'compressed speech stays in its own clip');
  assert(split.chunks.every(c => c.endMs - c.startMs <= MAX_CHUNK_MS), 'cap preserved');
  for (const test of [
    read('hill', 2400, ''), read('hill', 300, 'bristol stone'), read('hall', 2400, 'bristol stone'),
    read('hill', 2400, 'bristol stone', 2000), read('hill', 2400, 'extra noise'),
    read('hill', 6000, 'bristol stone', 0, 1500, 'Near a very tall green hill.'),
  ]) {
    assertEq(test.text, 'We saw the hall.', 'a stop, skip or unrelated speech cannot add two sentences');
  }

  // The timing span can be attached to the shared connector instead
  // of the last word. Check that it is continuous with the fuzzy ending.
  const compressed = (middle = 'Near the hill.', gap = 0, extended = 2100) => {
    const passage = tokenizePassage('We saw the hall. ' + middle + ' Bridge and stone. Keep walking.');
    const a = new PassageAligner(passage);
    const start = 1000 + extended + gap;
    const segments = [
      { segment: 'we saw', startTimeMillis: 0, endTimeMillis: 1000 },
      { segment: 'the', startTimeMillis: 1000, endTimeMillis: 1000 + extended },
      { segment: 'hill', startTimeMillis: start, endTimeMillis: start + 500 },
      { segment: 'bristol stone', startTimeMillis: start + 500, endTimeMillis: start + 2300 },
    ];
    a.handleEvent({ transcript: 'we saw the hill bristol stone', isFinal: true,
      atActiveMs: start + 2400, segments });
    const chunks = buildChunks(passage, a.timeline, [start + 2400], [0], a.committedInsertions);
    return { a, chunk: chunks[0] };
  };
  const full = compressed();
  assertEq(full.chunk.referenceText, expected, 'retain a phrase absorbed into a shared connector');
  assertEq(full.chunk.endMs, 5500, 'include the independently heard final word');
  assertEq(full.a.timeline.filter(Boolean).length, 4, 'do not turn extra duration into matches');
  for (const test of [compressed('Near a hill.'), compressed(undefined, 1800), compressed(undefined, 0, 900)]) {
    assertEq(test.chunk.referenceText, 'We saw the hall.', 'a different connector, gap or short span cannot extend coverage');
  }
}

section('scoring: include uncertain final audio when deciding where to split');
{
  const tokenized = tokenizePassage('One two. Three four five.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'one two three four whale',
    isFinal: true,
    atActiveMs: 29_000,
    segments: [
      { startTimeMillis: 0, endTimeMillis: 15_000, segment: 'one two' },
      { startTimeMillis: 15_000, endTimeMillis: 27_000, segment: 'three four' },
      { startTimeMillis: 27_000, endTimeMillis: 28_800, segment: 'whale' },
    ],
  });
  const chunks = buildChunks(tokenized, a.timeline, [29_000], [0], a.committedInsertions);
  assertEq(chunks.length, 2, 'extended sentence triggers a split before packing');
  assertEq(chunks.at(-1)?.endMs, 29_000, 'no truncation at the first chunk limit');
  assert(chunks.every(c => c.endMs - c.startMs <= MAX_CHUNK_MS), 'cap preserved');
}

section('scoring: azure aggregation + word mapping');
{
  const tokenized = tokenizePassage('Alpha beta gamma. Delta epsilon zeta.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({
    transcript: 'alpha beta gamma delta epsilon zeta',
    isFinal: true,
    atActiveMs: 4000,
    segments: [{ startTimeMillis: 0, endTimeMillis: 3800, segment: 'alpha beta gamma delta epsilon zeta' }],
  });
  const chunks = buildChunks(tokenized, a.timeline, [5000], [0]);
  assertEq(chunks.length, 1, 'single chunk');

  const assessment: ChunkAssessment = {
    accuracyScore: 90,
    fluencyScore: 85,
    completenessScore: 100,
    prosodyScore: 80,
    pronScore: 88,
    words: [
      { word: 'alpha', accuracyScore: 95, errorType: 'None', startMs: 0, durationMs: 400 },
      {
        word: 'beta',
        accuracyScore: 45,
        errorType: 'Mispronunciation',
        startMs: 450,
        durationMs: 400,
      },
      { word: 'gamma', accuracyScore: null, errorType: 'Omission', startMs: null, durationMs: null },
      { word: 'um', accuracyScore: null, errorType: 'Insertion', startMs: 900, durationMs: 200 },
      { word: 'delta', accuracyScore: 92, errorType: 'None', startMs: 1150, durationMs: 400 },
      { word: 'epsilon', accuracyScore: 91, errorType: 'None', startMs: 1600, durationMs: 400 },
      { word: 'zeta', accuracyScore: 90, errorType: 'None', startMs: 2050, durationMs: 400 },
    ],
  };

  const params = {
    tokenized,
    statuses: a.refWordStatuses(),
    insertions: a.committedInsertions,
    paceWpm: 120,
    targetWpm: 120,
    fillerCount: 1,
    durationMs: 4000,
    audioUri: 'file:///tmp/x.wav',
    waveform: Array.from({ length: 30 }, () => 0.5),
    chunks,
    assessments: [assessment],
  };
  const result = buildAzureResult(params);
  for (const prosodyScore of [null, -1, 101, NaN, 0, assessment.fluencyScore]) {
    const grade = buildAzureResult({ ...params, assessments: [{ ...assessment, prosodyScore }] })!;
    const measured = prosodyScore != null && prosodyScore >= 0 && prosodyScore <= 100;
    const eligible = { ...grade, spokenWords: 40, durationMs: 10_000 };
    assertEq(sessionSkills(eligible).intonation, measured ? prosodyScore : null,
      'expression requires a valid score, including zero and a tie with fluency');
    assertEq(grade.overallScore, Math.round(measured ? (315 + prosodyScore) / 5 : 315 / 4),
      'only measured skills contribute to the raw result');
    assertEq(speakingScore(eligible), grade.overallScore, 'the session and result use the same skills');
  }
  const stray = { ...assessment, accuracyScore: 0, words: [assessment.words[3]] };
  assertEq(buildAzureResult({ ...params, assessments: [stray] }), null,
    'an insertion alone cannot turn a basic result into a detailed assessment');
  const split = {
    ...params,
    chunks: [
      { ...chunks[0], displayEnd: 3, matchableEnd: 3, matchableCount: 3, referenceText: 'Alpha beta gamma.' },
      { ...chunks[0], displayStart: 3, matchableStart: 3, matchableCount: 3, referenceText: 'Delta epsilon zeta.' },
    ],
  };
  const first = { ...assessment, words: assessment.words.slice(0, 3) };
  const partial = buildAzureResult({ ...split, assessments: [first, stray] });
  assertEq(partial?.accuracy, 90, 'scores from a chunk with no assessed reference positions stay out');
  assertEq(partial?.words.length, 6, 'unusable chunks keep their live words without stray insertions');
  const silent = { ...first, prosodyScore: null };
  assertEq(buildAzureResult({ ...split, assessments: [silent, stray] })?.intonationMeasured, false,
    'a score on a chunk with no mapped words cannot supply expression');
  const mixed = buildAzureResult({
    ...split, assessments: [silent, { ...assessment, prosodyScore: 51, words: assessment.words.slice(4) }],
  })!;
  assertEq(sessionSkills({ ...mixed, spokenWords: 40, durationMs: 10_000 }).intonation, 51,
    'the measured clip alone determines expression');

  const inserted = (word: string, startMs: number | null) => ({
    word, startMs, durationMs: 150, accuracyScore: null, errorType: 'Insertion' as const,
  });
  const across = (nextSegment: number) => buildAzureResult({
    ...params,
    chunks: [
      { ...chunks[0], startMs: 0, endMs: 1550, displayEnd: 3, matchableEnd: 3, matchableCount: 3,
        referenceText: 'Alpha beta gamma.' },
      { ...chunks[0], startMs: 700, segmentIndex: nextSegment, displayStart: 3, matchableStart: 3,
        matchableCount: 3, referenceText: 'Delta epsilon zeta.' },
    ],
    assessments: [
      { ...assessment, words: [
        ...assessment.words.slice(0, 2),
        { word: 'gamma', accuracyScore: 95, errorType: 'None', startMs: 880, durationMs: 180 },
        inserted('um', 1070), inserted('delta', 1250),
      ] },
      { ...assessment, words: [
        inserted('gamma', 200), inserted('um', 390), inserted('well', null),
        { ...assessment.words[4], startMs: 550 }, ...assessment.words.slice(5),
      ] },
    ],
  })!.words.map(w => w.word);
  assertEq(across(0), ['Alpha', 'beta', 'gamma.', 'um', 'well', 'Delta', 'epsilon', 'zeta.'],
    'overlap includes a single hesitation and no repeated boundary words');
  assertEq(across(1), ['Alpha', 'beta', 'gamma.', 'um', 'delta', 'gamma', 'um', 'well', 'Delta', 'epsilon', 'zeta.'],
    'a new recording can repeat the same words at the same offsets');

  assert(result !== null, 'azure result built');
  if (result) {
    assertEq(result.source, 'azure', 'source azure');
    assertEq(result.accuracy, 90, 'accuracy from chunk');
    assertEq(result.fluency, 85, 'fluency from chunk');
    assertEq(result.intonation, 80, 'prosody → intonation');
    const statuses = result.words.map((w) => `${w.word}:${w.status}`);
    assertEq(
      statuses,
      [
        'Alpha:good',
        'beta:mispronounced',
        'gamma.:omitted',
        'um:inserted',
        'Delta:good',
        'epsilon:good',
        'zeta.:good',
      ],
      'per-word verdicts with insertion spliced',
    );
    assertEq(result.words[1].score, 45, 'mispronounced keeps azure score');
    // completeness capped by attempted/total = 5/6.
    assert(result.completeness <= 84, `completeness capped by omission (got ${result.completeness})`);
    // The score is the mean of the five skills, not a weighted pron blend:
    // accuracy 90, fluency 85, pace 100 (on target), fillers 40 (one filler over
    // the 10s minimum duration → 6/min → 100 - 60), intonation 80 → 79.
    assertEq(result.overallScore, 79, 'score is the mean of the five skills');
    // `overallScore` is the raw formula. `speakingScore` additionally applies the
    // eligibility gate, and this fixture speaks only five words, so it is
    // excluded — the two agreeing unconditionally would mean the gate is not
    // reaching the result path at all, which was the bug on the results screen.
    assertEq(speakingScore(result), null, 'the shared definition gates this fixture out');
    // 10s keeps the filler rate identical (fillerScore floors duration at 10s),
    // so the expected 79 is unchanged and only the gate flips.
    assertEq(
      result.overallScore,
      speakingScore({ ...result, spokenWords: 40, durationMs: 10_000 }),
      'builder and the shared score definition agree on a scorable session',
    );
  }
}

section('scoring: all-chunks-failed returns null; live fallback works');
{
  const tokenized = tokenizePassage('Alpha beta gamma delta.');
  const a = new PassageAligner(tokenized);
  a.beginSegment(0);
  a.handleEvent({ transcript: 'alpha beta um gamma', isFinal: true, atActiveMs: 3000 });
  const chunks = buildChunks(tokenized, a.timeline, [4000], [0]);

  const nullResult = buildAzureResult({
    tokenized,
    statuses: a.refWordStatuses(),
    insertions: a.committedInsertions,
    paceWpm: 100,
    targetWpm: 120,
    fillerCount: a.fillerCount,
    durationMs: 3000,
    audioUri: null,
    waveform: Array.from({ length: 30 }, () => 0.4),
    chunks,
    assessments: chunks.map(() => null),
  });
  assertEq(nullResult, null, 'all chunks failed → null');

  const live = buildLiveFallbackResult({
    tokenized,
    statuses: a.refWordStatuses(),
    insertions: a.committedInsertions,
    paceWpm: 100,
    targetWpm: 120,
    fillerCount: a.fillerCount,
    durationMs: 3000,
    audioUri: null,
    waveform: Array.from({ length: 30 }, () => 0.4),
  });
  assertEq(live.source, 'live', 'live source');
  assertEq(live.fillerCount, 1, 'filler carried');
  const wordStatuses = live.words.map((w) => `${w.word}:${w.status}`);
  assertEq(
    wordStatuses,
    ['Alpha:good', 'beta:good', 'um:inserted', 'gamma:good', 'delta.:omitted'],
    'live verdicts with filler spliced',
  );
  assertEq(live.completeness, 75, '3/4 matched → 75');
  assert(live.overallScore > 0 && live.overallScore <= 100, 'overall in range');
  assert(live.intonation === 70, 'neutral intonation proxy');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
