#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PRIMARY_MACOS_ARM64_RUNNER = "macos-26";
export const MACOS_ARM64_RUNTIME_ASSET = "codex-chatgpt-web-darwin-arm64.tar.gz";
export const DEFAULT_MAX_WATCHDOG_ATTEMPTS = 4;

/**
 * Checks whether a completed job failed before executing any step (runner queue/provisioning failure).
 */
export function isRunnerAcquisitionFailure(job) {
  return (
    job?.status === "completed" &&
    job?.conclusion !== "success" &&
    Array.isArray(job?.steps) &&
    job.steps.length === 0
  );
}

/**
 * Determines whether the macOS arm64 fallback job should run within the current Release workflow run.
 */
export function evaluateMacosFallback(
  jobs,
  primaryRunner = PRIMARY_MACOS_ARM64_RUNNER,
  runtimeAsset = MACOS_ARM64_RUNTIME_ASSET,
) {
  const buildJobs = (jobs ?? []).filter((job) => typeof job?.name === "string" && job.name.startsWith("build ("));
  const primaryJobName = `build (${primaryRunner}, ${runtimeAsset})`;
  const primaryJob = buildJobs.find((job) => job.name === primaryJobName);

  if (!primaryJob) {
    return {
      shouldFallback: false,
      reason: `Primary job '${primaryJobName}' was not found in this attempt.`,
    };
  }

  if (!isRunnerAcquisitionFailure(primaryJob)) {
    return {
      shouldFallback: false,
      reason:
        `Primary job '${primaryJobName}' ended with conclusion='${primaryJob.conclusion}' ` +
        `and steps=${primaryJob.steps?.length ?? 0}; fallback only handles runner-acquisition failures.`,
    };
  }

  const otherJobs = buildJobs.filter((job) => job.name !== primaryJobName);
  if (otherJobs.length < 4) {
    return {
      shouldFallback: false,
      reason: `Expected at least 4 sibling build jobs, found ${otherJobs.length}.`,
    };
  }

  const failedSiblings = otherJobs.filter(
    (job) => job.status !== "completed" || job.conclusion !== "success",
  );
  if (failedSiblings.length > 0) {
    const names = failedSiblings.map((job) => `${job.name} (${job.conclusion ?? job.status})`).join(", ");
    return {
      shouldFallback: false,
      reason: `Sibling build jobs did not all succeed: ${names}.`,
    };
  }

  return {
    shouldFallback: true,
    reason: `All ${otherJobs.length} sibling build jobs succeeded and '${primaryJobName}' failed to acquire a runner.`,
  };
}

/**
 * Determines whether the watchdog should rerun failed jobs of a Release workflow run.
 */
export function evaluateWatchdogRerun({
  conclusion,
  runAttempt,
  maxAttempts = DEFAULT_MAX_WATCHDOG_ATTEMPTS,
  jobs,
}) {
  if (conclusion !== "failure") {
    return {
      shouldRetry: false,
      reason: `Workflow run conclusion is '${conclusion}' (only 'failure' is auto-retried).`,
    };
  }

  const attempt = Number(runAttempt);
  if (!Number.isFinite(attempt) || attempt < 1) {
    return {
      shouldRetry: false,
      reason: `Invalid run attempt '${runAttempt}'.`,
    };
  }

  if (attempt >= maxAttempts) {
    return {
      shouldRetry: false,
      reason: `Run attempt ${attempt} reached max auto-retry limit (${maxAttempts}).`,
    };
  }

  const relevantJobs = (jobs ?? []).filter(
    (job) => typeof job?.name === "string" && (job.name.startsWith("build (") || job.name === "build_macos_fallback"),
  );

  const realBuildFailures = relevantJobs.filter(
    (job) => job.conclusion === "failure" && Array.isArray(job.steps) && job.steps.length > 0,
  );
  if (realBuildFailures.length > 0) {
    const names = realBuildFailures.map((job) => job.name).join(", ");
    return {
      shouldRetry: false,
      reason: `Detected build failure(s) after runner startup (${names}); skipping auto-retry.`,
    };
  }

  const runnerFailures = relevantJobs.filter(isRunnerAcquisitionFailure);
  if (runnerFailures.length === 0) {
    return {
      shouldRetry: false,
      reason: "No runner-acquisition failure (0-step failed/cancelled build job) detected.",
    };
  }

  const names = runnerFailures.map((job) => `${job.name} [${job.conclusion}]`).join(", ");
  return {
    shouldRetry: true,
    reason: `Attempt ${attempt}/${maxAttempts} failed only on runner acquisition: ${names}.`,
  };
}

async function fetchAttemptJobs({ apiUrl, repository, runId, runAttempt, token }) {
  const url = `${apiUrl}/repos/${repository}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "codex-chatgpt-web-release-recovery",
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub API GET ${url} failed (${response.status}): ${body}`);
  }
  const payload = await response.json();
  return Array.isArray(payload.jobs) ? payload.jobs : [];
}

async function triggerRerunFailedJobs({ apiUrl, repository, runId, token }) {
  const url = `${apiUrl}/repos/${repository}/actions/runs/${runId}/rerun-failed-jobs`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "codex-chatgpt-web-release-recovery",
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub API POST ${url} failed (${response.status}): ${body}`);
  }
}

function writeOutput(key, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  appendFileSync(outputPath, `${key}=${value}\n`, "utf8");
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const mode = process.argv[2];
  const apiUrl = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const repository = requireEnv("GITHUB_REPOSITORY");
  const token = requireEnv("GITHUB_TOKEN");

  if (mode === "check-fallback") {
    const runId = requireEnv("TARGET_RUN_ID");
    const runAttempt = requireEnv("TARGET_RUN_ATTEMPT");
    const jobs = await fetchAttemptJobs({ apiUrl, repository, runId, runAttempt, token });
    const decision = evaluateMacosFallback(jobs);
    console.log(`[check-fallback] should_fallback=${decision.shouldFallback} — ${decision.reason}`);
    writeOutput("should_fallback", String(decision.shouldFallback));
    return;
  }

  if (mode === "watchdog-retry") {
    const runId = requireEnv("TARGET_RUN_ID");
    const runAttempt = Number(requireEnv("TARGET_RUN_ATTEMPT"));
    const conclusion = requireEnv("TARGET_RUN_CONCLUSION");
    const maxAttempts = Number(process.env.MAX_WATCHDOG_ATTEMPTS || DEFAULT_MAX_WATCHDOG_ATTEMPTS);
    const delaySeconds = Number(process.env.RETRY_DELAY_SECONDS || 30);

    const jobs = await fetchAttemptJobs({ apiUrl, repository, runId, runAttempt, token });
    const decision = evaluateWatchdogRerun({ conclusion, runAttempt, maxAttempts, jobs });
    console.log(`[watchdog] should_retry=${decision.shouldRetry} — ${decision.reason}`);
    writeOutput("retried", String(decision.shouldRetry));

    if (!decision.shouldRetry) return;

    if (delaySeconds > 0) {
      console.log(`[watchdog] Waiting ${delaySeconds}s before requesting rerun-failed-jobs...`);
      await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
    }
    await triggerRerunFailedJobs({ apiUrl, repository, runId, token });
    console.log(`[watchdog] Triggered rerun-failed-jobs for run ${runId} (attempt ${runAttempt}).`);
    return;
  }

  throw new Error(`Unsupported command '${mode}'. Expected 'check-fallback' or 'watchdog-retry'.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
