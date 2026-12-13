import { PAUSE_MIN_MS } from '@/lib/score';
import { parseWavHeader } from './wav';

/**
 * A recognizer can attach part of a silent gap to a word on either side,
 * or give a whole phrase one timestamp. Prefer the captured signal when
 * the recording has a clear separation between speech and background.
 * Only use a continuous recording. Pausing the mic isn't a speech pause.
 */
export function audioPauses(wav: Uint8Array) {
  const f = parseWavHeader(wav);
  if (f.audioFormat !== 1 || f.channels !== 1 || f.bitsPerSample !== 16 ||
      f.blockAlign !== 2 || f.sampleRate < 8000) return;
  const frameMs = 20;
  const frameSize = Math.round(f.sampleRate * frameMs / 1000);
  const samples = f.dataByteLength / 2;
  if (samples < f.sampleRate * PAUSE_MIN_MS / 1000) return;

  // Scan the original PCM, including any partial final frame. Even a
  // single peak at -54 dBFS can be part of a quiet consonant.
  const data = new DataView(wav.buffer, wav.byteOffset + f.dataOffset, f.dataByteLength);
  const toMs = (count: number) => Math.round(count * 1000 / f.sampleRate);
  const quietEdge = (fromEnd: boolean) => {
    let count = 0;
    let energy = 0;
    while (count < samples) {
      const index = fromEnd ? samples - count - 1 : count;
      const sample = data.getInt16(index * 2, true);
      if (Math.abs(sample) >= 64) break;
      energy += sample * sample;
      count++;
    }
    return { count, energy };
  };
  const head = quietEdge(false);
  if (head.count === samples) return;
  const tail = quietEdge(true);
  // Keep 60 ms of context and all brief delays in the pace interval.
  const trim = (ms: number) => ms >= 500 ? ms - 60 : 0;
  const quietMs = trim(toMs(head.count)) + trim(toMs(tail.count));
  const span = toMs(samples) - quietMs;

  // A long recording delay must not dilute the estimate of speech
  // volume. Anchor the 20 ms frames to the signal in a delayed read.
  const start = head.count;
  const end = samples - tail.count;
  const step = Math.max(1, Math.floor(f.sampleRate / 4000));
  const frames = Math.floor((end - start) / frameSize);
  if (frames * frameMs < PAUSE_MIN_MS) return;
  const levels = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let energy = 0;
    for (let s = 0; s < frameSize; s += step) {
      const sample = data.getInt16((start + i * frameSize + s) * 2, true);
      energy += sample * sample;
    }
    levels[i] = Math.sqrt(energy / Math.ceil(frameSize / step));
  }

  const sorted = levels.slice().sort();
  // Sustained quiet at an edge is also a sample of background noise.
  const interior = sorted[Math.floor(frames * 0.1)];
  const noise = quietMs
    ? Math.min(interior, Math.sqrt((head.energy + tail.energy) / (head.count + tail.count)))
    : interior;
  const speech = sorted[Math.floor(frames * 0.9)];
  // Require ~16 dB of contrast. Reject silence, constant noise and a few
  // isolated peaks rather than interpreting those as a fluent reading.
  if (speech < Math.max(128, noise * 6)) return;
  const threshold = Math.max(48, 2 * noise, speech / 50);
  let last = -1;
  let pauseCount = 0;
  let longestPauseMs = 0;
  for (let i = 2; i < frames; i++) {
    // Even a short click can straddle two frame boundaries. Require three
    // active frames and measure from the onset of the first.
    if (levels[i - 2] < threshold || levels[i - 1] < threshold || levels[i] < threshold) continue;
    if (last >= 0) {
      const firstActive = i - 2;
      const gap = (firstActive - (last + 1)) * frameMs;
      if (gap >= PAUSE_MIN_MS) {
        pauseCount++;
        longestPauseMs = Math.max(longestPauseMs, gap);
      }
    }
    last = i;
  }
  if (last < 0) return;
  return {
    pauseCount, longestPauseMs,
    ...(quietMs > 0 && span >= 2000 ? { speechSpanMs: span } : {}),
  };
}
