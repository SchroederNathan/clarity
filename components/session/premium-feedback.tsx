import AiSparklesIcon from '@hugeicons-pro/core-stroke-rounded/AiSparklesIcon';
import AlertCircleIcon from '@hugeicons-pro/core-stroke-rounded/AlertCircleIcon';
import Mic01Icon from '@hugeicons-pro/core-stroke-rounded/Mic01Icon';
import Refresh01Icon from '@hugeicons-pro/core-stroke-rounded/Refresh01Icon';
import { HugeiconsIcon } from '@hugeicons/react-native';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { LoadingSpinner } from '@/components/loading-spinner';
import { TickBar } from '@/components/metrics';
import { AiCoachingCard } from '@/components/session/ai-coaching-card';
import { GlassSurface, PrimaryButton, ThemedText } from '@/components/ui';
import { buttons, radius, spacing } from '@/constants/theme';
import { usePaywall } from '@/hooks/use-paywall';
import { useProAccess } from '@/hooks/use-pro-access';
import { useTheme } from '@/hooks/use-theme';
import { saveAssessment } from '@/services/assessments';
import { beginFeedbackOperation, telemetryFailure } from '@/services/observe-events';
import {
  PremiumError,
  cachedFeedback,
  getPremiumIdentity,
  isUpgradeError,
} from '@/services/pro-access';
import type { SessionResult } from '@/types/session';

/** Matches AiCoachingCard so loading -> result never shifts layout. */
const STATE_MIN_HEIGHT = 104;
const ICON_BED_SIZE = 32;
const PREVIEW_BADGE_SIZE = 20;
const RETRY_HEIGHT = 40;
const PREVIEW_TICKS = 16;
const PREVIEW_TICK_HEIGHT = 10;
const PREVIEW_TICK_WIDTH = 3;

const SCRIPTED_PREVIEW_CUES = [
  'Sound-by-sound pronunciation map',
  'Three drills tailored to this recording',
] as const;

const FREESTYLE_PREVIEW_CUES = [
  'Pace, pause, and filler-word notes',
  'Three ways to sharpen your delivery',
] as const;

