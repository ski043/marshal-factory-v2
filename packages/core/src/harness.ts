export const HARNESS_IDS = ["claude", "codex", "cursor", "grok"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export type ConnectionMethod = "api_key" | "subscription";

export const PROVIDER_IDS = ["codex", "cursor", "grok"] as const satisfies readonly HarnessId[];
export type ProviderId = (typeof PROVIDER_IDS)[number];

export type HarnessSpec = {
  id: HarnessId;
  label: string;
  methods: readonly ConnectionMethod[];
  models: readonly { id: string; label: string }[];
  egress: Record<ConnectionMethod | "proxy", readonly string[]>;
  loginEgress: readonly string[];
};

const model = (id: string, label: string) => ({ id, label });

export const HARNESSES: Record<HarnessId, HarnessSpec> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    methods: [],
    models: [model("claude-fable-5-2", "Fable 5.2"), model("claude-opus-5-5", "Opus 5.5"), model("claude-sonnet-5-5", "Sonnet 5.5"), model("claude-haiku-5-5", "Haiku 5.5")],
    egress: { proxy: [], api_key: [], subscription: [] },
    loginEgress: [],
  },
  codex: {
    id: "codex",
    label: "Codex",
    methods: ["api_key", "subscription"],
    models: [
      model("gpt-6.2-sol", "GPT-6.2 Sol"),
      model("gpt-6.2-astra", "GPT-6.2 Astra"),
      model("gpt-6.1-terra", "GPT-6.1 Terra"),
      model("gpt-6.1-sol", "GPT-6.1 Sol"),
      model("gpt-6-astra", "GPT-6 Astra"),
      model("gpt-6-sol", "GPT-6 Sol"),
      model("gpt-6-luna", "GPT-6 Luna"),
      model("gpt-5.6-sol", "GPT-5.6 Sol"),
      model("gpt-5.6-terra", "GPT-5.6 Terra"),
      model("gpt-5.6-luna", "GPT-5.6 Luna"),
      model("gpt-5.5", "GPT-5.5"),
    ],
    egress: { proxy: [], api_key: ["api.openai.com", "chatgpt.com"], subscription: ["chatgpt.com", "auth.openai.com"] },
    loginEgress: ["auth.openai.com"],
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    methods: ["api_key", "subscription"],
    models: [],
    egress: { proxy: [], api_key: ["api2.cursor.sh"], subscription: ["api2.cursor.sh"] },
    loginEgress: ["api2.cursor.sh"],
  },
  grok: {
    id: "grok",
    label: "Grok Build",
    methods: ["api_key", "subscription"],
    models: [model("grok-4.6", "Grok 4.6"), model("grok-4.5", "Grok 4.5")],
    egress: { proxy: [], api_key: ["api.x.ai"], subscription: ["cli-chat-proxy.grok.com", "auth.x.ai"] },
    loginEgress: ["auth.x.ai"],
  },
};

export const isProviderId = (value: unknown): value is ProviderId => PROVIDER_IDS.some((id) => id === value);

export interface JobHarness {
  harness: HarnessId;
  model: string | null;
}

export const DEFAULT_JOB_HARNESS: JobHarness = { harness: "claude", model: null };

/** The first layer that names a harness wins, and its model travels with it. Layers run most specific first: a label, the repo, then the workspace. */
export const chooseHarness = (layers: readonly (JobHarness | null)[]): JobHarness => layers.find((layer) => layer !== null) ?? DEFAULT_JOB_HARNESS;

export const offersModel = (harness: HarnessId, model: string | null) => model === null || HARNESSES[harness].models.some((m) => m.id === model);

export const harnessLabel = (harness: string): string => HARNESSES[harness as HarnessId]?.label ?? harness;

export const modelLabel = (model: string): string => Object.values(HARNESSES).flatMap((h) => h.models).find((m) => m.id === model)?.label ?? model;

export const harnessLine = ({ harness, model }: JobHarness): string => {
  const spec = HARNESSES[harness];
  return `${spec.label} · ${model === null ? "Default" : (spec.models.find((m) => m.id === model)?.label ?? model)}`;
};

export const API_KEY_LIMITS = { min: 8, max: 512 } as const;

export type ApiKeyCheck = { kind: "ok"; key: string } | { kind: "refused"; reason: string };

const KEY_PREFIX: Record<ProviderId, string | null> = { codex: "sk-", cursor: null, grok: "xai-" };

export function checkApiKey(provider: ProviderId, raw: string): ApiKeyCheck {
  const key = raw.trim();
  if (key.length === 0) return { kind: "refused", reason: "Paste a key first." };
  if (/\s/.test(key)) return { kind: "refused", reason: "A key has no spaces or line breaks." };
  if (key.length < API_KEY_LIMITS.min) return { kind: "refused", reason: `A key is at least ${API_KEY_LIMITS.min} characters.` };
  if (key.length > API_KEY_LIMITS.max) return { kind: "refused", reason: `A key is at most ${API_KEY_LIMITS.max} characters.` };
  const prefix = KEY_PREFIX[provider];
  if (prefix && !key.startsWith(prefix)) return { kind: "refused", reason: `A ${HARNESSES[provider].label} key starts with ${prefix}` };
  return { kind: "ok", key };
}

export const apiKeyHint = (key: string): string => `key ending ${key.slice(-4)}`;
