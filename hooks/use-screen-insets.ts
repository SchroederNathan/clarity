import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  spacing,
  TAB_BAR_BOTTOM_CLEARANCE,
  VERTICAL_RAIL_CLEARANCE,
} from '@/constants/theme';
import { useVerticalBarEdge, type VerticalBarEdge } from '@/hooks/use-vertical-bar';

export type ScreenSafeInsets = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** Raw safe area insets straight from react-native-safe-area-context. */
  raw: { top: number; bottom: number; left: number; right: number };
  /** Active iPhone Duo vertical rail edge, or `'none'`. */
  railEdge: VerticalBarEdge;
  /** Bottom scroll padding for tab screens: clears the horizontal tab bar when
   * docked at the bottom, or just the bottom safe area when tabs move to the rail. */
  tabBarBottomInset: number;
};

/**
 * Full-bleed safe-area insets for Clarity screens.
 *
 * Screens stay full-bleed (`flex: 1`) so scrolling content and horizontal rows
 * can overflow under the safe areas and iPhone Duo's vertical rail. Resting
 * content pads inward by these insets so nothing starts obscured by the status
 * bar, home indicator, or vertical rail chrome.
 */
export function useScreenInsets(): ScreenSafeInsets {
  const raw = useSafeAreaInsets();
  const railEdge = useVerticalBarEdge();

  const left =
    railEdge === 'leading' ? Math.max(raw.left, VERTICAL_RAIL_CLEARANCE) : raw.left;
  const right =
    railEdge === 'trailing' ? Math.max(raw.right, VERTICAL_RAIL_CLEARANCE) : raw.right;
  const tabBarBottomInset =
    railEdge === 'none'
      ? Math.max(raw.bottom + TAB_BAR_BOTTOM_CLEARANCE, spacing.xxxxl + spacing.xxxxl)
      : raw.bottom + spacing.xxxl;

  return {
    top: raw.top,
    bottom: raw.bottom,
    left,
    right,
    raw,
    railEdge,
    tabBarBottomInset,
  };
}
