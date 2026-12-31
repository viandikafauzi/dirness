import type { Config } from "../config/types.ts";
import type { SecretStore } from "../config/secrets.ts";
import type { Provider } from "./types.ts";

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Resolve the agent's configured provider profile into a Provider.
 * Phase 1 has no wire adapters yet; phase 2 replaces this stub.
 */
export function createProviderForAgent(_config: Config, _secrets: SecretStore): Provider {
  throw new ProviderError("provider adapters are not built yet (phase 2)");
}
