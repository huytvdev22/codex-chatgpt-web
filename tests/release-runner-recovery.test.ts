import { describe, expect, it } from "bun:test";
import {
  evaluateMacosFallback,
  evaluateWatchdogRerun,
  isRunnerAcquisitionFailure,
} from "../.github/scripts/release-runner-recovery.mjs";

function makeBuildJobs(primaryOverrides = {}, siblingConclusion = "success") {
  return [
    {
      name: "build (macos-26, codex-chatgpt-web-darwin-arm64.tar.gz)",
      status: "completed",
      conclusion: "cancelled",
      steps: [],
      ...primaryOverrides,
    },
    {
      name: "build (macos-15-intel, codex-chatgpt-web-darwin-amd64.tar.gz)",
      status: "completed",
      conclusion: siblingConclusion,
      steps: [{ name: "Set up job", status: "completed", conclusion: siblingConclusion }],
    },
    {
      name: "build (ubuntu-latest, codex-chatgpt-web-linux-amd64.tar.gz)",
      status: "completed",
      conclusion: siblingConclusion,
      steps: [{ name: "Set up job", status: "completed", conclusion: siblingConclusion }],
    },
    {
      name: "build (ubuntu-24.04-arm, codex-chatgpt-web-linux-arm64.tar.gz)",
      status: "completed",
      conclusion: siblingConclusion,
      steps: [{ name: "Set up job", status: "completed", conclusion: siblingConclusion }],
    },
    {
      name: "build (windows-latest, codex-chatgpt-web-windows-amd64.zip)",
      status: "completed",
      conclusion: siblingConclusion,
      steps: [{ name: "Set up job", status: "completed", conclusion: siblingConclusion }],
    },
  ];
}

describe("release-runner-recovery", () => {
  it("nhận diện đúng job lỗi cấp phát runner (0 step)", () => {
    expect(
      isRunnerAcquisitionFailure({
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      }),
    ).toBe(true);
    expect(
      isRunnerAcquisitionFailure({
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Run verify" }],
      }),
    ).toBe(false);
  });

  it("bật fallback sang macos-15 khi chỉ có macos-26 lỗi không có runner", () => {
    const result = evaluateMacosFallback(makeBuildJobs());
    expect(result.shouldFallback).toBe(true);
  });

  it("không fallback nếu macos-26 đã vào step chạy code rồi mới fail", () => {
    const result = evaluateMacosFallback(
      makeBuildJobs({
        conclusion: "failure",
        steps: [{ name: "Set up job" }, { name: "Run bun run verify" }],
      }),
    );
    expect(result.shouldFallback).toBe(false);
  });

  it("không fallback nếu có job nền tảng khác không thành công", () => {
    const result = evaluateMacosFallback(makeBuildJobs({}, "failure"));
    expect(result.shouldFallback).toBe(false);
  });

  it("watchdog tự động rerun khi cả macos-26 lẫn fallback đều nghẽn runner ở attempt < 4", () => {
    const jobs = [
      ...makeBuildJobs(),
      {
        name: "build_macos_fallback",
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      },
    ];
    const result = evaluateWatchdogRerun({
      conclusion: "failure",
      runAttempt: 1,
      maxAttempts: 4,
      jobs,
    });
    expect(result.shouldRetry).toBe(true);
  });

  it("watchdog không rerun khi user cancel cả workflow", () => {
    const result = evaluateWatchdogRerun({
      conclusion: "cancelled",
      runAttempt: 1,
      maxAttempts: 4,
      jobs: makeBuildJobs(),
    });
    expect(result.shouldRetry).toBe(false);
  });

  it("watchdog không rerun khi có job fail sau khi đã khởi chạy steps", () => {
    const result = evaluateWatchdogRerun({
      conclusion: "failure",
      runAttempt: 1,
      maxAttempts: 4,
      jobs: makeBuildJobs({
        conclusion: "failure",
        steps: [{ name: "Run bun run verify" }],
      }),
    });
    expect(result.shouldRetry).toBe(false);
  });

  it("watchdog dừng retry khi đã chạm ngưỡng maxAttempts", () => {
    const result = evaluateWatchdogRerun({
      conclusion: "failure",
      runAttempt: 4,
      maxAttempts: 4,
      jobs: makeBuildJobs(),
    });
    expect(result.shouldRetry).toBe(false);
  });
});
