// test/codex-writer-lock.test.ts
//
// The writer-lock probe against REAL flocks. Codex takes its conversation
// lock with Rust's `File::try_lock`, which is `flock(2)` on every Unix, so a
// Perl child holding `flock(LOCK_EX)` on the same file is the same lock a
// Codex writer holds — not a model of it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  probeConversation,
  probeWriterLock,
  holdsWriterLock,
  holdingPane,
  lockCardMeansReadOnly,
  paneHolding,
  parsePanes,
  parseParents,
  viewCommand,
  writerLockHolders,
  showsLockCard,
  waitForWriterRelease,
  writerLockDirs,
} from "../src/codex-writer-lock.ts";

const ID = "01a10951-a81b-7a52-9a37-6c3f1d1f0c11";

function lockDir(): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "ms-wlock-")), "thread-writer-locks");
  mkdirSync(dir);
  writeFileSync(path.join(dir, ".coordination.lock"), "");
  return dir;
}

/** A process holding `flock(LOCK_EX)` on `file` until it is killed. Resolves
 *  once the lock is really held (the child says so on stdout). */
async function holdLock(t: TestContext, file: string): Promise<() => Promise<void>> {
  const child = spawn("perl", ["-e", 'use Fcntl ":flock"; open(F, "<", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $|=1; print "held\\n"; sleep 60', file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
  });
  return async () => {
    child.kill("SIGKILL");
    await gone;
  };
}

test("a conversation with no lock file is free, and the probe creates none", () => {
  const dir = lockDir();
  assert.equal(probeWriterLock(dir, ID), "free");
  assert.equal(existsSync(path.join(dir, `${ID}.lock`)), false, "the probe never creates the conversation's lock");
});

test("a lock file nobody holds is free: a crashed writer leaves the file, not the lock", () => {
  const dir = lockDir();
  writeFileSync(path.join(dir, `${ID}.lock`), "");
  assert.equal(probeWriterLock(dir, ID), "free");
});

test("a held lock is held, and free the moment its holder exits — however it exits", async (t) => {
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  const release = await holdLock(t, file);
  assert.equal(probeWriterLock(dir, ID), "held");
  assert.equal(probeWriterLock(dir, "01a10951-0000-7000-8000-000000000000"), "free", "another conversation's lock is not this one's");
  await release(); // SIGKILL: no cleanup ran, the kernel dropped the flock
  assert.equal(probeWriterLock(dir, ID), "free");
});

test("a directory with no coordination lock has never had a writer: still answerable", () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "ms-wlock-")), "thread-writer-locks");
  mkdirSync(dir);
  assert.equal(probeWriterLock(dir, ID), "free");
});

test("an id that is not a plain name is never turned into a path", () => {
  const dir = lockDir();
  assert.equal(probeWriterLock(dir, "../escape"), "unknown");
  assert.equal(probeWriterLock(dir, ".coordination"), "unknown");
  assert.equal(probeWriterLock(dir, ""), "unknown");
});

test("no Perl on PATH is unknown, never free", (t) => {
  const was = process.env.PATH;
  t.after(() => { process.env.PATH = was; });
  process.env.PATH = mkdtempSync(path.join(tmpdir(), "ms-empty-path-"));
  assert.equal(probeWriterLock(lockDir(), ID), "unknown");
});

test("the homes' lock directories are read through their links, once each", () => {
  const base = mkdtempSync(path.join(tmpdir(), "ms-wlock-base-"));
  const shared = path.join(base, "thread-writer-locks");
  mkdirSync(shared);
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  const c = path.join(base, "c");
  const none = path.join(base, "none");
  for (const h of [a, b, c, none]) mkdirSync(h);
  symlinkSync(shared, path.join(a, "thread-writer-locks"));
  symlinkSync(shared, path.join(b, "thread-writer-locks"));
  mkdirSync(path.join(c, "thread-writer-locks")); // a home that never got linked
  assert.deepEqual(
    writerLockDirs([a, b, c, none]).sort(),
    [realpathSync(shared), realpathSync(path.join(c, "thread-writer-locks"))].sort(),
  );
});

