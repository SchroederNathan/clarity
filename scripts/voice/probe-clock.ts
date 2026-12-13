/** Replay the same timed speech through Expo's iOS seconds-to-ms conversion. */
import { basename } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { appleUpdates } from './apple';
import { practiceUpdates, type Practice } from './pipeline';
import { audioPaths, savedAudio } from './saved-audio';

const { positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true });
if (positionals.length !== 1) throw new Error('Usage: bun scripts/voice/probe-clock.ts <saved audio run or take>');
const paths = audioPaths(positionals[0]);

function snapshot({ base, chunks, result }: Practice) {
  return {
    words: result.words, statuses: base.statuses, timeline: base.timeline, insertions: base.insertions,
    counts: [result.fillerCount, result.discourseMarkerCount], pace: result.paceWpm,
    pauses: [result.pauseCount, result.longestPauseMs], chunks,
    evidence: base.assessmentEvidence?.(),
  };
}

let callbacks = 0, segments = 0, roundoff = 0, untimed = 0;
const changes = [], unavailable = [];
for (const path of paths) {
  const { take, recognition, recognizer, wav, audio } = savedAudio(path);
  if (!recognizer?.phrases) throw new Error('Expected saved Apple phrases in ' + path);
  const captured = appleUpdates(recognition, recognizer.phrases, audio.durationMs);
  const { updates } = captured;
  callbacks += updates.length;
  untimed += captured.untimed;
  const name = basename(path);
  const previous = segments;
  // Keep callback arrival times fixed. Convert the word start and duration
  // separately for every alternative, including the native first choice.
  const converted = updates.map(update => ({
    ...update,
    hypotheses: update.hypotheses.map(h => ({
      ...h,
      segments: h.segments?.map(s => {
        const startTimeMillis = (s.startTimeMillis / 1000) * 1000;
        const endTimeMillis = startTimeMillis + ((s.endTimeMillis - s.startTimeMillis) / 1000) * 1000;
        segments++;
        if (startTimeMillis !== s.startTimeMillis || endTimeMillis !== s.endTimeMillis) roundoff++;
        return { ...s, startTimeMillis, endTimeMillis };
      }),
    })),
  }));
  if (previous === segments) {
    unavailable.push(name);
    continue;
  }
  const before = snapshot(practiceUpdates(take, updates, wav));
  const after = snapshot(practiceUpdates(take, converted, wav));
  const keys = Object.keys(before) as (keyof typeof before)[];
  const fields = keys.filter(k => !isDeepStrictEqual(before[k], after[k]));
  if (fields.length) changes.push({ name, fields });
}

console.log(JSON.stringify({
  recordings: paths.length, callbacks, untimed, segments, roundoff, unavailable, changes,
}, null, 2));
if (changes.length || unavailable.length) process.exitCode = 1;
