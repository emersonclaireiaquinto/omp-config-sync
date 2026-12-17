import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_RETRY_MS } from "../src/paths";
import {
  applyPluginPlan,
  entryKey,
  planPlugins,
  readLocalPlugins,
  type LocalPlugins,
  type PluginEntry,
  type PluginManifest,
  type PluginPlan,
} from "../src/plugins";

const mkLocal = (
  installed: string[],
  exportable: [string, PluginEntry][] = [],
  protectedKeys: string[] = [],
): LocalPlugins => ({
  installed: new Set(installed),
  exportable: new Map(exportable),
  protectedKeys: new Set(protectedKeys),
  marketplaces: [],
  knownMarketplaceNames: new Set(),
});
const mkt = (id: string): PluginEntry => ({ kind: "marketplace", id });
const manifest = (plugins: PluginEntry[]): PluginManifest => ({
  version: 1,
  marketplaces: [],
  plugins,
});

describe("readLocalPlugins", () => {
  test("reads marketplaces, user-scope installs, deps, and lockfile links", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocs-plugins-"));
    const pluginsDir = join(dir, "plugins");
    mkdirSync(pluginsDir);
    writeFileSync(
      join(dir, "marketplaces.json"),
      JSON.stringify({
        version: 1,
        marketplaces: [
          { name: "agent-toolkit", sourceType: "github", sourceUri: "softaworks/agent-toolkit" },
          { name: "dev", sourceType: "local", sourceUri: "/home/x/dev-market" },
        ],
      }),
    );
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "writing-clearly-and-concisely@agent-toolkit": [{ scope: "user", installPath: "/x" }],
          "localplug@dev": [{ scope: "user", installPath: "/y" }],
          "projectonly@agent-toolkit": [{ scope: "project", installPath: "/z" }],
        },
      }),
    );
    writeFileSync(
      join(pluginsDir, "package.json"),
      JSON.stringify({
        name: "omp-plugins",
        private: true,
        dependencies: {
          ghplug: "github:x/ghplug",
          npmplug: "^1.0.0",
          linked: "link:/home/x/linked",
        },
      }),
    );
    writeFileSync(
      join(pluginsDir, "omp-plugins.lock.json"),
      JSON.stringify({
        plugins: {
          onlylinked: { version: "1.0.0", enabled: true },
          npmplug: { version: "1.0.0" },
          "writing-clearly-and-concisely": { version: "0.0.0" },
        },
        settings: {},
      }),
    );

    const lp = readLocalPlugins({ pluginsDir, marketplacesFile: join(dir, "marketplaces.json") });
    expect([...lp.installed].sort()).toEqual(
      [
        "localplug@dev",
        "pkg:ghplug",
        "pkg:linked",
        "pkg:npmplug",
        "pkg:onlylinked",
        "writing-clearly-and-concisely@agent-toolkit",
      ].sort(),
    );
    expect(lp.exportable.get("writing-clearly-and-concisely@agent-toolkit")).toEqual({
      kind: "marketplace",
      id: "writing-clearly-and-concisely@agent-toolkit",
    });
    expect(lp.exportable.get("pkg:ghplug")).toEqual({
      kind: "package",
      name: "ghplug",
      spec: "github:x/ghplug",
    });
    expect(lp.exportable.get("pkg:npmplug")).toEqual({
      kind: "package",
      name: "npmplug",
      spec: "npmplug@^1.0.0",
    });
    expect(lp.exportable.has("pkg:linked")).toBe(false);
    expect(lp.exportable.has("localplug@dev")).toBe(false);
    expect([...lp.protectedKeys].sort()).toEqual(["localplug@dev", "pkg:linked", "pkg:onlylinked"]);
    expect(lp.marketplaces).toEqual([{ name: "agent-toolkit", source: "softaworks/agent-toolkit" }]);
    expect([...lp.knownMarketplaceNames].sort()).toEqual(["agent-toolkit", "dev"]);
  });
});

