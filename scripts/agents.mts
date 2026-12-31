// 시나리오: 에이전트 세션 추적. 격리 데몬(AT_CLAUDE_SESSIONS_DIR 로 레지스트리 디렉토리를 바꾼 것)에서
//   1. 워크스페이스 셸 아래에 자식 프로세스(sleep)를 띄우고 그 pid 로 가짜 Claude 레지스트리 파일을 쓴다 → surface 에 agent 가 붙는다
//   2. 상태를 waiting 으로 덮어쓴다 → 뱃지 상태가 따라 바뀐다
//   3. surface 와 무관한 pid(이 스크립트 자신)의 레지스트리 파일은 어느 surface 에도 붙지 않는다
//   4. 자식을 죽이면 파일이 남아 있어도 agent 가 사라진다 (살아 있는 pid 만 인정)
import fs from "node:fs";
import path from "node:path";
import { SecureClient, localCredentials, strip, wait } from "./lib/client.mts";

const sessionsDir = process.env.AT_CLAUDE_SESSIONS_DIR;
if (!sessionsDir) { console.error("AT_CLAUDE_SESSIONS_DIR 가 필요합니다 (격리 데몬과 같은 값)"); process.exit(2); }

type Agent = { sessionId: string; status: string; waitingFor: string | null; name: string | null } | null;
type Ws = { id: string; name: string; cwd: string; surfaces: { id: string; pid: number; agent?: Agent }[] };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const c = await new SecureClient(localCredentials(), "agents").connect();
c.send({ t: "workspace.create", cwd: "~", name: "agents-test" });
await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.name === "agents-test"));
const ws = () => (c.state as Ws[]).find((w) => w.name === "agents-test")!;
const surfaceId = ws().surfaces[0]!.id;
const agent = () => ws()?.surfaces[0]?.agent ?? null;

c.send({ t: "surface.attach", surfaceId, cols: 100, rows: 30 });
await c.next("surface.snapshot");
await wait(800);
c.send({ t: "surface.input", surfaceId, data: "sleep 300 & echo CHILD=$!\r" });
await c.until((x) => /CHILD=\d+/.test(strip(x.out[surfaceId] ?? "")), 5000);
const childPid = Number(strip(c.out[surfaceId]!).match(/CHILD=(\d+)/)![1]);
console.log("child under surface shell", { surfaceId, shellPid: ws().surfaces[0]!.pid, childPid });

const sessionId = "11111111-2222-4333-8444-555555555555";
const file = path.join(sessionsDir, `${childPid}.json`);
const write = (status: string, extra: Record<string, unknown> = {}) =>
  fs.writeFileSync(file, JSON.stringify({ pid: childPid, sessionId, cwd: ws().cwd, name: "at-test", status, updatedAt: Date.now(), ...extra }));

// 1. 레지스트리 파일 → agent 부착
write("busy");
await c.until(() => agent()?.sessionId === sessionId, 8000).catch(() => {});
check("registry file maps to the surface (busy)", agent()?.sessionId === sessionId && agent()?.status === "busy" && agent()?.name === "at-test");

// 2. 상태 갱신 → 뱃지 갱신
await wait(200);
write("waiting", { waitingFor: "input needed" });
await c.until(() => agent()?.status === "waiting", 8000).catch(() => {});
check("status change propagates (waiting + waitingFor)", agent()?.status === "waiting" && agent()?.waitingFor === "input needed");

// 3. 무관한 pid 는 어디에도 안 붙는다
const decoy = path.join(sessionsDir, `${process.pid}.json`);
fs.writeFileSync(decoy, JSON.stringify({ pid: process.pid, sessionId: "decoy", cwd: "/", name: "decoy", status: "busy", updatedAt: Date.now() }));
await wait(1500);
const anyDecoy = (c.state as Ws[]).some((w) => w.surfaces.some((s) => s.agent?.sessionId === "decoy"));
check("unrelated pid does not attach to any surface", !anyDecoy && agent()?.sessionId === sessionId);

// 4. 프로세스 종료 → 파일이 남아도 agent 해제
process.kill(childPid, "SIGTERM");
await c.until(() => agent() === null, 15000).catch(() => {});
check("dead pid is dropped even though the file remains", agent() === null);

fs.rmSync(file, { force: true });
fs.rmSync(decoy, { force: true });
c.send({ t: "workspace.close", workspaceId: ws().id });
await wait(300);
c.close();
const ok = results.every(Boolean);
console.log(ok ? "AGENTS OK" : "AGENTS FAIL");
process.exit(ok ? 0 : 1);