export function PremiumFeedback({
  result,
  recordId,
  onResult,
}: {
  result: SessionResult;
  recordId: string | null;
  onResult: (result: SessionResult, recordId: string | null) => void;
}) {
  const { colors } = useTheme();
  const access = useProAccess();
  const { requirePro } = usePaywall();
  const [error, setError] = useState<string | null>(null);
  const [recordingMissing, setRecordingMissing] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [locked, setLocked] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const operation = useRef<ReturnType<typeof beginFeedbackOperation> | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      operation.current?.finish('cancelled', 'screen_left');
    };
  }, []);

  const context = result.premiumContext;
  const saved = context && cachedFeedback(`coach/${context.sessionKey}/${result.source}`);
  const allowed = access.isPro || !!context?.grantId || !!saved;

  const assess = useCallback(async () => {
    if (!result.assess || !context || result.source === 'azure' || inFlight.current) return;
    const owner = getPremiumIdentity();
    inFlight.current = true;
    setProcessing(true);
    setError(null);
    setRecordingMissing(false);
    const telemetry = beginFeedbackOperation('assessment', {
      attemptId: result.telemetryAttemptId,
      previewId: result.telemetryPreviewId,
      mode: result.mode ?? 'passage',
      preview: !!context.grantId,
    });
    operation.current = telemetry;
    let saving = false;
    try {
      const assessed = await result.assess(context);
      if (!alive.current || owner !== getPremiumIdentity()) {
        telemetry.finish('cancelled', 'screen_or_account_changed');
        return;
      }
      saving = true;
      if (recordId) saveAssessment(recordId, context.sessionKey, assessed);
      telemetry.finish('completed');
      onResult(
        {
          ...assessed,
          mode: result.mode,
          telemetryAttemptId: result.telemetryAttemptId,
          telemetryPreviewId: result.telemetryPreviewId,
        },
        recordId,
      );
    } catch (cause) {
      telemetry.finish('failed', saving ? 'persistence_failed' : telemetryFailure(cause));
      if (!alive.current) return;
      if (isUpgradeError(cause)) setLocked(true);
      else {
        setRecordingMissing(cause instanceof PremiumError && cause.code === 'recording_unavailable');
        setError(
          cause instanceof Error
            ? cause.message
            : 'Detailed feedback is unavailable. Your basic results are saved.',
        );
      }
    } finally {
      inFlight.current = false;
      if (alive.current) setProcessing(false);
    }
  }, [context, onResult, recordId, result]);

  useEffect(() => {
    if (allowed && !locked && !saved) void assess();
  }, [allowed, assess, locked, saved]);

  if (result.spokenWords <= 0) return null;

  if (!allowed || locked) {
    const isFreestyle = result.mode === 'freestyle';
    const cues = isFreestyle ? FREESTYLE_PREVIEW_CUES : SCRIPTED_PREVIEW_CUES;

    return (
      <View>
        <ThemedText variant="title3" weight="bold" style={styles.heading}>
          AI Coach
        </ThemedText>

        <View style={styles.lockedCard}>
          {/* Absolute sibling so PrimaryButton's interactive GlassView never nests
              inside another GlassView on iOS 26+. */}
          <GlassSurface radius="xl" style={StyleSheet.absoluteFill} />

          <View style={styles.lockedHeader}>
            <View style={[styles.iconBed, { backgroundColor: colors.fill }]}>
              <HugeiconsIcon
                icon={AiSparklesIcon}
                size={18}
                color={colors.foreground}
                strokeWidth={1.8}
              />
            </View>
            <View style={styles.lockedHeaderCopy}>
              <ThemedText variant="eyebrow" tone="secondary">
                CLARITY PRO
              </ThemedText>
              <ThemedText variant="title3" weight="bold">
                Personal feedback on this read
              </ThemedText>
            </View>
          </View>

          <ThemedText variant="subheadProse" tone="secondary">
            {isFreestyle
              ? 'Get practical coaching on your pace, filler words, and how you express your ideas.'
              : 'Find the exact sounds to work on and get practice tailored to this recording.'}
          </ThemedText>

          <View style={[styles.previewTray, { backgroundColor: colors.fill }]}>
            {!isFreestyle && (
              <View style={styles.specimenRow}>
                <View style={styles.phonemeRow}>
                  <View style={[styles.phonemePill, { backgroundColor: colors.card }]}>
                    <ThemedText variant="caption" weight="semibold" tone="primary">
                      /θ/
                    </ThemedText>
                  </View>
                  <View style={[styles.phonemePill, { backgroundColor: colors.card }]}>
                    <ThemedText variant="caption" weight="semibold" tone="secondary">
                      /r/
                    </ThemedText>
                  </View>
                  <View style={[styles.phonemePill, { backgroundColor: colors.card }]}>
                    <ThemedText variant="caption" weight="semibold" tone="secondary">
                      /ʒ/
                    </ThemedText>
                  </View>
                </View>
                <View style={styles.specimenMeter}>
                  <TickBar
                    fill={0.78}
                    tickCount={PREVIEW_TICKS}
                    height={PREVIEW_TICK_HEIGHT}
                    tickWidth={PREVIEW_TICK_WIDTH}
                  />
                </View>
              </View>
            )}

            <View style={styles.cueList}>
              {cues.map((cue, index) => (
                <View key={cue} style={styles.cueRow}>
                  <View style={[styles.cueBadge, { backgroundColor: colors.card }]}>
                    <ThemedText variant="micro" weight="bold" tone="primary">
                      {index + 1}
                    </ThemedText>
                  </View>
                  <ThemedText variant="footnote" weight="medium" tone="secondary" style={styles.cueText}>
                    {cue}
                  </ThemedText>
                </View>
              ))}
            </View>
          </View>

          <PrimaryButton
            title="Unlock feedback"
            icon={AiSparklesIcon}
            size="md"
            onPress={() => {
              void requirePro(async () => {
                setLocked(false);
                await assess();
              }, 'coach').catch((cause) => setError(String(cause)));
            }}
          />

          {error ? (
            <ThemedText variant="footnoteProse" tone="danger">
              {error}
            </ThemedText>
          ) : null}
        </View>
      </View>
    );
  }

  if (processing) {
    return (
      <View>
        <ThemedText variant="title3" weight="bold" style={styles.heading}>
          AI Coach
        </ThemedText>
        <GlassSurface radius="lg" tint="strong" style={styles.stateCard}>
          <View style={styles.processingRow}>
            <LoadingSpinner active />
            <View style={styles.stateCopy}>
              <ThemedText variant="callout">Analyzing pronunciation</ThemedText>
              <ThemedText variant="footnoteProse" tone="secondary">
                Checking your sounds and rhythm. Your basic results are already saved.
              </ThemedText>
            </View>
          </View>
        </GlassSurface>
      </View>
    );
  }

  if (error) {
    return (
      <View>
        <ThemedText variant="title3" weight="bold" style={styles.heading}>
          AI Coach
        </ThemedText>
        <GlassSurface radius="lg" tint="strong" style={styles.errorCard}>
          <View style={styles.errorHeader}>
            <View style={[styles.iconBed, { backgroundColor: colors.fill }]}>
              <HugeiconsIcon
                icon={AlertCircleIcon}
                size={18}
                color={colors.secondary}
                strokeWidth={1.8}
              />
            </View>
            <ThemedText variant="callout" style={styles.errorTitle}>
              {recordingMissing ? 'Recording unavailable' : 'Detailed feedback paused'}
            </ThemedText>
          </View>
          <ThemedText variant="footnoteProse" tone="secondary">
            {error}
          </ThemedText>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              Haptics.selectionAsync();
              if (recordingMissing) router.dismissTo('/(tabs)/practice');
              else void assess();
            }}
            style={({ pressed }) => [
              styles.retryPill,
              { backgroundColor: colors.fill },
              pressed && styles.pressed,
            ]}>
            <HugeiconsIcon
              icon={recordingMissing ? Mic01Icon : Refresh01Icon}
              size={16}
              color={colors.foreground}
              strokeWidth={1.8}
            />
            <ThemedText variant="footnote" weight="semibold" tone="primary">
              {recordingMissing ? 'Start another practice' : 'Retry detailed feedback'}
            </ThemedText>
          </Pressable>
        </GlassSurface>
      </View>
    );
  }

  // Wait for pronunciation before coaching so tips refer to final measurements.
  if (result.assess && result.source === 'live' && !saved) return null;
  return <AiCoachingCard result={result} />;
}

