import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SENSITIVE_MODE_FILES } from "./allowlist";
import { Git, GitError } from "./git";
import { withLock } from "./lock";
import type { PluginCli } from "./omp-cli";
import {
  applyPluginPlan,
  entryKey,
  parseManifest,
  planPlugins,
  readLocalPlugins,
  serializeManifest,
  type ApplyResult,
  type PluginManifest,
} from "./plugins";
import { scanStagedDiff, type SecretFinding } from "./secrets";
import { readState, writeState, type Paused, type SyncState } from "./state";
import { BRANCH, MANIFEST_FILE, REMOTE, syncPaths, type SyncPaths } from "./paths";

export interface SyncEnv {
  paths: SyncPaths;
  git: Git;
  hostname: string;
  now: () => number;
  plugins: { pluginsDir: string; marketplacesFile: string; cli: PluginCli };
  onProgress?: (text: string) => void;
}

export function createEnv(opts: {
  agentDir: string;
  hostname: string;
  pluginsDir: string;
  marketplacesFile: string;
  cli: PluginCli;
  now?: () => number;
  onProgress?: (text: string) => void;
}): SyncEnv {
  const paths = syncPaths(opts.agentDir);
  return {
    paths,
    git: new Git({ gitDir: paths.gitDir, workTree: opts.agentDir }),
    hostname: opts.hostname,
    now: opts.now ?? Date.now,
    plugins: {
      pluginsDir: opts.pluginsDir,
      marketplacesFile: opts.marketplacesFile,
      cli: opts.cli,
    },
    onProgress: opts.onProgress,
  };
}

export function isInitialized(env: SyncEnv): boolean {
  return existsSync(env.paths.gitDir);
}

export type CycleResult =
  | { kind: "not-initialized" }
  | { kind: "busy" }
  | { kind: "retry" }
  | { kind: "paused"; paused: Paused; isNew: boolean }
  | { kind: "offline"; error: string }
  | { kind: "error"; error: string }
  | { kind: "ok"; pulled: string[]; pushed: string[]; plugins: ApplyResult };

export type InitResult =
  | { kind: "already"; remoteUrl: string }
  | { kind: "error"; error: string }
  | { kind: "ok"; adopted: string[]; backupDir?: string; cycle: CycleResult };

export interface SyncStatus {
  initialized: boolean;
  remoteUrl?: string;
  lastSyncAt?: number;
  paused?: Paused;
  dirty: string[];
  ahead?: number;
  behind?: number;
  notInstalledHere: string[];
}

function firstLine(s: string): string {
  return (s.split("\n")[0] ?? "").trim() || "(no output)";
}