test("held in ANY of the directories is held", async (t) => {
  const one = lockDir();
  const two = lockDir();
  writeFileSync(path.join(two, `${ID}.lock`), "");
  const release = await holdLock(t, path.join(two, `${ID}.lock`));
  assert.equal(probeConversation([one, two], ID), "held");
  await release();
  assert.equal(probeConversation([one, two], ID), "free");
});

test("the wait returns as soon as the holder lets go", async (t) => {
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  const release = await holdLock(t, file);
  setTimeout(() => void release(), 300);
  const t0 = performance.now();
  assert.equal(await waitForWriterRelease([dir], ID, 10_000, 50), "free");
  const took = performance.now() - t0;
  assert.ok(took >= 250 && took < 5_000, `waited ${took}ms`);
});

test("the wait gives up at its budget and says the lock is still held", async (t) => {
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  await holdLock(t, file);
  assert.equal(await waitForWriterRelease([dir], ID, 300, 50), "held");
});

test("the lock card and the read-only refusal are both recognised; an ordinary screen is not", () => {
  assert.equal(showsLockCard("🔒 This conversation is open in another app — Close it there and press R to continue here"), true);
  assert.equal(showsLockCard("■ This conversation is read-only or unavailable; no operation was sent."), true);
  assert.equal(showsLockCard("❯ ship it\n\n  Done.\n\n❯ "), false);
  assert.equal(showsLockCard("You've hit your usage limit."), false);
});

