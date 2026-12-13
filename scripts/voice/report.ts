import { normalizeToken } from '@/lib/passage-text';
import { recommend } from '@/lib/recommendations';
import { skillProfile } from '@/lib/stats';
import { RECORD_SCHEMA_VERSION, type SessionRecord } from '@/types/history';
import type { SessionResult } from '@/types/session';
import { eventForm, type assess, type Judgment } from './pipeline';
import type { Recording } from './corpus';
import type { Take } from './speakers';

export type Finding = {
  speaker: string;
  /** Set on batches where the same reading profile uses multiple voices. */
  voice?: string;
  session: number;
  contrastPair?: string;
  omissionPair?: string;
  path: string;
  judgment: Judgment;
  basic?: Judgment;
  coverage?: Awaited<ReturnType<typeof assess>>['coverage'];
  recognition?: { words: number; edits: number };
  record: SessionRecord;
};

export function historyRecord(take: Take | Recording, result: SessionResult, { coach }: Judgment): SessionRecord {
  const { session, speaker, passageId } = take;
  return {
    v: RECORD_SCHEMA_VERSION, id: speaker + '-' + session, seq: session,
    completedAt: Date.UTC(2026, 0, session), tzOffsetMinutes: 0, endedReason: 'completed',
    mode: coach.mode, passageId,
    accuracy: result.accuracy, fluency: result.fluency, intonation: result.intonation,
    intonationMeasured: result.intonationMeasured,
    completeness: result.completeness, durationMs: result.durationMs, targetWpm: result.targetWpm,
    paceWpm: result.paceWpm, fillerCount: result.fillerCount, spokenWords: result.spokenWords,
    pauseCount: result.pauseCount ?? undefined, longestPauseMs: result.longestPauseMs ?? undefined,
    source: result.source, wordCounts: coach.wordCounts, challengingWords: coach.challengingWords,
  };
}

// Count gains and losses separately. If both readings flag a swap, a
// change from "omitted" to "mispronounced" is a change of label only.
export function wordChanges(before: SessionResult, after: SessionResult, { omissionVerdicts, alternateVerdicts }: Judgment) {
  const old = before.words.filter(w => w.status !== 'inserted');
  const current = after.words.filter(w => w.status !== 'inserted');
  if (old.length !== current.length || old.some((w, i) => w.word !== current[i].word)) {
    throw new Error('Cannot compare different reference words');
  }
  const skips = new Set(omissionVerdicts.map(w => w.index));
  const swaps = new Set(alternateVerdicts.map(w => w.index));
  return current.flatMap(({ word, status }, index) => {
    const prior = old[index].status;
    // Keep display indices for the answer key, but judge only spoken tokens.
    if (prior === status || !normalizeToken(word)) return [];
    const label = skips.has(index) ? 'omission' : swaps.has(index) ? 'alternate' : 'clean';
    const correct = (s: typeof status) =>
      label === 'clean' ? s === 'good' : label === 'omission' ? s === 'omitted' : s !== 'good';
    const outcome = correct(prior) === correct(status) ? 'reclassified' : correct(status) ? 'fixed' : 'regressed';
    return [{ index, word, label, before: prior, after: status, outcome }];
  });
}

type PairKey = 'contrastPair' | 'omissionPair';
type PairRow = Pick<Finding, PairKey | 'session' | 'judgment' | 'coverage'>;
type PairOutcome = 'alteredOnly' | 'cleanOnly' | 'both' | 'neither';

// Use the same matching and success criteria in totals and revision comparisons.
function* pairedPositions<T extends PairRow>(rows: T[], key: PairKey) {
  // In a four-way comparison, the control for a skip may itself have
  // a word change elsewhere. Match on the edit being measured.
  const targets = (row: (typeof rows)[number]) => key === 'omissionPair'
    ? row.judgment.omissionVerdicts : row.judgment.alternateVerdicts;
  const controls = new Map(rows.filter(r => r[key] && !targets(r).length)
    .map(r => [r[key], r]));
  for (const row of rows) {
    if (!row[key] || !targets(row).length) continue;
    const control = controls.get(row[key]);
    if (!control) continue;
    const skips = key === 'omissionPair';
    for (const { index, word, verdict } of targets(row)) {
      const clean = control.judgment.falseFlags.some(f => f.index === index);
      // A skip has an exact label. A changed word only establishes a difference.
      const altered = skips ? verdict === 'omitted' : verdict !== 'good';
      const outcome: PairOutcome = clean ? altered ? 'both' : 'cleanOnly' : altered ? 'alteredOnly' : 'neither';
      yield { row, control, index, word, outcome };
    }
  }
}