function errText(e: unknown): string {
  if (e instanceof GitError) return firstLine(e.result.stderr);
  if (e instanceof Error) return firstLine(e.message);
  return firstLine(String(e));
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes(),
  )}${p(d.getSeconds())}`;
}

function listLines(s: string): string[] {
  return s
    .split("\n")
    .map(x => x.trim())
    .filter(Boolean);
}

function chmodSensitive(env: SyncEnv): void {
  for (const f of SENSITIVE_MODE_FILES) {
    const p = join(env.paths.agentDir, f);
    try {
      if (existsSync(p)) chmodSync(p, 0o600);
    } catch {}
  }
}

async function commitLocal(
  env: SyncEnv,
  label: "changes" | "plugins",
): Promise<{ committed: boolean } | { findings: SecretFinding[] }> {
  const { git } = env;
  await git.ok(["add", "-A"]);
  const diff = await git.ok(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"]);
  if (diff === "") return { committed: false };
  const findings = scanStagedDiff(diff);
  if (findings.length > 0) {
    try {
      await git.ok(["reset", "-q"]);
    } catch {
      // unborn HEAD: nothing to reset to; unstage everything instead
      await git.run(["rm", "-r", "--cached", "-q", "--ignore-unmatch", "."]);
    }
    return { findings };
  }
  const nameStatus = await git.ok(["diff", "--cached", "--name-status"]);
  const n = nameStatus === "" ? 0 : nameStatus.split("\n").length;
  const subject =
    label === "plugins"
      ? `sync(${env.hostname}): plugins`
      : `sync(${env.hostname}): ${n} file(s)`;
  await git.ok(["commit", "-q", "-m", subject, "-m", nameStatus]);
  return { committed: true };
}

function pauseForSecrets(env: SyncEnv, state: SyncState, findings: SecretFinding[]): CycleResult {
  const paused: Paused = {
    reason: "secret",
    at: env.now(),
    files: [...new Set(findings.map(f => f.file))],
    detail: findings.map(f => `${f.file}:${f.line} (${f.rule})`),
  };
  state.paused = paused;
  writeState(env.paths.stateFile, state);
  return { kind: "paused", paused, isNew: true };
}

async function conflictStages(git: Git, file: string): Promise<Set<string>> {
  const out = await git.ok(["ls-files", "-u", "--", file]);
  const stages = new Set<string>();
  for (const line of out.split("\n")) {
    const m = /^\d+ [0-9a-f]+ (\d+)\t/.exec(line);
    if (m) stages.add(m[1]);
  }
  return stages;
}

// Called while git.isRebasing() is true. Resolves each conflict per `resolve`
// (or pauses for the user), then continues the rebase. Returns null when the
// rebase finished cleanly.
async function resolveRebaseConflicts(
  env: SyncEnv,
  state: SyncState,
  resolve: "local" | "remote" | undefined,
): Promise<CycleResult | null> {
  const { git } = env;
  for (let i = 0; i < 100; i++) {
    const u = listLines(await git.ok(["diff", "--name-only", "--diff-filter=U"]));
    if (resolve) {
      for (const f of u) {
        const stages = await conflictStages(git, f);
        const want = resolve === "local" ? "3" : "2";
        if (stages.has(want)) {
          await git.ok(["checkout", resolve === "local" ? "--theirs" : "--ours", "--", f]);
          await git.ok(["add", "--", f]);
        } else {
          await git.ok(["rm", "-q", "--", f]);
        }
      }
    } else if (u.length === 1 && u[0] === MANIFEST_FILE) {
      // Regenerated from the merged plugin state in the plugins step.
      await git.ok(["checkout", "--ours", "--", MANIFEST_FILE]);
      await git.ok(["add", "--", MANIFEST_FILE]);
    } else {
      await git.ok(["rebase", "--abort"]);
      const paused: Paused = { reason: "conflict", at: env.now(), files: u, detail: [] };
      state.paused = paused;
      writeState(env.paths.stateFile, state);
      return { kind: "paused", paused, isNew: true };
    }
    const cont = await git.run(["rebase", "--continue"]);
    if (!git.isRebasing()) return null;
    if (cont.code !== 0 && listLines(await git.ok(["diff", "--name-only", "--diff-filter=U"])).length === 0) {
      // The commit became empty during conflict resolution.
      await git.run(["rebase", "--skip"]);
    }
    if (!git.isRebasing()) return null;
  }
  await git.run(["rebase", "--abort"]);
  return { kind: "error", error: "rebase did not finish after 100 conflict iterations" };
}

async function runCycleLocked(
  env: SyncEnv,
  opts: { resolve?: "local" | "remote" },
): Promise<CycleResult> {
  const { git, paths } = env;
  const state = readState(paths.stateFile);
  if (state.paused && !opts.resolve) {
    return { kind: "paused", paused: state.paused, isNew: false };
  }
  if (git.isRebasing()) {
    // Recover from a process that died mid-rebase.
    try {
      await git.ok(["rebase", "--abort"]);
    } catch {}
  }
  git.writeExclude();

  const c1 = await commitLocal(env, "changes");
  if ("findings" in c1) return pauseForSecrets(env, state, c1.findings);

  for (let attempt = 1; attempt <= 2; attempt++) {
    // 1. Fetch.
    try {
      await git.ok(["fetch", "--prune", REMOTE], { network: true });
      state.lastFetchAt = env.now();
    } catch (e) {
      writeState(paths.stateFile, state);
      return { kind: "offline", error: errText(e) };
    }

    // 2. Check the remote.
    const hasRemote =
      (await git.run(["rev-parse", "--verify", "-q", `refs/remotes/${REMOTE}/${BRANCH}`])).code ===
      0;
    const oldHeadRes = await git.run(["rev-parse", "--verify", "-q", "HEAD"]);
    const oldHead = oldHeadRes.code === 0 ? oldHeadRes.stdout.trim() : "";

    let pulled: string[] = [];
    if (hasRemote) {
      if (oldHead === "") {
        await git.ok(["reset", "-q", `${REMOTE}/${BRANCH}`]);
        await git.ok(["checkout", "--", "."]);
        pulled = listLines(await git.ok(["ls-tree", "-r", "--name-only", "HEAD"]));
        if (pulled.length > 0) chmodSensitive(env);
      } else {
        // A file changed during this cycle; the next tick handles it.
        const st = await git.ok(["--no-optional-locks", "status", "--porcelain"]);
        if (st !== "") {
          writeState(paths.stateFile, state);
          return { kind: "retry" };
        }
        if (opts.resolve === "remote") {
          const mb = (await git.ok(["merge-base", "HEAD", `${REMOTE}/${BRANCH}`])).trim();
          const files = listLines(await git.ok(["diff", "--name-only", mb, "HEAD"]));
          const stamp = timestamp();
          for (const f of files) {
            const src = join(paths.agentDir, f);
            try {
              if (existsSync(src) && statSync(src).isFile()) {
                const dst = join(paths.backupsDir, `resolve-${stamp}`, f);
                mkdirSync(dirname(dst), { recursive: true });
                copyFileSync(src, dst);
              }
            } catch {}
          }
        }
        // During a rebase, *ours* is upstream and *theirs* is the local commits.
        const rebaseArgs = ["rebase"];
        if (opts.resolve === "local") rebaseArgs.push("-X", "theirs");
        if (opts.resolve === "remote") rebaseArgs.push("-X", "ours");
        rebaseArgs.push(`${REMOTE}/${BRANCH}`);
        const rb = await git.run(rebaseArgs);
        if (rb.code !== 0) {
          if (!git.isRebasing()) return { kind: "error", error: firstLine(rb.stderr) };
          const pr = await resolveRebaseConflicts(env, state, opts.resolve);
          if (pr) return pr;
        }
        pulled = listLines(await git.ok(["diff", "--name-only", oldHead, "HEAD"]));
        if (pulled.length > 0) chmodSensitive(env);
      }
    }

    // 3. Plugins.
    let remoteManifest: PluginManifest | undefined;
    if (hasRemote) {
      const show = await git.run(["show", `${REMOTE}/${BRANCH}:${MANIFEST_FILE}`]);
      if (show.code === 0) remoteManifest = parseManifest(show.stdout);
    }
    const localPlugins = readLocalPlugins({
      pluginsDir: env.plugins.pluginsDir,
      marketplacesFile: env.plugins.marketplacesFile,
    });
    const plan = planPlugins({
      remote: remoteManifest,
      lastManifest: state.plugins?.lastManifest,
      lastLocal: state.plugins?.lastLocal,
      local: localPlugins,
      failed: state.plugins?.failed ?? {},
      now: env.now(),
    });
    const applied = await applyPluginPlan(plan, env.plugins.cli, env.onProgress);
    if (!state.plugins) state.plugins = { failed: {} };
    const failedMap: Record<string, number> = { ...state.plugins.failed };
    for (const f of applied.failed) failedMap[f.key] = env.now();
    for (const k of applied.installed) delete failedMap[k];
    state.plugins.failed = failedMap;

    const manifestText = serializeManifest(plan.nextManifest);
    let current: string | undefined;
    try {
      current = readFileSync(paths.manifestFile, "utf8");
    } catch {}
    if (current !== manifestText) writeFileSync(paths.manifestFile, manifestText);

    const c2 = await commitLocal(env, "plugins");
    if ("findings" in c2) return pauseForSecrets(env, state, c2.findings);

    // 4. Push.
    let ahead: number;
    let pushed: string[];
    if (hasRemote) {
      ahead = parseInt((await git.ok(["rev-list", "--count", `${REMOTE}/${BRANCH}..HEAD`])).trim(), 10) || 0;
      pushed = listLines(await git.ok(["diff", "--name-only", `${REMOTE}/${BRANCH}`, "HEAD"]));
    } else {
      const headNow = (await git.run(["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
      ahead = headNow ? 1 : 0;
      pushed = headNow ? listLines(await git.ok(["ls-tree", "-r", "--name-only", "HEAD"])) : [];
    }
    if (ahead > 0) {
      const pr = await git.run(["push", REMOTE, `HEAD:refs/heads/${BRANCH}`], { network: true });
      if (pr.code !== 0) {
        writeState(paths.stateFile, state);
        if (/rejected|non-fast-forward|fetch first/.test(pr.stderr) && attempt === 1) {
          continue; // Remote moved; refetch and retry.
        }
        return attempt === 1
          ? { kind: "offline", error: firstLine(pr.stderr) }
          : { kind: "error", error: firstLine(pr.stderr) };
      }
    }

    // 5. Finalize.
    if (opts.resolve) delete state.paused;
    state.lastSyncAt = env.now();
    if (!state.plugins) state.plugins = { failed: {} };
    state.plugins.lastManifest = plan.nextManifest;
    const after = readLocalPlugins({
      pluginsDir: env.plugins.pluginsDir,
      marketplacesFile: env.plugins.marketplacesFile,
    });
    state.plugins.lastLocal = [...after.installed];
    writeState(paths.stateFile, state);
    return { kind: "ok", pulled, pushed: ahead > 0 ? pushed : [], plugins: applied };
  }
  return { kind: "error", error: "sync loop exhausted" };
}

async function locked(env: SyncEnv, fn: () => Promise<CycleResult>): Promise<CycleResult> {
  const r = await withLock(env.paths.lockFile, async () => {
    try {
      return await fn();
    } catch (e) {
      return { kind: "error", error: errText(e) } as CycleResult;
    }
  });
  return r === "busy" ? { kind: "busy" } : r;
}

export async function runCycle(
  env: SyncEnv,
  opts: { resolve?: "local" | "remote" } = {},
): Promise<CycleResult> {
  if (!isInitialized(env)) return { kind: "not-initialized" };
  return locked(env, () => runCycleLocked(env, opts));
}

export async function initSync(env: SyncEnv, url: string): Promise<InitResult> {
  const { git, paths } = env;
  if (isInitialized(env)) {
    const r = await git.run(["config", "--get", "remote.origin.url"]);
    return { kind: "already", remoteUrl: r.stdout.trim() };
  }
  mkdirSync(paths.stateDir, { recursive: true });
  const init = Bun.spawn(["git", "init", "-q", "--bare", "--initial-branch", BRANCH, paths.gitDir], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, initErr] = await Promise.all([
    new Response(init.stdout).text(),
    new Response(init.stderr).text(),
  ]);
  const initCode = await init.exited;
  if (initCode !== 0) return { kind: "error", error: `git init failed: ${firstLine(initErr)}` };
  try {
    await git.ok(["config", "core.bare", "false"]);
    await git.ok(["config", "core.autocrlf", "false"]);
    const email = (await git.run(["config", "--get", "user.email"])).stdout.trim();
    if (email === "") {
      await git.ok(["config", "user.name", "omp config-sync"]);
      await git.ok(["config", "user.email", `config-sync@${env.hostname}`]);
    }
    git.writeExclude();
    await git.ok(["remote", "add", REMOTE, url]);
    try {
      await git.ok(["fetch", REMOTE], { network: true });
    } catch (e) {
      rmSync(paths.gitDir, { recursive: true, force: true });
      return {
        kind: "error",
        error: `can't fetch ${url}: ${errText(e)}. Check that \`git ls-remote ${url}\` works in your shell.`,
      };
    }
    let adopted: string[] = [];
    let backupDir: string | undefined;
    const hasRemote =
      (await git.run(["rev-parse", "--verify", "-q", `refs/remotes/${REMOTE}/${BRANCH}`])).code ===
      0;
    if (hasRemote) {
      // Back up the local allowlisted files the remote is about to replace.
      const listing = await git.run(["ls-files", "--others", "--exclude-standard", "-z"]);
      const entries = listing.stdout.split("\0").filter(Boolean);
      if (entries.length > 0) {
        backupDir = join(paths.backupsDir, `init-${timestamp()}`);
        for (const f of entries) {
          const src = join(paths.agentDir, f);
          try {
            if (existsSync(src) && statSync(src).isFile()) {
              const dst = join(backupDir, f);
              mkdirSync(dirname(dst), { recursive: true });
              copyFileSync(src, dst);
            }
          } catch {}
        }
      }
      await git.ok(["reset", "-q", `${REMOTE}/${BRANCH}`]);
      await git.ok(["checkout", "--", "."]);
      chmodSensitive(env);
      adopted = listLines(await git.ok(["ls-tree", "-r", "--name-only", "HEAD"]));
    }
    writeState(paths.stateFile, { version: 1, remoteUrl: url });
    const cycle = await runCycle(env);
    return { kind: "ok", adopted, backupDir, cycle };
  } catch (e) {
    return { kind: "error", error: errText(e) };
  }
}

