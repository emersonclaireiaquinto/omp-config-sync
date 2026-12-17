import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { PluginManifest } from "./plugins";

export interface Paused {
  reason: "conflict" | "secret";
  at: number;
  files: string[];
  detail: string[];
}

export interface SyncState {
  version: 1;
  remoteUrl?: string;
  lastFetchAt?: number;
  lastSyncAt?: number;
  paused?: Paused;
  plugins?: {
    lastManifest?: PluginManifest;
    lastLocal?: string[];
    failed: Record<string, number>;
  };
}

export function readState(file: string): SyncState {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && "version" in raw && raw.version === 1) {
      return raw as SyncState; // version checked above
    }
    return { version: 1 };
  } catch {
    return { version: 1 };
  }
}

export function writeState(file: string, s: SyncState): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, file);
}