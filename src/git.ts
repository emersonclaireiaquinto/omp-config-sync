import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { excludeFileContent } from "./allowlist";
import { GIT_NET_TIMEOUT_MS, GIT_TIMEOUT_MS } from "./paths";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  args: string[];
  result: GitResult;

  constructor(args: string[], result: GitResult) {
    super(`git ${args[0]} failed: ${result.stderr.split("\n")[0]}`);
    this.args = args;
    this.result = result;
  }
}

let sshMemo: Promise<boolean> | undefined;

function sshBatchMode(): Promise<boolean> {
  if (!sshMemo) {
    sshMemo = (async () => {
      if (process.env.GIT_SSH_COMMAND) return false;
      try {
        const proc = Bun.spawn(["git", "config", "--global", "--get", "core.sshCommand"], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
        const code = await proc.exited;
        return code !== 0;
      } catch {
        return true;
      }
    })();
  }
  return sshMemo;
}

export class Git {
  private gitDir: string;
  private workTree: string;

  constructor(p: { gitDir: string; workTree: string }) {
    this.gitDir = p.gitDir;
    this.workTree = p.workTree;
  }

  async run(args: string[], opts?: { network?: boolean }): Promise<GitResult> {
    const env: Record<string, string> = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
      GIT_MERGE_AUTOEDIT: "no",
      LC_ALL: "C",
    };
    if (await sshBatchMode()) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    const timeout = opts?.network ? GIT_NET_TIMEOUT_MS : GIT_TIMEOUT_MS;
    const proc = Bun.spawn(
      [
        "git",
        "--git-dir",
        this.gitDir,
        "--work-tree",
        this.workTree,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "rebase.autoStash=false",
        "-c",
        "core.quotePath=false",
        ...args,
      ],
      {
        cwd: this.workTree,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout,
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill(15);
      } catch {}
    }, timeout);
    try {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const code = await proc.exited;
      if (timedOut || proc.signalCode !== null) {
        return { code: -1, stdout, stderr: `${stderr}\n(timed out)` };
      }
      return { code: code ?? -1, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  async ok(args: string[], opts?: { network?: boolean }): Promise<string> {
    const result = await this.run(args, opts);
    if (result.code !== 0) throw new GitError(args, result);
    return result.stdout.trim();
  }

  isRebasing(): boolean {
    return (
      existsSync(join(this.gitDir, "rebase-merge")) || existsSync(join(this.gitDir, "rebase-apply"))
    );
  }

  writeExclude(): void {
    const content = excludeFileContent();
    const infoDir = join(this.gitDir, "info");
    const file = join(infoDir, "exclude");
    try {
      if (existsSync(file) && readFileSync(file, "utf8") === content) return;
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(file, content);
    } catch {}
  }
}