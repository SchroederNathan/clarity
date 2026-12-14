import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import { appleUpdates, captureApple, compileApple, selectAppleRecognition, type AppleRecognizer } from './voice/apple';
import { azureAssessor, azureConfig, requestBudget } from './voice/azure';
import { loadCorpus, recordingTranscript, type Recording } from './voice/corpus';
import { assess, judge, practice, practiceUpdates, recognitionEdits, scriptedSpeech } from './voice/pipeline';
import { measureAudio, renderTake, verifyRender } from './voice/render';
import { historyRecord, pairedChanges, summarize, wordChanges, type Finding } from './voice/report';
import {
  generateContrast, generateEndingPair, generateGapPair, generateOmissionPair, generateRotatedTake, generateTake,
  generateMixedOpening, generateMixedReading, generateOpeningPair, generateSingleContrast, generateVariedContrast,
  speakers, type Take,
} from './voice/speakers';

const root = 'output/voice-eval';
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    seed: { type: 'string' }, speaker: { type: 'string' }, sessions: { type: 'string' },
    session: { type: 'string' }, audio: { type: 'boolean' }, azure: { type: 'boolean' },
    corpus: { type: 'string' }, replay: { type: 'string' }, strict: { type: 'boolean' }, help: { type: 'boolean' },
    reassess: { type: 'string' }, retranscribe: { type: 'string' }, 'max-requests': { type: 'string' },
    contrasts: { type: 'boolean' }, 'varied-contrasts': { type: 'boolean' }, 'paired-omissions': { type: 'boolean' },
    'paired-gaps': { type: 'boolean' }, 'paired-openings': { type: 'boolean' },
    'paired-endings': { type: 'boolean' }, 'paired-mixed': { type: 'boolean' }, opening: { type: 'boolean' },
    'verify-render': { type: 'boolean' }, 'rotate-voices': { type: 'boolean' }, compare: { type: 'boolean' },
    'fail-on-word-regression': { type: 'boolean' },
    phrases: { type: 'boolean' }, cached: { type: 'boolean' }, 'single-contrasts': { type: 'boolean' },
  },
});
if (values.help) {
  console.log(`bun run eval:voice [--seed N] [--speaker ID] [--sessions N | --session N] [--audio] [--azure] [--strict]
bun run eval:voice --corpus <manifest.json> [--strict]
bun run eval:voice --replay <run or take directory> [--compare [--fail-on-word-regression] | --phrases [--cached]] [--strict]
bun run eval:voice --retranscribe <audio directory> [--strict]
bun run eval:voice --reassess <synthetic audio directory> --azure --max-requests N

Default: fresh seed, five transcript sessions per speaker.
--audio   Synthesize WAVs and run local macOS recognition.
--verify-render  Require two identical renders before scoring each synthetic WAV.
--rotate-voices  Cycle each reading profile through all ten voices across audio sessions.
--contrasts  Pair each voice's clean read with five similar-sounding word swaps.
--varied-contrasts  Test different words and sentences. Eight sessions cover all 20 contrasts per voice.
--single-contrasts  Change one word per sentence. 48 sessions cover all 24 contrasts per voice.
--paired-omissions  Pair a clean read with the same skipped words across all voices.
--paired-gaps  Pair a clean read with a version missing three to eight consecutive words.
--paired-openings  Pair a clean sentence with a reading starting three to eight words late.
--paired-endings  Pair a clean sentence with a skip just before its last three to five words.
--paired-mixed  Read each prompt four times: clean, word change, skipped phrase, both.
--opening  With --paired-mixed, skip the first three to eight words.
--corpus  Run local recognition on labeled human WAV recordings.
--compare  Print saved and replayed totals, word changes and paired gains and losses as JSON.
--fail-on-word-regression  With --compare, exit 1 for any newly incorrect word or lost paired detection.
--phrases  Compare basic feedback for saved Apple callbacks and the full transcript offline.
--cached   With --phrases, compare detailed feedback only on identical saved Azure inputs.
--retranscribe  Run Apple recognition on saved WAVs locally in a new directory.
--azure   Also submit synthesized speech to Azure (billable, requires --audio).
--reassess  Reuse saved synthetic WAVs, recognition and matching assessments in a new run.
--max-requests  Cap billable calls across the batch. Mandatory for reassessment.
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
  take: Take | Recording;
  recognition?: LiveRecognitionHypothesis;
  recognizer?: AppleRecognizer;
  wavHash?: string;
  renderHashes?: (string | null)[];
  renderTimeoutAttempt?: number;
  matchedPreviousRender?: boolean;
  azure?: boolean;
};

const limit = values['max-requests'];
if (values.compare && !values.replay) throw new Error('--compare requires --replay');
if (values['fail-on-word-regression'] && !values.compare) throw new Error('--fail-on-word-regression requires --compare');
if (values.phrases && (!values.replay || values.compare)) throw new Error('--phrases requires --replay without --compare');
if (values.cached && !values.phrases) throw new Error('--cached requires --replay with --phrases');
if (limit !== undefined && !values.azure) throw new Error('--max-requests requires --azure');
const budget = requestBudget(limit === undefined ? Infinity : number(limit, 0));

async function evaluate(input: Input, path: string, wav?: Uint8Array, replay = false, previous?: string) {
  const { take, recognition } = input;
  const script = 'recording' in take ? undefined : scriptedSpeech(take);
  const audio = wav && measureAudio(wav);
  const speech = recognition && audio
    ? selectAppleRecognition(take.reference, recognition, input.recognizer?.phrases, audio.durationMs)
    : script;
  if (!speech) throw new Error('Missing recognition for a human recording');
  const run = practice(take, speech, wav);
  const spoken = 'recording' in take ? recordingTranscript(take) : script!.transcript;
  const edits = recognition && recognitionEdits(spoken, recognition.transcript);
  const detailed = input.azure
    ? await assess(run, wav!, take.locale, azureAssessor(
        join(path, 'azure'), replay ? undefined : azureConfig(), budget.send, previous && join(previous, 'azure'),
      ))
    : null;
  const result = detailed?.result ?? run.result;
  const judgment = judge(take, result, audio, run.base.insertions);
  if (detailed && (detailed.coverage.missing.length || detailed.coverage.unanchored)) {
    judgment.issues.push('assessment-coverage');
  }
  const intended = recognition && script ? practice(take, script) : undefined;
  const details = {
    judgment, result, audio, edits, coverage: detailed?.coverage,
    selected: input.recognizer?.phrases && {
      transcript: speech.transcript, edits: recognitionEdits(spoken, speech.transcript),
    },
    insertions: run.base.insertions, chunks: run.chunks,
    scripted: intended ? judge(take, intended.result, undefined, intended.base.insertions) : undefined,
    basic: input.azure ? judge(take, run.result, audio, run.base.insertions) : undefined,
  };
  if (!replay) save(join(path, 'report.json'), { ...details, caseHash: sha256(readFileSync(join(path, 'case.json'))) });
  const pair = !('recording' in take) && (take.passageId === 'drill-contrast' || take.pairedOmissions)
    ? JSON.stringify([take.seed, take.speaker, Math.ceil(take.session / 2), take.reference]) : undefined;
  // Recordings 1/2 and 3/4 differ by one word. Recordings 1/3 and
  // 2/4 differ only by the missing phrase.
  const mixed = 'pairedOmissions' in take && take.pairedOmissions === 'mixed';
  const row: Finding = {
    speaker: take.speaker, session: take.session, judgment, recognition: edits, path,
    voice: !('recording' in take) && take.rotatedVoice ? take.voice : undefined,
    contrastPair: take.passageId === 'drill-contrast' || mixed ? pair : undefined,
    omissionPair: 'recording' in take && take.omissionPair
      ? JSON.stringify(['recording', take.speaker, take.omissionPair, take.reference])
      : mixed ? JSON.stringify([take.seed, take.speaker, Math.ceil(take.session / 4), take.session % 2, take.reference])
        : 'pairedOmissions' in take && take.pairedOmissions ? pair : undefined,
    basic: details.basic, coverage: details.coverage,
    record: historyRecord(take, result, judgment),
  };
  return { row, details };
}

type Evaluation = Awaited<ReturnType<typeof evaluate>>;

async function comparePhrases(input: Input, path: string, wav?: Uint8Array) {
  const { take, recognition, recognizer } = input;
  if (!wav || !recognition || !recognizer?.phrases) throw new Error('Expected saved Apple phrases in ' + path);
  if (values.cached && (!input.azure || 'recording' in take)) throw new Error('Expected a saved synthetic Azure case in ' + path);
  const { row: whole, details } = await evaluate({ ...input, azure: !!values.cached }, path, wav, true);
  const { updates, untimed } = appleUpdates(recognition, recognizer.phrases, details.audio!.durationMs);
  const counts = { callbacks: updates.length, untimed };
  const run = practiceUpdates(take, updates, wav);
  const { base } = run;
  // Compare exactly the same recording, word positions and audio boundaries.
  // An unavailable comparison is different from a corrupt or missing cache,
  // which must fail loudly even when --strict is off.
  if (values.cached) {
    if (!run.chunks.length || !run.result.spokenWords) {
      return { ...counts, unavailable: { path, reason: 'no-aligned-speech' } };
    }
    if (!isDeepStrictEqual(run.chunks, details.chunks)) {
      return { ...counts, unavailable: { path, reason: 'different-chunks' } };
    }
  }
  const detailed = values.cached ? await assess(run, wav, take.locale, azureAssessor(join(path, 'azure'))) : null;
  const result = detailed?.result ?? run.result;
  const judgment = judge(take, result, details.audio, base.insertions);
  if (detailed && (detailed.coverage.missing.length || detailed.coverage.unanchored)) {
    judgment.issues.push('assessment-coverage');
  }
  const streamed: Finding = {
    ...whole, judgment, record: historyRecord(take, result, judgment), coverage: detailed?.coverage,
    basic: detailed ? judge(take, run.result, details.audio, base.insertions) : undefined,
  };
  const words = wordChanges(details.result, result, judgment);
  const events = !isDeepStrictEqual(whole.judgment.events, judgment.events);
  const pace = whole.record.paceWpm !== result.paceWpm;
  const pauses = whole.record.pauseCount !== result.pauseCount || whole.record.longestPauseMs !== result.longestPauseMs;
  const changes = words.length || events || pace || pauses ? [{ path, words, events, pace, pauses }] : [];
  return { ...counts, whole, streamed, changes };
}

function compareSaved({ take }: Input, { row, details }: Evaluation) {
  const { path } = row;
  const saved: Evaluation['details'] & { caseHash?: string } = JSON.parse(readFileSync(join(path, 'report.json'), 'utf8'));
  if (saved.caseHash !== undefined && saved.caseHash !== sha256(readFileSync(join(path, 'case.json')))) {
    throw new Error('Changed evaluation input in ' + path);
  }
  // Old reports lack a case hash. Check all available labels and raw
  // measurements and report how many cases lack full input verification.
  const prior = saved.judgment;
  const current = details.judgment;
  if (saved.result.source !== details.result.source || !isDeepStrictEqual(saved.audio, details.audio) ||
      !isDeepStrictEqual(saved.edits, details.edits)) {
    throw new Error('Incompatible saved inputs or labels in ' + path);
  }
  const changes = wordChanges(saved.result, details.result, current).map(change => ({ path, ...change }));
  const checked = judge(take, saved.result, details.audio, saved.insertions);
  for (const key of ['expected', 'omissionVerdicts', 'alternateVerdicts', 'falseFlags', 'events'] as const) {
    if (!isDeepStrictEqual(prior[key], checked[key])) throw new Error('Incompatible saved judgment in ' + path);
  }
  const before: Finding = {
    ...row, judgment: prior, coverage: saved.coverage, basic: saved.basic, recognition: saved.edits,
    record: historyRecord(take, saved.result, prior),
  };
  return { before, changes, legacy: saved.caseHash === undefined };
}

function loadSaved(path: string, reassess: boolean) {
  const input: Input = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
  const wav = input.wavHash ? readFileSync(join(path, 'recording.wav')) : undefined;
  if (wav && sha256(wav) !== input.wavHash) throw new Error(`Changed recording in ${path}`);
  if (!!wav !== !!input.recognition || (input.azure && !wav)) throw new Error('Incomplete audio case');
  if (reassess) {
    const { take } = input;
    const profile = speakers.find(s => s.id === take.speaker);
    const generate = 'singleContrast' in take && take.singleContrast ? generateSingleContrast
      : 'variedContrasts' in take && take.variedContrasts ? generateVariedContrast
      : take.passageId === 'drill-contrast' ? generateContrast
      : 'mixedOpening' in take && take.mixedOpening ? generateMixedOpening
      : 'pairedOmissions' in take && take.pairedOmissions === 'mixed' ? generateMixedReading
      : 'pairedOmissions' in take && take.pairedOmissions === 'opening' ? generateOpeningPair
      : 'pairedOmissions' in take && take.pairedOmissions === 'ending' ? generateEndingPair
      : 'pairedOmissions' in take && take.pairedOmissions === 'phrase' ? generateGapPair
      : 'pairedOmissions' in take && take.pairedOmissions ? generateOmissionPair
      : 'rotatedVoice' in take && take.rotatedVoice ? generateRotatedTake : generateTake;
    if (!wav || 'recording' in take || !profile || !Number.isSafeInteger(take.seed) ||
        !Number.isSafeInteger(take.session) || !isDeepStrictEqual(take, generate(profile, take.seed, take.session))) {
      throw new Error('Reassessment requires saved synthetic audio from the current generator');
    }
    input.azure = true;
  }
  return { input, wav };
}

function plan() {
  if (values.corpus !== undefined) {
    if (Object.keys(values).some(k => k !== 'corpus' && k !== 'strict')) {
      throw new Error('--corpus only accepts --strict. Recordings are processed locally.');
    }
    const cases = loadCorpus(values.corpus);
    return { name: 'human', size: cases.length, audio: true, cases };
  }
  if (values.azure && !values.audio) throw new Error('--azure requires --audio');
  if (values['verify-render'] && !values.audio) throw new Error('--verify-render requires --audio');
  const pairedOmissions = values['paired-omissions'];
  const gaps = values['paired-gaps'];
  const openings = values['paired-openings'];
  const mixed = values['paired-mixed'];
  if (values.opening && !mixed) throw new Error('--opening requires --paired-mixed');
  const endings = values['paired-endings'];
  const varied = values['varied-contrasts'];
  const single = values['single-contrasts'];
  const modes = [
    'paired-mixed', 'paired-endings', 'paired-openings', 'paired-gaps', 'single-contrasts', 'varied-contrasts',
    'paired-omissions', 'contrasts', 'rotate-voices',
  ] as const;
  const selected = modes.filter(mode => values[mode]);
  if (selected.length > 1) {
    throw new Error('--' + selected[0] + ' cannot be combined with --' + selected[1]);
  }
  if (values['rotate-voices'] && !values.audio) throw new Error('--rotate-voices requires --audio');
  if (values.azure) azureConfig();
  if (values.sessions !== undefined && values.session !== undefined) throw new Error('Use either --session or --sessions');
  const seed = values.seed === undefined ? randomInt(2 ** 32) : number(values.seed, 0, 2 ** 32 - 1);
  const first = number(values.session ?? '1');
  const paired = values.contrasts || pairedOmissions || varied || single || gaps || openings || endings;
  const count = values.session !== undefined ? 1 : number(values.sessions ?? (mixed ? '4' : paired ? '2' : '5'));
  const profiles = speakers.filter(s => values.speaker === undefined || s.id === values.speaker);
  if (!profiles.length) throw new Error('Unknown speaker. Use --help to list profiles.');
  const engine = values.azure ? 'azure' : values.audio ? 'apple' : 'scripted';
  const [mode, generator] = values.contrasts ? ['-contrasts-', generateContrast] as const
    : varied ? ['-varied-contrasts-', generateVariedContrast] as const
    : single ? ['-single-contrasts-', generateSingleContrast] as const
    : values.opening ? ['-mixed-opening-', generateMixedOpening] as const
    : mixed ? ['-mixed-', generateMixedReading] as const
    : openings ? ['-openings-', generateOpeningPair] as const
    : endings ? ['-endings-', generateEndingPair] as const
    : gaps ? ['-gaps-', generateGapPair] as const
    : pairedOmissions ? ['-omissions-', generateOmissionPair] as const
    : values['rotate-voices'] ? ['-rotated-', generateRotatedTake] as const
    : ['-', generateTake] as const;
  function* generate() {
    for (const profile of profiles) {
      for (let i = first; i < first + count; i++) yield { take: generator(profile, seed, i) };
    }
  }
  const name = engine + mode + seed;
  return { name, size: profiles.length * count, audio: values.audio, cases: generate() };
}

async function main() {
  const rows: Finding[] = [];
  const comparisons: ReturnType<typeof compareSaved>[] = [];
  const phrases: Awaited<ReturnType<typeof comparePhrases>>[] = [];
  let output: string | undefined;
  const reassess = values.reassess !== undefined;
  const retranscribe = values.retranscribe !== undefined;
  const replay = values.reassess ?? values.retranscribe ?? values.replay;
  if (replay !== undefined) {
    if (reassess) {
      if (!replay || !values.azure || limit === undefined ||
          Object.keys(values).some(k => !['strict', 'reassess', 'azure', 'max-requests'].includes(k))) {
        throw new Error('--reassess requires a synthetic audio directory, --azure and --max-requests');
      }
    } else {
      const action = retranscribe ? 'retranscribe' : 'replay';
      const options = retranscribe ? ['strict'] : ['strict', 'compare', 'fail-on-word-regression', 'phrases', 'cached'];
      if (!replay || Object.keys(values).some(k => k !== action && !options.includes(k))) {
        throw new Error(`--${action} requires a take or run directory and accepts only --${options.join(' and --')}`);
      }
    }
    const files = readdirSync(replay, { withFileTypes: true });
    const paths = files.some(f => f.name === 'case.json') ? [replay]
      : files.filter(f => f.isDirectory()).map(f => join(replay, f.name)).sort();
    if (!paths.length) throw new Error('No saved cases found');
    if (reassess || retranscribe) {
      // Reject mixed or corrupt batches before invoking either speech engine.
      for (const path of paths) {
        if (!loadSaved(path, reassess).wav) throw new Error('Retranscription requires saved audio');
      }
      if (reassess) azureConfig();
      mkdirSync(root, { recursive: true });
      output = mkdtempSync(join(root, reassess ? 'reassessed-' : 'retranscribed-'));
      console.log(`${reassess ? 'Reassessing' : 'Retranscribing'} ${paths.length} sessions • ${output}`);
    }
    const binary = retranscribe && output && compileApple(output);
    for (const original of paths) {
      const { input, wav } = loadSaved(original, reassess);
      if (values.phrases) {
        const result = await comparePhrases(input, original, wav);
        phrases.push(result);
        if ('streamed' in result) rows.push(result.streamed);
        continue;
      }
      const path = output ? join(output, basename(resolve(original))) : original;
      if (output) {
        mkdirSync(path);
        const file = join(path, 'recording.wav');
        writeFileSync(file, wav!);
        if (binary) {
          // Retranscription is strictly local, even for a prior Azure run.
          delete input.azure;
          measureAudio(wav!);
          Object.assign(input, captureApple(binary, file, input.take.reference));
        }
        save(join(path, 'case.json'), input);
      }
      const evaluation = await evaluate(input, path, wav, !output, original);
      rows.push(evaluation.row);
      if (values.compare) comparisons.push(compareSaved(input, evaluation));
      else if (output && paths.length === 1) console.log(JSON.stringify(evaluation.details.judgment, null, 2));
    }
  } else {
    const batch = plan();
    mkdirSync(root, { recursive: true });
    output = mkdtempSync(join(root, batch.name + '-'));
    console.log(`${batch.name} • ${batch.size} sessions • ${output}`);
    const binary = batch.audio && compileApple(output);
    for (const item of batch.cases) {
      const { take } = item;
      const path = join(output, take.speaker + '-' + String(take.session).padStart(5, '0'));
      mkdirSync(path);
      const input: Input = { take };
      let wav: Uint8Array | undefined;
      if (binary) {
        if ('file' in item) wav = readFileSync(item.file);
        else if (values['verify-render']) {
          const verified = verifyRender(item.take, join(root, 'render-hashes'));
          wav = verified.wav;
          input.renderHashes = verified.renderHashes;
          input.renderTimeoutAttempt = verified.renderTimeoutAttempt;
          input.matchedPreviousRender = verified.seenBefore;
          const source = verified.seenBefore ? 'prior batch' : 'this batch';
          console.log(`${take.speaker} ${take.session}  repeated WAV from ${source} on render ${verified.renderHashes.length}`);
        } else wav = renderTake(item.take);
        measureAudio(wav); // validate before passing the file to macOS
        const file = join(path, 'recording.wav');
        writeFileSync(file, wav);
        Object.assign(input, captureApple(binary, file, take.reference));
        input.wavHash = sha256(wav);
        input.azure = values.azure;
      }
      save(join(path, 'case.json'), input);
      const { row } = await evaluate(input, path, wav);
      rows.push(row);
      if (batch.audio) console.log(`${take.speaker} ${take.session}  ${row.judgment.issues.join(', ') || 'OK'}`);
    }
  }
  const summary = summarize(rows);
  if (values.azure) console.log(`New Azure requests: ${budget.used}`);
  if (output) save(join(output, 'summary.json'), summary);
  if (values.phrases) {
    const comparable = phrases.filter(r => 'whole' in r);
    const unavailable = phrases.flatMap(r => 'unavailable' in r ? [r.unavailable] : []);
    console.log(JSON.stringify({
      callbacks: phrases.reduce((sum, r) => sum + r.callbacks, 0),
      untimed: phrases.reduce((sum, r) => sum + r.untimed, 0),
      empty: phrases.filter(r => !r.callbacks).length,
      ...(values.cached && { inputs: phrases.length, unavailable }),
      whole: summarize(comparable.map(r => r.whole)).totals, streamed: summary.totals,
      changes: comparable.flatMap(r => r.changes),
    }, null, 2));
    if (values.strict && unavailable.length) process.exitCode = 1;
  } else if (values.compare) {
    const before = comparisons.map(c => c.before);
    const changes = comparisons.flatMap(c => c.changes);
    const count = (outcome: string) => changes.filter(c => c.outcome === outcome).length;
    const comparison = {
      legacyCasesWithoutHash: comparisons.filter(c => c.legacy).length,
      before: summarize(before).totals, after: summary.totals,
      fixed: count('fixed'), regressed: count('regressed'), reclassified: count('reclassified'), changes,
      pairedChanges: pairedChanges(before, rows),
    };
    console.log(JSON.stringify(comparison, null, 2));
    if (values['fail-on-word-regression'] && (comparison.regressed || comparison.pairedChanges?.lost)) {
      process.exitCode = 1;
    }
  } else {
    const report = values.replay && rows.length === 1
      ? { ...summary.totals, judgment: rows[0].judgment } : summary.totals;
    console.log(JSON.stringify(report, null, 2));
    if (summary.flagged.length) console.error(`Replay first finding with bun run eval:voice --replay ${summary.flagged[0].replay}`);
  }
  if (values.strict && summary.flagged.length) process.exitCode = 1;
}

await main();
