import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CreateProductDto } from "./create-product.dto";

/** The dashboard's default size is FREE_SIZE (one size fits all) and it also offers XXL. */
describe("CreateProductDto sizes", () => {
  const product = (size: string) =>
    plainToInstance(CreateProductDto, {
      name: "Robe",
      slug: "robe",
      price: 250,
      variants: [{ sku: "ROBE-1", size, price: 250, stock: 5 }],
    });

  it.each(["XS", "S", "M", "L", "XL", "XXL", "FREE_SIZE"])("accepts size %s", async (size) => {
    expect(await validate(product(size), { whitelist: true, forbidNonWhitelisted: true })).toHaveLength(0);
  });

  it("rejects an unknown size", async () => {
    const errors = await validate(product("HUGE"), { whitelist: true, forbidNonWhitelisted: true });
    expect(JSON.stringify(errors)).toContain("size");
  });
});
