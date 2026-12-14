import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  MANAGED_SCHEDULE_MCP_END,
  MANAGED_SCHEDULE_MCP_START,
  installCodexScheduleMcp,
  restoreCodexScheduleMcp,
} from "../src/codex-schedule-mcp";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

async function runScheduleRpc(requests: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, "mcp", "schedule"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const payload = `${requests.map(req => JSON.stringify(req)).join("\n")}\n`;
  proc.stdin.write(payload);
  proc.stdin.end();

  const stdoutText = await new Response(proc.stdout).text();
  await proc.exited;

  return stdoutText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe("codex_schedule MCP config management", () => {
  test("installs managed block and restores exact original text with installed metadata", () => {
    const original = 'model = "gpt-5.4"\n\n[features]\ngoals = true\n';
    const { text, installed } = installCodexScheduleMcp(original, {
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });

    expect(installed).toBeDefined();
    expect(installed?.serverName).toBe("codex_schedule");
    expect(installed?.command).toBe("/usr/local/bin/bun");
    expect(installed?.args).toEqual(["/app/cli.js", "mcp", "schedule"]);
    expect(text).toContain(MANAGED_SCHEDULE_MCP_START);
    expect(text).toContain("[mcp_servers.codex_schedule]");
    expect(text).toContain("tool_timeout_sec = 3660");
    expect(text).toContain(MANAGED_SCHEDULE_MCP_END);

    const restored = restoreCodexScheduleMcp(text, installed);
    expect(restored).toBe(original);
  });

  test("installCodexScheduleMcp is idempotent when managed marker or table already exists", () => {
    const original = 'model = "gpt-5.4"\n';
    const first = installCodexScheduleMcp(original, {
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });
    const second = installCodexScheduleMcp(first.text, {
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });

    expect(second.text).toBe(first.text);
    expect(second.installed).toBeUndefined();

    const manual = 'model = "gpt-5.4"\n\n[mcp_servers.codex_schedule]\ncommand = "custom"\n';
    const skipped = installCodexScheduleMcp(manual, {
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });
    expect(skipped.text).toBe(manual);
    expect(skipped.installed).toBeUndefined();
  });

  test("restoreCodexScheduleMcp removes managed marker block even when installed metadata is undefined", () => {
    const original = 'model = "gpt-5.4"\n\n[features]\ngoals = true\n';
    const { text } = installCodexScheduleMcp(original, {
      runtimeCommand: ["/usr/local/bin/bun", "/app/cli.js"],
    });

    const restored = restoreCodexScheduleMcp(text, undefined);
    expect(restored).toBe(original);
  });

  test("preserves CRLF line endings when installing and restoring without metadata", () => {
    const original = 'model = "gpt-5.4"\r\n\r\n[features]\r\ngoals = true\r\n';
    const { text } = installCodexScheduleMcp(original, {
      runtimeCommand: ["C:\\bun.exe", "C:\\app\\cli.js"],
    });
    expect(text).toContain("\r\n[mcp_servers.codex_schedule]\r\n");
    expect(restoreCodexScheduleMcp(text, undefined)).toBe(original);
  });
});

describe("codex_schedule MCP stdio server", () => {
  test("handles initialize, tools/list, invalid delay_seconds, and unknown tool", async () => {
    const responses = await runScheduleRpc([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "schedule", arguments: { delay_seconds: 0 } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "unknown_tool", arguments: {} },
      },
    ]);

    expect(responses).toHaveLength(4);

    const initResult = responses[0]?.result as Record<string, unknown>;
    expect((initResult.serverInfo as Record<string, unknown>).name).toBe("codex-schedule");

    const tools = (responses[1]?.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("schedule");

    const invalidCall = responses[2]?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(invalidCall.isError).toBe(true);
    expect(invalidCall.content[0]?.text).toContain("between 1 and 3600");

    const unknownCall = responses[3]?.error as { code: number; message: string };
    expect(unknownCall.code).toBe(-32602);
  });

  test("waits asynchronously and returns elapsed payload for valid delay_seconds", async () => {
    const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, "mcp", "schedule"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const req = {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "schedule", arguments: { delay_seconds: 1, reason: "check build" } },
    };
    proc.stdin.write(`${JSON.stringify(req)}\n`);

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let response: Record<string, unknown> | undefined;

    while (!response) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex >= 0) {
        response = JSON.parse(buffer.slice(0, newlineIndex)) as Record<string, unknown>;
      }
    }

    proc.stdin.end();
    reader.releaseLock();
    await proc.exited;

    expect(response?.id).toBe(10);
    const content = (response?.result as { content: Array<{ text: string }> }).content;
    const payload = JSON.parse(content[0]!.text) as Record<string, unknown>;
    expect(payload.status).toBe("elapsed");
    expect(payload.waited_seconds).toBe(1);
    expect(payload.reason).toBe("check build");
    expect(typeof payload.started_at).toBe("string");
    expect(typeof payload.woke_at).toBe("string");
  });
});
