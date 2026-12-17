import type { CycleResult, InitResult, SyncStatus } from "./sync";

export interface Report {
  text: string;
  level: "info" | "warning" | "error";
  dedupKey?: string;
}

export function notSetup(): Report {
  return { text: "config-sync: not set up. Run /config-sync init <git-url>.", level: "info" };
}

export function cycleReport(r: CycleResult, opts: { manual: boolean; agentDir: string }): Report[] {
  switch (r.kind) {
    case "not-initialized":
      return [notSetup()];
    case "busy":
      return opts.manual
        ? [{ text: "config-sync: another omp process is syncing; try again shortly.", level: "info" }]
        : [];
    case "retry":
      return [];
    case "paused": {
      if (!r.isNew && !opts.manual) return [];
      const text =
        r.paused.reason === "conflict"
          ? `config-sync paused: ${r.paused.files.join(", ")} changed here and on another machine. Run /config-sync resolve local to keep this machine's lines, or /config-sync resolve remote to take the other machine's.`
          : `config-sync paused: possible secret in ${r.paused.detail.join(", ")}. Move it to ${opts.agentDir}/.env and reference the variable name, or add "config-sync:allow" to that line, then run /config-sync resume.`;
      return [{ text, level: "error" }];
    }
    case "offline":
      return [
        {
          text: `config-sync: can't reach the remote (${r.error}). Will retry.`,
          level: "warning",
          dedupKey: "offline",
        },
      ];
    case "error":
      return [{ text: `config-sync error: ${r.error}`, level: "error", dedupKey: `error:${r.error}` }];
    case "ok": {
      const reps: Report[] = [];
      if (r.pulled.length > 0) {
        const shown = r.pulled.slice(0, 5).join(", ");
        const more = r.pulled.length > 5 ? ", …" : "";
        let text = `config-sync: pulled ${r.pulled.length} change(s): ${shown}${more}.`;
        if (r.pulled.some(p => p !== "config.yml" && p !== "config.yaml")) {
          text += " Restart omp to apply.";
        }
        reps.push({ text, level: "info" });
      }
      if (r.plugins.installed.length > 0 || r.plugins.uninstalled.length > 0) {
        const parts: string[] = [];
        if (r.plugins.installed.length > 0) parts.push(`installed ${r.plugins.installed.join(", ")}`);
        if (r.plugins.uninstalled.length > 0) parts.push(`removed ${r.plugins.uninstalled.join(", ")}`);
        reps.push({
          text: `config-sync: ${parts.join("; ")}. Restart omp to load plugin changes.`,
          level: "info",
        });
      }
      for (const f of r.plugins.failed) {
        reps.push({
          text: `config-sync: could not install ${f.key}: ${f.output.split("\n")[0]}`,
          level: "warning",
          dedupKey: `plugin:${f.key}`,
        });
      }
      if (opts.manual && reps.length === 0) {
        reps.push(
          r.pushed.length > 0
            ? { text: `config-sync: pushed ${r.pushed.length} change(s).`, level: "info" }
            : { text: "config-sync: up to date.", level: "info" },
        );
      }
      return reps;
    }
  }
}

export function initReport(
  r: InitResult,
  opts: { url: string; stateDir: string; agentDir: string },
): Report[] {
  if (r.kind === "already") {
    return [
      {
        text: `config-sync: already set up with ${r.remoteUrl}. Delete ${opts.stateDir} to start over.`,
        level: "warning",
      },
    ];
  }
  if (r.kind === "error") {
    return [{ text: `config-sync error: ${r.error}`, level: "error", dedupKey: `error:${r.error}` }];
  }
  let text = `config-sync: initialized with ${opts.url}.`;
  if (r.adopted.length > 0 && r.backupDir) {
    text += ` Took ${r.adopted.length} file(s) from the remote; previous local copies are in ${r.backupDir}. Restart omp to apply.`;
  }
  return [{ text, level: "info" }, ...cycleReport(r.cycle, { manual: true, agentDir: opts.agentDir })];
}

export function statusText(s: SyncStatus, agentDir: string): string[] {
  const lines: string[] = ["config-sync status"];
  lines.push(`remote: ${s.remoteUrl ?? "(none)"} (branch main)`);
  lines.push(`agent dir: ${agentDir}`);
  lines.push(`last sync: ${s.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString() : "never"}`);
  if (s.paused?.reason === "conflict") {
    lines.push(`state: paused (conflict): ${s.paused.files.join(", ")}`);
  } else if (s.paused?.reason === "secret") {
    lines.push(`state: paused (secret): ${s.paused.detail.join(", ")}`);
  } else {
    lines.push("state: ok");
  }
  lines.push(
    s.dirty.length === 0
      ? "local changes: none"
      : `local changes: ${s.dirty.length}: ${s.dirty.slice(0, 10).join(", ")}`,
  );
  lines.push(
    s.ahead !== undefined && s.behind !== undefined
      ? `ahead/behind: ${s.ahead}/${s.behind}`
      : "ahead/behind: unknown",
  );
  lines.push(
    s.notInstalledHere.length === 0
      ? "plugins not installed here: none"
      : `plugins not installed here: ${s.notInstalledHere.join(", ")}`,
  );
  return lines;
}