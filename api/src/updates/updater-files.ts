import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UpdateRunState } from '@supportmain/shared';

/** What the host's update service reports in status.json. */
export interface UpdaterStatus {
  runId: string;
  state: UpdateRunState;
  step: string;
  message: string;
  manual: boolean;
  /** When the service last reported, in seconds since 1970 (0 when not given). */
  updatedAt: number;
}

const STATES = new Set(['requested', 'running', 'succeeded', 'failed']);

/**
 * The folders shared with the host's update service. The API writes only `in/request.json`
 * (which version to move to); the service writes `out/status.json` and the `out/installed`
 * marker, and `out` is mounted read-only here, so a compromised API cannot touch files the
 * service writes. The API never runs anything itself, and the service re-checks the version
 * against git.
 */
export class UpdaterFiles {
  constructor(private readonly dir: string) {}

  /** The update service is set up on this server. */
  async installed(): Promise<boolean> {
    try {
      return (await stat(join(this.dir, 'out', 'installed'))).isFile();
    } catch {
      return false;
    }
  }

  async request(runId: string, version: string): Promise<void> {
    const dir = join(this.dir, 'in');
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.request-${randomUUID()}`);
    await writeFile(
      tmp,
      JSON.stringify({ runId, version, requestedAt: Math.floor(Date.now() / 1000) }),
      {
        mode: 0o666,
      },
    );
    await rename(tmp, join(dir, 'request.json'));
  }

  /** Takes back a request nobody picked up, so it can't run later by surprise. */
  async withdraw(): Promise<void> {
    await rm(join(this.dir, 'in', 'request.json'), { force: true });
  }

  /** The service's latest report, or null when there is none or it is not valid. */
  async status(): Promise<UpdaterStatus | null> {
    try {
      const raw = JSON.parse(
        await readFile(join(this.dir, 'out', 'status.json'), 'utf8'),
      ) as Record<string, unknown>;
      if (typeof raw.runId !== 'string' || !STATES.has(String(raw.state))) return null;
      return {
        runId: raw.runId,
        state: raw.state as UpdateRunState,
        step: String(raw.step ?? '').slice(0, 200),
        message: String(raw.message ?? '').slice(0, 4000),
        manual: raw.manual === true,
        updatedAt: Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : 0,
      };
    } catch {
      return null;
    }
  }
}