test("holdsWriterLock: a process with the conversation's lock open is its writer; one without it is not", async (t) => {
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  const child = spawn("perl", ["-e", 'use Fcntl ":flock"; open(F, "<", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $|=1; print "held\\n"; sleep 60', file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  assert.equal(holdsWriterLock(child.pid!, ID), true);
  assert.equal(holdsWriterLock(process.pid, ID), false, "this test process never opened it");
  assert.equal(holdsWriterLock(child.pid!, "01a10951-0000-7000-8000-000000000000"), false, "another conversation's lock is not this one");
});

test("lockCardMeansReadOnly: the card counts only when the pane's process is not the writer", async (t) => {
  const card = "🔒 This conversation is open in another app — Close it there and press R to continue here";
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  const child = spawn("perl", ["-e", 'use Fcntl ":flock"; open(F, "<", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $|=1; print "held\\n"; sleep 60', file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  assert.equal(lockCardMeansReadOnly(card, child.pid!, ID), false, "the writer showing the words in its history");
  assert.equal(lockCardMeansReadOnly(card, process.pid, ID), true, "a TUI without the lock showing the card");
  assert.equal(lockCardMeansReadOnly(card, null, ID), true, "no pid: the screen decides");
  assert.equal(lockCardMeansReadOnly(card, child.pid!, null), true, "no conversation id: the screen decides");
  assert.equal(lockCardMeansReadOnly("› ", process.pid, ID), false, "no card, nothing to decide");
});

// --- Which tmux pane holds it ----------------------------------------------------
//
// A conversation held by a TUI in a tmux pane will not be let go in 75 s:
// the human has to see WHERE it is open. The holder's pid (or an ancestor:
// a pane's process is usually a shell, or `ms _exec`, above codex) is matched
// against `#{pane_pid}`. The process table and pane list here are fakes.

const PANES = [
  "4100 main:0 %1",
  "4200 work:3 %7",
  "4300 my work:12 %9", // a session name with a space
].join("\n") + "\n";

test("parsePanes reads `#{pane_pid} #{session_name}:#{window_index} #{pane_id}` lines, spaces in names and all", () => {
  assert.deepEqual(parsePanes(PANES), [
    { pid: 4100, session: "main", window: "0", paneId: "%1" },
    { pid: 4200, session: "work", window: "3", paneId: "%7" },
    { pid: 4300, session: "my work", window: "12", paneId: "%9" },
  ]);
  assert.deepEqual(parsePanes("garbage\n\nx main:0 %1\n12 nowindow %2\n"), [], "a line that is not a pane is skipped");
});

test("parseParents reads `ps -A -o pid=,ppid=`", () => {
  assert.deepEqual([...parseParents("  1     0\n 4200     1\n 4201  4200\nbad line\n").entries()], [[1, 0], [4200, 1], [4201, 4200]]);
});

test("paneHolding matches the holder itself, or its nearest ancestor that is a pane", () => {
  const panes = parsePanes(PANES);
  // pane 4200 (a shell) -> 4201 (ms _exec) -> 4202 (codex, the holder)
  const parents = new Map([[4202, 4201], [4201, 4200], [4200, 1], [1, 0], [5000, 1]]);
  assert.equal(paneHolding([4202], parents, panes)?.paneId, "%7", "through two ancestors");
  assert.equal(paneHolding([4300], parents, panes)?.paneId, "%9", "the pane's own process");
  assert.equal(paneHolding([5000], parents, panes), null, "a background server under launchd is in no pane");
  assert.equal(paneHolding([5000, 4202], parents, panes)?.paneId, "%7", "any holder that is in a pane");
  assert.equal(paneHolding([], parents, panes), null);
  // A cycle in a racing process table must not hang.
  assert.equal(paneHolding([7], new Map([[7, 8], [8, 7]]), panes), null);
});

test("viewCommand opens a grouped view that moves no other client", () => {
  const [, work, spaced] = parsePanes(PANES);
  assert.equal(
    viewCommand(work!, "ms-view-01a10951", null),
    "tmux new-session -t work -s ms-view-01a10951 \\; set-option destroy-unattached on \\; select-window -t :3",
  );
  // `-t :<window>` (the new view's own window), never `-t <session>:<window>`,
  // which would switch every client attached to that session.
  assert.doesNotMatch(viewCommand(work!, "v", null), /select-window -t work:/);
  assert.equal(
    viewCommand(spaced!, "v", "/tmp/my sock"),
    "tmux -S '/tmp/my sock' new-session -t 'my work' -s v \\; set-option destroy-unattached on \\; select-window -t :12",
  );
});

test("holdingPane searches each server's panes in order and says which server it was on", () => {
  const parents = new Map([[4202, 4200], [4200, 1]]);
  const servers = [
    { socket: null, panes: "4100 main:0 %1\n" },
    { socket: "/tmp/tmux-501/other", panes: PANES },
  ];
  const found = holdingPane({ holders: () => [4202], parents: () => parents, servers: () => servers });
  assert.deepEqual(found, { pane: { pid: 4200, session: "work", window: "3", paneId: "%7" }, socket: "/tmp/tmux-501/other" });
  assert.equal(holdingPane({ holders: () => [], parents: () => { throw new Error("not asked"); }, servers: () => servers }), null, "no holder: nothing more is asked");
  assert.equal(holdingPane({ holders: () => [5000], parents: () => new Map([[5000, 1]]), servers: () => servers }), null);
});

test("writerLockHolders names the process that holds a conversation's lock file open", async (t) => {
  const dir = lockDir();
  const file = path.join(dir, `${ID}.lock`);
  writeFileSync(file, "");
  assert.deepEqual(writerLockHolders([dir], ID), [], "nobody has it open");
  const child = spawn("perl", ["-e", 'use Fcntl ":flock"; open(F, "<", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $|=1; print "held\\n"; sleep 60', file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
  assert.deepEqual(writerLockHolders([dir], ID), [child.pid]);
  assert.deepEqual(writerLockHolders([dir], "../escape"), [], "an id that is not one names no file");
});
