import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isDarkWakeState,
  isUnattendedDarkWake,
  parseDarkWakeMode,
  parseRootDomainPowerState,
  powerGuardEnabled,
  withRefreshPowerGuard,
} from "../src/power.ts";

const FULL_WAKE_LAPTOP = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "IOPMUserTriggeredFullWake" = Yes
      "System Capabilities" = 15
      "AppleClamshellCausesSleep" = Yes
      "AppleClamshellState" = No
    }
`;

const DARK_WAKE_CLOSED_LID = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "IOPMUserTriggeredFullWake" = No
      "System Capabilities" = 9
      "AppleClamshellCausesSleep" = Yes
      "AppleClamshellState" = Yes
    }
`;

const DARK_WAKE_OPEN_LID = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "IOPMUserTriggeredFullWake" = No
      "System Capabilities" = 9
      "AppleClamshellCausesSleep" = Yes
      "AppleClamshellState" = No
    }
`;

const CLAMSHELL_EXTERNAL_MONITOR = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "IOPMUserTriggeredFullWake" = Yes
      "System Capabilities" = 15
      "AppleClamshellCausesSleep" = No
      "AppleClamshellState" = Yes
    }
`;

const DISPLAY_SLEEP_WHILE_AWAKE = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "IOPMUserTriggeredFullWake" = Yes
      "System Capabilities" = 13
      "AppleClamshellCausesSleep" = Yes
      "AppleClamshellState" = No
    }
`;

const HEADLESS_MAC_MINI = `
+-o IOPMrootDomain  <class IOPMrootDomain>
    {
      "System Capabilities" = 15
    }
