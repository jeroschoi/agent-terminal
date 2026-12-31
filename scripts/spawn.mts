// 시나리오: at CLI 로 워커 세션 띄우기. 격리 데몬(AT_PORT/AT_DATA_DIR)에서
//   1. at spawn -- <명령> : 데몬이 셸 기동 시 명령을 실행하고(injected=daemon) 명령이 끝난 뒤에도 셸이 살아 있다
//   2. AT_FORCE_FALLBACK=1 : 옛 데몬용 입력 주입 경로로도 같은 결과가 나온다
//   3. at spawn --worktree : 임시 repo 에서 worktree 를 만들고 그 안에서 셸이 뜬다
//   4. at list 에 보이고 at close 로 사라진다
//   5. at resume : 가짜 레지스트리(AT_CLAUDE_SESSIONS_DIR)에서 살아 있는 세션만 골라 `claude --resume <id>` 워크스페이스를 만든다
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SecureClient, localCredentials, strip, wait } from "./lib/client.mts";

const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };
const tsx = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const at = (args: string[], env: Record<string, string> = {}) =>
  JSON.parse(execFileSync(tsx, [path.join("scripts", "at.mts"), ...args], { env: { ...process.env, ...env }, encoding: "utf8" }).trim());

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "at-spawn-"));

// surface 에 붙어 마커가 보일 때까지 기다린 뒤, 셸이 살아 있는지 새 명령으로 확인한다.
async function probe(surfaceId: string, marker: string) {
  const c = await new SecureClient(localCredentials(), "spawn-probe").connect();
  c.send({ t: "surface.attach", surfaceId, cols: 100, rows: 30 });
  await c.next("surface.snapshot", 5000);
  const seen = () => strip((c.snap?.data ?? "") + (c.out[surfaceId] ?? ""));
  await c.until(() => seen().includes(marker), 25000).catch(() => undefined);
  const hasMarker = seen().includes(marker);
  // 명령 뒤에 다시 뜬 로그인 셸이 rc 를 읽는 동안 넣은 입력은 버려질 수 있으므로, 프롬프트($·%·#·>)가 보이고 출력이 800ms 잠잠해질 때까지 기다린 뒤 친다.
  let lastLen = -1, lastChange = Date.now();
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    const text = seen();
    if (text.length !== lastLen) { lastLen = text.length; lastChange = Date.now(); }
    else if (/[$%#>] $/.test(text) && Date.now() - lastChange > 800) break;
    await wait(100);
  }
  const alive = `ALIVE_${Math.floor(Math.random() * 1e6)}`;
  c.send({ t: "surface.input", surfaceId, data: `echo ${alive}\r` });
  await c.until(() => (c.out[surfaceId] ?? "").includes(alive), 15000).catch(() => undefined);
  const shellAlive = (c.out[surfaceId] ?? "").split(`echo ${alive}`).pop()!.includes(alive);
  c.close();
  return { hasMarker, shellAlive };
}

// 1. 데몬 경로
const m1 = `AT_SPAWN_${Date.now()}`;
const r1 = at(["spawn", "--cwd", scratch, "--name", "spawn-t1", "--", "echo", m1]);
check("spawn: daemon path (injected=daemon)", r1.injected === "daemon" && typeof r1.surfaceId === "string");
const p1 = await probe(r1.surfaceId, m1);
check("spawn: command output visible in surface", p1.hasMarker);
check("spawn: shell stays alive after command", p1.shellAlive);

// 2. 입력 주입 경로
const m2 = `AT_FALLBACK_${Date.now()}`;
const r2 = at(["spawn", "--cwd", scratch, "--name", "spawn-t2", "--", "echo", m2], { AT_FORCE_FALLBACK: "1" });
check("spawn: fallback path (injected=fallback)", r2.injected === "fallback");
const p2 = await probe(r2.surfaceId, m2);
check("spawn: fallback output visible", p2.hasMarker);

// 3. worktree
const repo = path.join(scratch, "repo");
fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
git("init", "-q", "-b", "main"); fs.writeFileSync(path.join(repo, "a.txt"), "a\n"); git("add", "."); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
const wtRoot = path.join(scratch, "worktrees");
const r3 = at(["spawn", "--cwd", repo, "--worktree", "at-wt-test", "--name", "spawn-t3", "--", "echo", "WT_OK"], { AT_WORKTREE_ROOT: wtRoot });
const wtDir = path.join(wtRoot, "at-wt-test");
check("spawn: worktree created at AT_WORKTREE_ROOT/<branch>", r3.cwd === wtDir && fs.existsSync(path.join(wtDir, "a.txt")));
check("spawn: branch exists in repo", git("branch", "--list", "at-wt-test").includes("at-wt-test"));
const r3b = at(["spawn", "--cwd", repo, "--worktree", "at-wt-test", "--name", "spawn-t3b", "--", "echo", "WT_AGAIN"], { AT_WORKTREE_ROOT: wtRoot });
check("spawn: existing worktree is reused", r3b.cwd === wtDir);

// 4. list / close
const rows = at(["list", "--json"]) as { workspaceId: string; name: string }[];
check("list: spawned workspaces listed", ["spawn-t1", "spawn-t2", "spawn-t3", "spawn-t3b"].every((n) => rows.some((r) => r.name === n)));
for (const r of [r1, r2, r3, r3b]) at(["close", r.workspaceId]);
await wait(300);
const after = at(["list", "--json"]) as { workspaceId: string }[];
check("close: workspaces removed", ![r1, r2, r3, r3b].some((r) => after.some((a) => a.workspaceId === r.workspaceId)));

// 5. resume — 살아 있는 pid(이 프로세스)·죽은 pid·필터를 가짜 레지스트리로 확인한다. 실제 claude 는 없는 세션이라 곧 종료되고 셸만 남는다.
const registry = path.join(scratch, "sessions");
fs.mkdirSync(registry);
const liveId = "11111111-2222-4333-8444-555555555555", deadId = "66666666-7777-4888-9999-000000000000";
fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: liveId, name: "resume-live", cwd: scratch, status: "idle" }));
fs.writeFileSync(path.join(registry, "999999.json"), JSON.stringify({ pid: 999999, sessionId: deadId, name: "resume-dead", cwd: scratch, status: "idle" }));
const env = { AT_CLAUDE_SESSIONS_DIR: registry };
const dry = at(["resume", "--dry-run"], env) as { resumed: { sessionId: string; command: string }[] };
check("resume: dry-run lists only the live session", dry.resumed.length === 1 && dry.resumed[0]!.sessionId === liveId && dry.resumed[0]!.command === `claude --resume ${liveId}`);
const dryDead = at(["resume", "--dry-run", "--include-dead", "resume-dead"], env) as { resumed: { sessionId: string }[] };
check("resume: --include-dead + name filter picks the dead entry", dryDead.resumed.length === 1 && dryDead.resumed[0]!.sessionId === deadId);
const r5 = at(["resume"], env) as { resumed: { name: string; workspaceId: string; surfaceId: string; injected: string }[] };
check("resume: workspace created via daemon path, named after the session", r5.resumed.length === 1 && r5.resumed[0]!.name === "resume-live" && r5.resumed[0]!.injected === "daemon");
const rows5 = at(["list", "--json"]) as { workspaceId: string; name: string }[];
check("resume: listed", rows5.some((r) => r.workspaceId === r5.resumed[0]!.workspaceId && r.name === "resume-live"));
at(["close", r5.resumed[0]!.workspaceId]);

fs.rmSync(scratch, { recursive: true, force: true });
console.log(results.every(Boolean) ? "SPAWN OK" : "SPAWN FAILED");
process.exit(results.every(Boolean) ? 0 : 1);
