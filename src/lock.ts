import { open, readFile, unlink } from "node:fs/promises";
import { LOCK_STALE_MS } from "./paths";

async function isStale(lockFile: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(lockFile, "utf8");
  } catch {
    return true;
  }
  let j: { pid?: unknown; at?: unknown };
  try {
    j = JSON.parse(raw);
  } catch {
    return true;
  }
  const at = typeof j?.at === "number" ? j.at : 0;
  if (Date.now() - at > LOCK_STALE_MS) return true;
  const pid = typeof j?.pid === "number" ? j.pid : -1;
  if (pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

async function acquire(lockFile: string, attempt: number): Promise<boolean> {
  try {
    const fh = await open(lockFile, "wx");
    try {
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
    } finally {
      await fh.close();
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
    if (attempt >= 1) return false;
    if (!(await isStale(lockFile))) return false;
    try {
      await unlink(lockFile);
    } catch {}
    return acquire(lockFile, attempt + 1);
  }
}

async function release(lockFile: string): Promise<void> {
  try {
    const raw = await readFile(lockFile, "utf8");
    const j = JSON.parse(raw) as { pid?: unknown };
    if (j?.pid === process.pid) await unlink(lockFile);
  } catch {}
}

export async function withLock<T>(lockFile: string, fn: () => Promise<T>): Promise<T | "busy"> {
  if (!(await acquire(lockFile, 0))) return "busy";
  try {
    return await fn();
  } finally {
    await release(lockFile);
  }
}