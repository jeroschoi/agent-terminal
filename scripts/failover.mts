// 시나리오: 한도 자동 전환. 격리 데몬에서 돌리고 모델 호출은 없다. 데몬과 테스트에 같은 값을 준다:
//   AT_PORT=7421 AT_DATA_DIR=<scratch>/at AT_CLAUDE_JSON=<scratch>/claude.json AT_CLAUDE_SESSIONS_DIR=<scratch>/sessions
//   AT_FAILOVER_CLAUDE_CMD='echo FAKE_CLAUDE'   (셸에 입력되는 resume 명령을 가짜로 바꾼다)
//   AT_DAEMON_LOG=<데몬 stdout 파일>             (있으면 판정 사유까지 확인한다)
// 가짜 claude = 워크스페이스 셸 아래의 sleep 프로세스 + 세션 레지스트리 파일. hook 은 테스트가 직접 POST 한다.
//   1. 전환이 꺼진 워크스페이스는 한도 소진 hook 을 받아도 아무것도 하지 않는다
//   2. 켠 뒤에도 일시적인 429(not your usage limit)는 전환하지 않는다
//   3. 한도 소진이면: claude 종료 → 대화 기록(+같은 이름 디렉토리) 복사 → 잔량이 가장 많은 계정으로 resume 입력 → 워크스페이스 계정 변경
//      잔량이 최소 잔량(30%) 미만인 계정(기본 계정 10%)은 고르지 않는다
//   4. 같은 세션이 다시 막히면 세션당 최대 횟수(1)에 걸려 전환하지 않는다
import fs from "node:fs";
import path from "node:path";
import { SecureClient, localCredentials, DATA_DIR, PORT, strip, wait } from "./lib/client.mts";

type Ws = { id: string; claudeAccount: string | null; failover?: boolean; surfaces: { id: string; agent: { pid: number; sessionId: string } | null }[] };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const defaultJson = process.env.AT_CLAUDE_JSON;
const sessionsDir = process.env.AT_CLAUDE_SESSIONS_DIR;
if (!defaultJson || !sessionsDir || !process.env.AT_FAILOVER_CLAUDE_CMD) { console.error("AT_CLAUDE_JSON · AT_CLAUDE_SESSIONS_DIR · AT_FAILOVER_CLAUDE_CMD 를 격리 데몬과 같은 값으로 주세요"); process.exit(2); }
const daemonLog = process.env.AT_DAEMON_LOG;
const scratch = path.dirname(defaultJson);
const projectCwd = path.join(scratch, "proj");
fs.mkdirSync(projectCwd, { recursive: true });
fs.mkdirSync(sessionsDir, { recursive: true });

const c = await new SecureClient(localCredentials(), "failover-test").connect();
const ws = (id: string) => (c.state as Ws[]).find((w) => w.id === id)!;
const accountDir = (name: string) => path.join(DATA_DIR, "claude-accounts", name);
const usage = (percent: number) => ({ cachedUsageUtilization: { fetchedAtMs: Date.now(), utilization: { limits: [{ kind: "session", percent, severity: percent >= 100 ? "critical" : "normal", resets_at: new Date(Date.now() + 3600_000).toISOString() }] } } });
const writeUsage = (file: string, percent: number) => fs.writeFileSync(file, JSON.stringify(usage(percent)));
const decisions = () => (daemonLog ? fs.readFileSync(daemonLog, "utf8").split("\n").filter((l) => l.includes('"failover decision"')).map((l) => JSON.parse(l).outcome as string) : []);

// 계정 둘(fa=지금 쓰는 계정, fb=넘겨받을 계정) + 잔량: 기본 10% · fa 0% · fb 60%
c.send({ t: "accounts.create", name: "fa" });
c.send({ t: "accounts.create", name: "fb" });
await c.until(() => ["fa", "fb"].every((n) => fs.existsSync(accountDir(n))), 5000);
writeUsage(defaultJson, 90);
writeUsage(path.join(accountDir("fa"), ".claude.json"), 100);
writeUsage(path.join(accountDir("fb"), ".claude.json"), 40);
await c.until((x) => x.events.some((e) => e.t === "claude.usage" && e.accounts.some((a) => a.account === "fb" && a.limits[0]?.percent === 40)), 10000);

const base = c.events.length;
c.send({ t: "workspace.create", cwd: projectCwd, name: "failover-t", claudeAccount: "fa" });
const created = await c.nextFrom(base, "workspace.created", 10000);
await c.until(() => !!(c.state as Ws[] | null)?.some((w) => w.id === created.workspaceId));
const surfaceId = ws(created.workspaceId).surfaces[0]!.id;
c.send({ t: "surface.attach", surfaceId, cols: 200, rows: 40 });
await c.next("surface.snapshot");
await wait(800);
check("new workspace starts with failover off", ws(created.workspaceId).failover === false);

