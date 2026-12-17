import { foldArabic, escapeLike, ARABIC_FOLD_FROM, ARABIC_FOLD_TO } from "./arabic-search";

describe("foldArabic (T9)", () => {
  it("removes diacritics and tatweel", () => {
    expect(foldArabic("فُسْتَان")).toBe(foldArabic("فستان"));
    expect(foldArabic("جـــمـيـل")).toBe(foldArabic("جميل"));
  });
  it("unifies alef variants, yaa / alef-maqsura, taa-marbuta / haa, hamza carriers", () => {
    expect(foldArabic("إسدال")).toBe(foldArabic("اسدال"));
    expect(foldArabic("أنيق")).toBe(foldArabic("انيق"));
    expect(foldArabic("آنسة")).toBe(foldArabic("انسه"));
    expect(foldArabic("فستانة")).toBe(foldArabic("فستانه"));
    expect(foldArabic("مستشفى")).toBe(foldArabic("مستشفي"));
    expect(foldArabic("مؤمن")).toBe(foldArabic("مومن"));
    expect(foldArabic("شائع")).toBe(foldArabic("شايع"));
  });
  it("maps Arabic-Indic and Persian digits to ASCII digits", () => {
    expect(foldArabic("مقاس ٣٨")).toBe("مقاس 38");
    expect(foldArabic("۱۲۳")).toBe("123");
  });
  it("lower-cases Latin text, trims and collapses spaces, keeps unrelated letters", () => {
    expect(foldArabic("  Red   DRESS ")).toBe("red dress");
    expect(foldArabic("بنطلون")).toBe("بنطلون");
  });
  it("the mapping tables have the same length (a typo would shift every letter after it)", () => {
    expect(ARABIC_FOLD_FROM.length).toBe(ARABIC_FOLD_TO.length);
  });
  it("escapes LIKE wildcards so a term is matched literally", () => {
    expect(escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");
  });
});
