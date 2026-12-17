import { readFileSync } from "fs";
import { join } from "path";
import { DEFAULT_MESSAGE_TEMPLATES } from "../../prisma/message-templates";

describe("docs/OWNER_REVIEW_TEMPLATES.md stays in step with the seeded templates", () => {
  const doc = readFileSync(join(__dirname, "..", "..", "docs", "OWNER_REVIEW_TEMPLATES.md"), "utf8");
  it("OR-1: every default template (key, Arabic and English text) is on the page exactly as seeded", () => {
    for (const t of DEFAULT_MESSAGE_TEMPLATES) {
      expect(doc).toContain(`\`${t.key}\``);
      expect(doc).toContain(t.bodyAr);
      expect(doc).toContain(t.bodyEn);
    }
  });
  it("OR-2: the page has one decision line per template", () => {
    expect(doc.match(/التعديل المطلوب:/g)).toHaveLength(DEFAULT_MESSAGE_TEMPLATES.length);
  });
});
