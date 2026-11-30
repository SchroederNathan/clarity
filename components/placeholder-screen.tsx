import { StyleSheet } from 'react-native';
import Animated from 'react-native-reanimated';

import { useMinimizeOnScroll } from '@/components/glass-tabs';
import { ThemedText } from '@/components/ui';
import { spacing } from '@/constants/theme';
import { useScreenInsets } from '@/hooks/use-screen-insets';

/** Temporary screen body while the real screen is built. No backgroundColor
 * here — the navigation theme paints the screen container, which keeps
 * tab-switch fades flash-free. */
export function PlaceholderScreen({ title }: { title: string }) {
  const onScroll = useMinimizeOnScroll();
  const insets = useScreenInsets();

  return (
    <Animated.ScrollView
      onScroll={onScroll}
      scrollEventThrottle={16}
      showsVerticalScrollIndicator={false}
      style={{ flex: 1 }}
      contentContainerStyle={{
        paddingTop: insets.top + spacing.xxl,
        paddingLeft: insets.left + spacing.xl,
        paddingRight: insets.right + spacing.xl,
        paddingBottom: insets.tabBarBottomInset,
      }}>
      <ThemedText variant="largeTitle" style={styles.title}>
        {title}
      </ThemedText>
    </Animated.ScrollView>
  );
}

const styles = StyleSheet.create({
  title: {
    marginBottom: spacing.xl,
  },
});