// 가짜 claude 를 띄우고 레지스트리에 올려 surface 에 붙게 한다.
const sessionId = "f41f0ae5-0000-4000-8000-00000000000a";
async function startFakeClaude(tag: string): Promise<number> {
  c.send({ t: "surface.input", surfaceId, data: `sh -c 'echo FAKEPID_${tag}=$$; exec sleep 600'\r` });
  await c.until((x) => new RegExp(`FAKEPID_${tag}=(\\d+)`).test(strip(x.out[surfaceId] ?? "")), 5000);
  const pid = Number(strip(c.out[surfaceId]!).match(new RegExp(`FAKEPID_${tag}=(\\d+)`))![1]);
  fs.writeFileSync(path.join(sessionsDir!, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: projectCwd, status: "idle", updatedAt: Date.now() }));
  await c.until(() => ws(created.workspaceId).surfaces[0]!.agent?.pid === pid, 15000);
  return pid;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const projectDir = projectCwd.replace(/[^A-Za-z0-9]/g, "-");
const srcDir = path.join(accountDir("fa"), "projects", projectDir);
fs.mkdirSync(path.join(srcDir, sessionId, "subagents"), { recursive: true });
const transcript = path.join(srcDir, `${sessionId}.jsonl`);
fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "암호는 보라색-코끼리-42" } }) + "\n");
fs.writeFileSync(path.join(srcDir, sessionId, "subagents", "agent-1.jsonl"), "{}\n");
const post = (message: string) => fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${surfaceId}&pid=${process.pid}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ hook_event_name: "StopFailure", session_id: sessionId, transcript_path: transcript, cwd: projectCwd, error: "rate_limit", last_assistant_message: message }),
});
const LIMIT = "You've hit your session limit · resets 11:13pm (Asia/Seoul)";
const TEMPORARY = "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited";

// 1. 꺼져 있으면 아무것도 하지 않는다
let pid = await startFakeClaude("A");
check("StopFailure accepted (204)", (await post(LIMIT)).status === 204);
await wait(1500);
check("failover off: claude keeps running and account stays fa", alive(pid) && ws(created.workspaceId).claudeAccount === "fa");

// 2. 켠 뒤 일시적인 429 는 전환하지 않는다
c.send({ t: "workspace.failover", workspaceId: created.workspaceId, enabled: true });
await c.until(() => ws(created.workspaceId).failover === true, 5000);
check("workspace.failover turns it on (state)", ws(created.workspaceId).failover === true);
await post(TEMPORARY);
await wait(1500);
check("temporary 429 does not switch", alive(pid) && ws(created.workspaceId).claudeAccount === "fa");

// 3. 한도 소진이면 fb 로 넘긴다
await post(LIMIT);
await c.until(() => ws(created.workspaceId).claudeAccount === "fb", 15000).catch(() => undefined);
check("usage limit: workspace account switched to fb (highest remaining, default 10% skipped)", ws(created.workspaceId).claudeAccount === "fb");
check("old claude process was stopped", !alive(pid));
const dstDir = path.join(accountDir("fb"), "projects", projectDir);
check("transcript copied into fb projects dir", fs.readFileSync(path.join(dstDir, `${sessionId}.jsonl`), "utf8").includes("보라색-코끼리-42"));
check("session side dir (subagents) copied too", fs.existsSync(path.join(dstDir, sessionId, "subagents", "agent-1.jsonl")));
await c.until((x) => strip(x.out[surfaceId] ?? "").includes(`FAKE_CLAUDE --resume ${sessionId}`), 5000).catch(() => undefined);
const screen = strip(c.out[surfaceId] ?? "");
check("resume command typed with the session id and continue prompt", screen.includes(`FAKE_CLAUDE --resume ${sessionId} 직전 턴이`));
c.send({ t: "surface.input", surfaceId, data: "echo CFG=$CLAUDE_CONFIG_DIR\r" });
await c.until((x) => strip(x.out[surfaceId] ?? "").includes(`CFG=${accountDir("fb")}`), 5000).catch(() => undefined);
check("shell now exports fb CLAUDE_CONFIG_DIR", strip(c.out[surfaceId] ?? "").includes(`CFG=${accountDir("fb")}`));

// 4. 같은 세션이 다시 막히면 최대 횟수(1)에 걸린다 — fa 잔량을 80% 로 올려 대상이 있는 상태에서 확인한다
writeUsage(path.join(accountDir("fa"), ".claude.json"), 20);
await c.until((x) => x.events.some((e) => e.t === "claude.usage" && e.accounts.some((a) => a.account === "fa" && a.limits[0]?.percent === 20)), 10000);
pid = await startFakeClaude("B");
await post(LIMIT);
await wait(1500);
check("second limit on the same session: no switch (max 1 per session)", alive(pid) && ws(created.workspaceId).claudeAccount === "fb");
if (daemonLog) {
  const got = decisions();
  console.log("decisions", got);
  check("decision reasons: disabled → not-usage-limit → switched:fb → max-switches", JSON.stringify(got) === JSON.stringify(["disabled", "not-usage-limit", "switched:fb", "max-switches"]));
}

process.kill(pid, "SIGTERM");
c.send({ t: "workspace.close", workspaceId: created.workspaceId });
c.send({ t: "accounts.remove", name: "fa" });
c.send({ t: "accounts.remove", name: "fb" });
await wait(300);
c.close();
const ok = results.every(Boolean);
console.log(ok ? "FAILOVER OK" : "FAILOVER FAIL");
process.exit(ok ? 0 : 1);
