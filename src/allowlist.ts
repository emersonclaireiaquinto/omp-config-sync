export const ALLOWLIST: readonly string[] = [
  "config.yml",
  "config.yaml",
  "models.yml",
  "models.yaml",
  "provider-icons/",
  "AGENTS.md",
  "SYSTEM.md",
  "SYSTEM_TEMPLATE.md",
  "APPEND_SYSTEM.md",
  "RULES.md",
  "PERSONALITY.md",
  "TITLE_SYSTEM.md",
  "WATCHDOG.yml",
  "WATCHDOG.yaml",
  "WATCHDOG.md",
  "keybindings.yml",
  "keybindings.yaml",
  "keybindings.json",
  "lsp.json",
  ".lsp.json",
  "lsp.yaml",
  ".lsp.yaml",
  "lsp.yml",
  ".lsp.yml",
  "extensions/",
  "skills/",
  "commands/",
  "agents/",
  "rules/",
  "prompts/",
  "instructions/",
  "hooks/",
  "tools/",
  "themes/",
  "synced-plugins.json",
];

export const SENSITIVE_MODE_FILES = ["config.yml", "config.yaml", "models.yml", "models.yaml"];

export function excludeFileContent(): string {
  const lines: string[] = [
    "# Managed by omp-config-sync; rewritten on every sync.",
    "/*",
    ...ALLOWLIST.map(entry => `!/${entry}`),
    "node_modules/",
    ".DS_Store",
  ];
  return lines.join("\n") + "\n";
}