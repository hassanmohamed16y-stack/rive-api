/**
 * T9: Arabic-aware search. People type the same word many ways: with or without diacritics (tashkeel), with a stretched letter
 * (tatweel), alef with or without hamza, yaa vs alef-maqsura, taa-marbuta vs haa, Arabic-Indic digits. The product search folds BOTH the
 * typed term and the stored text the same way, so "فستان" finds "فُسْتَان" and "إسدال" finds "اسدال".
 * The mapping lives here once; the SQL side builds the same fold from the same constants (arabicFoldSql), so they cannot drift apart.
 */

// built from code points so no invisible characters live in this source file
const range = (from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i)).join("");

/** Tashkeel (U+064B-U+065F), dagger alef (U+0670), tatweel (U+0640). Removed entirely. */
export const ARABIC_STRIP = range(0x064b, 0x065f) + "ٰـ";
/** Letters folded to one form: alef variants -> alef, alef-maqsura -> yaa, taa-marbuta -> haa, waw/yaa with hamza -> waw/yaa. */
export const ARABIC_FOLD_FROM = "أإآٱىةؤئ" + range(0x0660, 0x0669) + range(0x06f0, 0x06f9);
export const ARABIC_FOLD_TO = "اااايهوي" + "0123456789" + "0123456789";

/** Folds text for comparison: lower case, strips diacritics and tatweel, unifies the letter variants above, collapses spaces. */
export function foldArabic(input: string): string {
  let out = "";
  for (const ch of input.toLowerCase().normalize("NFC")) {
    if (ARABIC_STRIP.includes(ch)) continue;
    const i = ARABIC_FOLD_FROM.indexOf(ch);
    out += i >= 0 ? ARABIC_FOLD_TO[i] : ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Escapes the LIKE wildcards of a user term (the term is matched literally). */
export const escapeLike = (term: string): string => term.replace(/[\\%_]/g, (c) => `\\${c}`);
