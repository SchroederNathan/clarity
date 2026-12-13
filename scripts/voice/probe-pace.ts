/** Test basic pace on two copies of a reading with identical spoken audio. */
import { createHash, randomInt } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import { buildWavHeader, parseWavHeader } from '@/services/wav';
import { selectAppleRecognition } from './apple';
import { practice } from './pipeline';
import { audioPaths, savedAudio } from './saved-audio';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2), options: { seed: { type: 'string' } }, allowPositionals: true,
});
const seed = values.seed === undefined ? randomInt(2 ** 32) : Number(values.seed);
if (positionals.length !== 1 || !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
    (values.seed !== undefined && !/^\d+$/.test(values.seed))) {
  throw new Error('Usage: bun scripts/voice/probe-pace.ts <saved audio run or take> [--seed N]');
}
const paths = audioPaths(positionals[0]);

// Derive the same delays for a single take and a full batch, independent
// of directory order. The original PCM stays byte-identical in the middle.
function addQuietTime(wav: Uint8Array, hash: string) {
  const f = parseWavHeader(wav);
  const bytes = createHash('sha256').update(seed + '/' + hash).digest();
  const leadMs = bytes[0] < 51 ? 0 : 500 + bytes.readUInt16LE(1) % 2501;
  const tailMs = bytes[3] < 64 && leadMs ? 0 : 500 + bytes.readUInt16LE(4) % 2501;
  const noise = [0, 8, 32, 56][bytes[6] % 4];
  let state = bytes.readUInt32LE(8);
  // measureAudio has verified 16 kHz mono PCM16.
  const samples = new Int16Array(f.dataByteLength / 2 + (leadMs + tailMs) * 16);
  for (let i = 0; i < (leadMs + tailMs) * 16; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    samples[i < leadMs * 16 ? i : i + f.dataByteLength / 2] = (state / 0x80000000 - 1) * noise;
  }
  const pcm = new Uint8Array(samples.buffer);
  pcm.set(wav.subarray(f.dataOffset, f.dataOffset + f.dataByteLength), leadMs * 32);
  return { padded: Buffer.concat([buildWavHeader(f, pcm.length), pcm]), leadMs, tailMs, noise };
}

const errors = [];
let unstable = 0;
let pauseChanges = 0;
let unavailable = 0;
for (const path of paths) {
  const { take, recognition, recognizer, wavHash, wav, audio: { durationMs } } = savedAudio(path);
  const speech = selectAppleRecognition(take.reference, recognition, recognizer?.phrases, durationMs);
  const { padded, leadMs, tailMs, noise } = addQuietTime(wav, wavHash);
  const shift = (segments: LiveRecognitionHypothesis['segments']) => segments?.map(s => ({
    ...s, startTimeMillis: s.startTimeMillis + leadMs, endTimeMillis: s.endTimeMillis + leadMs,
  }));
  const before = practice(take, speech, wav).result;
  const after = practice(take, {
    ...speech, segments: shift(speech.segments),
    nativeTop: speech.nativeTop && { ...speech.nativeTop, segments: shift(speech.nativeTop.segments) },
  }, padded).result;
  if (!isDeepStrictEqual(before.words, after.words) || before.fillerCount !== after.fillerCount ||
      before.discourseMarkerCount !== after.discourseMarkerCount) {
    throw new Error('Changing only quiet edges altered word or event judgments in ' + path);
  }
  const missing = !before.paceWpm || !after.paceWpm;
  const drift = !missing && Math.abs(after.paceWpm - before.paceWpm) > before.paceWpm * 0.08;
  const pauses = before.pauseCount !== after.pauseCount ||
    Math.abs((before.longestPauseMs ?? 0) - (after.longestPauseMs ?? 0)) > 300;
  if (missing) unavailable++;
  if (drift) unstable++;
  if (pauses) pauseChanges++;
  if (missing || drift || pauses) errors.push({
    name: basename(path), leadMs, tailMs, noise, before: before.paceWpm, after: after.paceWpm, pauses,
  });
}
console.log(JSON.stringify({ seed, recordings: paths.length, unstable, pauseChanges, unavailable, errors }, null, 2));
if (errors.length) process.exitCode = 1;
