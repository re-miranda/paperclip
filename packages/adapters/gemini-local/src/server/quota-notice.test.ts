import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { describe, expect, it } from "vitest";
import { readGeminiQuotaNotice, withGeminiQuotaClassification } from "./quota-notice.js";

const now = new Date("2026-12-20T20:20:19.000Z");
const INDIVIDUAL = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 21h3m57s.";
const completed = (summary: string, extra: Partial<AdapterExecutionResult> = {}): AdapterExecutionResult => ({
  exitCode: 0, signal: null, timedOut: false, summary, sessionId: "s1",
  resultJson: { status: "completed", stopReason: "completed", mode: "persistent" }, ...extra,
});

describe("Gemini limit notices", () => {
  it.each([
    [INDIVIDUAL, "2026-12-21T17:24:16.000Z"],
    ["⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 47m9s.", "2026-12-20T21:07:28.000Z"],
    ["⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h.", "2026-12-20T22:20:19.000Z"],
    ["⚠ Individual quota reached. Resets in 6d1h0m0s.", "2026-12-26T21:20:19.000Z"],
    ["⚠ Individual quota reached. Please upgrade your subscription.", null],
  ])("reads the reset time from %s", (message, retryNotBefore) => {
    expect(readGeminiQuotaNotice(message, now)).toEqual({ message, retryNotBefore });
  });

  it("reads a notice that ends a longer answer", () => {
    expect(readGeminiQuotaNotice(`I read the task.\n\n${INDIVIDUAL}`, now)?.message).toBe(INDIVIDUAL);
  });

  it.each([
    "", null, undefined,
    "The upload fails once the storage quota reached. zero bytes are left.",
    `The log says: ${INDIVIDUAL}`,
    `${INDIVIDUAL}\nI switched models and finished the work.`,
    `⚠ Individual quota reached. ${"x".repeat(500)}`,
  ])("does not treat %j as a limit", (summary) => {
    expect(readGeminiQuotaNotice(summary, now)).toBeNull();
  });

  it("reports the run as a provider limit with its reset time", () => {
    expect(withGeminiQuotaClassification(completed(INDIVIDUAL), now)).toMatchObject({
      exitCode: 1, errorCode: "provider_quota", errorFamily: "provider_quota", errorMessage: INDIVIDUAL,
      retryNotBefore: "2026-12-21T17:24:16.000Z", sessionId: "s1",
      resultJson: { status: "failed", mode: "persistent", errorFamily: "provider_quota", providerQuotaRetryNotBefore: "2026-12-21T17:24:16.000Z" },
    });
  });

  it("leaves finished, failed and timed-out runs alone", () => {
    for (const result of [completed("Done."), completed(INDIVIDUAL, { exitCode: 1 }), completed(INDIVIDUAL, { timedOut: true })]) {
      expect(withGeminiQuotaClassification(result, now)).toBe(result);
    }
  });
});
