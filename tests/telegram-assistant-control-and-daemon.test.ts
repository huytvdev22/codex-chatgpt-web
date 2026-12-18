import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AssistantDaemon } from "../src/telegram-assistant/assistant-daemon";
import { resolveAssistantPaths } from "../src/telegram-assistant/config/paths";

const tempDirs: string[] = [];

async function startMockGateway() {
  const server = http.createServer((req, res) => {
    const url = req.url || "/";
    res.setHeader("Content-Type", "application/json");
    if (url === "/healthz") {
      res.end(
        JSON.stringify({
          ok: true,
          version: "6.20.4",
          active_http_turns: 0,
          active_browser_turns: 0,
        }),
      );
      return;
    }
    if (url === "/v1/limits") {
      res.end(JSON.stringify({ ok: true, data: [] }));
      return;
    }
    if (url === "/clients/assistant/v1/models") {
      res.end(
        JSON.stringify({
          models: [{ slug: "gemini/auto", display_name: "Gemini Auto" }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("telegram-assistant ControlServer & AssistantDaemon", () => {
  test("AssistantControlServer ghi descriptor 0600, bắt buộc Bearer token và phục vụ status/settings/reload/skills/memory/audit", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tg-assistant-daemon-"));
    tempDirs.push(root);
    const mockGateway = await startMockGateway();

    const homeDir = path.join(root, "home");
    const dataDir = path.join(homeDir, ".codex-assistant");
    const workspaceDir = path.join(homeDir, "CodexAssistant");
    const descriptorPath = path.join(root, "control.json");
    const paths = resolveAssistantPaths({ homeDir, dataDir, workspaceDir });

    const daemon = new AssistantDaemon({
      paths,
      controlDescriptorPath: descriptorPath,
      assistantMcpCommand: { command: "bun", args: ["mcp", "assistant-telegram"] },
      onRequestShutdown: async () => {},
    });
    daemon.settingsStore.update({
      gateway: { baseUrl: mockGateway.baseUrl },
    });

    try {
      await daemon.start();

      expect(fs.existsSync(descriptorPath)).toBe(true);
      const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8")) as {
        pid: number;
        port: number;
        token: string;
      };
      expect(descriptor.pid).toBe(process.pid);
      expect(descriptor.port).toBeGreaterThan(0);
      expect(descriptor.token.length).toBeGreaterThan(20);

      const baseUrl = `http://127.0.0.1:${descriptor.port}`;

      // Thiếu Bearer token -> 401
      const unauthRes = await fetch(`${baseUrl}/control/status`);
      expect(unauthRes.status).toBe(401);

      // Sai Bearer token -> 401
      const badAuthRes = await fetch(`${baseUrl}/control/status`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(badAuthRes.status).toBe(401);

      const authHeaders = {
        Authorization: `Bearer ${descriptor.token}`,
        "Content-Type": "application/json",
      };

      const statusRes = await fetch(`${baseUrl}/control/status`, { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        ok: boolean;
        gateway: { online: boolean };
        models: Array<{ slug: string }>;
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.gateway.online).toBe(true);
      expect(statusJson.models.some((m) => m.slug === "gemini/auto")).toBe(true);

      const updateRes = await fetch(`${baseUrl}/control/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          gateway: { defaultModel: "gemini/auto", reasoningEffort: "high" },
        }),
      });
      expect(updateRes.status).toBe(200);

      const reloadRes = await fetch(`${baseUrl}/control/reload`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(reloadRes.status).toBe(200);

      const skillsRes = await fetch(`${baseUrl}/control/skills`, { headers: authHeaders });
      expect(skillsRes.status).toBe(200);

      const memoryRes = await fetch(`${baseUrl}/control/memory/notes`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ content: "# Notes\n- Test" }),
      });
      expect(memoryRes.status).toBe(200);

      const auditRes = await fetch(`${baseUrl}/control/audit?limit=10`, { headers: authHeaders });
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as { logs: Array<{ kind: string }> };
      expect(auditJson.logs.length).toBeGreaterThan(0);
    } finally {
      await daemon.stop();
      await mockGateway.close();
    }

    expect(fs.existsSync(descriptorPath)).toBe(false);
  });
});
