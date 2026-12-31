import type { Config, ProviderConfig } from "../config/types.ts";
import type { SecretStore } from "../config/secrets.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAIProvider } from "./openai.ts";
import { withRetry, type RetryPolicyOptions } from "./retry.ts";
import type { Provider } from "./types.ts";

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

export type ProviderKindFactory = (profile: ProviderConfig, apiKey: string) => Provider;

const providerKinds = new Map<string, ProviderKindFactory>();

providerKinds.set("openai", (profile, apiKey) =>
  createOpenAIProvider({ name: profile.name, baseUrl: profile.base_url, apiKey }),
);
providerKinds.set("anthropic", (profile, apiKey) =>
  createAnthropicProvider({
    name: profile.name,
    baseUrl: profile.base_url,
    apiKey,
    promptCache: profile.prompt_cache,
  }),
);

/** Extensions register more provider kinds at boot (phase 8). */
export function registerProviderKind(kind: string, factory: ProviderKindFactory): void {
  providerKinds.set(kind, factory);
}

export interface ProviderFactoryOptions {
  retry?: RetryPolicyOptions;
}

/** Resolve a named provider profile into a retrying Provider. */
export function createProviderForProfile(
  config: Config,
  secrets: SecretStore,
  profileName: string,
  options: ProviderFactoryOptions = {},
): Provider {
  const profile = config.providers[profileName];
  if (profile === undefined) {
    throw new ProviderError(
      `provider profile "${profileName}" is not configured (add [providers.${profileName}] to config.toml)`,
    );
  }
  const factory = providerKinds.get(profile.kind);
  if (factory === undefined) {
    throw new ProviderError(`provider "${profileName}" uses unknown kind "${profile.kind}"`);
  }
  let apiKey = "";
  if (profile.api_key !== "") {
    const value = secrets.get(profile.api_key);
    if (value === undefined || value === "") {
      throw new ProviderError(`missing secret "${profile.api_key}" for provider "${profileName}"`);
    }
    apiKey = value;
  }
  return withRetry(factory(profile, apiKey), options.retry);
}

/** Resolve the agent's provider profile into a retrying Provider. */
export function createProviderForAgent(
  config: Config,
  secrets: SecretStore,
  options: ProviderFactoryOptions = {},
): Provider {
  return createProviderForProfile(config, secrets, config.agent.provider, options);
}
