// 시나리오: 데몬 재시작 뒤 에이전트 세션 되살리기(resume.json). 모델 호출 없음 — 가짜 세션은 셸 아래 sleep + 세션 레지스트리 파일,
// 되살리기 명령은 AT_RESUME_CLAUDE_CMD='echo FAKE_CLAUDE' 로 바꾼다. 이 테스트는 데몬을 스스로 세 번 띄운다(재시작이 주제라서).
//   AT_PORT=7422 AT_DATA_DIR=<scratch>/at AT_CLAUDE_SESSIONS_DIR=<scratch>/sessions pnpm test:resume
//   1. 세션이 붙으면 resume.json 에 워크스페이스↔세션 항목이 생기고, hook 이 알려 준 transcript 경로가 실린다
//   2. 세션이 끝나면(프로세스 종료) 항목이 지워진다
//   3. 정상 종료(SIGTERM)해도 파일은 비워지지 않는다
//   4. 다시 띄우면 그 surface 가 `claude --resume <세션> '<이어가기 글>'` 로 뜬다. transcript 가 없는 항목은 건너뛰고, 세션이 없던 워크스페이스는 셸만 뜬다
//   5. enabled:false 면 아무것도 되살리지 않는다
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SecureClient, localCredentials, DATA_DIR, PORT, strip, wait } from "./lib/client.mts";

type Agent = { kind: string; sessionId: string } | null;
type Ws = { id: string; name: string; surfaces: { id: string; agent?: Agent }[] };
type ResumeFile = { enabled?: boolean; prompt?: string; sessions: { workspaceId: string; sessionId: string; transcriptPath: string | null; account: string | null; kind: string }[] };

const sessionsDir = process.env.AT_CLAUDE_SESSIONS_DIR;
if (!sessionsDir || !process.env.AT_DATA_DIR) { console.error("AT_PORT · AT_DATA_DIR · AT_CLAUDE_SESSIONS_DIR 를 주세요(격리용 새 디렉토리)"); process.exit(2); }
fs.mkdirSync(sessionsDir, { recursive: true });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "at-resume-"));
const resumeFile = path.join(DATA_DIR, "resume.json");
const daemonLog = path.join(scratch, "daemon.log");
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };
const fakePids: number[] = [];
let daemon: ChildProcess | null = null;

// ---- 데몬 띄우기/내리기 ----------------------------------------------------------------------------------
async function startDaemon(): Promise<void> {
  const env = { ...process.env, AT_RESUME_CLAUDE_CMD: "echo FAKE_CLAUDE" };
  const out = fs.openSync(daemonLog, "a");
  daemon = spawn(process.execPath, [path.resolve("apps/daemon/dist/index.cjs")], { env, stdio: ["ignore", out, out] });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return; } catch { /* 아직 */ }
    await wait(100);
  }
  throw new Error("daemon did not come up");
}
async function stopDaemon(): Promise<void> {
  if (!daemon) return;
  const p = daemon;
  daemon = null;
  const exited = new Promise<void>((r) => p.once("exit", () => r()));
  p.kill("SIGTERM");
  await Promise.race([exited, wait(5000)]);
  if (p.exitCode === null) p.kill("SIGKILL");
}
const readFile = (): ResumeFile | null => { try { return JSON.parse(fs.readFileSync(resumeFile, "utf8")) as ResumeFile; } catch { return null; } };
const entry = (sessionId: string) => readFile()?.sessions.find((s) => s.sessionId === sessionId);

