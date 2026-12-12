import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import response from '../fixtures/azure-phoneme-response.json';
import { azureAssessor } from './azure';
import { loadCorpus } from './corpus';

const dir = mkdtempSync(join(tmpdir(), 'clarity-runner-'));
const cli = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/eval-voice.ts'), ...args],
  { cwd: dir, encoding: 'utf8', timeout: 30_000 });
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
  console.log('Voice runner, history, offline replay and assessment cache passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
