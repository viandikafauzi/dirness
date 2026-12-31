import type { ThinkingLevel } from "../types.ts";

export type ApprovalMode = "always" | "never";
export type SynchronousMode = "normal" | "full";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface AgentConfig {
  workspace: string;
  timezone: string;
  provider: string;
  model: string;
  /** Reasoning effort sent to the provider; "off" omits reasoning fields. */
  thinking: ThinkingLevel;
  max_tool_iterations: number;
}

export interface ProviderConfig {
  name: string;
  kind: string;
  base_url: string;
  /** Secret name. Empty string means the provider is called without a key. */
  api_key: string;
  /** Anthropic system-block cache breakpoint; false for other kinds. */
  prompt_cache: boolean;
  /** Extra keys from the provider table, handed to extension provider kinds. */
  options: Record<string, unknown>;
}

export interface ContextConfig {
  max_context_ratio: number;
  keep_recent_tokens: number;
  tool_result_inline_chars: number;
  summary_max_tokens: number;
}

export interface MemoryConfig {
  max_chars_memory: number;
  max_chars_user: number;
}

export interface BashToolConfig {
  approval: ApprovalMode;
  timeout_seconds: number;
  max_timeout_seconds: number;
  max_output_bytes: number;
}

export interface ToolsConfig {
  approval_timeout_seconds: number;
  bash: BashToolConfig;
}

export interface SkillsConfig {
  enabled: boolean;
  description_max_chars: number;
}

export interface ReviewConfig {
  enabled: boolean;
  after_tool_iterations: number;
  max_input_chars: number;
  provider: string;
  model: string;
  allow_patch_user_skills: boolean;
}

export interface DelegateConfig {
  max_concurrent: number;
  max_tool_iterations: number;
}

export interface CronConfig {
  shell_timeout_seconds: number;
  max_shell_timeout_seconds: number;
}

export interface ExtensionsConfig {
  enabled: boolean;
  /** Extension directory; empty means $DIRNESS_HOME/extensions. */
  dir: string;
  /** Per-extension options from `[extensions.<name>]` tables. */
  settings: Record<string, Record<string, unknown>>;
}

export interface StorageConfig {
  synchronous: SynchronousMode;
  wal_autocheckpoint_pages: number;
}

export interface TelegramConfig {
  enabled: boolean;
  /** Secret name. */
  token: string;
  allow_users: number[];
}

export interface WebConfig {
  enabled: boolean;
  bind: string;
  port: number;
  /** Secret name. */
  token: string;
}

export interface LogConfig {
  level: LogLevel;
}

export interface Config {
  agent: AgentConfig;
  providers: Record<string, ProviderConfig>;
  context: ContextConfig;
  memory: MemoryConfig;
  tools: ToolsConfig;
  skills: SkillsConfig;
  review: ReviewConfig;
  delegate: DelegateConfig;
  cron: CronConfig;
  extensions: ExtensionsConfig;
  storage: StorageConfig;
  telegram: TelegramConfig;
  web: WebConfig;
  log: LogConfig;
}

export function createDefaultConfig(): Config {
  return {
    agent: {
      workspace: "",
      timezone: "",
      provider: "openrouter",
      model: "your-provider/your-model",
      thinking: "off",
      max_tool_iterations: 50,
    },
    providers: {},
    context: {
      max_context_ratio: 0.8,
      keep_recent_tokens: 16000,
      tool_result_inline_chars: 20000,
      summary_max_tokens: 800,
    },
    memory: {
      max_chars_memory: 2200,
      max_chars_user: 1375,
    },
    tools: {
      approval_timeout_seconds: 300,
      bash: {
        approval: "always",
        timeout_seconds: 30,
        max_timeout_seconds: 300,
        max_output_bytes: 524288,
      },
    },
    skills: {
      enabled: true,
      description_max_chars: 60,
    },
    review: {
      enabled: true,
      after_tool_iterations: 10,
      max_input_chars: 60000,
      provider: "",
      model: "",
      allow_patch_user_skills: false,
    },
    delegate: {
      max_concurrent: 2,
      max_tool_iterations: 20,
    },
    cron: {
      shell_timeout_seconds: 60,
      max_shell_timeout_seconds: 300,
    },
    extensions: {
      enabled: true,
      dir: "",
      settings: {},
    },
    storage: {
      synchronous: "normal",
      wal_autocheckpoint_pages: 512,
    },
    telegram: {
      enabled: true,
      token: "telegram_bot",
      allow_users: [],
    },
    web: {
      enabled: true,
      bind: "127.0.0.1",
      port: 8787,
      token: "web",
    },
    log: {
      level: "info",
    },
  };
}
