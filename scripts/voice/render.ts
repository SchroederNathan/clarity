import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAUSE_MIN_MS } from '@/lib/score';
import { buildWavHeader, parseWavHeader } from '@/services/wav';
import type { Take } from './speakers';

const format = { channels: 1, sampleRate: 16_000, bitsPerSample: 16 };
const samplesPerMs = format.sampleRate / 1_000;
const say = '/usr/bin/say';
let voices: string[] | undefined;

// A transient empty synthesis can be retried within the verification budget.
export class EmptySpeechError extends Error {}

function isSynthesisTimeout(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT' &&
    'path' in error && error.path === say &&
    'spawnargs' in error && Array.isArray(error.spawnargs) && error.spawnargs.includes('-o');
}

function pcm(wav: Uint8Array): Int16Array {
  const header = parseWavHeader(wav);
  if (header.audioFormat !== 1 || header.channels !== 1 ||
      header.sampleRate !== format.sampleRate || header.bitsPerSample !== 16) {
    throw new Error('Expected mono 16 kHz PCM16 audio');
  }
  return new Int16Array(wav.buffer, wav.byteOffset + header.dataOffset, header.dataByteLength / 2);
}

// Keep the script and voice independent of the background noise. Changing the
// noise level for a paired test scales exactly the same sequence of samples.
function mixNoise(samples: Int16Array, take: Take) {
  if (take.noiseDb == null) return;
  const peak = 32_767 * 10 ** (take.noiseDb / 20);
  let state = take.seed ^ Math.imul(take.session, 0x9e3779b9);
  for (let i = 0; i < samples.length; i++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const noise = Math.round((state / 0x80000000 - 1) * peak);
    samples[i] = Math.max(-32_768, Math.min(32_767, samples[i] + noise));
  }
}

// The same requested say rate can differ by over 50 WPM across voices. Apply
// a single pitch-preserving correction to all phrases, retaining natural
// differences between short, easy phrases and more difficult ones.
function calibrate(samples: Int16Array, tempo: number) {
  if (!Number.isFinite(tempo) || tempo <= 0) throw new Error('Invalid voice tempo');
  // FFmpeg rejects factors below 0.5 and skips samples above 2. Chain
  // equal adjustments so every stage stays within its supported range.
  const stages = Math.max(1, Math.ceil(Math.abs(Math.log2(tempo))));
  const filter = Array(stages).fill(`atempo=${tempo ** (1 / stages)}`).join(',');
  const data = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 's16le', '-ar', String(format.sampleRate), '-ac', '1', '-i', 'pipe:0',
    '-af', filter, '-f', 's16le', 'pipe:1',
  ], { input: samples, maxBuffer: 8_000_000, timeout: 30_000 });
  if (!data.length) throw new EmptySpeechError('No speech after tempo correction');
  return new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2);
}

/** One take only. After two independent syntheses return identical PCM,
 * keep that phrase fixed while the other phrases are still being checked. */
class PhraseVerification {
  readonly confirmed = new Map<number, Int16Array>();
  private readonly seen = new Map<number, Set<string>>();

  observe(first: number, speech: Int16Array) {
    const hash = createHash('sha256').update(speech).digest('hex');
    const hashes = this.seen.get(first) ?? new Set<string>();
    if (hashes.has(hash)) this.confirmed.set(first, speech);
    hashes.add(hash);
    this.seen.set(first, hashes);
  }
}

/** Render entire phrases so the voice retains its natural inflection. Split
 * only at injected pauses, where say's silence commands stack with punctuation
 * and add a variable amount of dead air. */
