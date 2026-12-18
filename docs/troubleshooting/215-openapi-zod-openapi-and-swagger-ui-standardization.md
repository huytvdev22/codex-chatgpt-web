# 215: Chuẩn hóa OpenAPI 3.0.3 bằng `zod` + `zod-openapi`, mở `/openapi.json` và tối ưu Swagger UI

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `all-providers`, `server`, `swagger`, `docs`  
> **Keywords:** `zod-openapi`, `@apidevtools/swagger-parser`, `openapi.json`, `swagger.json`, `api-schemas`, `swagger.html`

## ⚡ TL;DR
- **Triệu chứng:** `/swagger` nhúng cứng spec viết tay cũ (`6.9.6`) vào `docs/swagger.html`, không có `/openapi.json` hay `components.schemas`, thiếu 12+ route (`/admin/models/*`, `/clients/assistant/v1/*`, `:generateContent`), và `<select>` bị nhân đôi mũi tên.
- **Nguyên nhân gốc rễ:** Tài liệu OpenAPI tách rời khỏi schema validation của server, không dùng thư viện chuẩn sinh spec từ Zod nên dễ bị drift theo thời gian.
- **Cách sửa:** Cài `zod-openapi` + `@apidevtools/swagger-parser`, gom shared Zod v4 schemas vào `src/docs/api-schemas.ts` (dùng chung cho runtime validation ở `AdminController` và `createDocument()` trong `src/docs/openapi-document.ts`), mở `GET /openapi.json` & `/swagger.json`, và tối ưu `docs/swagger.html`.

## Chi tiết thay đổi
1. **`src/docs/api-schemas.ts` & `src/docs/openapi-document.ts`:** Dùng `zod` (`4.6.7`) và `createDocument()` của `zod-openapi` để sinh spec OpenAPI `3.0.3` chuẩn (tự tạo `components.schemas`, `$ref`, đọc động `VERSION`, đủ 29 path và `operationId` duy nhất).
2. **`src/controllers/admin-controller.ts` & `src/server.ts`:** Nối 7 handler `/admin/*` sang validate bằng shared Zod schemas qua `parseJsonBody()`, mở `GET /openapi.json` & `GET /swagger.json`.
3. **`docs/swagger.html`:** Tải động `/openapi.json` (`filter: true`, `persistAuthorization: true`, `displayRequestDuration: true`), thêm nút **OpenAPI JSON** / **Tải .json**, ghim CDN `swagger-ui-dist@5.36.0` kèm fallback `jsdelivr` + fallback offline, sửa mũi tên kép `.swagger-ui select` và `scroll-margin-top: 64px`.
4. **`tests/openapi-spec.test.ts`:** Kiểm định toàn bộ spec bằng `SwaggerParser.validate()` (`@apidevtools/swagger-parser`), đối chiếu 1-1 với `src/server.ts` và HTTP + Zod validation integration.