describe("planPlugins", () => {
  test("first sync is a union of remote and local", () => {
    const local = mkLocal(
      ["pkg:mine"],
      [["pkg:mine", { kind: "package", name: "mine", spec: "github:x/mine" }]],
    );
    const remote: PluginManifest = {
      version: 1,
      marketplaces: [{ name: "mkt", source: "o/r" }],
      plugins: [mkt("plug@mkt")],
    };
    const plan = planPlugins({
      remote,
      lastManifest: undefined,
      lastLocal: undefined,
      local,
      failed: {},
      now: 1000,
    });
    expect(plan.install.map(entryKey)).toEqual(["plug@mkt"]);
    expect(plan.uninstall).toEqual([]);
    expect(plan.addMarketplaces).toEqual([{ name: "mkt", source: "o/r" }]);
    expect(plan.nextManifest.plugins.map(entryKey).sort()).toEqual(["pkg:mine", "plug@mkt"]);
    expect(plan.nextManifest.marketplaces).toEqual([{ name: "mkt", source: "o/r" }]);
  });

  test("a remote add installs; a remote remove uninstalls", () => {
    const a = mkt("a@mkt");
    const b = mkt("b@mkt");
    let plan = planPlugins({
      remote: manifest([a, b]),
      lastManifest: manifest([a]),
      lastLocal: ["a@mkt"],
      local: mkLocal(["a@mkt"]),
      failed: {},
      now: 0,
    });
    expect(plan.install.map(entryKey)).toEqual(["b@mkt"]);
    expect(plan.uninstall).toEqual([]);

    plan = planPlugins({
      remote: manifest([a]),
      lastManifest: manifest([a, b]),
      lastLocal: ["a@mkt", "b@mkt"],
      local: mkLocal(["a@mkt", "b@mkt"]),
      failed: {},
      now: 0,
    });
    expect(plan.uninstall.map(entryKey)).toEqual(["b@mkt"]);
    expect(plan.install).toEqual([]);
  });

  test("remote removes skip links and local re-adds", () => {
    const a = mkt("a@mkt");
    const c = mkt("c@mkt");
    const b = mkt("b@mkt");
    let plan = planPlugins({
      remote: manifest([a]),
      lastManifest: manifest([a, c]),
      lastLocal: ["a@mkt", "c@mkt"],
      local: mkLocal(["a@mkt", "c@mkt"], [], ["c@mkt"]),
      failed: {},
      now: 0,
    });
    expect(plan.uninstall).toEqual([]);

    plan = planPlugins({
      remote: manifest([a]),
      lastManifest: manifest([a, b]),
      lastLocal: ["a@mkt"],
      local: mkLocal(["a@mkt", "b@mkt"], [["b@mkt", b]]),
      failed: {},
      now: 0,
    });
    expect(plan.uninstall).toEqual([]);
    expect(plan.nextManifest.plugins.map(entryKey).sort()).toEqual(["a@mkt", "b@mkt"]);
  });

  test("a local remove drops the entry from the manifest and is not reinstalled", () => {
    const a = mkt("a@mkt");
    const b = mkt("b@mkt");
    const local = mkLocal(["a@mkt"], [["a@mkt", a]]);
    const plan = planPlugins({
      remote: manifest([a, b]),
      lastManifest: manifest([a, b]),
      lastLocal: ["a@mkt", "b@mkt"],
      local,
      failed: {},
      now: 0,
    });
    expect(plan.install).toEqual([]);
    expect(plan.uninstall).toEqual([]);
    expect(plan.nextManifest.plugins.map(entryKey).sort()).toEqual(["a@mkt"]);
  });

  test("a failed install is not retried within an hour and is retried after", () => {
    const a = mkt("a@mkt");
    const local = mkLocal([]);
    const remote = manifest([a]);
    const failed = { "a@mkt": 1000 };
    let plan = planPlugins({
      remote,
      lastManifest: undefined,
      lastLocal: [],
      local,
      failed,
      now: 1000 + PLUGIN_RETRY_MS - 1,
    });
    expect(plan.install).toEqual([]);
    plan = planPlugins({
      remote,
      lastManifest: undefined,
      lastLocal: [],
      local,
      failed,
      now: 1000 + PLUGIN_RETRY_MS,
    });
    expect(plan.install.map(entryKey)).toEqual(["a@mkt"]);
  });
});

describe("applyPluginPlan", () => {
  test("adds marketplaces before installs with the exact argv vectors", async () => {
    const cliCalls: string[][] = [];
    const cli = {
      async run(args: string[]) {
        cliCalls.push([...args]);
        return { ok: true, output: "ok" };
      },
    };
    const plan: PluginPlan = {
      addMarketplaces: [{ name: "mkt", source: "o/r" }],
      install: [mkt("p@mkt"), { kind: "package", name: "q", spec: "github:x/q" }],
      uninstall: [mkt("z@mkt"), { kind: "package", name: "w", spec: "w@^1" }],
      nextManifest: { version: 1, marketplaces: [], plugins: [] },
    };
    const progress: string[] = [];
    const res = await applyPluginPlan(plan, cli, t => progress.push(t));
    expect(cliCalls).toEqual([
      ["plugin", "marketplace", "add", "o/r"],
      ["plugin", "install", "p@mkt"],
      ["plugin", "install", "github:x/q"],
      ["plugin", "uninstall", "--scope=user", "z@mkt"],
      ["plugin", "uninstall", "w"],
    ]);
    expect(res.installed).toEqual(["p@mkt", "pkg:q"]);
    expect(res.uninstalled).toEqual(["z@mkt", "pkg:w"]);
    expect(res.failed).toEqual([]);
    expect(progress[1]).toBe("installing p@mkt");
  });
});