import { describe, expect, test } from "bun:test";
import { scanStagedDiff } from "../src/secrets";

describe("scanStagedDiff", () => {
  test("flags a literal apiKey with the line number from a multi-hunk -U0 diff", () => {
    const diff = [
      "diff --git a/models.yml b/models.yml",
      "index 1111111..2222222 100644",
      "--- a/models.yml",
      "+++ b/models.yml",
      "@@ -1,2 +1,2 @@",
      "-apiKey: OLD_VALUE",
      "+apiKey: sk-ant-abcdefghijklmnopqrstuvwxyz",
      "@@ -10,0 +11,1 @@",
      "+extra: ghp_" + "A".repeat(36),
    ].join("\n");
    const findings = scanStagedDiff(diff);
    expect(findings).toEqual([
      { file: "models.yml", line: 1, rule: "sk-token" },
      { file: "models.yml", line: 11, rule: "github-token" },
    ]);
  });

  test("ignores env-var names and token-ish config keys", () => {
    const diff = [
      "+++ b/models.yml",
      "@@ -1 +1 @@",
      "+apiKey: HYDROGEN_API_KEY",
      "@@ -2 +2 @@",
      "+  maxTokens: 1000",
      "@@ -3 +3 @@",
      "+  tokenRate: 5",
      "@@ -4 +4 @@",
      "+  thresholdTokens: 2048",
      "@@ -5 +5 @@",
      "+apiKey: ${HYDROGEN_API_KEY}",
    ].join("\n");
    expect(scanStagedDiff(diff)).toEqual([]);
  });

  test("flags ghp_ in a .ts file", () => {
    const diff = [
      "+++ b/src/x.ts",
      "@@ -0,0 +1 @@",
      `+const t = "ghp_${"B".repeat(36)}";`,
    ].join("\n");
    expect(scanStagedDiff(diff)).toEqual([{ file: "src/x.ts", line: 1, rule: "github-token" }]);
  });

  test("skips lines containing config-sync:allow", () => {
    const diff = [
      "+++ b/models.yml",
      "@@ -1 +1 @@",
      "+apiKey: sk-ant-abcdefghijklmnopqrstuvwxyz # config-sync:allow",
    ].join("\n");
    expect(scanStagedDiff(diff)).toEqual([]);
  });

  test("findings never carry the secret value", () => {
    const secret = "sk-live-0123456789abcdefghijklmnop";
    const diff = ["+++ b/models.yml", "@@ -1 +1 @@", `+apiKey: ${secret}`].join("\n");
    const findings = scanStagedDiff(diff);
    expect(findings).toHaveLength(1);
    const json = JSON.stringify(findings);
    expect(json).not.toContain(secret);
    expect(json).not.toContain("0123456789");
  });
});