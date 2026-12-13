import { useProAccess } from '@/hooks/use-pro-access';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { usePaywall } from '@/hooks/use-paywall';
import AnalyticsUpIcon from '@hugeicons-pro/core-stroke-rounded/AnalyticsUpIcon';
import ArrowRight01Icon from '@hugeicons-pro/core-stroke-rounded/ArrowRight01Icon';
import BookBookmark02Icon from '@hugeicons-pro/core-stroke-rounded/BookBookmark02Icon';
import CheckmarkBadge01Icon from '@hugeicons-pro/core-stroke-rounded/CheckmarkBadge01Icon';
import Clock01Icon from '@hugeicons-pro/core-stroke-rounded/Clock01Icon';
import FireIcon from '@hugeicons-pro/core-stroke-rounded/FireIcon';
import Mic01Icon from '@hugeicons-pro/core-stroke-rounded/Mic01Icon';
import StarIcon from '@hugeicons-pro/core-stroke-rounded/StarIcon';
import { HugeiconsIcon } from '@hugeicons/react-native';
import { GlassContainer } from 'expo-glass-effect';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { RecordsCard, type RecordRow } from '@/components/analytics/records-card';
import { type ScoreChartPoint } from '@/components/analytics/score-chart';
import { SpeakingScoreCard } from '@/components/analytics/speaking-score-card';
import { EmptyStateCard } from '@/components/empty-state-card';
import { useMinimizeOnScroll } from '@/components/glass-tabs';
import { HeaderActions } from '@/components/header-actions';
import { CounterCard, SkillCard } from '@/components/metrics';
import { SegmentedControl } from '@/components/segmented-control';
import { IntroReveal } from '@/components/splash';
import { GlassSurface, SectionHeader, ThemedText } from '@/components/ui';
import { buttons, radius, spacing } from '@/constants/theme';
import { useMarkInteractive } from '@/hooks/use-mark-interactive';
import { useScreenInsets } from '@/hooks/use-screen-insets';
import { useSessionRecords, useWords } from '@/hooks/use-session-history';
import { useNow } from '@/hooks/use-now';
import { useSpeakingSummary } from '@/hooks/use-speaking-summary';
import { useTheme } from '@/hooks/use-theme';
import { formatDayDetail, formatDayRange, formatMonthDay, timeAgo, weekdayInitial } from '@/lib/format';
import { speakingScore } from '@/lib/score';
import {
  bestSession,
  dayKeyToMs,
  longestStreakRange,
  startOfLocalDay,
  totals,
  weeklySpeakingScores,
} from '@/lib/stats';
import { savedFeedbackEntries, subscribeFeedback, subscribePro } from '@/services/pro-access';

const MODE_LABELS = { passage: 'Passage', drill: 'Drill', freestyle: 'Freestyle' } as const;

const RANGES = ['Week', 'Month', 'All time'] as const;
/** Days each range scores over. All time is resolved from the first record. */
const RANGE_DAYS = [7, 30, null] as const;
/** What the score delta is measured against, per range. All time has no prior
 * window by construction, so its delta is always null and needs no suffix. */
const DELTA_SUFFIXES = ['this week', 'this month', undefined] as const;
const LOCKED_RANGES = [1, 2] as const;
const FEEDBACK_ICON_TILE = 40;

