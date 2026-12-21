// src/power.ts
//
// Protecting single-use rotating OAuth refresh tokens against macOS sleep and
// DarkWake.
//
// Both Anthropic and OpenAI rotate the refresh token on every exchange: the
// moment POST /v1/oauth/token reaches the provider, the old token on disk is
// dead and only the response body carries the new one. On macOS, a sleeping
// laptop wakes periodically into a 5–9 s DarkWake (TCP keepalive, Power Nap,
// maintenance) during which launchd StartInterval jobs fire — and then powerd
// forcibly returns the machine to Maintenance Sleep, powering down Wi-Fi and
// freezing the CPU regardless of PreventUserIdleSystemSleep assertions.
//
// Measured live (2026-12-03): a 5 s DarkWake on battery at 06:39 cut off all
// six parallel Claude poll-grant refreshes mid-flight. The provider consumed
// every refresh token and returned new ones that never reached disk, turning
// six healthy accounts into `invalid_grant` ("Refresh token not found or
// invalid") in one wake.
//
// Measured live again (2026-12-16 & 2026-12-21): on Apple Silicon with
// `SleepDisabled=1`, IOPMrootDomain's clamshell/full-wake properties alone did
// not trip during 5 s DarkWakes, letting four refreshed accounts get killed on
// 2026-12-16 at 05:13. In every DarkWake, powerd flips the kernel sysctl
// `vm.darkwake_mode` from 0 to 1 before launchd dispatches interval jobs, and
// keeps it 0 on every FullWake — so we check `vm.darkwake_mode` first and keep
// the IOPMrootDomain check as a fallback.
//
// Two-layer guard on macOS:
//   1. Refuse to start a rotating refresh during an unattended DarkWake, so
//      the refresh token stays untouched on disk until the Mac is actually
//      awake. Deferred as a transient error — never an auth failure.
//   2. When awake, hold a bounded `caffeinate -i` assertion across the refresh
//      POST and atomic write-back so idle sleep cannot cut in between them.
//
// Both layers are macOS-only, fail-open when OS tools are unavailable, and
// disable themselves under `NODE_TEST_CONTEXT` or `MS_NO_POWER_GUARD=1` (like
// src/update-check.ts) so unit tests never fork real `sysctl`/`ioreg`/`caffeinate`.

import { spawn, spawnSync } from "node:child_process";

/** `<IOKit/pwr_mgt/IOPM.h>`: graphics capability bit in IOPMrootDomain's
 *  "System Capabilities" bitmask. Set in FullWake, clear in DarkWake. */
export const K_IOPM_SYSTEM_CAPABILITY_GRAPHICS = 0x02;

const SYSCTL_TIMEOUT_MS = 1_000;
const IOREG_TIMEOUT_MS = 1_000;
/** Bounded idle-sleep assertion for a single refresh + write-back: well above
 *  POLL_TIMEOUT_MS (15 s) and guaranteed to expire even if the parent dies. */
const CAFFEINATE_TIMEOUT_S = 30;

/** Parse `/usr/sbin/sysctl -n vm.darkwake_mode`. XNU sets this integer to a
 *  non-zero value (1) when powerd enters DarkWake and resets it to 0 on
 *  FullWake. Returns null on empty or unparseable output (fail-open). */
export function parseDarkWakeMode(text: string): boolean | null {
  const m = text.trim().match(/^(\d+)$/);
  if (!m) return null;
  return Number(m[1]) > 0;
}

export type RootDomainPowerState = {
  systemCapabilities: number | null;
  userTriggeredFullWake: boolean | null;
  appleClamshellState: boolean | null;
  appleClamshellCausesSleep: boolean | null;
};

function parseBool(text: string, key: string): boolean | null {
  const m = text.match(new RegExp(`"${key}"\\s*=\\s*(Yes|No)\\b`));
  if (!m) return null;
  return m[1] === "Yes";
}

/** Parse the four power-state properties we read from `ioreg -rd1 -c IOPMrootDomain`. */
export function parseRootDomainPowerState(text: string): RootDomainPowerState {
  const capMatch = text.match(/"System Capabilities"\s*=\s*(0x[0-9a-fA-F]+|\d+)/);
  const caps = capMatch ? Number(capMatch[1]) : null;
  return {
    systemCapabilities: caps !== null && Number.isFinite(caps) ? caps : null,
    userTriggeredFullWake: parseBool(text, "IOPMUserTriggeredFullWake"),
    appleClamshellState: parseBool(text, "AppleClamshellState"),
    appleClamshellCausesSleep: parseBool(text, "AppleClamshellCausesSleep"),
  };
}