// ---- 가짜 세션: 워크스페이스 셸 아래 sleep 을 띄우고 레지스트리 파일을 쓴다 ----------------------------------
async function fakeSession(c: SecureClient, surfaceId: string, tag: string, sessionId: string, cwd: string): Promise<number> {
  c.send({ t: "surface.input", surfaceId, data: `sh -c 'echo FAKEPID_${tag}=$$; exec sleep 600'\r` });
  await c.until((x) => new RegExp(`FAKEPID_${tag}=(\\d+)`).test(strip(x.out[surfaceId] ?? "")), 8000);
  const pid = Number(strip(c.out[surfaceId]!).match(new RegExp(`FAKEPID_${tag}=(\\d+)`))![1]);
  fakePids.push(pid);
  fs.writeFileSync(path.join(sessionsDir!, `${pid}.json`), JSON.stringify({ pid, sessionId, name: `resume-${tag}`, cwd, status: "idle", updatedAt: Date.now() }));
  await c.until((x) => (x.state as Ws[]).some((w) => w.surfaces.some((s) => s.id === surfaceId && s.agent?.sessionId === sessionId)), 10000);
  return pid;
}
async function createWs(c: SecureClient, name: string, cwd: string): Promise<{ wsId: string; surfaceId: string }> {
  const base = c.events.length;
  c.send({ t: "workspace.create", cwd, name });
  const created = await c.nextFrom(base, "workspace.created", 10000);
  await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.id === created.workspaceId));
  const ws = (c.state as Ws[]).find((w) => w.id === created.workspaceId)!;
  const surfaceId = ws.surfaces[0]!.id;
  c.send({ t: "surface.attach", surfaceId, cols: 120, rows: 30 });
  return { wsId: ws.id, surfaceId };
}
const post = async (surface: string, pid: number, body: unknown) =>
  (await fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${surface}&pid=${pid}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
// 되살린 surface 의 화면: 붙을 때 오는 스냅샷 + 그 뒤 출력
async function screenOf(c: SecureClient, surfaceId: string, timeoutMs: number, want: string | null): Promise<string> {
  const snapshot = () => (c.events as { t: string; surfaceId?: string; data?: string }[]).filter((e) => e.t === "surface.snapshot" && e.surfaceId === surfaceId).map((e) => e.data ?? "").join("");
  const text = () => strip(snapshot() + (c.out[surfaceId] ?? ""));
  if (want) await c.until(() => text().includes(want), timeoutMs).catch(() => undefined);
  else await wait(timeoutMs);
  return text();
}

try {
  // ---- 1회차: 세션 기록이 쌓이는지 ------------------------------------------------------------------------
  await startDaemon();
  let c = await new SecureClient(localCredentials(), "resume").connect();
  const A = "a1a1a1a1-0000-4000-8000-000000000001", B = "b2b2b2b2-0000-4000-8000-000000000002", C = "c3c3c3c3-0000-4000-8000-000000000003";
  const wsA = await createWs(c, "resume-a", scratch);
  const pidA = await fakeSession(c, wsA.surfaceId, "a", A, scratch);
  await c.until(() => !!entry(A), 5000).catch(() => undefined);
  check("1. session attached → resume.json has the workspace↔session entry", entry(A)?.workspaceId === wsA.wsId && entry(A)?.kind === "claude" && entry(A)?.account === null);
  check("1. settings (enabled/prompt) are written so the user can edit them", readFile()?.enabled === true && typeof readFile()?.prompt === "string" && readFile()!.prompt!.length > 10);

  const transcriptA = path.join(scratch, "a.jsonl");
  fs.writeFileSync(transcriptA, "{}\n");
  check("1. hook accepted (204)", (await post(wsA.surfaceId, pidA, { hook_event_name: "UserPromptSubmit", session_id: A, cwd: scratch, transcript_path: transcriptA, prompt: "x" })) === 204);
  await c.until(() => entry(A)?.transcriptPath === transcriptA, 5000).catch(() => undefined);
  check("1. transcript path from the hook lands in the entry", entry(A)?.transcriptPath === transcriptA);

  // B: 세션이 끝나면 항목이 사라진다
  const wsB = await createWs(c, "resume-b", scratch);
  const pidB = await fakeSession(c, wsB.surfaceId, "b", B, scratch);
  await c.until(() => !!entry(B), 5000).catch(() => undefined);
  check("2. second session recorded", !!entry(B));
  process.kill(pidB, "SIGKILL");
  await c.until(() => !entry(B), 10000).catch(() => undefined);
  check("2. session gone → entry removed (A stays)", !entry(B) && !!entry(A));

  // C: transcript 경로는 알지만 파일이 없다 → 재시작 때 건너뛴다
  const wsC = await createWs(c, "resume-c", scratch);
  const pidC = await fakeSession(c, wsC.surfaceId, "c", C, scratch);
  await post(wsC.surfaceId, pidC, { hook_event_name: "UserPromptSubmit", session_id: C, cwd: scratch, transcript_path: path.join(scratch, "missing.jsonl"), prompt: "x" });
  await c.until(() => entry(C)?.transcriptPath?.endsWith("missing.jsonl") === true, 5000).catch(() => undefined);
  check("2. third session recorded with its (missing) transcript path", entry(C)?.transcriptPath?.endsWith("missing.jsonl") === true);

  // ---- 정상 종료 → 파일 보존 -----------------------------------------------------------------------------
  c.close();
  await stopDaemon();
  await wait(700);
  check("3. SIGTERM shutdown keeps the entries (A, C)", !!entry(A) && !!entry(C) && !entry(B));

  // ---- 2회차: 되살리기 -----------------------------------------------------------------------------------
  await startDaemon();
  c = await new SecureClient(localCredentials(), "resume").connect();
  for (const id of [wsA.surfaceId, wsB.surfaceId, wsC.surfaceId]) c.send({ t: "surface.attach", surfaceId: id, cols: 120, rows: 30 });
  const screenA = await screenOf(c, wsA.surfaceId, 10000, `FAKE_CLAUDE --resume ${A}`);
  check("4. restart → workspace A's surface runs claude --resume <session>", screenA.includes(`FAKE_CLAUDE --resume ${A}`));
  check("4. the continue prompt is passed as the first message", screenA.includes("agent-terminal 이 재시작되어"));
  check("4. a notice names the session before resuming", screenA.includes("[agent-terminal] 재시작 전 세션 resume-a"));
  const screenB = await screenOf(c, wsB.surfaceId, 1500, null);
  check("4. workspace B (session ended before restart) gets a plain shell", !screenB.includes("FAKE_CLAUDE"));
  const screenC = await screenOf(c, wsC.surfaceId, 500, null);
  const log2 = fs.readFileSync(daemonLog, "utf8");
  check("4. workspace C (transcript missing) is skipped with a warning", !screenC.includes("FAKE_CLAUDE") && log2.includes("resume skipped: transcript missing"));
  check("4. daemon log counts one resumed session", /"restored workspaces".*"resumed":1/.test(log2));

  // ---- 3회차: enabled:false -----------------------------------------------------------------------------
  c.close();
  await stopDaemon();
  const file = readFile()!;
  fs.writeFileSync(resumeFile, JSON.stringify({ ...file, enabled: false }, null, 2));
  await startDaemon();
  c = await new SecureClient(localCredentials(), "resume").connect();
  c.send({ t: "surface.attach", surfaceId: wsA.surfaceId, cols: 120, rows: 30 });
  const screenA3 = await screenOf(c, wsA.surfaceId, 1500, null);
  check("5. enabled:false → nothing is resumed", !screenA3.includes("FAKE_CLAUDE"));
  c.close();
} finally {
  await stopDaemon();
  for (const pid of fakePids) { try { process.kill(pid, "SIGKILL"); } catch { /* 이미 끝남 */ } }
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed${failed ? ` (daemon log: ${daemonLog})` : ""}`);
process.exit(failed ? 1 : 0);