`;

test("parseRootDomainPowerState reads capabilities and wake/clamshell flags", () => {
  assert.deepEqual(parseRootDomainPowerState(FULL_WAKE_LAPTOP), {
    systemCapabilities: 15,
    userTriggeredFullWake: true,
    appleClamshellState: false,
    appleClamshellCausesSleep: true,
  });
  assert.deepEqual(parseRootDomainPowerState(DARK_WAKE_CLOSED_LID), {
    systemCapabilities: 9,
    userTriggeredFullWake: false,
    appleClamshellState: true,
    appleClamshellCausesSleep: true,
  });
  assert.deepEqual(parseRootDomainPowerState(HEADLESS_MAC_MINI), {
    systemCapabilities: 15,
    userTriggeredFullWake: null,
    appleClamshellState: null,
    appleClamshellCausesSleep: null,
  });
});

test("isDarkWakeState distinguishes DarkWake from awake, clamshell display, display sleep and desktop", () => {
  assert.equal(isDarkWakeState(parseRootDomainPowerState(DARK_WAKE_CLOSED_LID)), true);
  assert.equal(isDarkWakeState(parseRootDomainPowerState(DARK_WAKE_OPEN_LID)), true);
  assert.equal(isDarkWakeState(parseRootDomainPowerState(FULL_WAKE_LAPTOP)), false);
  assert.equal(isDarkWakeState(parseRootDomainPowerState(CLAMSHELL_EXTERNAL_MONITOR)), false);
  assert.equal(isDarkWakeState(parseRootDomainPowerState(DISPLAY_SLEEP_WHILE_AWAKE)), false);
  assert.equal(isDarkWakeState(parseRootDomainPowerState(HEADLESS_MAC_MINI)), false);
});

test("isUnattendedDarkWake defers only for unattended non-TTY macOS DarkWake", () => {
  const base = {
    platform: "darwin" as const,
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    readRootDomain: () => DARK_WAKE_CLOSED_LID,
  };
  assert.equal(isUnattendedDarkWake(base), true);
  assert.equal(isUnattendedDarkWake({ ...base, platform: "linux" }), false);
  assert.equal(isUnattendedDarkWake({ ...base, env: { SSH_CONNECTION: "1 2 3 4" } }), false);
  assert.equal(isUnattendedDarkWake({ ...base, env: { SSH_TTY: "/dev/ttys001" } }), false);
  assert.equal(isUnattendedDarkWake({ ...base, stdinIsTTY: true }), false);
  assert.equal(isUnattendedDarkWake({ ...base, stdoutIsTTY: true }), false);
  assert.equal(isUnattendedDarkWake({ ...base, env: { MS_NO_POWER_GUARD: "1" } }), false);
  assert.equal(isUnattendedDarkWake({ ...base, readRootDomain: () => null }), false);
  assert.equal(isUnattendedDarkWake({ ...base, readRootDomain: () => FULL_WAKE_LAPTOP }), false);
});

test("parseDarkWakeMode parses sysctl vm.darkwake_mode output", () => {
  assert.equal(parseDarkWakeMode("0\n"), false);
  assert.equal(parseDarkWakeMode("1\n"), true);
  assert.equal(parseDarkWakeMode("  2  "), true);
  assert.equal(parseDarkWakeMode(""), null);
  assert.equal(parseDarkWakeMode("sysctl: unknown oid"), null);
});

test("isUnattendedDarkWake checks vm.darkwake_mode first and falls back to IOPMrootDomain", () => {
  const base = {
    platform: "darwin" as const,
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
  };

  // vm.darkwake_mode = 1 catches DarkWake even when IOPMrootDomain looks awake
  // (e.g. SleepDisabled=1 / stale IOPMUserTriggeredFullWake on Apple Silicon),
  // and short-circuits before calling ioreg.
  let ioregCalls = 0;
  assert.equal(
    isUnattendedDarkWake({
      ...base,
      readDarkWakeMode: () => "1\n",
      readRootDomain: () => {
        ioregCalls++;
        return FULL_WAKE_LAPTOP;
      },
    }),
    true,
  );
  assert.equal(ioregCalls, 0);

  // Interactive and SSH sessions still bypass vm.darkwake_mode.
  assert.equal(isUnattendedDarkWake({ ...base, stdinIsTTY: true, readDarkWakeMode: () => "1\n" }), false);
  assert.equal(
    isUnattendedDarkWake({ ...base, env: { SSH_CONNECTION: "1 2 3 4" }, readDarkWakeMode: () => "1\n" }),
    false,
  );

  // When vm.darkwake_mode is 0 or unavailable, fall back to IOPMrootDomain.
  assert.equal(
    isUnattendedDarkWake({ ...base, readDarkWakeMode: () => "0\n", readRootDomain: () => FULL_WAKE_LAPTOP }),
    false,
  );
  assert.equal(
    isUnattendedDarkWake({ ...base, readDarkWakeMode: () => "0\n", readRootDomain: () => DARK_WAKE_CLOSED_LID }),
    true,
  );
  assert.equal(
    isUnattendedDarkWake({ ...base, readDarkWakeMode: () => null, readRootDomain: () => DARK_WAKE_OPEN_LID }),
    true,
  );
  assert.equal(isUnattendedDarkWake({ ...base, readDarkWakeMode: () => "0\n" }), false);
  assert.equal(isUnattendedDarkWake({ ...base, readDarkWakeMode: () => null }), false);
});

test("powerGuardEnabled is off under NODE_TEST_CONTEXT unless test hooks are supplied", () => {
  assert.equal(powerGuardEnabled({ platform: "darwin", env: { NODE_TEST_CONTEXT: "child-v8" } }), false);
  assert.equal(
    powerGuardEnabled({ platform: "darwin", env: { NODE_TEST_CONTEXT: "child-v8" }, readDarkWakeMode: () => "0\n" }),
    true,
  );
  assert.equal(
    powerGuardEnabled({ platform: "darwin", env: { NODE_TEST_CONTEXT: "child-v8" }, readRootDomain: () => FULL_WAKE_LAPTOP }),
    true,
  );
});

test("withRefreshPowerGuard throws via onDarkWake without calling fn or caffeinate during DarkWake", async () => {
  let called = false;
  let caffStarted = false;
  class Deferred extends Error {}
  await assert.rejects(
    withRefreshPowerGuard(
      async () => {
        called = true;
        return "ok";
      },
      () => {
        throw new Deferred("darkwake");
      },
      {
        platform: "darwin",
        env: {},
        stdinIsTTY: false,
        stdoutIsTTY: false,
        readRootDomain: () => DARK_WAKE_CLOSED_LID,
        startCaffeinate: () => {
          caffStarted = true;
          return () => {};
        },
      },
    ),
    Deferred,
  );
  assert.equal(called, false);
  assert.equal(caffStarted, false);
});

test("withRefreshPowerGuard holds caffeinate across fn and always releases it on success or failure", async () => {
  let active = false;
  let sawActiveInFn = false;
  let released = 0;
  const opts = {
    platform: "darwin" as const,
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    readRootDomain: () => FULL_WAKE_LAPTOP,
    startCaffeinate: () => {
      active = true;
      return () => {
        active = false;
        released++;
      };
    },
  };

  const v = await withRefreshPowerGuard(
    async () => {
      sawActiveInFn = active;
      return 42;
    },
    () => {
      throw new Error("should not fire");
    },
    opts,
  );
  assert.equal(v, 42);
  assert.equal(sawActiveInFn, true);
  assert.equal(active, false);
  assert.equal(released, 1);

  await assert.rejects(
    withRefreshPowerGuard(
      async () => {
        throw new Error("boom");
      },
      () => {
        throw new Error("should not fire");
      },
      opts,
    ),
    /boom/,
  );
  assert.equal(active, false);
  assert.equal(released, 2);
});