const styles = StyleSheet.create({
  heading: {
    marginBottom: spacing.md,
  },
  lockedCard: {
    borderRadius: radius.xl,
    borderCurve: 'continuous',
    padding: spacing.xl,
    gap: spacing.md,
  },
  lockedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  lockedHeaderCopy: {
    flex: 1,
    gap: spacing.xxs,
  },
  iconBed: {
    width: ICON_BED_SIZE,
    height: ICON_BED_SIZE,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  previewTray: {
    borderRadius: radius.md,
    borderCurve: 'continuous',
    padding: spacing.md,
    gap: spacing.md,
  },
  specimenRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  phonemeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  phonemePill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radius.xs,
    borderCurve: 'continuous',
  },
  specimenMeter: {
    flex: 1,
  },
  cueList: {
    gap: spacing.sm,
  },
  cueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  cueBadge: {
    width: PREVIEW_BADGE_SIZE,
    height: PREVIEW_BADGE_SIZE,
    borderRadius: radius.xs,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cueText: {
    flex: 1,
  },
  stateCard: {
    minHeight: STATE_MIN_HEIGHT,
    padding: spacing.xl,
    justifyContent: 'center',
  },
  processingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
  },
  stateCopy: {
    flex: 1,
    gap: spacing.xs,
  },
  errorCard: {
    padding: spacing.xl,
    gap: spacing.md,
    alignItems: 'flex-start',
  },
  errorHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  errorTitle: {
    flexShrink: 1,
  },
  retryPill: {
    height: RETRY_HEIGHT,
    borderRadius: radius.full,
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  pressed: {
    opacity: buttons.pressedOpacity,
  },
});