function SavedFeedbackRow({ count, coachingCount, assessmentCount }: { count: number; coachingCount: number; assessmentCount: number }) {
  const { colors } = useTheme();
  const subtitle =
    count === 0
      ? 'Completed coaching & sound reports stay yours'
      : coachingCount > 0 && assessmentCount > 0
        ? `${coachingCount} coaching · ${assessmentCount} pronunciation`
        : coachingCount > 0
          ? `${coachingCount} AI coaching ${coachingCount === 1 ? 'report' : 'reports'} · Read anytime`
          : `${assessmentCount} pronunciation ${assessmentCount === 1 ? 'report' : 'reports'} · Read anytime`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Saved feedback, ${subtitle}`}
      onPress={() => {
        Haptics.selectionAsync();
        router.push('/feedback');
      }}
      style={({ pressed }) => pressed && styles.pressed}>
      <GlassSurface radius="lg" interactive style={styles.feedbackCard}>
        <View style={[styles.feedbackIconTile, { backgroundColor: colors.fill }]}>
          <HugeiconsIcon
            icon={BookBookmark02Icon}
            size={20}
            color={colors.foreground}
            strokeWidth={1.7}
          />
        </View>
        <View style={styles.feedbackCopy}>
          <ThemedText variant="callout" weight="semibold" numberOfLines={1}>
            Saved feedback
          </ThemedText>
          <ThemedText variant="footnote" weight="regular" tone="secondary" numberOfLines={1}>
            {subtitle}
          </ThemedText>
        </View>
        <View style={styles.feedbackTrailing}>
          {count > 0 && (
            <View style={[styles.feedbackCountPill, { backgroundColor: colors.fill }]}>
              <ThemedText variant="footnote" weight="semibold" tone="primary" style={styles.tabular}>
                {count}
              </ThemedText>
            </View>
          )}
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            size={18}
            color={colors.tertiary}
            strokeWidth={1.8}
          />
        </View>
      </GlassSurface>
    </Pressable>
  );
}

export default function AnalyticsScreen() {
  useMarkInteractive();

  const onScroll = useMinimizeOnScroll();
  const insets = useScreenInsets();

  const [range, setRange] = useState(0);
  const [feedbackEntries, setFeedbackEntries] = useState(savedFeedbackEntries);
  const pro = useProAccess();
  const { requirePro } = usePaywall();
  useEffect(() => { if (!pro.isPro) setRange(0); }, [pro.isPro]);
  useEffect(() => {
    const update = () => setFeedbackEntries(savedFeedbackEntries());
    const stopFeedback = subscribeFeedback(update);
    const stopIdentity = subscribePro(update);
    update();
    return () => {
      stopFeedback();
      stopIdentity();
    };
  }, []);
  const feedbackCounts = useMemo(() => {
    let coaching = 0;
    let assessment = 0;
    for (const entry of feedbackEntries) {
      if (entry.key.startsWith('coach/')) coaching += 1;
      else if (entry.key.startsWith('assessment/')) assessment += 1;
    }
    return { total: coaching + assessment, coaching, assessment };
  }, [feedbackEntries]);
  const changeRange = (value: number) => {
    if (value === 0 || pro.isPro) setRange(value);
    else void requirePro(() => setRange(value), 'analytics');
  };
  const records = useSessionRecords();
  const now = useNow();

  // All time spans from the first session to today; the other ranges are fixed.
  const windowDays = useMemo(() => {
    const fixed = RANGE_DAYS[range];
    if (fixed != null) return fixed;
    if (records.length === 0) return 7;
    const first = startOfLocalDay(records[0].completedAt);
    return Math.max(1, Math.round((startOfLocalDay(now) - first) / 86_400_000) + 1);
  }, [range, records, now]);

  const summary = useSpeakingSummary(windowDays);
  const { mastered } = useWords();

  // What the chart plots. Week and month plot the window's days; all time
  // plots the WHOLE history as weekly buckets instead of truncating, so the
  // chart finally covers the same span as the score above it.
  const chartPoints = useMemo<ScoreChartPoint[]>(() => {
    if (range === 2) {
      return weeklySpeakingScores(records, now).map((week, i, all) => ({
        key: week.startKey,
        label: formatMonthDay(dayKeyToMs(week.startKey)),
        detail: formatDayRange(dayKeyToMs(week.startKey), dayKeyToMs(week.endKey)),
        score: week.score,
        sessions: week.sessions,
        minutes: week.minutes,
        skillCount: week.skillCount,
        isCurrent: i === all.length - 1,
      }));
    }
    return summary.days.map((day, i, all) => {
      const ms = dayKeyToMs(day.dayKey);
      return {
        key: day.dayKey,
        label: range === 0 ? weekdayInitial(ms) : formatMonthDay(ms),
        detail: formatDayDetail(ms),
        score: day.score,
        sessions: day.sessions,
        minutes: day.minutes,
        skillCount: day.skillCount,
        isCurrent: i === all.length - 1,
      };
    });
  }, [range, records, now, summary.days]);

  // All-time bests. Every value derives from the stored skills, so records
  // written before the score definition changed still rank correctly.
  const recordRows = useMemo<RecordRow[]>(() => {
    if (records.length === 0) return [];
    const t = totals(records);
    const longest = longestStreakRange(records);
    const best = bestSession(records);
    const bestScore = best ? speakingScore(best) : null;
    const rows: RecordRow[] = [];
    // Effort rows come first and stand alone: a history of only unscorable
    // sessions still practiced, and previously an absent best hid the total
    // practice row along with it.
    if (best && bestScore != null) {
      rows.push({
        icon: StarIcon,
        title: 'Best score',
        // `contentTitle` is snapshotted on the record, so this survives deleting
        // a custom passage and is right for drills too, which the built-ins-only
        // `getPassage` lookup got wrong.
        caption: `${best.contentTitle ?? MODE_LABELS[best.mode]} · ${timeAgo(
          best.completedAt,
          now,
        )}`,
        isScore: true,
        value: bestScore,
      });
    }
    if (longest) {
      rows.push({
        icon: FireIcon,
        title: 'Longest streak',
        caption: formatDayRange(longest.startMs, longest.endMs),
        value: longest.length,
        unit: longest.length === 1 ? 'day' : 'days',
      });
    }
    rows.push({
      icon: Clock01Icon,
      title: 'Total practice',
      caption: `across ${t.sessions} ${t.sessions === 1 ? 'session' : 'sessions'}`,
      value: t.minutes >= 60 ? Math.round(t.minutes / 60) : Math.round(t.minutes),
      unit: t.minutes >= 60 ? 'h' : 'min',
    });
    return rows;
  }, [records, now]);

  const header = (
    <>
      <View style={styles.header}>
        <IntroReveal order={0}>
          <ThemedText variant="largeTitle">Analytics</ThemedText>
        </IntroReveal>
        <IntroReveal order={0} fade={false}>
          <HeaderActions streak={summary.streak} />
        </IntroReveal>
      </View>
      <IntroReveal order={1} style={styles.control}>
        <SegmentedControl
          segments={RANGES}
          selectedIndex={range}
          onChange={changeRange}
          lockedIndices={pro.isPro ? undefined : LOCKED_RANGES}
        />
      </IntroReveal>
    </>
  );

  const feedbackRow = (
    <SavedFeedbackRow
      count={feedbackCounts.total}
      coachingCount={feedbackCounts.coaching}
      assessmentCount={feedbackCounts.assessment}
    />
  );

  const scroll = {
    onScroll,
    scrollEventThrottle: 16,
    showsVerticalScrollIndicator: false,
    style: { flex: 1 },
    contentContainerStyle: {
      paddingTop: insets.top + spacing.xxl,
      paddingLeft: insets.left + spacing.xl,
      paddingRight: insets.right + spacing.xl,
      paddingBottom: insets.tabBarBottomInset,
    },
  } as const;

  if (summary.empty && records.length === 0) {
    return (
      <Animated.ScrollView {...scroll}>
        {header}
        <IntroReveal order={2} fade={false} style={styles.sectionCard}>
          <EmptyStateCard
            icon={AnalyticsUpIcon}
            title="No analytics yet"
            subtitle="Finish a practice session and your speaking score, skills, and records will show up here."
          />
        </IntroReveal>
        <IntroReveal order={3} fade={false} style={styles.feedbackSection}>
          {feedbackRow}
        </IntroReveal>
      </Animated.ScrollView>
    );
  }

  return (
    <Animated.ScrollView {...scroll}>
      {header}

      <IntroReveal order={2} fade={false} style={styles.sectionCard}>
        <SpeakingScoreCard
          score={summary.score}
          delta={summary.scoreDelta ?? undefined}
          deltaSuffix={DELTA_SUFFIXES[range]}
          points={chartPoints}
          note={range === 2 ? 'Each bar is one week.' : undefined}
        />
      </IntroReveal>

      <IntroReveal order={3} fade={false} style={styles.feedbackSection}>
        {feedbackRow}
      </IntroReveal>

      <IntroReveal order={3}>
        <SectionHeader title="Skills" subtitle="How each part of your speaking is trending" />
      </IntroReveal>
      <IntroReveal order={4} fade={false} style={styles.sectionCard}>
        <SkillCard
          skills={summary.skills}
          captions={summary.captions}
          deltas={summary.skillDeltas}
        />
      </IntroReveal>

      <IntroReveal order={5}>
        <SectionHeader
          title={range === 0 ? 'This week' : range === 1 ? 'This month' : 'All time'}
          subtitle={
            range === 2
              ? `Your effort across ${windowDays} days of practice`
              : `Your effort over the last ${windowDays} days`
          }
        />
      </IntroReveal>
      <IntroReveal order={6} fade={false} style={styles.sectionCard}>
        {/* Three counters, so the second row carries one full-width card rather
            than a half-width card beside a gap. GlassContainer groups all three
            so their glass composites as one set; `spacing` is left unset on
            purpose — raising it past the grid's gaps would fuse the cards into a
            single blob instead of keeping them a legible grid. */}
        <GlassContainer style={styles.counterGroup}>
          <View style={styles.counterRow}>
            <CounterCard
              icon={Clock01Icon}
              label="Practice time"
              value={summary.minutes}
              unit="min"
              delta={summary.minutesDelta ?? undefined}
              deltaSuffix="min"
            />
            <CounterCard
              icon={Mic01Icon}
              label="Sessions"
              value={summary.sessions}
              unit={summary.sessions === 1 ? 'run' : 'runs'}
              delta={summary.sessionsDelta ?? undefined}
            />
          </View>
          <View style={styles.counterRow}>
            <CounterCard
              icon={FireIcon}
              label="Day streak"
              value={summary.streak}
              unit={summary.streak === 1 ? 'day' : 'days'}
              delta={summary.streakDelta ?? undefined}
              deltaSuffix={Math.abs(summary.streakDelta ?? 0) === 1 ? 'day' : 'days'}
            />
            {/* All-time by nature: a word is mastered or it isn't, so this one
                carries no window delta. */}
            <CounterCard
              icon={CheckmarkBadge01Icon}
              label="Words mastered"
              value={mastered}
              unit={mastered === 1 ? 'word' : 'words'}
            />
          </View>
        </GlassContainer>
      </IntroReveal>

      {recordRows.length > 0 && (
        <>
          <IntroReveal order={7}>
            <SectionHeader title="Records" subtitle="Your all-time bests" />
          </IntroReveal>
          <IntroReveal order={8} fade={false} style={styles.sectionCard}>
            <RecordsCard rows={recordRows} />
          </IntroReveal>
        </>
      )}
    </Animated.ScrollView>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  control: {
    marginTop: spacing.xl,
  },
  sectionCard: {
    marginTop: spacing.md,
  },
  feedbackSection: {
    marginTop: spacing.lg,
  },
  feedbackCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  feedbackIconTile: {
    width: FEEDBACK_ICON_TILE,
    height: FEEDBACK_ICON_TILE,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  feedbackCopy: {
    flex: 1,
    gap: spacing.xxs,
  },
  feedbackTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 0,
  },
  feedbackCountPill: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.full,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  pressed: {
    opacity: buttons.pressedOpacity,
  },
  counterGroup: {
    gap: spacing.md,
  },
  counterRow: {
    flexDirection: 'row',
    gap: spacing.md,
  },
});
