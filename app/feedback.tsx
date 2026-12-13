import AiSparklesIcon from '@hugeicons-pro/core-stroke-rounded/AiSparklesIcon';
import AnalyticsUpIcon from '@hugeicons-pro/core-stroke-rounded/AnalyticsUpIcon';
import ArrowDown01Icon from '@hugeicons-pro/core-stroke-rounded/ArrowDown01Icon';
import ArrowUp01Icon from '@hugeicons-pro/core-stroke-rounded/ArrowUp01Icon';
import AudioWave01Icon from '@hugeicons-pro/core-stroke-rounded/AudioWave01Icon';
import BookBookmark02Icon from '@hugeicons-pro/core-stroke-rounded/BookBookmark02Icon';
import { HugeiconsIcon } from '@hugeicons/react-native';
import * as Haptics from 'expo-haptics';
import { router, Stack } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, Platform, Pressable, StyleSheet, View } from 'react-native';
import type { z } from 'zod';

import { EmptyStateCard } from '@/components/empty-state-card';
import { ScoreValue, TickBar } from '@/components/metrics';
import { SegmentedControl } from '@/components/segmented-control';
import { GlassSurface, PrimaryButton, ThemedText } from '@/components/ui';
import { buttons, radius, spacing } from '@/constants/theme';
import { assessmentInput } from '@/convex/assessmentSchema';
import { coachingSchema } from '@/convex/coachPrompt';
import { useMarkInteractive } from '@/hooks/use-mark-interactive';
import { useNow } from '@/hooks/use-now';
import { useProAccess } from '@/hooks/use-pro-access';
import { useScreenInsets } from '@/hooks/use-screen-insets';
import { useSessionRecords } from '@/hooks/use-session-history';
import { useTheme } from '@/hooks/use-theme';
import { formatMonthDay, timeAgo } from '@/lib/format';
import { normalizeToken } from '@/lib/passage-text';
import { speakingScore } from '@/lib/score';
import { savedFeedbackEntries, subscribeFeedback, subscribePro } from '@/services/pro-access';
import type { SessionRecord } from '@/types/history';
import { PHONEME_WEAK_MAX } from '@/types/session';

type CoachingData = z.infer<typeof coachingSchema>;
type AssessmentData = z.infer<typeof assessmentInput>;

type ParsedFeedback =
  | {
      kind: 'coaching';
      key: string;
      source: 'azure' | 'live';
      data: CoachingData;
      record?: SessionRecord;
      phonemes: string[];
    }
  | {
      kind: 'assessment';
      key: string;
      data: AssessmentData;
      record?: SessionRecord;
      score: number | null;
    };

const FILTERS = ['All', 'Coaching', 'Pronunciation'] as const;

const MODE_LABELS: Record<AssessmentData['mode'], string> = {
  passage: 'Passage',
  drill: 'Drill',
  freestyle: 'Freestyle',
};

const ICON_TILE_SIZE = 40;
const CHEVRON_SIZE = 34;
const TIP_BADGE_SIZE = 28;
const MICRO_DOT_SIZE = 18;
const METRIC_DIVIDER_HEIGHT = 28;
const TICK_COUNT = 30;
const TICK_HEIGHT = 14;
const TICK_WIDTH = 3;

/** Pull distinct IPA symbols like `/θ/` from tips so coaching cards carry a
 * visual acoustic fingerprint even before they are expanded. */
function extractPhonemes(data: CoachingData): string[] {
  const found = new Set<string>();
  const pattern = /\/[^/\s]{1,8}\//g;
  for (const tip of data.tips) {
    for (const source of [tip.title, tip.evidence, tip.guidance]) {
      const matches = source.match(pattern);
      if (!matches) continue;
      for (const token of matches) {
        found.add(token);
        if (found.size >= 3) return [...found];
      }
    }
  }
  return [...found];
}

