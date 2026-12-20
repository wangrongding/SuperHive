/** Only the local owner may change the credentials used to launch a CLI. */
export const modelProtocols = {
  agy: "OpenAI Chat Completions",
  dsh: "OpenAI Chat Completions",
  opencode: "OpenAI Chat Completions",
  copilot: "OpenAI Chat Completions",
  codex: "OpenAI Responses",
  claude: "Anthropic Messages",
  gemini: "Gemini",
} as const;
export type ModelSourceTool = keyof typeof modelProtocols;
export function supportsModelSource(tool: string): tool is ModelSourceTool {
  return Object.hasOwn(modelProtocols, tool);
}
export type ModelProfile = {
  id: string;
  name: string;
  url: string;
  models: string[];
  hasKey: boolean;
  responses: boolean;
  context: number;
  output: number;
};
export type ModelSource = { revision: string; enabled: boolean; items: ModelProfile[] };
export type ModelSourceEdit = { revision: string } & (
  | { action: "disable" | "enable" }
  | { action: "remove"; id: string }
  | ({ action: "save" | "probe"; key: string; noKey: boolean } & Omit<ModelProfile, "hasKey">)
);
export type ModelProbe = { available: string[]; status: number; reachable: boolean };
