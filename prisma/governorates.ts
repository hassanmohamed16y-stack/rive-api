import { PrismaClient } from "../src/generated/prisma/client";

/** The 27 Egyptian governorates, in a sensible display order. */
export const EGYPT_GOVERNORATES: readonly string[] = [
  "القاهرة",
  "الجيزة",
  "الإسكندرية",
  "القليوبية",
  "الشرقية",
  "الدقهلية",
  "الغربية",
  "المنوفية",
  "كفر الشيخ",
  "البحيرة",
  "دمياط",
  "بورسعيد",
  "الإسماعيلية",
  "السويس",
  "شمال سيناء",
  "جنوب سيناء",
  "الفيوم",
  "بني سويف",
  "المنيا",
  "أسيوط",
  "سوهاج",
  "قنا",
  "الأقصر",
  "أسوان",
  "البحر الأحمر",
  "الوادي الجديد",
  "مطروح",
];

/**
 * Adds the governorates as shipping zones that are switched OFF with a
 * placeholder fee of 0, so customers cannot pick them (or get free shipping)
 * until the owner sets real prices in the admin and turns them on.
 * Existing zones are never changed, so running this again is safe.
 */
export async function addInactiveGovernorates(prisma: PrismaClient): Promise<number> {
  let created = 0;
  for (const [index, cityLabel] of EGYPT_GOVERNORATES.entries()) {
    const existing = await prisma.shippingZone.findUnique({ where: { cityLabel } });
    if (existing) continue;
    await prisma.shippingZone.create({
      data: { cityLabel, price: 0, isActive: false, sortOrder: index + 1 },
    });
    created++;
  }
  return created;
}
