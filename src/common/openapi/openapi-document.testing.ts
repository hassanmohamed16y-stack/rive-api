/**
 * Builds the OpenAPI document from the REAL controllers and DTOs, without a database or any network (PrismaService is replaced by a
 * no-op stub). Used by scripts/export-openapi.ts to write openapi.json and by the contract test that fails when the committed file
 * is stale. Not part of the production build (tsconfig.build.json excludes *.testing.ts).
 */
process.env.NODE_ENV = process.env.NODE_ENV ?? "test";

import { Test } from "@nestjs/testing";
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from "@nestjs/swagger";
import { AppModule } from "../../app.module";
import { PrismaService } from "../../prisma/prisma.service";

export async function buildOpenApiDocument(): Promise<OpenAPIObject> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue({
      $connect: async () => undefined,
      $disconnect: async () => undefined,
      // OrdersService.onModuleInit() eagerly expires stale reservations on boot; never touch a database.
      order: { findMany: async () => [] },
    })
    .compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  const config = new DocumentBuilder()
    .setTitle("RIVE Luxury Store API")
    .setDescription("Luxury e-commerce backend for the RIVE storefront")
    .setVersion("1.0")
    .addBearerAuth()
    .addTag("products")
    .addTag("categories")
    .addTag("orders")
    .addTag("auth")
    .addTag("internal")
    .addTag("health")
    .build();
  const document = SwaggerModule.createDocument(app, config);
  await app.close();
  // Same normalisation the file is written with (JSON round trip drops undefined and class instances).
  return JSON.parse(JSON.stringify(document)) as OpenAPIObject;
}
