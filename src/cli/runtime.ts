import type { Config } from "../config/types.ts";
import type { SecretStore } from "../config/secrets.ts";
import type { Logger } from "../platform/log.ts";
import { createProviderForProfile } from "../providers/registry.ts";
import type { Provider } from "../providers/types.ts";

/** Resolved secret values (>= 8 chars) for the skill/memory secret-value refusal. */
export function secretValuesFor(config: Config, secrets: SecretStore): string[] {
  const names = new Set<string>();
  for (const provider of Object.values(config.providers)) {
    if (provider.api_key !== "") names.add(provider.api_key);
  }
  if (config.telegram.token !== "") names.add(config.telegram.token);
  if (config.web.token !== "") names.add(config.web.token);
  return secrets.valuesForScan([...names]);
}

/** Provider for the combined review: review.provider when set, else the agent's. */
export function reviewProviderFor(
  config: Config,
  secrets: SecretStore,
  agentProvider: Provider,
  logger: Logger,
): Provider {
  const name = config.review.provider.trim();
  if (name === "" || name === config.agent.provider) return agentProvider;
  try {
    return createProviderForProfile(config, secrets, name);
  } catch (error) {
    logger.warn("review_provider_fallback", {
      provider: name,
      error: error instanceof Error ? error.message : String(error),
    });
    return agentProvider;
  }
}
