import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { PaginationDto } from "../dto/pagination.dto";
import { buildPaginationMeta, resolvePagination } from "./pagination";

describe("resolvePagination", () => {
  it("defaults to page 1, limit 20", () => {
    expect(resolvePagination()).toEqual({ page: 1, limit: 20, skip: 0, take: 20 });
  });

  it("honours a custom default limit", () => {
    expect(resolvePagination(undefined, 50)).toEqual({ page: 1, limit: 50, skip: 0, take: 50 });
  });

  it("computes skip from page and limit", () => {
    expect(resolvePagination({ page: 3, limit: 10 })).toEqual({ page: 3, limit: 10, skip: 20, take: 10 });
  });

  it("fills only the missing field", () => {
    expect(resolvePagination({ page: 2 })).toMatchObject({ page: 2, limit: 20, skip: 20 });
    expect(resolvePagination({ limit: 5 })).toMatchObject({ page: 1, limit: 5, skip: 0 });
  });

  // The helper itself does not clamp, so the DTO is the only guard against negative skips.
  it("never produces a negative skip for values that pass the DTO", () => {
    expect(resolvePagination({ page: 1, limit: 100 }).skip).toBe(0);
  });
});

describe("PaginationDto (the real guard in front of resolvePagination)", () => {
  const check = (input: Record<string, unknown>) => validate(plainToInstance(PaginationDto, input));

  it("accepts the documented range", async () => {
    expect(await check({ page: "1", limit: "100" })).toHaveLength(0);
    expect(await check({})).toHaveLength(0);
  });

  it.each([
    [{ page: "0" }],
    [{ page: "-1" }],
    [{ limit: "0" }],
    [{ limit: "101" }],
    [{ limit: "1.5" }],
    [{ page: "abc" }],
  ])("rejects %j", async (input) => {
    expect((await check(input)).length).toBeGreaterThan(0);
  });
});

describe("buildPaginationMeta", () => {
  it("rounds total pages up", () => {
    expect(buildPaginationMeta(1, 10, 21)).toEqual({ page: 1, limit: 10, total: 21, totalPages: 3 });
  });

  it("is 0 pages for no results", () => {
    expect(buildPaginationMeta(1, 10, 0).totalPages).toBe(0);
  });

  it("is exactly 1 page when total equals limit", () => {
    expect(buildPaginationMeta(1, 10, 10).totalPages).toBe(1);
  });
});
