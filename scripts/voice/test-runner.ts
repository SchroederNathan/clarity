import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import response from '../fixtures/azure-phoneme-response.json';
import { buildWavHeader, sliceWav } from '@/services/wav';
import { azureAssessor, requestBudget } from './azure';
import { loadCorpus } from './corpus';
import { practice, scriptedSpeech } from './pipeline';
import { generateTake, speakers } from './speakers';

const dir = mkdtempSync(join(tmpdir(), 'clarity-runner-'));
const cli = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/eval-voice.ts'), ...args],
  { cwd: dir, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, AZURE_SPEECH_KEY: 'test-only', AZURE_SPEECH_REGION: 'westus' } });
try {
  const batch = cli('--seed', '1337', '--sessions', '5', '--strict');
  assert.equal(batch.status, 0, batch.stderr);
  const folder = batch.stdout.match(/output\/voice-eval\/scripted-1337-\w+/)![0];
  const summary = JSON.parse(readFileSync(join(dir, folder, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.sessions, 50);
  assert.equal(summary.speakers.length, 10);
  const alex = summary.speakers.find((s: { speaker: string }) => s.speaker === 'alex');
  assert.equal(alex.profile.pace.samples, 5);
  assert.equal(alex.weakest, 'pace');
  assert(alex.recommendations.includes('drill-slow-read'));
  const replay = cli('--replay', folder, '--strict');
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), summary.totals);
  assert.notEqual(cli('--speaker', 'missing').status, 0);
  assert.notEqual(cli('--sessions', '0').status, 0);
  assert.notEqual(cli('--azure', '--corpus', 'any.json').status, 0);

  // Simulate a scoring regression against a previously saved answer key.
  const first = join(dir, folder, 'olivia-00001');
  const file = join(first, 'case.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.take.tokens.shift();
  writeFileSync(file, JSON.stringify(data));
  const failed = cli('--replay', first, '--strict');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /false-flag/);

  const manifest = join(dir, 'manifest.json');
  const entry = { speaker: 'reader', reference: 'A clean take', file: 'one.wav' };
  writeFileSync(manifest, JSON.stringify([entry, entry]));
  assert.deepEqual(loadCorpus(manifest).map(item => item.take.session), [1, 2]);
  writeFileSync(manifest, JSON.stringify([{ ...entry, speaker: '../escape' }]));
  assert.throws(() => loadCorpus(manifest));

  // Validate the wire request without credentials or an external call.
  const settings = { region: 'westus', key: 'test-only', cache: join(dir, 'cache') };
  const bytes = Uint8Array.of(1, 2, 3);
  const live = azureAssessor(join(dir, 'one'), settings, async (url, init) => {
    assert.equal(url.hostname, 'westus.stt.speech.microsoft.com');
    const header = new Headers(init.headers).get('Pronunciation-Assessment')!;
    const params = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    assert.equal(params.ReferenceText, 'Café');
    assert.equal(params.EnableProsodyAssessment, false);
    assert.equal(params.PhonemeAlphabet, 'IPA');
    assert.deepEqual(init.body, bytes);
    return Response.json(response);
  });
  assert.deepEqual(await live(bytes, 'Café', 'en-GB'), response);
  const saved = join(dir, 'two');
  const cached = azureAssessor(saved, settings, async () => { throw new Error('Unexpected network call'); });
  assert.deepEqual(await cached(bytes, 'Café', 'en-GB'), response);
  const offline = azureAssessor(saved);
  assert.deepEqual(await offline(bytes, 'Café', 'en-GB'), response);
  await assert.rejects(offline(bytes, 'Café', 'en-US'), /No saved/);
  await assert.rejects(offline(bytes, 'Other', 'en-GB'), /No saved/);
  await assert.rejects(offline(bytes.slice(1), 'Café', 'en-GB'), /No saved/);

  // Re-score the exact audio in a new directory. A zero-call budget makes
  // accidental submissions impossible, even with missing/corrupted inputs.
  const take = generateTake(speakers[5], 1337, 1);
  const recognition = scriptedSpeech(take);
  const wav = new Uint8Array(44 + take.tokens.at(-1)!.endMs * 32);
  wav.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, wav.length - 44));
  new Int16Array(wav.buffer, 44).fill(2000, 8_000);
  const input = { take, recognition, wavHash: createHash('sha256').update(wav).digest('hex'), azure: true };
  writeFileSync(file, JSON.stringify(input));
  writeFileSync(join(first, 'recording.wav'), wav);
  const retry = () => cli('--reassess', first, '--azure', '--max-requests', '0');
  assert.match(retry().stderr, /Stopped at --max-requests/);
  assert.match(cli('--reassess', first, '--azure').stderr, /requires/);
  const previous = azureAssessor(join(first, 'azure'), settings, async () => Response.json({
    RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 90, PronScore: 90,
      Words: take.reference.split(/\s+/).map(Word => ({ Word, ErrorType: 'None' })) }],
  }));
  for (const chunk of practice(take, recognition, wav).chunks) {
    await previous(sliceWav(wav, chunk.startMs, chunk.endMs), chunk.referenceText, take.locale);
  }
  const rerun = retry();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /New Azure requests: 0/);
  const destination = rerun.stdout.match(/output\/voice-eval\/reassessed-\w+/)![0];
  assert.equal(cli('--replay', destination).status, 0);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(input));
  writeFileSync(file, JSON.stringify({ ...input, take: { ...take, recording: true } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  writeFileSync(file, JSON.stringify({ ...input, wavHash: 'changed' }));
  assert.match(retry().stderr, /Changed recording/);
  const budget = requestBudget(0);
  await assert.rejects(budget.send(new URL('https://example.org'), {}), /Stopped at --max-requests/);
  assert.equal(budget.used, 0);
  console.log('Voice runner, history, offline replay and assessment cache passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