function formatDurationCompact(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function CoachingReportCard({ item, now }: { item: Extract<ParsedFeedback, { kind: 'coaching' }>; now: number }) {
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);

  const toggle = () => {
    Haptics.selectionAsync();
    setExpanded((value) => !value);
  };

  const subtitle = item.record
    ? `${item.record.contentTitle ?? MODE_LABELS[item.record.mode]} · ${timeAgo(item.record.completedAt, now)}`
    : `${item.data.tips.length} focus pointers`;

  return (
    <GlassSurface radius="xl" style={styles.card}>
      <Pressable
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`AI Coaching report. ${item.data.summary}`}
        style={({ pressed }) => [styles.cardHeader, pressed && styles.pressed]}>
        <View style={styles.topRow}>
          <View style={[styles.iconTile, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon icon={AiSparklesIcon} size={20} color={colors.foreground} strokeWidth={1.7} />
          </View>
          <View style={styles.headerCopy}>
            <View style={styles.tagRow}>
              <ThemedText variant="eyebrow" tone="secondary">
                AI COACHING
              </ThemedText>
              <View style={[styles.metaChip, { backgroundColor: colors.fill }]}>
                <ThemedText variant="micro" tone="secondary">
                  {item.source === 'azure' ? 'SOUND-LEVEL' : 'SESSION'}
                </ThemedText>
              </View>
            </View>
            <ThemedText variant="footnote" weight="regular" tone="tertiary" numberOfLines={1}>
              {subtitle}
            </ThemedText>
          </View>
          <View style={[styles.chevronCircle, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon
              icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={18}
              color={colors.secondary}
              strokeWidth={1.8}
            />
          </View>
        </View>

        <ThemedText variant="headline" weight="semibold" style={styles.summary}>
          {item.data.summary}
        </ThemedText>

        {!expanded && (
          <View style={styles.chipWrap}>
            {item.phonemes.map((symbol) => (
              <View key={symbol} style={[styles.phonemeChip, { backgroundColor: colors.fillStrong }]}>
                <ThemedText variant="caption" weight="bold" tone="primary">
                  {symbol}
                </ThemedText>
              </View>
            ))}
            {item.data.tips.map((tip, index) => (
              <View key={index} style={[styles.topicChip, { backgroundColor: colors.fill }]}>
                <View style={[styles.topicDot, { backgroundColor: colors.fillStrong }]}>
                  <ThemedText variant="micro" weight="bold" tone="primary">
                    {index + 1}
                  </ThemedText>
                </View>
                <ThemedText variant="caption" tone="secondary" numberOfLines={1} style={styles.topicText}>
                  {tip.title}
                </ThemedText>
              </View>
            ))}
          </View>
        )}
      </Pressable>

      {expanded && (
        <View style={[styles.expandedSection, { borderTopColor: colors.divider }]}>
          {item.data.tips.map((tip, index) => (
            <View
              key={index}
              style={[
                styles.tipRow,
                index > 0 && { borderTopColor: colors.divider, borderTopWidth: StyleSheet.hairlineWidth },
                index === item.data.tips.length - 1 && styles.lastRow,
              ]}>
              <View style={[styles.tipBadge, { backgroundColor: colors.fill }]}>
                <ThemedText variant="footnote" weight="bold" tone="primary">
                  {index + 1}
                </ThemedText>
              </View>
              <View style={styles.tipBody}>
                <ThemedText variant="callout">{tip.title}</ThemedText>
                <ThemedText variant="subheadProse" tone="primary" style={styles.tipGuidance}>
                  {tip.guidance}
                </ThemedText>
                <View style={[styles.evidenceBar, { backgroundColor: colors.fill }]}>
                  <HugeiconsIcon
                    icon={AnalyticsUpIcon}
                    size={14}
                    color={colors.tertiary}
                    strokeWidth={1.8}
                  />
                  <ThemedText variant="caption" tone="secondary" style={styles.evidenceText}>
                    {tip.evidence}
                  </ThemedText>
                </View>
              </View>
            </View>
          ))}
        </View>
      )}
    </GlassSurface>
  );
}

function MetricCell({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <View style={styles.metricCell}>
      <View style={styles.metricValueRow}>
        <ThemedText variant="callout" weight="bold" style={styles.tabular}>
          {value}
        </ThemedText>
        {unit ? (
          <ThemedText variant="micro" tone="tertiary">
            {unit}
          </ThemedText>
        ) : null}
      </View>
      <ThemedText variant="caption" tone="tertiary" numberOfLines={1}>
        {label}
      </ThemedText>
    </View>
  );
}

function AssessmentReportCard({
  item,
  now,
}: {
  item: Extract<ParsedFeedback, { kind: 'assessment' }>;
  now: number;
}) {
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);

  // Saved assessments can mix detailed grades with transcript matches.
  // The archive format cannot distinguish an ungraded omission from a
  // provider omission. Describe the match without inferring a skip.
  const words = useMemo(() => item.data.words.filter(w => normalizeToken(w.word)), [item.data.words]);
  const ungraded = words.some(w => w.status === 'good' && w.score == null);
  const troubleWords = useMemo(
    () =>
      words.filter(
        (word) =>
          word.status !== 'good' ||
          word.prosody?.unexpectedBreak ||
          word.prosody?.missingBreak ||
          word.prosody?.monotone,
      ),
    [words],
  );

  const [showAllWords, setShowAllWords] = useState(troubleWords.length === 0);
  const visibleWords = showAllWords || troubleWords.length === 0 ? words : troubleWords;

  const toggle = () => {
    Haptics.selectionAsync();
    setExpanded((value) => !value);
  };

  const title = item.record?.contentTitle ?? 'Pronunciation report';
  const metaParts = [
    MODE_LABELS[item.data.mode],
    item.record ? formatMonthDay(item.record.completedAt) : null,
    item.record ? timeAgo(item.record.completedAt, now) : null,
    formatDurationCompact(item.data.durationMs),
  ].filter(Boolean);

  return (
    <GlassSurface radius="xl" style={styles.card}>
      <Pressable
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={item.score == null ? `${title}, unscored` : `${title}, score ${item.score} out of 100`}
        style={({ pressed }) => [styles.cardHeader, pressed && styles.pressed]}>
        <View style={styles.topRow}>
          <View style={[styles.iconTile, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon icon={AudioWave01Icon} size={20} color={colors.foreground} strokeWidth={1.7} />
          </View>
          <View style={styles.headerCopy}>
            <View style={styles.tagRow}>
              <ThemedText variant="eyebrow" tone="secondary">
                PRONUNCIATION
              </ThemedText>
              <View style={[styles.metaChip, { backgroundColor: colors.fill }]}>
                <ThemedText variant="micro" tone="secondary">
                  {MODE_LABELS[item.data.mode].toUpperCase()}
                </ThemedText>
              </View>
            </View>
            <ThemedText variant="headline" numberOfLines={1}>
              {title}
            </ThemedText>
            <ThemedText variant="caption" tone="tertiary" numberOfLines={1}>
              {metaParts.slice(1).join(' · ')}
            </ThemedText>
          </View>
          <View style={styles.scoreTrailing}>
            <ScoreValue value={item.score} size={24} maxSize={12} />
            <View style={[styles.chevronCircle, { backgroundColor: colors.fill }]}>
              <HugeiconsIcon
                icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
                size={18}
                color={colors.secondary}
                strokeWidth={1.8}
              />
            </View>
          </View>
        </View>

        {item.score != null && (
          <TickBar
            fill={item.score / 100}
            tickCount={TICK_COUNT}
            height={TICK_HEIGHT}
            tickWidth={TICK_WIDTH}
          />
        )}

        <View style={styles.metricsStrip}>
          <MetricCell label="Accuracy" value={`${Math.round(item.data.accuracy)}`} />
          <View style={[styles.metricDivider, { backgroundColor: colors.divider }]} />
          <MetricCell label="Fluency" value={`${Math.round(item.data.fluency)}`} />
          {item.data.intonationMeasured !== false && (
            <>
              <View style={[styles.metricDivider, { backgroundColor: colors.divider }]} />
              <MetricCell label="Expression" value={`${Math.round(item.data.intonation)}`} />
            </>
          )}
          <View style={[styles.metricDivider, { backgroundColor: colors.divider }]} />
          <MetricCell label="Pace" value={`${Math.round(item.data.paceWpm)}`} unit="wpm" />
        </View>

        <View style={styles.chipWrap}>
          {troubleWords.length > 0 ? (
            <View style={[styles.statusChip, { backgroundColor: colors.focusBg }]}>
              <ThemedText variant="caption" weight="semibold" tone="focus" style={styles.tabular}>
                {troubleWords.length} {troubleWords.length === 1 ? 'word' : 'words'} to review
              </ThemedText>
            </View>
          ) : (
            <View style={[styles.statusChip, { backgroundColor: colors.positiveBg }]}>
              <ThemedText variant="caption" weight="semibold" tone="positive">
                No words flagged
              </ThemedText>
            </View>
          )}
          <View style={[styles.statusChip, { backgroundColor: colors.fill }]}>
            <ThemedText variant="caption" tone="secondary" style={styles.tabular}>
              {item.data.wordCounts.good} {ungraded ? 'matched' : 'clear'}
            </ThemedText>
          </View>
        </View>
      </Pressable>

      {expanded && (
        <View style={[styles.expandedSection, { borderTopColor: colors.divider }]}>
          {troubleWords.length > 0 && troubleWords.length < words.length && (
            <View style={styles.wordFilterRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: !showAllWords }}
                onPress={() => {
                  Haptics.selectionAsync();
                  setShowAllWords(false);
                }}
                style={[
                  styles.filterPill,
                  { backgroundColor: !showAllWords ? colors.inverseSurface : colors.fill },
                ]}>
                <ThemedText
                  variant="caption"
                  weight="semibold"
                  tone={!showAllWords ? 'inverse' : 'secondary'}
                  style={styles.tabular}>
                  Review ({troubleWords.length})
                </ThemedText>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: showAllWords }}
                onPress={() => {
                  Haptics.selectionAsync();
                  setShowAllWords(true);
                }}
                style={[
                  styles.filterPill,
                  { backgroundColor: showAllWords ? colors.inverseSurface : colors.fill },
                ]}>
                <ThemedText
                  variant="caption"
                  weight="semibold"
                  tone={showAllWords ? 'inverse' : 'secondary'}
                  style={styles.tabular}>
                  All words ({words.length})
                </ThemedText>
              </Pressable>
            </View>
          )}

          {visibleWords.map((word, index) => {
            const prosodyTags = [
              word.prosody?.unexpectedBreak && 'Unexpected pause',
              word.prosody?.missingBreak && 'Missing pause',
              word.prosody?.monotone && 'Flat pitch',
            ].filter((tag): tag is string => Boolean(tag));

            const statusBadge =
              word.status === 'mispronounced'
                ? { label: 'Unclear', bg: colors.focusBg, tone: 'focus' as const }
                : word.status === 'omitted'
                  ? { label: 'Unmatched', bg: colors.fill, tone: 'secondary' as const }
                  : word.status === 'inserted'
                    ? { label: 'Added', bg: colors.fill, tone: 'secondary' as const }
                    : word.score == null
                      ? { label: 'Matched', bg: colors.fill, tone: 'secondary' as const }
                      : null;

            return (
              <View
                key={`${word.word}-${index}`}
                style={[
                  styles.wordRow,
                  index > 0 && { borderTopColor: colors.divider, borderTopWidth: StyleSheet.hairlineWidth },
                  index === visibleWords.length - 1 && styles.lastRow,
                ]}>
                <View style={styles.wordHead}>
                  <View style={styles.wordTitleGroup}>
                    <ThemedText variant="callout">{word.word}</ThemedText>
                    {statusBadge && (
                      <View style={[styles.metaChip, { backgroundColor: statusBadge.bg }]}>
                        <ThemedText variant="micro" weight="bold" tone={statusBadge.tone}>
                          {statusBadge.label.toUpperCase()}
                        </ThemedText>
                      </View>
                    )}
                  </View>
                  {word.score != null && (
                    <ThemedText variant="footnote" weight="semibold" tone="secondary" style={styles.tabular}>
                      {Math.round(word.score)}
                      <ThemedText variant="caption" tone="tertiary">
                        /100
                      </ThemedText>
                    </ThemedText>
                  )}
                </View>

                {word.phonemes && word.phonemes.length > 0 && (
                  <View style={styles.chipWrap}>
                    {word.phonemes.map((sound, soundIndex) => {
                      const weak = sound.score != null && sound.score < PHONEME_WEAK_MAX;
                      return (
                        <View
                          key={`${sound.phoneme}-${soundIndex}`}
                          style={[
                            styles.phonemeChip,
                            { backgroundColor: weak ? colors.focusBg : colors.fill },
                          ]}>
                          <ThemedText
                            variant="caption"
                            weight="semibold"
                            tone={weak ? 'focus' : 'primary'}>
                            /{sound.phoneme}/
                          </ThemedText>
                          <ThemedText
                            variant="caption"
                            tone={weak ? 'focus' : 'tertiary'}
                            style={styles.tabular}>
                            {sound.score == null ? '—' : Math.round(sound.score)}
                          </ThemedText>
                        </View>
                      );
                    })}
                  </View>
                )}

                {prosodyTags.length > 0 && (
                  <View style={styles.chipWrap}>
                    {prosodyTags.map((tag) => (
                      <View key={tag} style={[styles.metaChip, { backgroundColor: colors.fill }]}>
                        <ThemedText variant="caption" tone="tertiary">
                          {tag}
                        </ThemedText>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            );
          })}
        </View>
      )}
    </GlassSurface>
  );
}

export default function SavedFeedbackScreen() {
  useMarkInteractive();
  const { colors } = useTheme();
  const insets = useScreenInsets();
  const now = useNow();
  const access = useProAccess();
  const records = useSessionRecords();
  const [entries, setEntries] = useState(savedFeedbackEntries);
  const [filter, setFilter] = useState(0);

  useEffect(() => {
    const update = () => setEntries(savedFeedbackEntries());
    const stopFeedback = subscribeFeedback(update);
    const stopIdentity = subscribePro(update);
    update();
    return () => {
      stopFeedback();
      stopIdentity();
    };
  }, []);

  const recordById = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);

  const parsed = useMemo<ParsedFeedback[]>(() => {
    const items: ParsedFeedback[] = [];
    for (const entry of entries) {
      if (entry.key.startsWith('coach/')) {
        const result = coachingSchema.safeParse(entry.value);
        if (!result.success) continue;
        const parts = entry.key.split('/');
        const sessionKey = parts[1] ?? '';
        const source = parts[2] === 'live' ? 'live' : 'azure';
        items.push({
          kind: 'coaching',
          key: entry.key,
          source,
          data: result.data,
          record: recordById.get(sessionKey),
          phonemes: extractPhonemes(result.data),
        });
      } else if (entry.key.startsWith('assessment/')) {
        const result = assessmentInput.safeParse(entry.value);
        if (!result.success) continue;
        const sessionId = entry.key.slice('assessment/'.length);
        const record = recordById.get(sessionId);
        items.push({
          kind: 'assessment',
          key: entry.key,
          data: result.data,
          record,
          score: speakingScore({ ...result.data, endedReason: record?.endedReason }),
        });
      }
    }
    return items;
  }, [entries, recordById]);

  const coachingCount = useMemo(
    () => parsed.filter((item) => item.kind === 'coaching').length,
    [parsed],
  );
  const assessmentCount = parsed.length - coachingCount;
  const hasBothKinds = coachingCount > 0 && assessmentCount > 0;

  useEffect(() => {
    if (!hasBothKinds && filter !== 0) setFilter(0);
  }, [hasBothKinds, filter]);

  const visible = useMemo(() => {
    if (filter === 1) return parsed.filter((item) => item.kind === 'coaching');
    if (filter === 2) return parsed.filter((item) => item.kind === 'assessment');
    return parsed;
  }, [parsed, filter]);

  const header = (
    <View style={styles.headerBlock}>
      <GlassSurface radius="lg" style={styles.archiveStrip}>
        <View style={styles.archiveTop}>
          <View style={[styles.iconTile, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon
              icon={BookBookmark02Icon}
              size={20}
              color={colors.foreground}
              strokeWidth={1.7}
            />
          </View>
          <View style={styles.headerCopy}>
            <View style={styles.archiveTitleRow}>
              <ThemedText variant="headline" style={styles.tabular}>
                {parsed.length === 0
                  ? 'Your feedback archive'
                  : `${parsed.length} saved ${parsed.length === 1 ? 'report' : 'reports'}`}
              </ThemedText>
              {parsed.length > 0 && (
                <View style={styles.chipWrap}>
                  {coachingCount > 0 && (
                    <View style={[styles.statusChip, { backgroundColor: colors.fill }]}>
                      <ThemedText variant="caption" weight="semibold" tone="secondary" style={styles.tabular}>
                        {coachingCount} AI coaching
                      </ThemedText>
                    </View>
                  )}
                  {assessmentCount > 0 && (
                    <View style={[styles.statusChip, { backgroundColor: colors.fill }]}>
                      <ThemedText variant="caption" weight="semibold" tone="secondary" style={styles.tabular}>
                        {assessmentCount} pronunciation
                      </ThemedText>
                    </View>
                  )}
                </View>
              )}
            </View>
            <ThemedText variant="footnoteProse" tone="secondary">
              Completed reports stay yours to read on any plan. Earlier sessions without saved
              feedback aren’t reanalyzed.
            </ThemedText>
          </View>
        </View>
      </GlassSurface>

      {hasBothKinds && (
        <SegmentedControl segments={FILTERS} selectedIndex={filter} onChange={setFilter} />
      )}
    </View>
  );

  const empty = (
    <View style={styles.emptyBlock}>
      <EmptyStateCard
        icon={BookBookmark02Icon}
        title="No saved feedback yet"
        subtitle="Finish a session with personal feedback and your AI coaching and sound breakdowns will stay saved here."
      />
      {!access.isPro && !access.isLoading && access.remaining > 0 && (
        <PrimaryButton
          title="Try a free feedback session"
          size="md"
          onPress={() => router.replace('/(tabs)/practice')}
        />
      )}
    </View>
  );

  return (
    <>
      <Stack.Screen
        options={{
          headerTitle: () => (
            <ThemedText variant="title3" weight="semibold">
              Saved feedback
            </ThemedText>
          ),
        }}
      />
      <FlatList
        data={visible}
        keyExtractor={(item) => item.key}
        showsVerticalScrollIndicator={false}
        renderItem={({ item }) =>
          item.kind === 'coaching' ? (
            <CoachingReportCard item={item} now={now} />
          ) : (
            <AssessmentReportCard item={item} now={now} />
          )
        }
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingTop: spacing.lg,
          paddingBottom: Platform.OS === 'android' ? insets.bottom + spacing.xxxxl : spacing.xxxxl,
          paddingLeft: insets.left + spacing.xl,
          paddingRight: insets.right + spacing.xl,
          gap: spacing.lg,
        }}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
      />
    </>
  );
}

const styles = StyleSheet.create({
  headerBlock: {
    gap: spacing.lg,
  },
  archiveStrip: {
    padding: spacing.xl,
    gap: spacing.md,
  },
  archiveTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  archiveTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  card: {
    padding: spacing.xl,
  },
  cardHeader: {
    gap: spacing.md,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  iconTile: {
    width: ICON_TILE_SIZE,
    height: ICON_TILE_SIZE,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  headerCopy: {
    flex: 1,
    gap: spacing.xxs,
  },
  tagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  metaChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radius.xs,
    borderCurve: 'continuous',
  },
  chevronCircle: {
    width: CHEVRON_SIZE,
    height: CHEVRON_SIZE,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  scoreTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    flexShrink: 0,
  },
  summary: {
    lineHeight: 23,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  topicChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingLeft: spacing.xs,
    paddingRight: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.full,
    maxWidth: '100%',
  },
  topicDot: {
    width: MICRO_DOT_SIZE,
    height: MICRO_DOT_SIZE,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topicText: {
    flexShrink: 1,
  },
  statusChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.full,
  },
  phonemeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.xs,
    borderCurve: 'continuous',
  },
  expandedSection: {
    marginTop: spacing.lg,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  tipRow: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingVertical: spacing.lg,
  },
  tipBadge: {
    width: TIP_BADGE_SIZE,
    height: TIP_BADGE_SIZE,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    // Aligns the badge top with the tip title's cap height.
    marginTop: 1,
  },
  tipBody: {
    flex: 1,
    gap: spacing.xs,
  },
  tipGuidance: {
    marginTop: spacing.xxs,
  },
  evidenceBar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
  },
  evidenceText: {
    flex: 1,
    lineHeight: 16,
  },
  metricsStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.xs,
  },
  metricCell: {
    flex: 1,
    alignItems: 'center',
    gap: spacing.xxs,
  },
  metricValueRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.xxs,
  },
  metricDivider: {
    width: StyleSheet.hairlineWidth,
    height: METRIC_DIVIDER_HEIGHT,
  },
  wordFilterRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  filterPill: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.full,
  },
  wordRow: {
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  wordHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  wordTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 1,
  },
  lastRow: {
    paddingBottom: 0,
  },
  emptyBlock: {
    gap: spacing.lg,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  pressed: {
    opacity: buttons.pressedOpacity,
  },
});
