import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Free fonts shipped with SupportMain (api/fonts), each added with one click by an admin. */
export interface RecommendedFont {
  slug: string;
  name: string;
  style: 'sans' | 'serif' | 'mono';
  /** Which licence the bundled file is under (checked against its LICENSE.txt by a test). */
  licence: 'OFL' | 'UFL';
}

export const RECOMMENDED_FONTS: readonly RecommendedFont[] = [
  { slug: 'ibm-plex-mono', name: 'IBM Plex Mono', style: 'mono', licence: 'OFL' },
  { slug: 'inconsolata', name: 'Inconsolata', style: 'mono', licence: 'OFL' },
  { slug: 'roboto-mono', name: 'Roboto Mono', style: 'mono', licence: 'OFL' },
  { slug: 'open-sans', name: 'Open Sans', style: 'sans', licence: 'OFL' },
  { slug: 'lato', name: 'Lato', style: 'sans', licence: 'OFL' },
  { slug: 'noto-sans', name: 'Noto Sans', style: 'sans', licence: 'OFL' },
  { slug: 'ubuntu-mono', name: 'Ubuntu Mono', style: 'mono', licence: 'UFL' },
];

/** Where the bundled files are: api/fonts in development, /app/fonts in the container. */
const FONTS_DIR = join(__dirname, '..', '..', 'fonts');

const LICENCES = {
  OFL: { name: 'SIL Open Font License 1.1', url: 'https://openfontlicense.org' },
  UFL: { name: 'Ubuntu Font Licence 1.0', url: 'https://ubuntu.com/legal/font-licence' },
} as const;

/** The licence's name and web address, used in the licence note. */
export function licenceOf(font: RecommendedFont): { name: string; url: string } {
  return LICENCES[font.licence];
}

export function licenceNoteFor(font: RecommendedFont): string {
  const licence = licenceOf(font);
  return (
    `${licence.name}, ${licence.url}. ` +
    `Free font from Google Fonts; its licence text is kept with the font in SupportMain (fonts/${font.slug}/LICENSE.txt).`
  );
}

export async function readRecommended(font: RecommendedFont): Promise<Buffer> {
  return readFile(join(FONTS_DIR, font.slug, 'Regular.woff2'));
}