export function renderTake(take: Take, verification?: PhraseVerification): Uint8Array {
  if (process.platform !== 'darwin') throw new Error('Voice rendering requires macOS say');
  if (!take.tokens.length) throw new Error('Cannot render an empty take');
  // say silently uses the default voice for an unknown name. Some macOS
  // versions append a locale qualifier even for single-locale voices.
  voices ??= execFileSync(say, ['-v', '?'], { encoding: 'utf8' })
    .split('\n').map(line => line.split(/\s+\w+_\w+\s+#/)[0]);
  if (!voices.some(name => name === take.voice || name.startsWith(take.voice + ' ('))) {
    throw new Error(`Voice "${take.voice}" unavailable. Check say -v '?'`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'clarity-voice-'));
  const phrases: { pauseBeforeMs: number; speech: Int16Array }[] = [];
  try {
    for (let i = 0; i < take.tokens.length;) {
      const first = i++;
      while (i < take.tokens.length && !take.tokens[i].pauseBeforeMs) i++;
      const pauseBeforeMs = take.tokens[first].pauseBeforeMs;
      const confirmed = verification?.confirmed.get(first);
      if (confirmed) {
        phrases.push({ pauseBeforeMs, speech: confirmed });
        continue;
      }
      const text = take.tokens.slice(first, i).map(t => t.text).join(' ');
      const file = join(dir, `${first}.wav`);
      execFileSync(say, ['-v', take.voice, '-r', String(take.wpm), '-o', file,
        '--data-format=LEI16@16000', '--channels=1', '--', text], { timeout: 30_000 });
      const samples = pcm(readFileSync(file));
      // Exclude TTS padding from the pace calculation. Keep quiet consonants
      // by cutting at a low peak threshold (about -60 dBFS).
      const start = samples.findIndex(s => Math.abs(s) > 32);
      if (start < 0) throw new EmptySpeechError(`No speech from ${take.voice} at token ${first}`);
      let end = samples.length;
      while (Math.abs(samples[end - 1]) <= 32) end--;
      const speech = samples.subarray(start, end);
      verification?.observe(first, speech);
      phrases.push({ pauseBeforeMs, speech });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const desiredMs = take.tokens.reduce((ms, token) => ms + token.endMs - token.startMs, 0);
  const actualMs = phrases.reduce((total, p) => total + p.speech.length, 0) / samplesPerMs;
  const tempo = actualMs / desiredMs;
  const parts = phrases.flatMap(({ pauseBeforeMs, speech }) => [
    new Int16Array(pauseBeforeMs * samplesPerMs),
    calibrate(speech, tempo),
  ]);
  const bytes = parts.reduce((length, part) => length + part.byteLength, 0);
  const header = buildWavHeader(format, bytes);
  const wav = new Uint8Array(header.length + bytes);
  wav.set(header);
  const output = pcm(wav);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  mixNoise(output, take);
  return wav;
}

/** macOS can produce different audio for an identical script and voice.
 * For fixed controls require a repeated waveform before any recognition or
 * scoring. Log every candidate hash, including outliers. */
export function verifyRender(
  take: Take, directory: string,
  render: (take: Take, verification: PhraseVerification) => Uint8Array = renderTake,
) {
  // Remember hashes only. Each invocation still synthesizes its own
  // audio, and neither a transcript nor a judgment can influence selection.
  mkdirSync(directory, { recursive: true });
  const key = createHash('sha256').update(JSON.stringify(take)).digest('hex');
  const file = join(directory, key + '.json');
  const prior: string[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const renderHashes: (string | null)[] = [];
  const verification = new PhraseVerification();
  const history = prior.slice();
  const limit = 8;
  let renderTimeoutAttempt: number | undefined;
  while (renderHashes.length < limit) {
    let wav: Uint8Array;
    try {
      wav = render(take, verification);
    } catch (error) {
      // A busy Mac can stall one local say process. Retry once before
      // recognition, keeping the original script, hashes and attempt cap.
      if (isSynthesisTimeout(error) && !renderTimeoutAttempt && renderHashes.length + 1 < limit) {
        renderTimeoutAttempt = renderHashes.length + 1;
      } else if (!(error instanceof EmptySpeechError)) {
        throw error;
      }
      renderHashes.push(null);
      continue;
    }
    const hash = createHash('sha256').update(wav).digest('hex');
    const seenBefore = prior.includes(hash);
    const repeated = seenBefore || renderHashes.includes(hash);
    renderHashes.push(hash);
    // Retain a bounded history even if an entire batch is inconsistent.
    history.push(hash);
    writeFileSync(file, JSON.stringify(history.slice(-32)));
    if (repeated) return { wav, renderHashes, seenBefore, renderTimeoutAttempt };
  }
  const attempts = renderHashes.map((hash, i) =>
    i + 1 === renderTimeoutAttempt ? 'synthesis timeout' : hash ?? 'no speech');
  throw new Error(`Inconsistent render for ${take.speaker} ${take.session} after ${limit} attempts: ${attempts.join(', ')}`);
}

/** Independent acoustic check on the rendered PCM. Count gaps between active
 * 10 ms frames, ignoring leading and trailing silence. The quietest percentile
 * estimates the steady noise floor, including for the noisy speaker. */
export function measureAudio(wav: Uint8Array) {
  const samples = pcm(wav);
  const frameMs = 10;
  const size = frameMs * samplesPerMs;
  const rms: number[] = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let energy = 0;
    for (let j = i; j < i + size; j++) energy += samples[j] ** 2;
    rms.push(Math.sqrt(energy / size));
  }
  const floor = rms.slice().sort((a, b) => a - b)[Math.floor(rms.length / 100)];
  const threshold = Math.max(32, 1.4 * floor);
  let first = -1;
  let last = -1;
  let pauseCount = 0;
  let longestPauseMs = 0;
  for (let i = 0; i < rms.length; i++) {
    if (rms[i] < threshold) continue;
    if (first === -1) first = i;
    const gap = (i - last - 1) * frameMs;
    if (last !== -1 && gap >= PAUSE_MIN_MS) {
      pauseCount++;
      longestPauseMs = Math.max(longestPauseMs, gap);
    }
    last = i;
  }
  if (first === -1) throw new Error('No speech detected in the rendered audio');
  return {
    durationMs: Math.round(samples.length / samplesPerMs),
    spanMs: (last - first + 1) * frameMs,
    pauseCount,
    longestPauseMs,
  };
}
