import { requireOptionalNativeModule } from 'expo';
import type { EventSubscription } from 'expo-modules-core';

export type VerticalBarEdge = 'none' | 'leading' | 'trailing';

type VerticalBarNativeModule = {
  getEdge(): VerticalBarEdge;
  getEdgeAsync(): Promise<VerticalBarEdge>;
  addListener(
    eventName: 'onChange',
    listener: (event: { edge: VerticalBarEdge }) => void,
  ): EventSubscription;
};

const NativeVerticalBar = requireOptionalNativeModule<VerticalBarNativeModule>('VerticalBar');

function normalizeEdge(value: unknown): VerticalBarEdge {
  if (value === 'leading' || value === 'trailing') return value;
  return 'none';
}

export function getVerticalBarEdge(): VerticalBarEdge {
  if (!NativeVerticalBar) return 'none';
  return normalizeEdge(NativeVerticalBar.getEdge());
}

export async function getVerticalBarEdgeAsync(): Promise<VerticalBarEdge> {
  if (!NativeVerticalBar) return 'none';
  return normalizeEdge(await NativeVerticalBar.getEdgeAsync());
}

export function addVerticalBarEdgeListener(
  listener: (edge: VerticalBarEdge) => void,
): EventSubscription | null {
  if (!NativeVerticalBar) return null;
  return NativeVerticalBar.addListener('onChange', (event) => {
    listener(normalizeEdge(event?.edge));
  });
}
