// macOS integration check. Run with bun scripts/voice/test-render.ts.
import assert from 'node:assert/strict';
import { buildWavHeader, parseWavHeader, wavDurationMs } from '@/services/wav';
import { measureAudio, renderTake } from './render';
import { generateTake, speakers } from './speakers';

// Independent test signal with two seconds of dead air at both ends.
const format = { channels: 1, sampleRate: 16_000, bitsPerSample: 16 };
const dataBytes = 9_990 * 32;
const padded = new Uint8Array(44 + dataBytes);
padded.set(buildWavHeader(format, dataBytes));
assert.throws(() => measureAudio(padded), /No speech/);
const samples = new Int16Array(padded.buffer, 44);
for (const start of [2_000, 4_490, 6_990]) {
  samples.fill(2_000, start * 16, (start + 1_000) * 16);
}
assert.deepEqual(measureAudio(padded), {
  durationMs: 9_990, spanMs: 5_990, pauseCount: 1, longestPauseMs: 1_500,
});

const take = generateTake(speakers.find(s => s.id === 'sarah')!, 1337, 1);
assert.throws(() => renderTake({ ...take, voice: 'ClarityUninstalledVoice' }), /unavailable/);
// Force both directions beyond the useful range of one atempo stage,
// without depending on the installed voice's exact speaking rate.
for (const factor of [0.25, 4]) {
  const tokens = take.tokens.slice(0, 8).map(t => ({
    ...t, startMs: t.startMs * factor, endMs: t.endMs * factor,
  }));
  const rendered = measureAudio(renderTake({ ...take, tokens }));
  const expected = tokens.at(-1)!.endMs;
  assert.ok(Math.abs(rendered.durationMs - expected) < Math.max(150, expected * 0.05),
    `expected ${expected} ms, rendered ${rendered.durationMs} ms`);
}
const gaps = [0, 1_000, 2_200];
take.tokens = take.tokens.slice(0, 18).map((token, i) => ({
  ...token, pauseBeforeMs: i % 6 === 0 ? gaps[i / 6] : 0,
}));
const plannedMs = take.tokens.reduce((ms, t) => ms + t.endMs - t.startMs + t.pauseBeforeMs, 0);
for (const noiseDb of [undefined, -28]) {
  const wav = renderTake({ ...take, noiseDb });
  const { channels, sampleRate, bitsPerSample } = parseWavHeader(wav);
  assert.deepEqual({ channels, sampleRate, bitsPerSample }, format);
  // Only the clean version should have 100 ms of digital silence in a gap.
  assert.equal(Buffer.from(wav).includes(Buffer.alloc(3_200)), noiseDb == null);
  const audio = measureAudio(wav);
  assert.equal(audio.durationMs, wavDurationMs(wav));
  assert.ok(Math.abs(audio.spanMs - plannedMs) < 250, JSON.stringify(audio));
  assert.equal(audio.pauseCount, 1);
  assert.ok(Math.abs(audio.longestPauseMs - 2_200) < 250, JSON.stringify(audio));
}
console.log('Voice rendering and acoustic checks passed.');
