import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';

import { PrimaryButton, ThemedText } from '@/components/ui';
import { onboarding, spacing } from '@/constants/theme';
import { useScreenInsets } from '@/hooks/use-screen-insets';
import { useTheme } from '@/hooks/use-theme';

/** Only visible if sign-in needs a settings read after the launch splash. */
export function AccountLoading({ onSetupOffline }: { onSetupOffline?: () => void }) {
  const { colors } = useTheme();
  const insets = useScreenInsets();

  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        styles.content,
        {
          paddingTop: insets.top + spacing.xxl,
          paddingBottom: insets.bottom + spacing.xxl,
          paddingLeft: insets.left + spacing.xxl,
          paddingRight: insets.right + spacing.xxl,
        },
      ]}>
      <View style={styles.status}>
        <ActivityIndicator color={colors.secondary} />
        <ThemedText variant="body" tone="secondary" accessibilityLiveRegion="polite" style={styles.center}>
          {onSetupOffline
            ? 'Your settings are taking longer to load. You can wait here or set up Clarity offline.'
            : 'Loading your account…'}
        </ThemedText>
        {onSetupOffline ? (
          <PrimaryButton title="Set up offline" onPress={onSetupOffline} />
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', alignItems: 'center' },
  status: { width: '100%', maxWidth: onboarding.welcome.copyWidth, gap: spacing.lg },
  center: { textAlign: 'center' },
});