export async function resume(env: SyncEnv): Promise<CycleResult> {
  if (!isInitialized(env)) return { kind: "not-initialized" };
  return locked(env, () => {
    const state = readState(env.paths.stateFile);
    delete state.paused;
    writeState(env.paths.stateFile, state);
    return runCycleLocked(env, {});
  });
}

export async function getStatus(env: SyncEnv): Promise<SyncStatus> {
  const state = readState(env.paths.stateFile);
  const status: SyncStatus = {
    initialized: isInitialized(env),
    remoteUrl: state.remoteUrl,
    lastSyncAt: state.lastSyncAt,
    paused: state.paused,
    dirty: [],
    notInstalledHere: [],
  };
  if (!status.initialized) return status;
  try {
    const por = await env.git.ok(["--no-optional-locks", "status", "--porcelain"]);
    status.dirty = por === "" ? [] : por.split("\n").map(l => l.slice(3));
    const lr = await env.git.run(["rev-list", "--left-right", "--count", `HEAD...${REMOTE}/${BRANCH}`]);
    if (lr.code === 0) {
      const parts = lr.stdout.trim().split(/\s+/);
      if (parts.length === 2) {
        status.ahead = parseInt(parts[0], 10);
        status.behind = parseInt(parts[1], 10);
      }
    }
    if (existsSync(env.paths.manifestFile)) {
      const m = parseManifest(readFileSync(env.paths.manifestFile, "utf8"));
      if (m) {
        const local = readLocalPlugins({
          pluginsDir: env.plugins.pluginsDir,
          marketplacesFile: env.plugins.marketplacesFile,
        });
        status.notInstalledHere = m.plugins.map(entryKey).filter(k => !local.installed.has(k));
      }
    }
  } catch {}
  return status;
}

export async function dirtyFingerprint(env: SyncEnv): Promise<string> {
  const r = await env.git.run([
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (r.code !== 0 || r.stdout === "") return "";
  const pathsList: string[] = [];
  for (const field of r.stdout.split("\0")) {
    if (field.length < 4 || field[2] !== " ") continue;
    const x = field[0];
    const y = field[1];
    const xOk = x === "?" || x === "!" || (x >= "A" && x <= "Z");
    const yOk = y === "?" || y === "!" || y === " " || (y >= "A" && y <= "Z");
    if (!xOk || !yOk) continue;
    pathsList.push(field.slice(3));
  }
  if (pathsList.length === 0) return "";
  const out: string[] = [];
  for (const p of pathsList) {
    try {
      const st = statSync(join(env.paths.agentDir, p));
      out.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch {
      out.push(`${p}:gone`);
    }
  }
  return out.join("\n");
}