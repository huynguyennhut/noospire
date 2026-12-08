// OWNER: reports agent. Embedded report fonts.
// Be Vietnam Pro (SIL Open Font License 1.1, see worker/assets/fonts/OFL.txt) — full TTFs with
// Vietnamese glyphs. Imported as binary through the wrangler `rules` entry for **/*.ttf.
import regular from '../assets/fonts/BeVietnamPro-Regular.ttf';
import bold from '../assets/fonts/BeVietnamPro-Bold.ttf';

export interface ReportFonts { regular: Uint8Array; bold: Uint8Array }

export function reportFonts(): ReportFonts {
  // vite/client (pulled in by the SPAs' typings) declares *.ttf as a URL string; at runtime the
  // wrangler Data rule makes these ArrayBuffers.
  return { regular: new Uint8Array(regular as unknown as ArrayBuffer), bold: new Uint8Array(bold as unknown as ArrayBuffer) };
}
