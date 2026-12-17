import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginCli } from "../src/omp-cli";

export function setupGitEnv(): void {
  const dir = mkdtempSync(join(tmpdir(), "ocs-git-"));
  const cfg = join(dir, "gitconfig");
  writeFileSync(cfg, "[user]\n name = t\n email = t@t\n");
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
}

export function gsync(args: string[], cwd?: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const stderr =
      e && typeof e === "object" && "stderr" in e && typeof e.stderr === "string" ? e.stderr : "";
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`git ${args.join(" ")} failed: ${stderr || message}`);
  }
}

export interface Machine {
  root: string;
  agentDir: string;
  pluginsDir: string;
  marketplacesFile: string;
}

export function makeMachine(): Machine {
  const root = mkdtempSync(join(tmpdir(), "ocs-"));
  const agentDir = join(root, "agent");
  const pluginsDir = join(root, "plugins");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });
  const marketplacesFile = join(root, "marketplaces.json");
  writeFileSync(marketplacesFile, JSON.stringify({ version: 1, marketplaces: [] }));
  return { root, agentDir, pluginsDir, marketplacesFile };
}

export function makeRemote(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocs-remote-"));
  gsync(["init", "-q", "--bare", "--initial-branch", "main", dir]);
  return dir;
}

export function gitRepo(machine: Machine, args: string[]): string {
  return gsync(
    [
      "--git-dir",
      join(machine.agentDir, ".config-sync", "repo.git"),
      "--work-tree",
      machine.agentDir,
      ...args,
    ],
    machine.agentDir,
  );
}

export function treeOf(remote: string): string[] {
  return gsync(["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"])
    .split("\n")
    .map(s => s.trim())
    .filter(Boolean)
    .sort();
}

export function remoteFile(remote: string, path: string): string {
  return gsync(["--git-dir", remote, "show", `main:${path}`]);
}

export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2));
}

interface MpEntry {
  name: string;
  sourceType: string;
  sourceUri: string;
}
interface MpFixture {
  version: number;
  marketplaces: MpEntry[];
}
interface InstalledEntry {
  scope: string;
  installPath: string;
}
interface InstalledFixture {
  version: number;
  plugins: Record<string, InstalledEntry[]>;
}
interface PkgFixture {
  name: string;
  private: boolean;
  dependencies?: Record<string, string>;
}

function readJson<T>(file: string, fallback: T): T {
  try {
    // Fixture files are written by this suite; the shape is known.
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return structuredClone(fallback);
  }
}

function pkgName(spec: string): string {
  const noProto = spec
    .replace(/^(github|gitlab|bitbucket|codeberg|sourcehut|srht|git|git\+|ssh):/, "")
    .replace(/^git@[^:]+:/, "");
  const lastAt = noProto.lastIndexOf("@");
  const base = lastAt === -1 ? noProto : noProto.slice(0, lastAt);
  return base.split("/").pop()!.replace(/\.git$/, "");
}

export interface FakeCli extends PluginCli {
  calls: string[][];
}

// Simulates `omp plugin ...` by mutating the fixture JSON files and recording argv.
export function makeFakeCli(m: Machine): FakeCli {
  const calls: string[][] = [];
  const mpFile = m.marketplacesFile;
  const installedFile = join(m.pluginsDir, "installed_plugins.json");
  const pkgFile = join(m.pluginsDir, "package.json");
  const emptyMp: MpFixture = { version: 1, marketplaces: [] };
  const emptyInstalled: InstalledFixture = { version: 2, plugins: {} };
  const emptyPkg: PkgFixture = { name: "omp-plugins", private: true };
  return {
    calls,
    async run(args: string[]) {
      calls.push([...args]);
      const [cmd, sub, action] = args;
      if (cmd === "plugin" && sub === "marketplace" && action === "add") {
        const source = args[3] ?? "";
        const name = source.split("/").pop()!.replace(/\.git$/, "");
        const j = readJson<MpFixture>(mpFile, emptyMp);
        if (!Array.isArray(j.marketplaces)) j.marketplaces = [];
        if (!j.marketplaces.some(x => x.name === name)) {
          j.marketplaces.push({ name, sourceType: "github", sourceUri: source });
        }
        writeJson(mpFile, j);
        return { ok: true, output: "added marketplace" };
      }
      if (cmd === "plugin" && sub === "install") {
        const spec = args[2] ?? "";
        const at = spec.lastIndexOf("@");
        const maybeMkt = at === -1 ? "" : spec.slice(at + 1);
        const mp = readJson<MpFixture>(mpFile, emptyMp);
        const known =
          Array.isArray(mp.marketplaces) && mp.marketplaces.some(x => x.name === maybeMkt);
        if (at !== -1 && known) {
          const j = readJson<InstalledFixture>(installedFile, emptyInstalled);
          j.plugins[spec] = [{ scope: "user", installPath: `/fake/${spec.replace(/[@/]/g, "_")}` }];
          writeJson(installedFile, j);
          return { ok: true, output: "installed" };
        }
        const name = pkgName(spec);
        const j = readJson<PkgFixture>(pkgFile, emptyPkg);
        j.dependencies ??= {};
        j.dependencies[name] = spec;
        writeJson(pkgFile, j);
        return { ok: true, output: "installed" };
      }
      if (cmd === "plugin" && sub === "uninstall") {
        const scopeIdx = args.indexOf("--scope=user");
        const target = args[scopeIdx === -1 ? 2 : scopeIdx + 1] ?? "";
        if (target.includes("@")) {
          const j = readJson<InstalledFixture>(installedFile, emptyInstalled);
          delete j.plugins[target];
          writeJson(installedFile, j);
        } else {
          const j = readJson<PkgFixture>(pkgFile, emptyPkg);
          if (j.dependencies) delete j.dependencies[target];
          writeJson(pkgFile, j);
        }
        return { ok: true, output: "uninstalled" };
      }
      return { ok: false, output: `fake cli: unknown args ${args.join(" ")}` };
    },
  };
}