/**
 * True when IOPMrootDomain indicates a transient DarkWake where powerd will
 * force Maintenance Sleep within seconds:
 *   - lid closed with clamshell sleep active (excludes clamshell mode with an
 *     external display on AC, where `AppleClamshellCausesSleep` is No), OR
 *   - Graphics capability bit (0x02) clear AND the wake was not a
 *     user-triggered FullWake (excludes display sleep during an active session,
 *     where `IOPMUserTriggeredFullWake` remains Yes).
 */
export function isDarkWakeState(state: RootDomainPowerState): boolean {
  if (state.appleClamshellState === true && state.appleClamshellCausesSleep === true) return true;
  if (
    state.systemCapabilities !== null &&
    (state.systemCapabilities & K_IOPM_SYSTEM_CAPABILITY_GRAPHICS) === 0 &&
    state.userTriggeredFullWake === false
  ) {
    return true;
  }
  return false;
}

export type PowerGuardOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  readDarkWakeMode?: () => string | null;
  readRootDomain?: () => string | null;
  startCaffeinate?: () => (() => void) | null;
};

/** Whether the macOS power guard is active for this call. Off outside macOS,
 *  off when opted out via MS_NO_POWER_GUARD, and off under node:test unless a
 *  test supplies its own env/hooks. */
export function powerGuardEnabled(opts: PowerGuardOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return false;
  const env = opts.env ?? process.env;
  const off = env.MS_NO_POWER_GUARD;
  if (off && off !== "0") return false;
  if (env.NODE_TEST_CONTEXT && !opts.readDarkWakeMode && !opts.readRootDomain && !opts.startCaffeinate) return false;
  return true;
}

function readDarkWakeModeLive(): string | null {
  try {
    const r = spawnSync("/usr/sbin/sysctl", ["-n", "vm.darkwake_mode"], {
      encoding: "utf8",
      timeout: SYSCTL_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.error || r.status !== 0 || !r.stdout) return null;
    return r.stdout;
  } catch {
    return null;
  }
}

function readRootDomainLive(): string | null {
  try {
    const r = spawnSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPMrootDomain"], {
      encoding: "utf8",
      timeout: IOREG_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.error || r.status !== 0 || !r.stdout) return null;
    return r.stdout;
  } catch {
    return null;
  }
}

function startCaffeinateLive(): (() => void) | null {
  try {
    const child = spawn("/usr/bin/caffeinate", ["-i", "-t", String(CAFFEINATE_TIMEOUT_S)], {
      stdio: "ignore",
    });
    child.on("error", () => {
      /* best-effort: a missing binary never fails a refresh */
    });
    child.unref();
    return () => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
    };
  } catch {
    return null;
  }
}

/** True when a non-interactive, non-SSH process is running inside a macOS
 *  DarkWake. Fail-open: any probe error returns false so a missing tool never
 *  blocks a live refresh. */
export function isUnattendedDarkWake(opts: PowerGuardOptions = {}): boolean {
  if (!powerGuardEnabled(opts)) return false;
  const env = opts.env ?? process.env;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  const stdinIsTTY = opts.stdinIsTTY ?? Boolean(process.stdin?.isTTY);
  const stdoutIsTTY = opts.stdoutIsTTY ?? Boolean(process.stdout?.isTTY);
  if (stdinIsTTY || stdoutIsTTY) return false;

  // Primary: kernel DarkWake flag set directly by powerd (`vm.darkwake_mode`).
  // Avoid forking the live binary when a test stubs only the other probe.
  const readDarkWakeMode = opts.readDarkWakeMode ?? (opts.readRootDomain ? null : readDarkWakeModeLive);
  if (readDarkWakeMode) {
    const modeRaw = readDarkWakeMode();
    if (modeRaw !== null && parseDarkWakeMode(modeRaw) === true) return true;
  }

  // Fallback: IOPMrootDomain clamshell + capabilities check.
  const readRootDomain = opts.readRootDomain ?? (opts.readDarkWakeMode ? null : readRootDomainLive);
  if (!readRootDomain) return false;
  const raw = readRootDomain();
  if (!raw) return false;
  return isDarkWakeState(parseRootDomainPowerState(raw));
}

/**
 * Guard a single-use rotating credential refresh (HTTP POST + atomic disk
 * write-back) against macOS DarkWake and idle sleep.
 *
 * Calls `onDarkWake()` (which must throw a transient error) before touching
 * the network if the Mac is in an unattended DarkWake. Otherwise holds a
 * bounded `caffeinate -i` assertion for the duration of `fn`.
 */
export async function withRefreshPowerGuard<T>(
  fn: () => Promise<T>,
  onDarkWake: () => never,
  opts: PowerGuardOptions = {},
): Promise<T> {
  if (isUnattendedDarkWake(opts)) onDarkWake();
  if (!powerGuardEnabled(opts)) return await fn();
  const stop = (opts.startCaffeinate ?? startCaffeinateLive)();
  try {
    return await fn();
  } finally {
    stop?.();
  }
}
