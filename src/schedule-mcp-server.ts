import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { VERSION } from "./version";

const MIN_DELAY_SECONDS = 1;
const MAX_DELAY_SECONDS = 3600;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeRpcMessage(payload: Record<string, unknown>): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function runScheduleMcpServer(): Promise<void> {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const cleanupTimers = () => {
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
  };

  const handleRequest = (req: JsonRpcRequest): void => {
    const { id, method, params } = req;

    if (method === "initialize") {
      if (id !== undefined) {
        writeRpcMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "codex-schedule", version: VERSION },
          },
        });
      }
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "ping") {
      if (id !== undefined) writeRpcMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      if (id !== undefined) {
        writeRpcMessage({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              {
                name: "schedule",
                description:
                  "Wait asynchronously for delay_seconds (1-3600s) before waking up the next turn to check background task progress. Prefer this over shell sleep.",
                inputSchema: {
                  type: "object",
                  properties: {
                    delay_seconds: {
                      type: "number",
                      description: "Seconds to wait before waking up (1 to 3600).",
                    },
                    reason: {
                      type: "string",
                      description: "Short note describing what will be checked when the timer fires.",
                    },
                  },
                  required: ["delay_seconds"],
                  additionalProperties: false,
                },
              },
            ],
          },
        });
      }
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      if (toolName !== "schedule") {
        if (id !== undefined) {
          writeRpcMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          });
        }
        return;
      }

      const args = (params?.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      const rawDelay = Number(args.delay_seconds);
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";

      if (!Number.isFinite(rawDelay) || rawDelay < MIN_DELAY_SECONDS || rawDelay > MAX_DELAY_SECONDS) {
        if (id !== undefined) {
          writeRpcMessage({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `delay_seconds must be a number between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}.`,
                },
              ],
            },
          });
        }
        return;
      }

      const delayMs = Math.round(rawDelay * 1000);
      const startedAt = new Date().toISOString();
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        if (id !== undefined) {
          writeRpcMessage({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "elapsed",
                    waited_seconds: rawDelay,
                    started_at: startedAt,
                    woke_at: new Date().toISOString(),
                    ...(reason ? { reason } : {}),
                  }),
                },
              ],
            },
          });
        }
      }, delayMs);
      activeTimers.add(timer);
      return;
    }

    if (id !== undefined) {
      writeRpcMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method ?? "unknown"}` },
      });
    }
  };

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      handleRequest(JSON.parse(trimmed) as JsonRpcRequest);
    } catch {
      // Ignore malformed JSON-RPC lines
    }
  });

  await new Promise<void>((resolve) => {
    rl.once("close", () => {
      cleanupTimers();
      resolve();
    });
    stdin.once("error", () => {
      cleanupTimers();
      resolve();
    });
  });
}
