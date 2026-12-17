/**
 * Batch 3.3 - input bounds (P2b-S3-009, S3-010, S3-011, S3-012, P2b-S2-11).
 * Pure class-validator: every case is a value the API accepted (or turned into a 500) before.
 */
import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { UpdateProductDto } from "../../products/dto/update-product.dto";
import { CreateProductDto } from "../../products/dto/create-product.dto";
import { CreateProductVariantDto } from "../../products/dto/create-product-variant.dto";
import { UpdateProductVariantDto } from "../../products/dto/update-product-variant.dto";
import { ReorderProductsDto } from "../../products/dto/reorder-products.dto";
import { CreateShippingZoneDto } from "../../shipping-zones/dto/create-shipping-zone.dto";
import { UpdateShippingZoneDto } from "../../shipping-zones/dto/update-shipping-zone.dto";
import { CreateExpenseDto } from "../../expenses/dto/create-expense.dto";
import { ListExpensesQueryDto } from "../../expenses/dto/list-expenses-query.dto";
import { MonthlyTotalQueryDto } from "../../expenses/dto/monthly-total-query.dto";
import { CreateBannerDto } from "../../banners/dto/create-banner.dto";
import { UpdateBannerDto } from "../../banners/dto/update-banner.dto";
import { UpdateMessageTemplateDto } from "../../message-templates/dto/update-message-template.dto";
import { PaginationDto } from "./pagination.dto";
import { AdminUsersQueryDto } from "../../auth/dto/admin-users-query.dto";
import { GetRunsQueryDto } from "../../automation/dto/get-runs-query.dto";
import { CreateListItemDto } from "../../system-lists/dto/create-list-item.dto";
import { SetProductCostDto } from "../../products/dto/set-product-cost.dto";
import { CreateBundleDto } from "../../bundles/dto/create-bundle.dto";
import { UpdateBundleDto } from "../../bundles/dto/update-bundle.dto";
import { CreateCouponDto } from "../../coupons/dto/create-coupon.dto";
import { UpdateCouponDto } from "../../coupons/dto/update-coupon.dto";
import { UpdateSiteSettingsDto } from "../../settings/dto/update-site-settings.dto";

const errs = (cls: any, plain: object, prop?: string) =>
  validateSync(plainToInstance(cls, plain), { whitelist: true, forbidNonWhitelisted: true }).filter(
    (e) => !prop || e.property === prop,
  );
const bad = (cls: any, plain: object, prop: string) => expect(errs(cls, plain, prop).length).toBeGreaterThan(0);
const ok = (cls: any, plain: object, prop: string) => expect(errs(cls, plain, prop)).toHaveLength(0);

describe("P2b-S3-009 money and list bounds", () => {
  it.each([
    ["UpdateProductDto.price", UpdateProductDto, "price"],
    ["UpdateProductDto.compareAtPrice", UpdateProductDto, "compareAtPrice"],
    ["CreateProductDto.compareAtPrice", CreateProductDto, "compareAtPrice"],
    ["CreateProductVariantDto.price", CreateProductVariantDto, "price"],
    ["UpdateProductVariantDto.price", UpdateProductVariantDto, "price"],
    ["CreateShippingZoneDto.price", CreateShippingZoneDto, "price"],
    ["UpdateShippingZoneDto.price", UpdateShippingZoneDto, "price"],
    ["CreateExpenseDto.amount", CreateExpenseDto, "amount"],
  ])("%s refuses 1e12 and accepts a normal price", (_n, cls, prop) => {
    bad(cls, { [prop]: 1e12 }, prop);
    ok(cls, { [prop]: 1500.5 }, prop);
  });

  it("variant stock has an upper bound", () => {
    bad(CreateProductVariantDto, { stock: 1e9 }, "stock");
    bad(UpdateProductVariantDto, { stock: 1e9 }, "stock");
    ok(UpdateProductVariantDto, { stock: 500 }, "stock");
  });

  it("reorder refuses 50 000 ids and accepts a normal list", () => {
    bad(ReorderProductsDto, { productIds: Array.from({ length: 50_000 }, (_, i) => `p${i}`) }, "productIds");
    ok(ReorderProductsDto, { productIds: ["a", "b"] }, "productIds");
  });
});

