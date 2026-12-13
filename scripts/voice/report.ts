import { recommend } from '@/lib/recommendations';
import { skillProfile } from '@/lib/stats';
import { RECORD_SCHEMA_VERSION, type SessionRecord } from '@/types/history';
import type { SessionResult } from '@/types/session';
import type { assess, Judgment } from './pipeline';
import type { Recording } from './corpus';
import type { Take } from './speakers';

export type Finding = {
  speaker: string;
  session: number;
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
    completeness: result.completeness, durationMs: result.durationMs, targetWpm: result.targetWpm,
    paceWpm: result.paceWpm, fillerCount: result.fillerCount, spokenWords: result.spokenWords,
    pauseCount: result.pauseCount ?? undefined, longestPauseMs: result.longestPauseMs ?? undefined,
    source: result.source, wordCounts: coach.wordCounts, challengingWords: coach.challengingWords,
  };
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
    injectedAlternates: sum(j => j.expected.alternates),
    flaggedAlternates: sum(flaggedAlternates),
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
  return { totals: totals(rows), speakers, flagged };
}
