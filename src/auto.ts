import { PULL_INTERVAL_MS } from "./paths";

export interface AutoSyncDeps {
  fingerprint: () => Promise<string>;
  lastFetchAt: () => Promise<number | undefined>;
  cycle: (trigger: "local" | "periodic") => Promise<void>;
  now: () => number;
}

export class AutoSync {
  private lastFp: string | undefined;
  private running = false;
  private d: AutoSyncDeps;

  constructor(d: AutoSyncDeps) {
    this.d = d;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const fp = await this.d.fingerprint();
      const prev = this.lastFp;
      this.lastFp = fp;
      if (fp !== "" && fp === prev) {
        // Same dirty state on two consecutive ticks: push ~15-30 s after the last edit.
        await this.d.cycle("local");
      } else if (fp === "") {
        const last = await this.d.lastFetchAt();
        if (last === undefined || this.d.now() - last >= PULL_INTERVAL_MS) {
          await this.d.cycle("periodic");
        }
      }
    } finally {
      this.running = false;
    }
  }
}