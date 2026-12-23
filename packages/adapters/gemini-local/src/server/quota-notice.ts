import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";

const MAX_NOTICE_CHARS = 400;
const LIMIT_REACHED_RE = /^⚠\s*.*\b(?:quota|usage limit) reached\./iu;
const RESETS_IN_RE = /\bResets in (?=\d)(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i;

/**
 * Reads the limit notice `agy acp` sends as an ordinary answer.
 *
 * Only the last line counts, and only when it starts with the CLI's warning
 * sign, so an answer that merely discusses quotas is not a limit.
 *
 * @example
 * readGeminiQuotaNotice("⚠ Individual quota reached. Resets in 1h0m0s.", now)
 * // { message: "⚠ Individual quota reached. …", retryNotBefore: "…one hour later…" }
 */
export function readGeminiQuotaNotice(
  summary: string | null | undefined,
  now: Date,
): { message: string; retryNotBefore: string | null } | null {
  const message = (summary ?? "").trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  if (message.length > MAX_NOTICE_CHARS || !LIMIT_REACHED_RE.test(message)) return null;
  const reset = RESETS_IN_RE.exec(message);
  if (!reset) return { message, retryNotBefore: null };
  const [days, hours, minutes, seconds] = reset.slice(1).map((part) => Number(part ?? 0));
  const waitMs = (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000;
  return { message, retryNotBefore: new Date(now.getTime() + waitMs).toISOString() };
}

/**
 * Turns a run that "completed" with a limit notice into a provider-limit failure.
 *
 * Without this the run counts as a success on an unfinished task, so Paperclip
 * wakes the agent again within seconds until the limit resets. On 20 and 21
 * December 2026 that made 1,048 empty runs (MIR-3586).
 *
 * @example
 * const result = withGeminiQuotaClassification(await execute(ctx), new Date());
 */
export function withGeminiQuotaClassification(
  result: AdapterExecutionResult,
  now: Date,
): AdapterExecutionResult {
  if ((result.exitCode ?? 0) !== 0 || result.timedOut) return result;
  const notice = readGeminiQuotaNotice(result.summary, now);
  if (!notice) return result;
  const { message, retryNotBefore } = notice;
  return {
    ...result,
    exitCode: 1,
    errorMessage: message,
    errorCode: "provider_quota",
    errorFamily: "provider_quota",
    ...(retryNotBefore ? { retryNotBefore } : {}),
    resultJson: {
      ...(result.resultJson ?? {}),
      status: "failed",
      stopReason: message,
      errorFamily: "provider_quota",
      ...(retryNotBefore ? { retryNotBefore, providerQuotaRetryNotBefore: retryNotBefore } : {}),
    },
  };
}
