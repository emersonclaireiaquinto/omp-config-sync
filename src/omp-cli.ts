import { existsSync } from "node:fs";
import { PLUGIN_CLI_TIMEOUT_MS } from "./paths";

export interface PluginCli {
  run(args: string[]): Promise<{ ok: boolean; output: string }>;
}

function ompCommand(): string[] {
  const p = process.argv[1];
  return p && existsSync(p) ? [process.execPath, p] : [process.execPath];
}

export function ompPluginCli(profile: string | undefined): PluginCli {
  return {
    async run(args: string[]): Promise<{ ok: boolean; output: string }> {
      const proc = Bun.spawn([...ompCommand(), ...args], {
        env: { ...process.env, OMP_PROFILE: profile ?? "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: PLUGIN_CLI_TIMEOUT_MS,
      });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const code = await proc.exited;
      return { ok: code === 0, output: `${out}${err}`.slice(-2000) };
    },
  };
}