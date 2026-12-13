import AiSparklesIcon from '@hugeicons-pro/core-stroke-rounded/AiSparklesIcon';
import AudioWave01Icon from '@hugeicons-pro/core-stroke-rounded/AudioWave01Icon';
import Target02Icon from '@hugeicons-pro/core-stroke-rounded/Target02Icon';
import Mic02Icon from '@hugeicons-pro/core-solid-rounded/Mic02Icon';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react-native';
import { router } from 'expo-router';
import { useState } from 'react';
import { Alert, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { GlassSurface, PrimaryButton, ThemedText } from '@/components/ui';
import { PASSAGES } from '@/constants/passages';
import { radius, spacing } from '@/constants/theme';
import { useProAccess } from '@/hooks/use-pro-access';
import { useTheme } from '@/hooks/use-theme';
import { formatMonthDay } from '@/lib/format';
import { newTelemetryId, proEvent, telemetryFailure } from '@/services/observe-events';
import { beginPreview, newOperationId } from '@/services/pro-access';

/** Welcome + two monthly previews = 3 total tick slots in the preview meter. */
const MAX_PREVIEW_PIPS = 3;
const BADGE_ICON_BED = 28;
const PIP_WIDTH = 4;
const PIP_HEIGHT = 14;

const PREVIEW_CAPABILITIES: readonly { icon: IconSvgElement; label: string }[] = [
  { icon: AudioWave01Icon, label: 'Sound scores' },
  { icon: AiSparklesIcon, label: 'AI Coach' },
  { icon: Target02Icon, label: 'Word drill' },
];

export function ProPreviewCard({ style }: { style?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  const access = useProAccess();
  const [busy, setBusy] = useState(false);

  if (access.isPro) return null;

  const exhausted = !access.isLoading && access.remaining === 0;
  const pipCount = Math.max(MAX_PREVIEW_PIPS, access.remaining);
  const filledPips = access.isLoading ? MAX_PREVIEW_PIPS : Math.min(access.remaining, pipCount);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    const previewId = newTelemetryId();
    proEvent('preview_requested', { previewId });
    try {
      const context = await beginPreview(newOperationId());
      proEvent('preview_started', { previewId });
      router.push({
        pathname: '/session/[passageId]',
        params: {
          passageId: PASSAGES[0].id,
          preview: '1',
          telemetryPreviewId: previewId,
          sessionKey: context.sessionKey,
          grantId: context.grantId,
        },
      });
    } catch (error) {
      proEvent('preview_failed', { previewId, reason: telemetryFailure(error) });
      Alert.alert('Free feedback', error instanceof Error ? error.message : 'Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const footerText = access.isLoading
    ? '1 welcome + 2 monthly sessions · Basic practice stays free'
    : `Resets ${formatMonthDay(access.resetsAt)} · Basic practice stays free`;

  return (
    <View style={[styles.card, style]}>
      {/* Absolute sibling so PrimaryButton's own interactive GlassView is never
          nested inside another GlassView (nested glass fails on iOS 26+). */}
      <GlassSurface radius="xl" style={StyleSheet.absoluteFill} />

      <View style={styles.topRow}>
        <View style={styles.eyebrowGroup}>
          <View style={[styles.iconBed, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon
              icon={AiSparklesIcon}
              size={16}
              color={colors.foreground}
              strokeWidth={1.8}
            />
          </View>
          <ThemedText variant="eyebrow" tone="secondary">
            {exhausted ? 'CLARITY PRO' : 'FREE PREVIEW'}
          </ThemedText>
        </View>

        <View style={[styles.pipPill, { backgroundColor: colors.fill }]}>
          <View style={styles.pips} accessible={false}>
            {Array.from({ length: pipCount }, (_, index) => (
              <View
                key={index}
                style={[
                  styles.pip,
                  {
                    backgroundColor: index < filledPips ? colors.foreground : colors.track,
                  },
                ]}
              />
            ))}
          </View>
          <ThemedText
            variant="caption"
            weight="semibold"
            tone={exhausted ? 'tertiary' : 'primary'}
            style={styles.tabular}>
            {access.isLoading ? 'Free' : `${access.remaining} left`}
          </ThemedText>
        </View>
      </View>

      <View style={styles.copy}>
        <ThemedText variant="title3" weight="bold">
          {exhausted ? 'Unlock personal feedback' : 'Try personal feedback'}
        </ThemedText>
        <ThemedText variant="subheadProse" tone="secondary">
          {exhausted
            ? 'Your monthly previews are used. Upgrade for unlimited AI coaching and sound-level scoring.'
            : 'Speak for 90 seconds and get detailed pronunciation scores, AI coaching, and a targeted drill.'}
        </ThemedText>
      </View>

      <View style={styles.chips}>
        {PREVIEW_CAPABILITIES.map(({ icon, label }) => (
          <View key={label} style={[styles.chip, { backgroundColor: colors.fill }]}>
            <HugeiconsIcon icon={icon} size={14} color={colors.secondary} strokeWidth={1.8} />
            <ThemedText variant="caption" weight="semibold" tone="secondary">
              {label}
            </ThemedText>
          </View>
        ))}
      </View>

      <PrimaryButton
        size="md"
        icon={exhausted ? AiSparklesIcon : Mic02Icon}
        title={
          busy
            ? 'Preparing feedback…'
            : exhausted
              ? 'Explore Clarity Pro'
              : 'Try 90 seconds free'
        }
        disabled={busy}
        onPress={() => (exhausted ? router.push('/paywall') : void start())}
      />

      <ThemedText variant="caption" tone="tertiary" style={styles.footer}>
        {footerText}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: spacing.xl,
    borderRadius: radius.xl,
    borderCurve: 'continuous',
    gap: spacing.md,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  eyebrowGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  iconBed: {
    width: BADGE_ICON_BED,
    height: BADGE_ICON_BED,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.full,
  },
  pips: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  pip: {
    width: PIP_WIDTH,
    height: PIP_HEIGHT,
    borderRadius: radius.full,
  },
  copy: {
    gap: spacing.xs,
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.full,
  },
  footer: {
    textAlign: 'center',
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
});
