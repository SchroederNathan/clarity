import { usePaywall } from '@/hooks/use-paywall';
import { isUpgradeError } from '@/services/pro-access';
import Cancel01Icon from '@hugeicons-pro/core-stroke-rounded/Cancel01Icon';
import Mic01Icon from '@hugeicons-pro/core-stroke-rounded/Mic01Icon';
import VolumeHighIcon from '@hugeicons-pro/core-stroke-rounded/VolumeHighIcon';
import { HugeiconsIcon } from '@hugeicons/react-native';
import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';

import { ThemedText } from '@/components/ui';
import { radius, spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { playOwnAttempt, speakWord } from '@/services/word-pronunciation';
import { focusPhoneme, PHONEME_WEAK_MAX, type ResultWord } from '@/types/session';

export type WordDetailProps = {
  word: ResultWord;
  source: 'azure' | 'live';
  /** The session's concatenated recording, for playing the user's own attempt. */
  audioUri: string | null;
  /** Explicit dismissal for Android, assistive technology and users who do not drag sheets. */
  onDismiss: () => void;
};

/** IPA reads as a symbol, not a letter, when it sits between slashes. */
function ipa(symbol: string): string {
  return `/${symbol}/`;
}

/**
 * What to do about one word, in one sentence.
 *
 * The score alone was never actionable: "measure, 42" tells a user they were
 * wrong and nothing else. Azure's phoneme tier says which sound was wrong and
 * what it sounded like instead, so that is what leads here. The score follows as
 * supporting detail, and only when there is no specific sound to name does the
 * copy fall back to talking about the word as a whole.
 */
function guidance(word: ResultWord, canCompare: boolean, source: WordDetailProps['source']): string {
  if (word.basicOnly) {
    return word.status === 'good'
      ? 'The transcript matched this word. Pronunciation feedback is unavailable.'
      : 'The transcript missed this word. You may have said it. Listen to the line and try again.';
  }
  if (word.status === 'omitted') {
    if (source === 'live') return 'Clarity couldn’t match this word. Listen to it, then try the line again.';
    return 'You skipped this word. Hear it, then read the line again.';
  }
  if (word.status === 'inserted') {
    return 'An extra word, not in the passage.';
  }

  // Only invite a comparison when there are actually two clips to compare. The
  // user's own attempt needs both a session recording and per-word offsets, and
  // neither is guaranteed.
  const next = canCompare
    ? 'Compare the two clips, then say the word slowly.'
    : 'Say the word slowly and hold that sound.';

  const focus = focusPhoneme(word);
  if (focus) {
    const heard = focus.heard?.[0]?.phoneme;
    return heard != null
      ? `The assessment heard ${ipa(heard)} where it expected ${ipa(focus.phoneme)}. ${next}`
      : `The lowest score was for ${ipa(focus.phoneme)}. ${next}`;
  }
  if (word.status === 'mispronounced') {
    return canCompare
      ? 'Close, but not clear. Compare the two clips and slow the word down.'
      : 'Close, but not clear. Slow the word down and finish every sound.';
  }
  return 'The assessment matched this word.';
}

/** One tappable action with its own async state, so a slow fetch cannot leave
 * the other button spinning. */
function Action({
  label,
  icon,
  onPress,
}: {
  label: string;
  icon: typeof VolumeHighIcon;
  onPress: () => Promise<void>;
}) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const handlePress = useCallback(() => {
    if (busy) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setBusy(true);
    setFailed(false);
    onPress()
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  }, [busy, onPress]);

  return (
    <Pressable
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy }}
      style={({ pressed }) => [
        styles.action,
        { backgroundColor: colors.fill, opacity: pressed ? 0.6 : 1 },
      ]}>
      {busy ? (
        <ActivityIndicator size="small" color={colors.secondary} />
      ) : (
        <HugeiconsIcon
          icon={icon}
          size={spacing.xl}
          color={failed ? colors.tertiary : colors.foreground}
          strokeWidth={1.5}
        />
      )}
      <ThemedText variant="footnote" tone={failed ? 'tertiary' : 'primary'}>
        {failed ? 'Unavailable' : label}
      </ThemedText>
    </Pressable>
  );
}

/**
 * The syllable ramp. Each syllable is printed with its own score so the user can
 * see WHERE in the word the trouble is, which a single word score cannot show.
 * Weak syllables are the only ones tinted; tinting all of them would make a good
 * word look alarming.
 */
