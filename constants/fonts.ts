import type { TextStyle } from 'react-native';

/** One face of the app typeface: the family plus, where the platform resolves
 * weight inside a family, the weight. Spread it into a style. */
export type FontFace = Pick<TextStyle, 'fontFamily' | 'fontWeight'>;

export type FontFaceName = 'regular' | 'medium' | 'semibold' | 'bold' | 'heavy';

/** The web font loader registers each weight under its own family name. */
export const fonts = {
  regular: { fontFamily: 'SFProRounded-Regular' },
  medium: { fontFamily: 'SFProRounded-Medium' },
  semibold: { fontFamily: 'SFProRounded-Semibold' },
  bold: { fontFamily: 'SFProRounded-Bold' },
  heavy: { fontFamily: 'SFProRounded-Heavy' },
} as const satisfies Record<FontFaceName, FontFace>;
