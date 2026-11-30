import { useEffect, useState } from 'react';
import { Platform, useWindowDimensions } from 'react-native';

import {
  addVerticalBarEdgeListener,
  getVerticalBarEdge,
  getVerticalBarEdgeAsync,
  type VerticalBarEdge,
} from '@/modules/vertical-bar';

export type { VerticalBarEdge };

/**
 * Returns the screen edge where iOS places the vertical system rail on iPhone
 * Duo (`'trailing'` on the outer display in portrait and inner display in
 * landscape, `'leading'` when rotated or in a leading split, `'none'` on
 * standard iPhones, inner portrait, iPad, Android, and web).
 */
export function useVerticalBarEdge(): VerticalBarEdge {
  const { width, height } = useWindowDimensions();
  const [edge, setEdge] = useState<VerticalBarEdge>(() =>
    Platform.OS === 'ios' ? getVerticalBarEdge() : 'none',
  );

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    let active = true;
    const sub = addVerticalBarEdgeListener((next) => {
      if (active) setEdge(next);
    });
    void getVerticalBarEdgeAsync().then((next) => {
      if (active) setEdge(next);
    });
    return () => {
      active = false;
      sub?.remove();
    };
  }, []);

  // Re-sync after window size or orientation transitions in case a pose change
  // settled asynchronously after the initial trait delivery.
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    let active = true;
    void getVerticalBarEdgeAsync().then((next) => {
      if (active) setEdge(next);
    });
    return () => {
      active = false;
    };
  }, [width, height]);

  return edge;
}