// A new warning on a control can cancel a real detection on its partner.
// Match by both case paths so even equal totals reveal the lost pair.
export function pairedChanges(before: Finding[], after: Finding[]) {
  const changes = [];
  let gained = 0;
  for (const key of ['contrastPair', 'omissionPair'] as const) {
    const id = (p: { row: Finding; control: Finding; index: number }) =>
      JSON.stringify([p.row.path, p.control.path, p.index]);
    const prior = new Map<string, PairOutcome>();
    for (const p of pairedPositions(before, key)) prior.set(id(p), p.outcome);
    for (const p of pairedPositions(after, key)) {
      const target = id(p);
      const previous = prior.get(target);
      if (!previous) throw new Error('Cannot compare different paired targets');
      prior.delete(target);
      if ((previous === 'alteredOnly') === (p.outcome === 'alteredOnly')) continue;
      if (p.outcome === 'alteredOnly') gained++;
      changes.push({
        label: key === 'contrastPair' ? 'alternate' : 'omission', index: p.index, word: p.word,
        control: p.control.path, path: p.row.path, before: previous, after: p.outcome,
      });
    }
    if (prior.size) throw new Error('Cannot compare different paired targets');
  }
  return changes.length ? { gained, lost: changes.length - gained, changes } : undefined;
}

export function pairedTargets(rows: PairRow[], assessedOnly = false, key: PairKey = 'contrastPair') {
  const counts = { targets: 0, alteredOnly: 0, cleanOnly: 0, both: 0, neither: 0 };
  const gaps = { missingCleanOnly: 0, missingAlteredOnly: 0, missingBoth: 0 };
  for (const { row, control, index, outcome } of pairedPositions(rows, key)) {
    if (assessedOnly) {
      const missingClean = control.coverage?.missing.includes(index) ?? true;
      const missingAltered = row.coverage?.missing.includes(index) ?? true;
      if (missingClean || missingAltered) {
        if (missingClean && missingAltered) gaps.missingBoth++;
        else if (missingClean) gaps.missingCleanOnly++;
        else gaps.missingAlteredOnly++;
        continue;
      }
    }
    counts.targets++;
    counts[outcome]++;
  }
  if (assessedOnly && (counts.targets || gaps.missingCleanOnly || gaps.missingAlteredOnly || gaps.missingBoth)) {
    return { ...counts, ...gaps };
  }
  return counts.targets ? counts : null;
}

function pairMetrics(rows: Finding[], assessedOnly = false) {
  const mixed = rows.filter(r => r.contrastPair && r.omissionPair);
  return {
    pairedTargets: pairedTargets(rows, assessedOnly),
    ...(rows.some(row => row.omissionPair)
      ? { pairedOmissions: pairedTargets(rows, assessedOnly, 'omissionPair') } : {}),
    ...(mixed.length ? { mixedTargets: {
      withoutGap: pairedTargets(mixed.filter(r => !r.judgment.omissionVerdicts.length), assessedOnly),
      withGap: pairedTargets(mixed.filter(r => r.judgment.omissionVerdicts.length), assessedOnly),
    } } : {}),
  };
}

// Restrict the denominator as well as the hits. The app may keep a correct
// live omission even when Azure never returned a verdict for that position.
function assessedTargets(rows: Finding[]) {
  const detailed: Finding[] = [];
  const omissions = { assessed: 0, detected: 0, missing: 0 };
  const alternates = { assessed: 0, flagged: 0, missing: 0 };
  for (const row of rows) {
    const { judgment, coverage } = row;
    if (!coverage) continue;
    detailed.push(row);
    for (const { index, verdict } of judgment.omissionVerdicts) {
      if (coverage.missing.includes(index)) omissions.missing++;
      else {
        omissions.assessed++;
        if (verdict === 'omitted') omissions.detected++;
      }
    }
    for (const { index, verdict } of judgment.alternateVerdicts) {
      if (coverage.missing.includes(index)) alternates.missing++;
      else {
        alternates.assessed++;
        if (verdict !== 'good') alternates.flagged++;
      }
    }
  }
  if (!detailed.length) return null;
  return {
    omissions: { ...omissions, recall: omissions.assessed ? omissions.detected / omissions.assessed : null },
    alternates,
    ...pairMetrics(detailed, true),
  };
}

// A high rate on a frequent phrase can hide a hesitation sound that the
// recognizer systematically drops. Keep each normalized form visible,
// including forms that only occur as false positives.
function eventForms(rows: Finding[], kind: 'fillers' | 'markers') {
  const forms = new Map<string, { matched: number; missed: number; extra: number }>();
  const entry = (text: string) => {
    const form = eventForm(text);
    const value = forms.get(form) ?? { matched: 0, missed: 0, extra: 0 };
    forms.set(form, value);
    return value;
  };
  for (const { judgment } of rows) {
    const events = judgment.events?.[kind];
    if (!events) return null;
    for (const { expected } of events.matched) entry(expected.text).matched++;
    for (const event of events.missed) entry(event.text).missed++;
    for (const event of events.extra) entry(event.text).extra++;
  }
  return Object.fromEntries([...forms].sort(([a], [b]) => a.localeCompare(b)));
}

// A small per-word error rate can still interrupt many readers. Give
// each reading equal weight, even if several words in it were flagged.
function unchangedReadings(rows: Finding[]) {
  let sessions = 0, withFalseFlags = 0, words = 0, falseFlags = 0;
  for (const { judgment } of rows) {
    const { clean, omitted, alternates } = judgment.expected;
    if (!clean || omitted || alternates) continue;
    sessions++;
    words += clean;
    falseFlags += judgment.falseFlags.length;
    if (judgment.falseFlags.length) withFalseFlags++;
  }
  return { sessions, withFalseFlags, affectedRate: sessions ? withFalseFlags / sessions : null, words, falseFlags };
}

