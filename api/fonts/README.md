# Bundled free fonts

Fonts an admin can add with one click in Admin, Mail, Reply fonts. Each folder holds the Latin
Regular weight as a .woff2 file (from Fontsource, which repackages the Google Fonts releases) and
the font's own licence text, which must stay with the font. A test checks each font against its
own expected licence.

- **IBM Plex Mono, Inconsolata, Roboto Mono, Open Sans, Lato, Noto Sans:** SIL Open Font License
  1.1 (https://openfontlicense.org). It allows use on the web and in email, and bundling with
  software as long as the licence text travels with the fonts and they are not sold on their own.
  Reserved font names (Lato, for one) apply to modified versions.
- **Ubuntu Mono:** Ubuntu Font Licence 1.0 (https://ubuntu.com/legal/font-licence). It also allows
  use, embedding and redistribution, on these terms: each copy keeps the copyright notice and the
  licence text (`ubuntu-mono/LICENSE.txt`, with the copyright line from the Fontsource metadata);
  the original keeps its name; a modified version that is substantially changed must be renamed,
  and one that is not must be named "Ubuntu Mono derivative X"; the copyright holders' names may
  not be used to promote a modified version; and the font and any derivative stay under this
  licence only. We ship it unchanged, exactly as received from Fontsource (the Google Fonts release).

Never re-subset or edit these files and keep their names. To add another, copy its .woff2 and its
licence text into a new folder, add it to `api/src/mail/recommended-fonts.ts` (with its licence),
and extend the licence test. Check its licence first.
