import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginCli } from "./omp-cli";
import { PLUGIN_RETRY_MS } from "./paths";

export type PluginEntry =
  | { kind: "marketplace"; id: string }
  | { kind: "package"; name: string; spec: string };

export interface MarketplaceEntry {
  name: string;
  source: string;
}

export interface PluginManifest {
  version: 1;
  marketplaces: MarketplaceEntry[];
  plugins: PluginEntry[];
}

export function entryKey(e: PluginEntry): string {
  return e.kind === "marketplace" ? e.id : `pkg:${e.name}`;
}

export function serializeManifest(m: PluginManifest): string {
  const sorted: PluginManifest = {
    version: 1,
    marketplaces: [...m.marketplaces].sort((a, b) => a.name.localeCompare(b.name)),
    plugins: [...m.plugins].sort((a, b) => entryKey(a).localeCompare(entryKey(b))),
  };
  return JSON.stringify(sorted, null, 2) + "\n";
}

function isMarketplaceEntry(v: unknown): v is MarketplaceEntry {
  if (!v || typeof v !== "object") return false;
  return "name" in v && typeof v.name === "string" && "source" in v && typeof v.source === "string";
}

function isPluginEntry(v: unknown): v is PluginEntry {
  if (!v || typeof v !== "object" || !("kind" in v)) return false;
  if (v.kind === "marketplace") return "id" in v && typeof v.id === "string";
  if (v.kind === "package") {
    return "name" in v && typeof v.name === "string" && "spec" in v && typeof v.spec === "string";
  }
  return false;
}

export function parseManifest(text: string): PluginManifest | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || !("version" in raw) || raw.version !== 1) return undefined;
    if (!("marketplaces" in raw) || !("plugins" in raw)) return undefined;
    const { marketplaces, plugins } = raw;
    if (!Array.isArray(marketplaces) || !marketplaces.every(isMarketplaceEntry)) return undefined;
    if (!Array.isArray(plugins) || !plugins.every(isPluginEntry)) return undefined;
    return { version: 1, marketplaces, plugins };
  } catch {
    return undefined;
  }
}

export interface LocalPlugins {
  installed: Set<string>;
  exportable: Map<string, PluginEntry>;
  protectedKeys: Set<string>;
  marketplaces: MarketplaceEntry[];
  knownMarketplaceNames: Set<string>;
}

const SPEC_RE =
  /^(github:|gitlab:|bitbucket:|codeberg:|sourcehut:|srht:|git:|git\+|git@|https?:\/\/|ssh:\/\/)/;
const LOCAL_DEP_RE = /^(link|file|workspace|portal):/;

export function readLocalPlugins(opts: {
  pluginsDir: string;
  marketplacesFile: string;
}): LocalPlugins {
  const installed = new Set<string>();
  const exportable = new Map<string, PluginEntry>();
  const protectedKeys = new Set<string>();
  const marketplaces: MarketplaceEntry[] = [];
  const knownMarketplaceNames = new Set<string>();
  const localMarketplaceNames = new Set<string>();

  // 1. marketplace registry
  try {
    const raw: unknown = JSON.parse(readFileSync(opts.marketplacesFile, "utf8"));
    let list: unknown[] = [];
    if (raw && typeof raw === "object" && "marketplaces" in raw && Array.isArray(raw.marketplaces)) {
      list = raw.marketplaces;
    }
    for (const m of list) {
      if (!m || typeof m !== "object" || !("name" in m) || typeof m.name !== "string") continue;
      const name = m.name;
      knownMarketplaceNames.add(name);
      const sourceType = "sourceType" in m ? m.sourceType : undefined;
      const sourceUri = "sourceUri" in m ? m.sourceUri : undefined;
      if (sourceType === "local") {
        localMarketplaceNames.add(name);
      } else if (typeof sourceUri === "string") {
        marketplaces.push({ name, source: sourceUri });
      }
    }
  } catch {}

  // 2. installed_plugins.json: user-scope marketplace plugins
  const userScopeIds: string[] = [];
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(opts.pluginsDir, "installed_plugins.json"), "utf8"),
    );
    const pluginsObj =
      raw && typeof raw === "object" && "plugins" in raw ? raw.plugins : undefined;
    const entries: [string, unknown][] =
      pluginsObj && typeof pluginsObj === "object" ? Object.entries(pluginsObj) : [];
    for (const [id, list] of entries) {
      if (!Array.isArray(list)) continue;
      const hasUser = list.some(en => {
        if (!en || typeof en !== "object" || !("scope" in en)) return false;
        return en.scope === "user";
      });
      if (!hasUser) continue;
      installed.add(id);
      userScopeIds.push(id);
      const at = id.lastIndexOf("@");
      const mkt = at === -1 ? "" : id.slice(at + 1);
      if (localMarketplaceNames.has(mkt)) {
        protectedKeys.add(id);
      } else {
        exportable.set(id, { kind: "marketplace", id });
      }
    }
  } catch {}

  // 3. package.json dependencies: npm/git installs
  const depNames = new Set<string>();
  try {
    const raw: unknown = JSON.parse(readFileSync(join(opts.pluginsDir, "package.json"), "utf8"));
    const depsObj =
      raw && typeof raw === "object" && "dependencies" in raw ? raw.dependencies : undefined;
    const entries: [string, unknown][] =
      depsObj && typeof depsObj === "object" ? Object.entries(depsObj) : [];
    for (const [name, value] of entries) {
      depNames.add(name);
      const spec = String(value);
      const key = `pkg:${name}`;
      installed.add(key);
      if (LOCAL_DEP_RE.test(spec)) {
        protectedKeys.add(key);
      } else {
        exportable.set(key, {
          kind: "package",
          name,
          spec: SPEC_RE.test(spec) ? spec : `${name}@${spec}`,
        });
      }
    }
  } catch {}

  // 4. lockfile: bare names that are neither deps nor marketplace-plugin name parts
  //    came from `omp plugin link`; they are installed but never synced.
  const nameParts = new Set<string>();
  for (const id of userScopeIds) {
    const at = id.lastIndexOf("@");
    if (at !== -1) nameParts.add(id.slice(0, at));
  }
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(opts.pluginsDir, "omp-plugins.lock.json"), "utf8"),
    );
    const pluginsObj =
      raw && typeof raw === "object" && "plugins" in raw ? raw.plugins : undefined;
    const names: string[] =
      pluginsObj && typeof pluginsObj === "object" ? Object.keys(pluginsObj) : [];
    for (const name of names) {
      if (depNames.has(name) || nameParts.has(name)) continue;
      const key = `pkg:${name}`;
      installed.add(key);
      protectedKeys.add(key);
    }
  } catch {}

  return { installed, exportable, protectedKeys, marketplaces, knownMarketplaceNames };
}

