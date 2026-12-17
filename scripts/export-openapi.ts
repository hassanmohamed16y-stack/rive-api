/**
 * Generates `openapi.json`: every REST endpoint of the RIVE backend (path, method, DTOs, request/response shapes, error codes),
 * built from the real controllers and DTOs by src/common/openapi/openapi-document.testing.ts, without starting the HTTP server or
 * connecting to a database (PrismaService is stubbed).
 *
 * Usage: npm run export:openapi        (then commit openapi.json)
 * The test src/common/openapi/openapi.contract.spec.ts fails when the committed file differs from what this produces.
 */
import { writeFileSync } from "fs";
import { resolve } from "path";
import { buildOpenApiDocument } from "../src/common/openapi/openapi-document.testing";

async function exportOpenApiDocument() {
  const document = await buildOpenApiDocument();
  const outputPath = resolve(__dirname, "..", "openapi.json");
  writeFileSync(outputPath, JSON.stringify(document, null, 2) + "\n", "utf8");
  console.log(`OpenAPI document written to ${outputPath}`);
}

exportOpenApiDocument().catch((error) => {
  console.error("Failed to export OpenAPI document:", error);
  process.exitCode = 1;
});
