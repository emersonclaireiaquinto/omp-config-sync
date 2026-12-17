import { join } from "node:path";

export const REMOTE = "origin";
export const BRANCH = "main";
export const MANIFEST_FILE = "synced-plugins.json";
export const TICK_MS = 15_000;
export const PULL_INTERVAL_MS = 300_000;
export const LOCK_STALE_MS = 600_000;
export const PLUGIN_RETRY_MS = 3_600_000;
export const GIT_TIMEOUT_MS = 30_000;
export const GIT_NET_TIMEOUT_MS = 120_000;
export const PLUGIN_CLI_TIMEOUT_MS = 300_000;

export interface SyncPaths {
  agentDir: string;
  stateDir: string;
  gitDir: string;
  lockFile: string;
  stateFile: string;
  backupsDir: string;
  manifestFile: string;
}

export function syncPaths(agentDir: string): SyncPaths {
  const stateDir = join(agentDir, ".config-sync");
  return {
    agentDir,
    stateDir,
    gitDir: join(stateDir, "repo.git"),
    lockFile: join(stateDir, "sync.lock"),
    stateFile: join(stateDir, "state.json"),
    backupsDir: join(stateDir, "backups"),
    manifestFile: join(agentDir, MANIFEST_FILE),
  };
}