import { execFileSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { tokenizePassage } from '@/lib/passage-text';
import { buildContextualStrings, type LiveRecognitionHypothesis } from '@/services/live-recognition';
import { azureAssessor, azureConfig } from './voice/azure';
import { assess, judge, practice, recognitionEdits, scriptedSpeech } from './voice/pipeline';
import { measureAudio, renderTake } from './voice/render';
import { historyRecord, summarize, type Finding } from './voice/report';
import { generateTake, speakers, type Take } from './voice/speakers';

const root = 'output/voice-eval';
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    seed: { type: 'string' }, speaker: { type: 'string' }, sessions: { type: 'string' },
    session: { type: 'string' }, audio: { type: 'boolean' }, azure: { type: 'boolean' },
    replay: { type: 'string' }, strict: { type: 'boolean' }, help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(`bun run eval:voice [--seed N] [--speaker ID] [--sessions N | --session N] [--audio] [--azure] [--strict]
bun run eval:voice --replay <run or take directory> [--strict]

Default: fresh seed, five transcript sessions per speaker.
--audio   Synthesize WAVs and run local macOS recognition.
--azure   Also submit synthesized speech to Azure (billable, requires --audio).
--strict  Exit 1 on judgment discrepancies. Setup and pipeline errors always fail.
Speakers: ${speakers.map(s => s.id).join(', ')}`);
  process.exit(0);
}

function number(value: string, min = 1, max = 10000) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Expected an integer between ${min} and ${max}, got "${value}"`);
  }
  return n;
}
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

type Input = {
  take: Take;
  recognition?: LiveRecognitionHypothesis;
  recognizer?: { locale: string; hints: string[] };
  wavHash?: string;
  azure?: boolean;
};

async function evaluate(input: Input, path: string, wav?: Uint8Array, replay = false) {
  const { take, recognition } = input;
  const script = scriptedSpeech(take);
  const scripted = practice(take, script);
  const run = recognition ? practice(take, recognition, wav) : scripted;
  const audio = wav && measureAudio(wav);
  const edits = recognition && recognitionEdits(script.transcript, recognition.transcript);
  const detailed = input.azure
    ? await assess(run, wav!, take.locale, azureAssessor(join(path, 'azure'), replay ? undefined : azureConfig()))
    : null;
  const result = detailed?.result ?? run.result;
  const judgment = judge(take, result, audio);
  if (detailed && (detailed.coverage.missing.length || detailed.coverage.unanchored)) {
    judgment.issues.push('assessment-coverage');
  }
  const details = {
    judgment, result, audio, edits, coverage: detailed?.coverage,
    insertions: run.base.insertions, chunks: run.chunks,
    scripted: recognition ? judge(take, scripted.result) : undefined,
    basic: input.azure ? judge(take, run.result, audio) : undefined,
  };
  if (!replay) save(join(path, 'report.json'), details);
  const row: Finding = {
    speaker: take.speaker, session: take.session, judgment, recognition: edits, path,
    record: historyRecord(take, result, judgment),
  };
  return { row, details };
}

async function main() {
  const rows: Finding[] = [];
  let output: string | undefined;
  const replay = values.replay;
  if (replay !== undefined) {
    if (!replay || Object.keys(values).some(k => k !== 'strict' && k !== 'replay')) {
      throw new Error('--replay requires a take or run directory and accepts only --strict');
    }
    const files = readdirSync(replay, { withFileTypes: true });
    const paths = files.some(f => f.name === 'case.json') ? [replay]
      : files.filter(f => f.isDirectory()).map(f => join(replay, f.name)).sort();
    if (!paths.length) throw new Error('No saved cases found');
    for (const path of paths) {
      const input: Input = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
      const wav = input.wavHash ? readFileSync(join(path, 'recording.wav')) : undefined;
      if (wav && sha256(wav) !== input.wavHash) throw new Error(`Changed recording in ${path}`);
      if (!!wav !== !!input.recognition || (input.azure && !wav)) throw new Error('Incomplete audio case');
      const { row, details } = await evaluate(input, path, wav, true);
      rows.push(row);
      if (paths.length === 1) console.log(JSON.stringify(details.judgment, null, 2));
    }
  } else {
    if (values.azure && !values.audio) throw new Error('--azure requires --audio');
    if (values.azure) azureConfig();
    if (values.sessions && values.session) throw new Error('Use either --session or --sessions');
    const seed = values.seed === undefined ? randomInt(2 ** 32) : number(values.seed, 0, 2 ** 32 - 1);
    const first = number(values.session ?? '1');
    const count = values.session !== undefined ? 1 : number(values.sessions ?? '5');
    const profiles = speakers.filter(s => values.speaker === undefined || s.id === values.speaker);
    if (!profiles.length) throw new Error('Unknown speaker. Use --help to list profiles.');
    const engine = values.azure ? 'azure' : values.audio ? 'apple' : 'scripted';
    mkdirSync(root, { recursive: true });
    output = mkdtempSync(join(root, `${engine}-${seed}-`));
    console.log(`${engine} • seed ${seed} • ${profiles.length * count} sessions • ${output}`);
    const binary = join(output, 'apple-speech');
    if (values.audio) execFileSync('swiftc', ['scripts/voice/apple-speech.swift', '-o', binary], { timeout: 90_000 });
    for (const profile of profiles) {
      for (let i = first; i < first + count; i++) {
        const take = generateTake(profile, seed, i);
        const path = join(output, profile.id + '-' + String(i).padStart(5, '0'));
        mkdirSync(path);
        const input: Input = { take };
        let wav: Uint8Array | undefined;
        if (values.audio) {
          wav = renderTake(take);
          const file = join(path, 'recording.wav');
          writeFileSync(file, wav);
          // Practice requests en-US live recognition for every accent.
          // The selected accent only changes the detailed assessment locale.
          const hints = buildContextualStrings(tokenizePassage(take.reference), 0);
          input.recognizer = { locale: 'en-US', hints };
          const json = execFileSync(binary, [file, input.recognizer.locale, JSON.stringify(hints)],
            { encoding: 'utf8', timeout: 90_000 });
          input.recognition = { ...JSON.parse(json), confidence: 1 };
          input.wavHash = sha256(wav);
          input.azure = values.azure;
        }
        save(join(path, 'case.json'), input);
        const { row } = await evaluate(input, path, wav);
        rows.push(row);
        if (values.audio) console.log(`${profile.id} ${i}  ${row.judgment.issues.join(', ') || 'OK'}`);
      }
    }
  }
  const summary = summarize(rows);
  if (output) save(join(output, 'summary.json'), summary);
  console.log(JSON.stringify(summary.totals, null, 2));
  if (summary.flagged.length) console.log(`Replay first finding with bun run eval:voice --replay ${summary.flagged[0].replay}`);
  if (values.strict && summary.flagged.length) process.exitCode = 1;
}

await main();
