export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
}

const PATTERN_RULES: { rule: string; re: RegExp }[] = [
  { rule: "sk-token", re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/ },
  { rule: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { rule: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { rule: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { rule: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { rule: "huggingface-token", re: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { rule: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { rule: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { rule: "url-credentials", re: /[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]{4,}@/i },
];

const KEYED_FILE_RE = /\.(ya?ml|json|jsonc|toml|env)$/i;
const KEYED_RE =
  /(?:^|[\s{,"'])(api[_-]?key|apikey|token|secret|password|passwd|auth[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',}#]+)/i;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const VAR_REF_RE = /^\$\{?[A-Za-z_]\w*\}?$/;
const NUMERIC_RE = /^\d+(\.\d+)?$/;

function checkLine(file: string, text: string): string | undefined {
  for (const { rule, re } of PATTERN_RULES) {
    if (re.test(text)) return rule;
  }
  if (KEYED_FILE_RE.test(file)) {
    const m = KEYED_RE.exec(text);
    if (m) {
      const v = m[2];
      if (v.length >= 8 && !ENV_NAME_RE.test(v) && !VAR_REF_RE.test(v) && !NUMERIC_RE.test(v)) {
        return "keyed-literal";
      }
    }
  }
  return undefined;
}

export function scanStagedDiff(diff: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let file = "";
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4);
      file = p === "/dev/null" ? "" : p.startsWith("b/") ? p.slice(2) : p;
      continue;
    }
    if (raw.startsWith("@@")) {
      const m = /@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      line = m ? parseInt(m[1], 10) : 0;
      continue;
    }
    if (raw.startsWith("+")) {
      const text = raw.slice(1);
      if (!text.includes("config-sync:allow")) {
        const rule = checkLine(file, text);
        if (rule) findings.push({ file, line, rule });
      }
      line++;
    }
  }
  return findings;
}