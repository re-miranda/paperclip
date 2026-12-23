import type { AcpRuntimeStatus } from "acpx/runtime";

export interface GeminiSessionOption {
  key: string;
  value: string;
  /** A rejection of an optional option is logged, never fatal (effort). */
  optional?: boolean;
}

export interface GeminiSessionPlan {
  options: GeminiSessionOption[];
  warnings: string[];
}

/** One advertised ACP config option; `values` is null when it lists none. */
interface OfferedOption {
  id: string;
  values: string[] | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ACP selects list `{ value }` entries or groups of them (`{ options: [...] }`).
function collectValues(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    if (Array.isArray(entry.options)) return collectValues(entry.options);
    return typeof entry.value === "string" ? [entry.value] : [];
  });
}

/**
 * The config options the session advertised, or null when the runtime did not
 * report any (callers then keep their pre-existing behavior).
 */
function readOfferedOptions(status: AcpRuntimeStatus | null): OfferedOption[] | null {
  const raw = status?.details?.configOptions;
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((option): OfferedOption[] => {
    if (!isRecord(option) || typeof option.id !== "string") return [];
    const values = collectValues(option.options);
    return [{ id: option.id, values: values.length > 0 ? values : null }];
  });
}

function offeredIds(offered: OfferedOption[]): string {
  return offered.map((option) => option.id).join(", ") || "none";
}

function listedValue(values: string[] | null, effort: string): string | undefined {
  return values?.find((value) => value.toLowerCase() === effort.toLowerCase());
}

function planEffort(effort: string, offered: OfferedOption[] | null, plan: GeminiSessionPlan): void {
  // No report from the runtime: still try `effort`; a rejection is nonfatal.
  const direct = offered?.find((option) => option.id === "effort");
  const level = offered?.find((option) => option.id === "thought_level");
  const target = offered ? (direct ?? level) : { id: "effort", values: null };
  // An option that lists no values accepts the requested one as is.
  const value = target?.values ? listedValue(target.values, effort) : effort;
  if (target && value) {
    plan.options.push({ key: target.id, value, optional: true });
    return;
  }
  const detail = target
    ? `${target.id} offers: ${target.values?.join(", ")}`
    : `offered config options: ${offeredIds(offered ?? [])}`;
  plan.warnings.push(`Gemini ACP: thinking effort "${effort}" not applied; ${detail}.`);
}

function planModel(model: string, offered: OfferedOption[] | null, plan: GeminiSessionPlan): void {
  const option = offered?.find((candidate) => candidate.id === "model");
  // No `model` option (Gemini CLI): the GEMINI_MODEL startup variable carries it.
  if (!option) return;
  if (!option.values?.includes(model)) {
    throw new Error(
      `Gemini ACP session does not offer model "${model}"; offered model ids: ${option.values?.join(", ") ?? "none"}.`,
    );
  }
  plan.options.push({ key: "model", value: model });
}

/**
 * Choose the session config options to set from what the session advertised.
 * Throws when a requested model is not among the offered ids; a wrong effort
 * only adds a warning. Example: effort "medium" with offered `thought_level`
 * (low, medium, high) yields `[{ key: "thought_level", value: "medium" }]`.
 */
export function planGeminiSessionOptions(input: {
  requestedModel: string;
  requestedEffort: string;
  status: AcpRuntimeStatus | null;
}): GeminiSessionPlan {
  const plan: GeminiSessionPlan = { options: [], warnings: [] };
  const offered = readOfferedOptions(input.status);
  if (input.requestedModel) planModel(input.requestedModel, offered, plan);
  if (input.requestedEffort) planEffort(input.requestedEffort, offered, plan);
  return plan;
}