export interface PluginPlan {
  addMarketplaces: MarketplaceEntry[];
  install: PluginEntry[];
  uninstall: PluginEntry[];
  nextManifest: PluginManifest;
}

export function planPlugins(opts: {
  remote: PluginManifest | undefined;
  lastManifest: PluginManifest | undefined;
  lastLocal: string[] | undefined;
  local: LocalPlugins;
  failed: Record<string, number>;
  now: number;
}): PluginPlan {
  const { remote, lastManifest, lastLocal, local, failed, now } = opts;
  const rByKey = new Map<string, PluginEntry>();
  for (const e of remote?.plugins ?? []) rByKey.set(entryKey(e), e);
  const lastByKey = new Map<string, PluginEntry>();
  for (const e of lastManifest?.plugins ?? []) lastByKey.set(entryKey(e), e);
  const l = local.installed;
  const lastLocalSet = lastLocal === undefined ? undefined : new Set(lastLocal);
  const localAdds =
    lastLocalSet === undefined ? new Set(l) : new Set([...l].filter(k => !lastLocalSet.has(k)));
  const localRemoves =
    lastLocalSet === undefined
      ? new Set<string>()
      : new Set(lastLocal.filter(k => !l.has(k)));

  const install: PluginEntry[] = [];
  for (const [key, e] of rByKey) {
    if (l.has(key) || localRemoves.has(key)) continue;
    const f = failed[key];
    if (f !== undefined && now - f < PLUGIN_RETRY_MS) continue;
    install.push(e);
  }

  const uninstall: PluginEntry[] = [];
  for (const key of lastByKey.keys()) {
    if (rByKey.has(key)) continue;
    if (!l.has(key)) continue;
    if (localAdds.has(key)) continue;
    if (local.protectedKeys.has(key)) continue;
    const e = lastByKey.get(key);
    if (e) uninstall.push(e);
  }

  const nextPlugins = new Map<string, PluginEntry>();
  for (const [key, e] of rByKey) {
    if (!localRemoves.has(key)) nextPlugins.set(key, e);
  }
  for (const key of localAdds) {
    if (nextPlugins.has(key)) continue;
    const e = local.exportable.get(key);
    if (e) nextPlugins.set(key, e);
  }

  const mktByName = new Map<string, MarketplaceEntry>();
  for (const m of remote?.marketplaces ?? []) mktByName.set(m.name, m);
  for (const m of local.marketplaces) {
    if (!mktByName.has(m.name)) mktByName.set(m.name, m);
  }

  const addMarketplaces = (remote?.marketplaces ?? []).filter(
    m => !local.knownMarketplaceNames.has(m.name),
  );

  return {
    addMarketplaces,
    install,
    uninstall,
    nextManifest: {
      version: 1,
      marketplaces: [...mktByName.values()],
      plugins: [...nextPlugins.values()],
    },
  };
}

export interface ApplyResult {
  installed: string[];
  uninstalled: string[];
  failed: { key: string; output: string }[];
}

export async function applyPluginPlan(
  plan: PluginPlan,
  cli: PluginCli,
  onProgress?: (text: string) => void,
): Promise<ApplyResult> {
  const installed: string[] = [];
  const uninstalled: string[] = [];
  const failed: { key: string; output: string }[] = [];

  for (const m of plan.addMarketplaces) {
    onProgress?.(`adding marketplace ${m.name}`);
    const r = await cli.run(["plugin", "marketplace", "add", m.source]);
    if (!r.ok) failed.push({ key: `marketplace:${m.name}`, output: r.output });
  }
  for (const e of plan.install) {
    const key = entryKey(e);
    onProgress?.(`installing ${key}`);
    const args =
      e.kind === "marketplace" ? ["plugin", "install", e.id] : ["plugin", "install", e.spec];
    const r = await cli.run(args);
    if (r.ok) installed.push(key);
    else failed.push({ key, output: r.output });
  }
  for (const e of plan.uninstall) {
    const key = entryKey(e);
    onProgress?.(`uninstalling ${key}`);
    const args =
      e.kind === "marketplace"
        ? ["plugin", "uninstall", "--scope=user", e.id]
        : ["plugin", "uninstall", e.name];
    const r = await cli.run(args);
    if (r.ok) uninstalled.push(key);
    else failed.push({ key, output: r.output });
  }

  return { installed, uninstalled, failed };
}