describe("P2b-S3-010 expense dates", () => {
  it("startDate / endDate must be ISO dates", () => {
    bad(ListExpensesQueryDto, { startDate: "garbage" }, "startDate");
    bad(ListExpensesQueryDto, { endDate: "garbage" }, "endDate");
    ok(ListExpensesQueryDto, { startDate: "2026-09-01", endDate: "2026-09-30T23:59:59.000Z" }, "startDate");
  });
  it("monthly-total year and month are bounded integers", () => {
    bad(MonthlyTotalQueryDto, { month: 13 }, "month");
    bad(MonthlyTotalQueryDto, { month: 0 }, "month");
    bad(MonthlyTotalQueryDto, { year: 99999 }, "year");
    bad(MonthlyTotalQueryDto, { year: "abc" }, "year");
    ok(MonthlyTotalQueryDto, { year: "2026", month: "9" }, "month");
  });
});

describe("P2b-S3-011 banner image URL", () => {
  it.each([CreateBannerDto, UpdateBannerDto])("%p refuses a javascript: / http: / data: imageUrl", (cls) => {
    for (const u of ["javascript:alert(1)", "data:text/html,x", "http://example.com/a.jpg", "//example.com/a.jpg"])
      bad(cls, { imageUrl: u }, "imageUrl");
    ok(cls, { imageUrl: "https://res.cloudinary.com/demo/image/upload/v1/banner.jpg" }, "imageUrl");
  });
});

describe("P2b-S3-012 message template body", () => {
  it("an empty or blank body is refused (it would be sent instead of the default)", () => {
    bad(UpdateMessageTemplateDto, { bodyAr: "" }, "bodyAr");
    bad(UpdateMessageTemplateDto, { bodyEn: "   " }, "bodyEn");
    ok(UpdateMessageTemplateDto, { bodyAr: "مرحبا {{name}}", bodyEn: "Hi {{name}}" }, "bodyAr");
  });
});

describe("P2b-S2-11 missing input bounds bundle", () => {
  it("PaginationDto page has a Max", () => {
    bad(PaginationDto, { page: 1e12 }, "page");
    ok(PaginationDto, { page: 3 }, "page");
  });
  it("admin users ?role must be a real UserRole (role=foo used to reach Prisma and 500)", () => {
    bad(AdminUsersQueryDto, { role: "foo" }, "role");
    ok(AdminUsersQueryDto, { role: "ADMIN" }, "role");
  });
  it("automation runs page/limit are bounded", () => {
    bad(GetRunsQueryDto, { limit: 100000 }, "limit");
    bad(GetRunsQueryDto, { page: 1e12 }, "page");
    ok(GetRunsQueryDto, { limit: 50 }, "limit");
  });
  it("list item / banner / shipping-zone sortOrder has a Max", () => {
    bad(CreateListItemDto, { sortOrder: 1e12 }, "sortOrder");
    bad(CreateBannerDto, { sortOrder: 1e12 }, "sortOrder");
    bad(CreateShippingZoneDto, { sortOrder: 1e12 }, "sortOrder");
  });
  it("site-settings money numbers have a Max", () => {
    for (const k of ["minimumOrderAmount", "freeShippingThreshold", "codFee", "codMaxAmount"])
      bad(UpdateSiteSettingsDto, { [k]: 1e12 }, k);
    ok(UpdateSiteSettingsDto, { codFee: 25 }, "codFee");
  });
});

describe("P3-NEW-9 remaining money and counter fields have an upper bound", () => {
  it.each([
    ["SetProductCostDto.costPrice", SetProductCostDto, "costPrice"],
    ["CreateBundleDto.bundlePrice", CreateBundleDto, "bundlePrice"],
    ["UpdateBundleDto.bundlePrice", UpdateBundleDto, "bundlePrice"],
    ["CreateCouponDto.value", CreateCouponDto, "value"],
    ["UpdateCouponDto.value", UpdateCouponDto, "value"],
    ["CreateCouponDto.minOrderAmount", CreateCouponDto, "minOrderAmount"],
    ["UpdateCouponDto.minOrderAmount", UpdateCouponDto, "minOrderAmount"],
  ])("%s refuses 1e12 and accepts 250", (_n, cls, prop) => {
    bad(cls, { [prop]: 1e12 }, prop);
    ok(cls, { [prop]: 250 }, prop);
  });
  it("coupon usage counters are bounded", () => {
    for (const cls of [CreateCouponDto, UpdateCouponDto])
      for (const k of ["usageLimit", "usagePerCustomer"]) {
        bad(cls, { [k]: 1e12 }, k);
        ok(cls, { [k]: 100 }, k);
      }
  });
});
