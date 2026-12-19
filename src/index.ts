import os from "node:os";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile, getMarketplacesRegistryPath, getPluginsDir } from "@oh-my-pi/pi-utils";
import { AutoSync } from "./auto";
import { ompPluginCli } from "./omp-cli";
import { TICK_MS } from "./paths";
import * as report from "./report";
import { readState } from "./state";
import {
  createEnv,
  dirtyFingerprint,
  getStatus,
  initSync,
  isInitialized,
  resume,
  runCycle,
  type CycleResult,
  type InitResult,
  type SyncEnv,
} from "./sync";

interface Ui {
  notify(msg: string, level: "info" | "warning" | "error"): void;
}

function hhmm(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export default function configSync(pi: ExtensionAPI): void {
  let env: SyncEnv | undefined;
  let auto: AutoSync | undefined;
  let inFlight: Promise<unknown> | undefined;
  let timer: Timer | undefined; // global host timer handle, as used by pi-coding-agent itself
  let uiCtx: ExtensionContext | undefined;
  let notSetupNotified = false;
  let offlineActive = false;
  const seen = new Set<string>();

  function getEnv(): SyncEnv {
    if (!env) {
      env = createEnv({
        agentDir: getAgentDir(),
        hostname: os.hostname().replace(/\.local$/, ""),
        pluginsDir: getPluginsDir(),
        marketplacesFile: getMarketplacesRegistryPath(),
        cli: ompPluginCli(getActiveProfile()),
        onProgress: text => setStatus(`⇅ ${text}`),
      });
    }
    return env;
  }

  function setStatus(text: string | undefined): void {
    try {
      uiCtx?.ui.setStatus("config-sync", text);
    } catch {}
  }

  function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const existing = inFlight;
    if (existing) return existing as Promise<T>; // a concurrent caller shares this call's result
    const p = fn().finally(() => {
      if (inFlight === p) inFlight = undefined;
    });
    inFlight = p;
    return p;
  }

  function emit(rep: report.Report, ui?: Ui): void {
    if (rep.dedupKey === "offline") {
      if (offlineActive) return;
      offlineActive = true;
    } else if (rep.dedupKey) {
      if (seen.has(rep.dedupKey)) return;
      seen.add(rep.dedupKey);
    }
    ui?.notify(rep.text, rep.level);
  }

  function handleCycleResult(result: unknown, manual: boolean, ui?: Ui): void {
    if (!result || typeof result !== "object" || !("kind" in result) || typeof result.kind !== "string") {
      return;
    }
    if (result.kind === "ok") {
      if (!("pulled" in result) || !Array.isArray(result.pulled)) return; // foreign result, e.g. from init
      offlineActive = false;
    }
    if (result.kind === "retry") return;
    const e = getEnv();
    // kind checked above; ok results carry pulled
    const cycle = result as CycleResult;
    for (const rep of report.cycleReport(cycle, { manual, agentDir: e.paths.agentDir })) {
      emit(rep, ui);
    }
  }

  async function doCycle(
    opts: { resolve?: "local" | "remote" } | undefined,
    manual: boolean,
    ui?: Ui,
  ): Promise<void> {
    const e = getEnv();
    if (!isInitialized(e)) {
      if (manual) emit(report.notSetup(), ui);
      return;
    }
    setStatus("⇅ …");
    const result = await runExclusive(() => runCycle(e, opts ?? {}));
    if (result.kind === "ok") {
      const s = readState(e.paths.stateFile);
      setStatus(s.lastSyncAt ? `⇅ ${hhmm(s.lastSyncAt)}` : "⇅ ok");
    } else if (result.kind === "paused") {
      setStatus("⇅ paused");
    } else if (result.kind === "offline") {
      setStatus("⇅ offline");
    }
    handleCycleResult(result, manual, ui);
  }

  function startAuto(ctx: ExtensionContext): void {
    uiCtx = ctx;
    const e = getEnv();
    if (!auto) {
      auto = new AutoSync({
        fingerprint: () => dirtyFingerprint(e),
        lastFetchAt: async () => readState(e.paths.stateFile).lastFetchAt,
        cycle: async () => {
          if (!isInitialized(e)) return;
          await doCycle(undefined, false, ctx.ui);
        },
        now: () => Date.now(),
      });
    }
    if (timer !== undefined) ctx.clearTimer(timer);
    timer = ctx.setInterval(() => {
      void auto?.tick();
    }, TICK_MS);
    if (!isInitialized(e)) {
      if (!notSetupNotified) {
        notSetupNotified = true;
        ctx.ui.notify(report.notSetup().text, "info");
      }
    } else {
      // Not awaited, so startup is never blocked.
      ctx.setTimeout(() => {
        void doCycle(undefined, false, ctx.ui);
      }, 1_000);
    }
  }

  pi.on("session_start", (_e, ctx) => {
    if (ctx.agent.kind === "main" && ctx.mode === "tui") startAuto(ctx);
  });

  pi.on("session_shutdown", (_e, ctx) => {
    if (ctx.agent.kind === "main") {
      timer = undefined;
      uiCtx = undefined;
    }
  });

  pi.registerCommand("config-sync", {
    description: "Sync omp config with a git repo: init <url> | status | now | resolve local|remote | resume",
    getArgumentCompletions(prefix: string) {
      const entries = [
        { value: "init ", label: "init <url>", description: "Initialize sync with a git repo" },
        { value: "status", label: "status", description: "Show sync status" },
        { value: "now", label: "now", description: "Sync now" },
        { value: "resolve local", label: "resolve local", description: "Keep this machine's lines in a conflict" },
        { value: "resolve remote", label: "resolve remote", description: "Take the other machine's lines in a conflict" },
        { value: "resume", label: "resume", description: "Resume after a pause" },
      ];
      return entries.filter(e => e.value.startsWith(prefix));
    },
    async handler(args: string, ctx: ExtensionCommandContext) {
      const e = getEnv();
      const trimmed = (args ?? "").trim();
      const [sub, ...rest] = trimmed === "" ? ([] as string[]) : trimmed.split(/\s+/);
      if (sub === undefined || sub === "status") {
        if (!isInitialized(e)) {
          ctx.ui.notify(report.notSetup().text, "info");
          return;
        }
        const s = await getStatus(e);
        ctx.ui.notify(report.statusText(s, e.paths.agentDir).join("\n"), "info");
        return;
      }
      if (sub === "init") {
        const url = rest.join(" ");
        if (url === "") {
          ctx.ui.notify("Usage: /config-sync init <git-url>", "warning");
          return;
        }
        const r: unknown = await runExclusive(() => initSync(e, url));
        const ir = r as InitResult; // runExclusive shares the in-flight result, so the kind may be a cycle's
        if (
          r &&
          typeof r === "object" &&
          "kind" in r &&
          (ir.kind === "already" || (ir.kind === "ok" && "adopted" in r && Array.isArray(ir.adopted)))
        ) {
          for (const rep of report.initReport(ir, {
            url,
            stateDir: e.paths.stateDir,
            agentDir: e.paths.agentDir,
          })) {
            emit(rep, ctx.ui);
          }
          if (ctx.agent.kind === "main" && ctx.mode === "tui") startAuto(ctx);
        } else {
          handleCycleResult(r, true, ctx.ui);
        }
        return;
      }
      if (sub === "now") {
        await doCycle(undefined, true, ctx.ui);
        return;
      }
      if (sub === "resolve") {
        const mode = rest[0];
        if (mode !== "local" && mode !== "remote") {
          ctx.ui.notify("Usage: /config-sync resolve local|remote", "warning");
          return;
        }
        if (!isInitialized(e)) {
          ctx.ui.notify(report.notSetup().text, "info");
          return;
        }
        const s = readState(e.paths.stateFile);
        if (!s.paused || s.paused.reason !== "conflict") {
          ctx.ui.notify("config-sync: nothing to resolve.", "info");
          return;
        }
        await doCycle({ resolve: mode }, true, ctx.ui);
        return;
      }
      if (sub === "resume") {
        if (!isInitialized(e)) {
          ctx.ui.notify(report.notSetup().text, "info");
          return;
        }
        setStatus("⇅ …");
        const result = await runExclusive(() => resume(e));
        if (result.kind === "ok") {
          const s = readState(e.paths.stateFile);
          setStatus(s.lastSyncAt ? `⇅ ${hhmm(s.lastSyncAt)}` : "⇅ ok");
        } else if (result.kind === "paused") {
          setStatus("⇅ paused");
        } else if (result.kind === "offline") {
          setStatus("⇅ offline");
        }
        handleCycleResult(result, true, ctx.ui);
        return;
      }
      ctx.ui.notify(
        "Usage: /config-sync init <url> | status | now | resolve local|remote | resume",
        "warning",
      );
    },
  });
}