function totals(rows: Finding[]) {
  const sum = (get: (j: Judgment) => number) => rows.reduce((n, row) => n + get(row.judgment), 0);
  const clean = sum(j => j.expected.clean);
  const falseFlags = sum(j => j.falseFlags.length);
  const omitted = sum(j => j.expected.omitted);
  const missed = sum(j => j.missedOmissions.length);
  const found = omitted - missed;
  const falseOmissions = sum(j => j.falseFlags.filter(w => w.verdict === 'omitted').length);
  const falseMispronunciations = sum(j => j.falseFlags.filter(w => w.verdict === 'mispronounced').length);
  const predicted = found + falseOmissions;
  const flaggedAlternates = (j: Judgment) => j.alternateVerdicts.filter(w => w.verdict !== 'good').length;
  const basic = rows.map(r => r.record.source === 'azure' ? r.basic : r.judgment);
  const assessments = rows.flatMap(row => row.coverage ? [row.coverage] : []);
  const assessed = assessments.reduce((n, c) => n + c.assessed, 0);
  const missing = assessments.reduce((n, c) => n + c.missing.length, 0);
  const unanchored = assessments.reduce((n, c) => n + c.unanchored, 0);
  const eventTotals = (kind: 'fillers' | 'markers') => {
    if (rows.some(row => !row.judgment.events)) return null;
    const matched = sum(j => j.events![kind].matched.length);
    const missed = sum(j => j.events![kind].missed.length);
    const extra = sum(j => j.events![kind].extra.length);
    return {
      matched, missed, extra,
      ambiguousLocations: sum(j => j.events![kind].ambiguous.length),
      precision: matched + extra ? matched / (matched + extra) : null,
      recall: matched + missed ? matched / (matched + missed) : null,
    };
  };
  const words = rows.reduce((n, row) => n + (row.recognition?.words ?? 0), 0);
  const edits = rows.reduce((n, row) => n + (row.recognition?.edits ?? 0), 0);
  const issues: Record<string, number> = {};
  for (const row of rows) {
    for (const issue of row.judgment.issues) issues[issue] = (issues[issue] ?? 0) + 1;
  }
  return {
    sessions: rows.length, flagged: rows.filter(row => row.judgment.issues.length).length, issues,
    recognition: words ? { words, edits, wordErrorRate: edits / words } : null,
    clean, falseFlags, falseOmissions, falseMispronunciations, falseFlagRate: clean ? falseFlags / clean : null,
    unchangedReadings: unchangedReadings(rows),
    coverage: assessments.length ? {
      sessions: assessments.length, assessed, missing, unanchored, reference: assessed + missing,
      rate: assessed + missing ? assessed / (assessed + missing) : null,
    } : null,
    // Exclude substitutions, whose exact verdict needs pronunciation labels.
    omitted, missed, omissionRecall: omitted ? found / omitted : null,
    omissionPrecision: predicted ? found / predicted : null,
    omissionF1: predicted + omitted ? 2 * found / (predicted + omitted) : null,
    injectedFillers: sum(j => j.expected.fillers), countedFillers: sum(j => j.coach.fillerCount),
    injectedMarkers: sum(j => j.expected.markers), countedMarkers: sum(j => j.coach.discourseMarkerCount ?? 0),
    fillerEvents: eventTotals('fillers'), markerEvents: eventTotals('markers'),
    fillerForms: eventForms(rows, 'fillers'), markerForms: eventForms(rows, 'markers'),
    injectedAlternates: sum(j => j.expected.alternates),
    flaggedAlternates: sum(flaggedAlternates),
    ...pairMetrics(rows),
    assessedOnly: assessedTargets(rows),
    basicFlaggedAlternates: basic.every(j => j !== undefined)
      ? basic.reduce((n, j) => n + flaggedAlternates(j), 0) : null,
    missedAlternates: rows.every(r => r.record.source === 'azure') ? sum(j => j.missedAlternates!.length) : null,
  };
}

export function summarize(rows: Finding[]) {
  const speakers = [...new Set(rows.map(r => r.speaker))].map(speaker => {
    const sessions = rows.filter(row => row.speaker === speaker);
    const records = sessions.map(row => row.record);
    const profile = skillProfile(records);
    const { weakest, items } = recommend(records, profile);
    return { speaker, ...totals(sessions), profile, weakest, recommendations: items.map(item => item.id) };
  });
  const flagged = rows.filter(r => r.judgment.issues.length).map(r => ({
    speaker: r.speaker, session: r.session, issues: r.judgment.issues, replay: r.path,
  }));
  const voices = [...new Set(rows.flatMap(r => r.voice ? [r.voice] : []))].map(voice => ({
    voice, ...totals(rows.filter(r => r.voice === voice)),
  }));
  return { totals: totals(rows), speakers, flagged, ...(voices.length ? { voices } : {}) };
}
