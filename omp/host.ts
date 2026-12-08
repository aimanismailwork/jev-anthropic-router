/**
 * The part of OMP's extension API (`@oh-my-pi/pi-coding-agent`) that the extension uses. It is typed
 * structurally so this repo typechecks without installing OMP. Written against OMP 19.4.8.
 */

/** A model in OMP's registry. */
export interface OmpModel {
  provider: string;
  id: string;
  contextWindow?: number;
}

/** `ThinkingLevel` from `@oh-my-pi/pi-agent-core`. */
export type OmpThinkingLevel = "inherit" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** One entry of the session journal. `message` is set on `message` entries, `customType` and `data` on `custom` ones. */
export interface OmpSessionEntry {
  type: string;
  customType?: string;
  data?: unknown;
  message?: unknown;
}

export interface OmpContext {
  /** `sub` for task subagents, which run their own copy of each extension. */
  agent: { kind: "main" | "sub" };
  models: {
    /** Models with credentials in this session. */
    list(): OmpModel[];
    current(): OmpModel | undefined;
  };
  modelRegistry: { getApiKeyForProvider(provider: string): Promise<string | undefined> };
  sessionManager: { getSessionId(): string; getBranch(): OmpSessionEntry[] };
  /** Estimated tokens in the session's context. */
  getContextUsage(): { tokens: number } | undefined;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
}

export interface OmpBeforeAgentStartEvent {
  /** `revive` restarts the agent without a new user prompt. */
  reason: "prompt" | "revive";
  prompt: string;
  images?: readonly unknown[];
}

export interface OmpEvents {
  /** Runs after the prompt is accepted and before the first model request of the turn. */
  before_agent_start: (event: OmpBeforeAgentStartEvent, ctx: OmpContext) => Promise<void>;
  session_start: (event: unknown, ctx: OmpContext) => void;
}

export interface OmpExtensionApi {
  on<K extends keyof OmpEvents>(event: K, handler: OmpEvents[K]): void;
  registerCommand(
    name: string,
    command: { description: string; handler: (args: string, ctx: OmpContext) => Promise<void> },
  ): void;
  /** Resolves false when OMP holds no credential for the model. */
  setModel(model: OmpModel): Promise<boolean>;
  getThinkingLevel(): OmpThinkingLevel | undefined;
  /** Turns off OMP's automatic thinking level for the session. */
  setThinkingLevel(level: OmpThinkingLevel): void;
  /** Saves data in the session journal. OMP does not send it to the model. */
  appendEntry(customType: string, data: unknown): void;
  getActiveTools(): string[];
}
