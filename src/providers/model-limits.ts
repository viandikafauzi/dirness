import type { ProviderModelList } from "./network.ts";

/**
 * Capabilities reported by the provider's model listing. These are model
 * facts, not configuration: dirness reads them from GET <base>/models.
 */
export interface ModelLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

export class ModelLimitsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelLimitsError";
  }
}

export type ModelLimitsLookup =
  | { ok: true; limits: ModelLimits }
  | { ok: false; error: string };

/**
 * Pick the limits for `model` out of an already-fetched provider listing.
 * Throws when the listing failed, the model is absent, or the provider did not
 * report both numbers.
 */
export function resolveListedModelLimits(
  providerName: string,
  model: string,
  list: ProviderModelList,
): ModelLimits {
  if (!list.ok) {
    throw new ModelLimitsError(
      `could not load model limits for ${providerName}/${model}: ${list.error ?? "model listing failed"}`,
    );
  }
  const limits = list.limits?.[model];
  if (limits !== undefined) return limits;
  if (!list.models.includes(model)) {
    throw new ModelLimitsError(`model "${model}" is not listed by provider "${providerName}"`);
  }
  throw new ModelLimitsError(
    `provider "${providerName}" did not report a context window and output limit for model "${model}"`,
  );
}

/** Fetch the provider's models and resolve `model`; never throws. */
export async function lookupModelLimits(
  providerName: string,
  model: string,
  listModels: () => Promise<ProviderModelList>,
): Promise<ModelLimitsLookup> {
  try {
    const list = await listModels();
    return { ok: true, limits: resolveListedModelLimits(providerName, model, list) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
