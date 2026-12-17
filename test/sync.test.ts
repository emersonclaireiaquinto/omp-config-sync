import { beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readState } from "../src/state";
import { createEnv, initSync, resume, runCycle } from "../src/sync";
import {
  gitRepo,
  makeFakeCli,
  makeMachine,
  makeRemote,
  remoteFile,
  setupGitEnv,
  treeOf,
  writeJson,
  type Machine,
} from "./helpers";

function envFor(m: Machine, hostname: string, cli = makeFakeCli(m)) {
  return createEnv({
    agentDir: m.agentDir,
    hostname,
    pluginsDir: m.pluginsDir,
    marketplacesFile: m.marketplacesFile,
    cli,
  });
}

function writeConfig(m: Machine, content: string): void {
  writeFileSync(join(m.agentDir, "config.yml"), content);
}

describe("sync", () => {
  beforeAll(() => setupGitEnv());

  test("init on an empty remote pushes allowlisted files only", async () => {
    const remote = makeRemote();
    const m = makeMachine();
    writeFileSync(join(m.agentDir, "config.yml"), "theme: dark\n");
    writeFileSync(join(m.agentDir, "models.yml"), "providers:\n  llama.cpp:\n    apiKey: MY_KEY\n");
    mkdirSync(join(m.agentDir, "skills", "x"), { recursive: true });
    writeFileSync(join(m.agentDir, "skills", "x", "SKILL.md"), "# x\n");
    mkdirSync(join(m.agentDir, "sessions"), { recursive: true });
    writeFileSync(join(m.agentDir, "sessions", "s.jsonl"), "{}\n");
    writeFileSync(join(m.agentDir, "agent.db"), "db");
    writeFileSync(join(m.agentDir, ".env"), "SECRET=1\n");
    writeFileSync(join(m.agentDir, "secrets.yml"), "a: 1\n");
    mkdirSync(join(m.agentDir, "extensions", "e", "node_modules", "m"), { recursive: true });
    writeFileSync(join(m.agentDir, "extensions", "e", "index.ts"), "export default 1\n");
    writeFileSync(join(m.agentDir, "extensions", "e", "node_modules", "m", "index.js"), "x");
    writeFileSync(join(m.agentDir, ".DS_Store"), "junk");

    const cli = makeFakeCli(m);
    const env = envFor(m, "testA", cli);
    const r = await initSync(env, remote);
    expect(r.kind).toBe("ok");
    expect(treeOf(remote)).toEqual([
      "config.yml",
      "extensions/e/index.ts",
      "models.yml",
      "skills/x/SKILL.md",
      "synced-plugins.json",
    ]);
    expect(cli.calls).toEqual([]);
  });

  test("B joins: the remote's config wins locally, local-only files are pushed", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "theme: A\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);

    writeConfig(b, "theme: B\n");
    mkdirSync(join(b.agentDir, "rules"), { recursive: true });
    writeFileSync(join(b.agentDir, "rules", "local.md"), "B rule\n");

    const r = await initSync(envB, remote);
    expect(r.kind).toBe("ok");
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("theme: A\n");
    if (r.kind === "ok" && r.backupDir) {
      expect(readFileSync(join(r.backupDir, "config.yml"), "utf8")).toBe("theme: B\n");
    } else {
      expect.unreachable("expected a backup dir");
    }
    expect(treeOf(remote)).toContain("rules/local.md");
  });

  test("an edit propagates", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "theme: A\n");
    writeConfig(b, "theme: B\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);

    writeConfig(a, "theme: A2\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    const rB = await runCycle(envB);
    expect(rB.kind).toBe("ok");
    if (rB.kind === "ok") expect(rB.pulled).toContain("config.yml");
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("theme: A2\n");
  });

  test("edits to different lines on both machines merge", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\nb: 2\nc: 3\n");
    writeConfig(b, "a: 1\nb: 2\nc: 3\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);

    writeConfig(a, "a: 10\nb: 2\nc: 3\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    writeConfig(b, "a: 1\nb: 2\nc: 30\n");
    const rB = await runCycle(envB);
    expect(rB.kind).toBe("ok");
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("a: 10\nb: 2\nc: 30\n");
  });

  test("same-line edits pause on conflict; the next cycle stays paused without fetching", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\n");
    writeConfig(b, "a: 1\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);

    writeConfig(a, "a: fromA\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    writeConfig(b, "a: fromB\n");
    const rB = await runCycle(envB);
    expect(rB.kind).toBe("paused");
    if (rB.kind !== "paused") return;
    expect(rB.paused.reason).toBe("conflict");
    expect(rB.paused.files).toEqual(["config.yml"]);
    expect(rB.isNew).toBe(true);
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("a: fromB\n");
    expect(gitRepo(b, ["status", "--porcelain"]).trim()).toBe("");
    expect(existsSync(join(b.agentDir, ".config-sync", "repo.git", "rebase-merge"))).toBe(false);

    const before = readState(envB.paths.stateFile).lastFetchAt;
    const rB2 = await runCycle(envB);
    expect(rB2.kind).toBe("paused");
    if (rB2.kind === "paused") expect(rB2.isNew).toBe(false);
    expect(readState(envB.paths.stateFile).lastFetchAt).toBe(before);
  });

  test("resolve local keeps this machine's lines and the remote gets them", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\n");
    writeConfig(b, "a: 1\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);
    writeConfig(a, "a: fromA\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    writeConfig(b, "a: fromB\n");
    expect((await runCycle(envB)).kind).toBe("paused");

    const r = await runCycle(envB, { resolve: "local" });
    expect(r.kind).toBe("ok");
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("a: fromB\n");
    expect(remoteFile(remote, "config.yml")).toBe("a: fromB\n");
    expect(readState(envB.paths.stateFile).paused).toBeUndefined();

    const rA = await runCycle(envA);
    expect(rA.kind).toBe("ok");
    expect(readFileSync(join(a.agentDir, "config.yml"), "utf8")).toBe("a: fromB\n");
  });

  test("resolve remote takes the other machine's lines and backs up this machine's", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\n");
    writeConfig(b, "a: 1\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);
    writeConfig(a, "a: fromA\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    writeConfig(b, "a: fromB\n");
    expect((await runCycle(envB)).kind).toBe("paused");

    const r = await runCycle(envB, { resolve: "remote" });
    expect(r.kind).toBe("ok");
    expect(readFileSync(join(b.agentDir, "config.yml"), "utf8")).toBe("a: fromA\n");
    expect(readState(envB.paths.stateFile).paused).toBeUndefined();

    const backupsDir = join(b.agentDir, ".config-sync", "backups");
    const entries = readdirSync(backupsDir).filter(d => d.startsWith("resolve-"));
    expect(entries).toHaveLength(1);
    expect(readFileSync(join(backupsDir, entries[0], "config.yml"), "utf8")).toBe("a: fromB\n");
  });

  test("secret guard pauses; resume pushes after the allow marker", async () => {
    const remote = makeRemote();
    const m = makeMachine();
    writeFileSync(join(m.agentDir, "config.yml"), "theme: dark\n");
    writeFileSync(join(m.agentDir, "models.yml"), "apiKey: MY_KEY\n");
    const env = envFor(m, "T");
    await initSync(env, remote);
    const treeBefore = treeOf(remote);

    writeFileSync(join(m.agentDir, "models.yml"), "apiKey: sk-test0123456789abcdefghijkl\n");
    const r = await runCycle(env);
    expect(r.kind).toBe("paused");
    if (r.kind !== "paused") return;
    expect(r.paused.reason).toBe("secret");
    expect(r.paused.detail[0]).toBe("models.yml:1 (sk-token)");
    expect(r.isNew).toBe(true);
    expect(treeOf(remote)).toEqual(treeBefore);
    expect(gitRepo(m, ["diff", "--cached"]).trim()).toBe("");

    writeFileSync(
      join(m.agentDir, "models.yml"),
      "apiKey: sk-test0123456789abcdefghijkl # config-sync:allow\n",
    );
    const r2 = await resume(env);
    expect(r2.kind).toBe("ok");
    expect(remoteFile(remote, "models.yml")).toContain("sk-test0123456789abcdefghijkl");
  });

  test("plugin dependency changes propagate through the manifest", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "theme: A\n");
    writeConfig(b, "theme: B\n");
    const cliB = makeFakeCli(b);
    const envA = envFor(a, "A");
    const envB = envFor(b, "B", cliB);
    await initSync(envA, remote);
    await initSync(envB, remote);

    writeJson(join(a.pluginsDir, "package.json"), {
      name: "omp-plugins",
      private: true,
      dependencies: { foo: "github:x/foo" },
    });
    expect((await runCycle(envA)).kind).toBe("ok");

    cliB.calls.length = 0;
    expect((await runCycle(envB)).kind).toBe("ok");
    expect(cliB.calls).toContainEqual(["plugin", "install", "github:x/foo"]);

    writeJson(join(a.pluginsDir, "package.json"), { name: "omp-plugins", private: true });
    expect((await runCycle(envA)).kind).toBe("ok");
    cliB.calls.length = 0;
    expect((await runCycle(envB)).kind).toBe("ok");
    expect(cliB.calls).toContainEqual(["plugin", "uninstall", "foo"]);
  });

  test("lock: a live lock gives busy; a dead pid is taken over", async () => {
    const remote = makeRemote();
    const m = makeMachine();
    writeFileSync(join(m.agentDir, "config.yml"), "x: 1\n");
    const env = envFor(m, "L");
    await initSync(env, remote);

    writeFileSync(env.paths.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect((await runCycle(env)).kind).toBe("busy");
    unlinkSync(env.paths.lockFile);

    writeFileSync(env.paths.lockFile, JSON.stringify({ pid: 999999, at: Date.now() }));
    const r = await runCycle(env);
    expect(r.kind).not.toBe("busy");
    expect(existsSync(env.paths.lockFile)).toBe(false);
  });

  test("an interrupted rebase is aborted first, then the cycle pauses on the conflict", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\n");
    writeConfig(b, "a: 1\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);
    writeConfig(a, "a: fromA\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    writeConfig(b, "a: fromB\n");
    gitRepo(b, ["add", "-A"]);
    gitRepo(b, ["commit", "-q", "-m", "manual"]);
    try {
      gitRepo(b, ["fetch", "origin"]);
      gitRepo(b, ["rebase", "origin/main"]);
    } catch {}
    expect(existsSync(join(b.agentDir, ".config-sync", "repo.git", "rebase-merge"))).toBe(true);

    const r = await runCycle(envB);
    expect(r.kind).toBe("paused");
    if (r.kind === "paused") {
      expect(r.paused.reason).toBe("conflict");
      expect(r.paused.files).toEqual(["config.yml"]);
    }
    expect(existsSync(join(b.agentDir, ".config-sync", "repo.git", "rebase-merge"))).toBe(false);
  });

  test("sensitive files get mode 0600 after a pull that changed them", async () => {
    const remote = makeRemote();
    const a = makeMachine();
    const b = makeMachine();
    writeConfig(a, "a: 1\n");
    writeConfig(b, "a: 1\n");
    const envA = envFor(a, "A");
    const envB = envFor(b, "B");
    await initSync(envA, remote);
    await initSync(envB, remote);
    chmodSync(join(b.agentDir, "config.yml"), 0o644);
    writeConfig(a, "a: 2\n");
    expect((await runCycle(envA)).kind).toBe("ok");
    const rB = await runCycle(envB);
    expect(rB.kind).toBe("ok");
    expect(statSync(join(b.agentDir, "config.yml")).mode & 0o777).toBe(0o600);
  });
});