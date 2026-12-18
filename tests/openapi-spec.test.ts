import { afterEach, describe, expect, test } from "bun:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { buildOpenApiDocument } from "../src/docs/openapi-document";
import { startServer } from "../src/server";
import { VERSION } from "../src/version";

const HTTP_METHODS = ["get", "post", "put", "delete", "patch"] as const;
const tempDirs: string[] = [];
const originalHome = process.env.CODEX_CHATGPT_WEB_HOME;

function makeTempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  process.env.CODEX_CHATGPT_WEB_HOME = dir;
  return dir;
}

afterEach(() => {
  if (originalHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
  else process.env.CODEX_CHATGPT_WEB_HOME = originalHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenAPI 3.0.3 Spec (zod-openapi) & Swagger UI Contract", () => {
  test("vượt qua kiểm định chuẩn OpenAPI 3.0.3 của @apidevtools/swagger-parser", async () => {
    const doc = buildOpenApiDocument({ serverOrigin: "http://127.0.0.1:17841" });
    const validated = (await SwaggerParser.validate(structuredClone(doc) as any)) as {
      openapi?: string;
      info?: { version?: string };
    };

    expect(validated.openapi).toBe("3.0.3");
    expect(validated.info?.version).toBe(VERSION);
  });

  test("đồng bộ VERSION, tự sinh components.schemas, operationId duy nhất và phân quyền BearerAuth chuẩn", () => {
    const doc = buildOpenApiDocument({ serverOrigin: "http://127.0.0.1:17841" }) as Record<string, any>;

    expect(doc.openapi).toBe("3.0.3");
    expect(doc.info?.version).toBe(VERSION);
    expect(doc.servers?.[0]?.url).toBe("http://127.0.0.1:17841");
    expect(doc.components?.securitySchemes?.BearerAuth).toBeTruthy();

    const requiredSchemas = [
      "ErrorResponse",
      "AdminErrorResponse",
      "HealthzResponse",
      "ModelCatalogItem",
      "ModelListResponse",
      "PublicLimitsListResponse",
      "LimitsSnapshot",
      "AdminLimitsSnapshotResponse",
      "ResponsesRequest",
      "ResponsesResponse",
      "CompactRequest",
      "CompactResponse",
      "V2RawResponseRequest",
      "V2RawResponse",
      "ImageGenerationRequest",
      "ImageEditJsonRequest",
      "ImageEditMultipartRequest",
      "ImageResponse",
      "GeminiSpeechRequest",
      "GeminiSpeechChunkResponse",
      "AdminModelsSnapshotResponse",
      "ModelOverrideRequest",
      "ProviderToggleRequest",
      "ModelResetRequest",
      "ModelRefreshRequest",
      "ModelRefreshResponse",
      "AdminStatusResponse",
      "ShutdownResponse",
    ];

    for (const schemaName of requiredSchemas) {
      expect(doc.components?.schemas?.[schemaName]).toBeTruthy();
    }

    const declaredTags = new Set<string>((doc.tags ?? []).map((t: any) => t.name));
    const operationIds = new Set<string>();
    const paths = doc.paths as Record<string, Record<string, any>>;

    for (const [pathKey, pathItem] of Object.entries(paths)) {
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (!op) continue;

        expect(typeof op.operationId).toBe("string");
        expect(op.operationId.length).toBeGreaterThan(0);
        expect(operationIds.has(op.operationId)).toBe(false);
        operationIds.add(op.operationId);

        expect(Array.isArray(op.tags) && op.tags.length > 0).toBe(true);
        for (const tag of op.tags) {
          expect(declaredTags.has(tag)).toBe(true);
        }

        expect(op.responses?.["200"]?.content).toBeTruthy();

        if (pathKey.startsWith("/admin/")) {
          expect(op.security).toEqual([{ BearerAuth: [] }]);
          expect(op.responses?.["401"]).toBeTruthy();
        } else {
          expect(op.security).toBeUndefined();
        }
      }
    }
  });

  test("OpenAPI paths bao phủ đầy đủ mọi route API quét động từ src/server.ts (chống drift)", () => {
    const doc = buildOpenApiDocument() as Record<string, any>;
    const specPaths = Object.keys(doc.paths ?? {}).sort();
    const serverSource = readFileSync(join(process.cwd(), "src", "server.ts"), "utf8");

    const ignoredUiOrAliasPaths = new Set(["/docs", "/swagger", "/swagger.json"]);
    const discoveredRoutes = new Set<string>();

    for (const match of serverSource.matchAll(/url\.pathname === "([^"]+)"/g)) {
      const routePath = match[1];
      if (routePath && !ignoredUiOrAliasPaths.has(routePath)) {
        discoveredRoutes.add(routePath);
      }
    }

    for (const match of serverSource.matchAll(/subPath === "([^"]+)"/g)) {
      const subPath = match[1];
      if (subPath) {
        discoveredRoutes.add(`/clients/assistant/v1${subPath}`);
      }
    }

    const speechRegexMatch = /\(generateContent\|streamGenerateContent\)/.test(serverSource);
    expect(speechRegexMatch).toBe(true);
    discoveredRoutes.add("/v1beta/models/{model}:generateContent");
    discoveredRoutes.add("/v1beta/models/{model}:streamGenerateContent");

    expect(discoveredRoutes.size).toBeGreaterThanOrEqual(29);
    expect(specPaths).toEqual([...discoveredRoutes].sort());
  });

  test("HTTP server phục vụ /openapi.json, /swagger.json, /swagger và dùng chung Zod validation ở /admin/*", async () => {
    makeTempHome("openapi-http-");
    const cfg = defaultConfig("browser-only");
    cfg.port = 0;

    const server = startServer(cfg);
    try {
      const origin = `http://127.0.0.1:${server.port}`;

      const [openApiRes, swaggerJsonRes, swaggerHtmlRes, docsHtmlRes, corsRes] = await Promise.all([
        fetch(`${origin}/openapi.json`),
        fetch(`${origin}/swagger.json`),
        fetch(`${origin}/swagger`),
        fetch(`${origin}/docs`),
        fetch(`${origin}/openapi.json`, { headers: { origin: "http://127.0.0.1:5500" } }),
      ]);

      expect(corsRes.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5500");
      expect(corsRes.headers.get("access-control-allow-methods")).toContain("PUT");

      expect(openApiRes.status).toBe(200);
      expect(openApiRes.headers.get("content-type")).toContain("application/json");
      const openApiBody = (await openApiRes.json()) as Record<string, any>;
      expect(openApiBody.openapi).toBe("3.0.3");
      expect(openApiBody.info?.version).toBe(VERSION);
      expect(openApiBody.servers?.[0]?.url).toBe(origin);
      expect(openApiBody.paths?.["/v1/responses"]).toBeTruthy();

      expect(swaggerJsonRes.status).toBe(200);
      expect(swaggerJsonRes.headers.get("content-type")).toContain("application/json");

      expect(swaggerHtmlRes.status).toBe(200);
      expect(docsHtmlRes.status).toBe(200);
      const html = await swaggerHtmlRes.text();
      expect(html).toContain("/openapi.json");
      expect(html).toContain("filter: true");
      expect(html).toContain("persistAuthorization: true");
      expect(html).toContain("Podcast TTS Studio");
      expect(html).toContain("appearance: none");

      const invalidCancelRes = await fetch(`${origin}/admin/cancel-turn`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.controlToken}`,
        },
        body: JSON.stringify({ traceId: "bad" }),
      });
      expect(invalidCancelRes.status).toBe(400);
      const invalidCancelBody = (await invalidCancelRes.json()) as { status?: string; error?: string };
      expect(invalidCancelBody.status).toBe("error");
      expect(invalidCancelBody.error).toContain("Browser turn trace id is invalid");

      const invalidOverrideRes = await fetch(`${origin}/admin/models/override`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.controlToken}`,
        },
        body: JSON.stringify({ slug: "", patch: {} }),
      });
      expect(invalidOverrideRes.status).toBe(400);
      const invalidOverrideBody = (await invalidOverrideRes.json()) as { status?: string; error?: string };
      expect(invalidOverrideBody.status).toBe("error");
      expect(invalidOverrideBody.error).toContain("'slug' is required");
    } finally {
      await server.stop(true);
    }
  });
});