function Syllables({ word }: { word: ResultWord }) {
  const { colors } = useTheme();
  const syllables = word.syllables ?? [];
  if (syllables.length < 2) return null;

  return (
    <View style={styles.syllables}>
      {syllables.map((syllable, i) => {
        const weak = syllable.score != null && syllable.score < PHONEME_WEAK_MAX;
        return (
          <View
            key={`${syllable.syllable}-${i}`}
            style={[
              styles.syllable,
              { backgroundColor: weak ? colors.focusBg : colors.fillStrong },
            ]}>
            <ThemedText variant="footnote" weight="semibold" tone={weak ? 'primary' : 'secondary'}>
              {syllable.grapheme ?? syllable.syllable}
            </ThemedText>
            {syllable.score != null ? (
              <ThemedText variant="caption" tone="tertiary">
                {Math.round(syllable.score)}
              </ThemedText>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** Detail content for one tapped word, sized intrinsically for a native form sheet. */
export function WordDetail({ word, source, audioUri, onDismiss }: WordDetailProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const spoken = word.word.replace(/[^\p{L}\p{N}'-]/gu, '');
  const canHearOwn =
    audioUri != null && word.audioStartMs != null && word.audioEndMs != null;

  const { requirePro } = usePaywall();
  const hearTarget = useCallback(async () => {
    try { await speakWord(spoken); } catch (cause) {
      if (isUpgradeError(cause)) await requirePro(() => speakWord(spoken), 'pronunciation');
      else throw cause;
    }
  }, [spoken, requirePro]);
  const hearOwn = useCallback(
    () => playOwnAttempt(audioUri!, word.audioStartMs!, word.audioEndMs!),
    [audioUri, word.audioStartMs, word.audioEndMs],
  );

  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={[
        styles.content,
        {
          paddingLeft: insets.left + spacing.xl,
          paddingRight: insets.right + spacing.xl,
          paddingBottom: Math.max(insets.bottom, spacing.md) + spacing.lg,
        },
      ]}>
      <View style={styles.header}>
        <ThemedText variant="title3" weight="bold" style={styles.word}>
          {spoken}
        </ThemedText>
        <View style={styles.headerActions}>
          {word.score != null ? (
            <ThemedText variant="footnote" tone="secondary">
              {Math.round(word.score)}
              <ThemedText variant="caption" tone="tertiary">
                {' /100'}
              </ThemedText>
            </ThemedText>
          ) : null}
          <Pressable
            onPress={onDismiss}
            accessibilityRole="button"
            accessibilityLabel="Close word details"
            pressRetentionOffset={spacing.lg}
            style={({ pressed }) => [
              styles.close,
              { backgroundColor: colors.fill, opacity: pressed ? 0.6 : 1 },
            ]}>
            <HugeiconsIcon
              icon={Cancel01Icon}
              size={spacing.xxl}
              color={colors.foreground}
            />
          </Pressable>
        </View>
      </View>

      <Syllables word={word} />

      <ThemedText variant="footnoteProse" tone="secondary">
        {guidance(word, canHearOwn, source)}
      </ThemedText>

      {word.prosody?.monotone ? (
        <ThemedText variant="footnoteProse" tone="tertiary">
          Delivered flat. Let the pitch move on this word.
        </ThemedText>
      ) : null}
      {word.prosody?.unexpectedBreak ? (
        <ThemedText variant="footnoteProse" tone="tertiary">
          You broke here, but the sentence runs on.
        </ThemedText>
      ) : null}
      {word.prosody?.missingBreak ? (
        <ThemedText variant="footnoteProse" tone="tertiary">
          The punctuation here wants a short rest.
        </ThemedText>
      ) : null}

      {word.status !== 'inserted' ? (
        <View style={styles.actions}>
          <Action label="Hear it" icon={VolumeHighIcon} onPress={hearTarget} />
          {canHearOwn ? (
            <Action label="Hear yours" icon={Mic01Icon} onPress={hearOwn} />
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingTop: spacing.md,
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  word: {
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  close: {
    width: spacing.xxxxl,
    height: spacing.xxxxl,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syllables: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  syllable: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.xs,
    borderCurve: 'continuous',
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: spacing.xxxxl,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.full,
  },
});
