import type { FontFace, FontFaceName } from './fonts';

export type { FontFace, FontFaceName } from './fonts';

// React Native maps ui-rounded to UIFontDescriptor.SystemDesign.rounded.
const family = 'ui-rounded';

export const fonts = {
  regular: { fontFamily: family, fontWeight: '400' },
  medium: { fontFamily: family, fontWeight: '500' },
  semibold: { fontFamily: family, fontWeight: '600' },
  bold: { fontFamily: family, fontWeight: '700' },
  heavy: { fontFamily: family, fontWeight: '800' },
} as const satisfies Record<FontFaceName, FontFace>;
