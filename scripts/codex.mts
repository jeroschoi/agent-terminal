// 시나리오: Codex hook 보고 → surface 뱃지. 격리 데몬(AT_PORT/AT_DATA_DIR)에서 실제 Codex 없이 hook 페이로드를 흉내 내 POST 한다.
//   1. SessionStart → surface.agent = {kind:"codex", status:"idle"}
//   2. UserPromptSubmit → busy, PermissionRequest(tool_name) → waiting + waitingFor, Stop → idle
//   3. 다른 surface 의 보고는 그 surface 에만 붙는다 (1번 surface 는 그대로)
//   4. 보고한 pid 가 죽으면 폴링(10s) 안에 agent 가 사라진다
//   5. 루프백이 아닌 주소·잘못된 페이로드는 거부된다 (422/400)
import { spawn } from "node:child_process";
import { SecureClient, localCredentials, PORT, wait } from "./lib/client.mts";

type Agent = { kind: string; sessionId: string; status: string; waitingFor: string | null; name: string | null } | null;
type Ws = { id: string; name: string; surfaces: { id: string; agent?: Agent }[] };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const c = await new SecureClient(localCredentials(), "codex").connect();
const create = async (name: string) => {
  const base = c.events.length;
  c.send({ t: "workspace.create", cwd: "~", name });
  const created = await c.nextFrom(base, "workspace.created", 10000);
  await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.id === created.workspaceId));
  return (c.state as Ws[]).find((w) => w.id === created.workspaceId)!;
};
const agentOf = (wsId: string) => (c.state as Ws[]).find((w) => w.id === wsId)?.surfaces[0]?.agent ?? null;
const post = async (surfaceId: string, pid: number, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${PORT}/hook/codex?surface=${surfaceId}&pid=${pid}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return res.status;
};

// 살아 있는 pid 역할: 이 스크립트가 띄운 sleep
const child = spawn("sleep", ["300"], { stdio: "ignore" });
const pid = child.pid!;
const sessionId = "01a08edc-0000-7fa3-9690-000000000001";
const ws1 = await create("codex-t1");
const s1 = ws1.surfaces[0]!.id;

// 1. SessionStart → idle
check("hook: SessionStart accepted (204)", (await post(s1, pid, { hook_event_name: "SessionStart", session_id: sessionId, cwd: "/tmp", source: "startup" })) === 204);
await c.until(() => agentOf(ws1.id)?.kind === "codex", 5000).catch(() => undefined);
check("badge: kind=codex status=idle after SessionStart", agentOf(ws1.id)?.kind === "codex" && agentOf(ws1.id)?.status === "idle" && agentOf(ws1.id)?.sessionId === sessionId);

// 2. 상태 전이
await post(s1, pid, { hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: "/tmp", prompt: "x" });
await c.until(() => agentOf(ws1.id)?.status === "busy", 5000).catch(() => undefined);
check("badge: busy after UserPromptSubmit", agentOf(ws1.id)?.status === "busy");
await post(s1, pid, { hook_event_name: "PermissionRequest", session_id: sessionId, cwd: "/tmp", tool_name: "Bash", tool_input: { command: "rm -rf x" } });
await c.until(() => agentOf(ws1.id)?.status === "waiting", 5000).catch(() => undefined);
check("badge: waiting(Bash) after PermissionRequest", agentOf(ws1.id)?.status === "waiting" && agentOf(ws1.id)?.waitingFor === "Bash");
await post(s1, pid, { hook_event_name: "Stop", session_id: sessionId, cwd: "/tmp", last_assistant_message: "done" });
await c.until(() => agentOf(ws1.id)?.status === "idle", 5000).catch(() => undefined);
check("badge: idle after Stop", agentOf(ws1.id)?.status === "idle");

// 3. 다른 surface 격리
const ws2 = await create("codex-t2");
await post(ws2.surfaces[0]!.id, pid, { hook_event_name: "SessionStart", session_id: "01a08edc-0000-7fa3-9690-000000000002", cwd: "/tmp" });
await c.until(() => agentOf(ws2.id)?.kind === "codex", 5000).catch(() => undefined);
check("badge: second surface gets its own codex agent", agentOf(ws2.id)?.sessionId?.endsWith("0002") === true && agentOf(ws1.id)?.sessionId === sessionId);

// 5. 거부
check("hook: unknown event rejected (422)", (await post(s1, pid, { hook_event_name: "Nope", session_id: sessionId })) === 422);
check("hook: bad json rejected (400)", (await post(s1, pid, "{not json")) === 400);
check("hook: missing session_id rejected (422)", (await post(s1, pid, { hook_event_name: "Stop" })) === 422);

// 4. pid 사망 → 제거 (10s 폴링 백스톱)
child.kill("SIGKILL");
await c.until(() => agentOf(ws1.id) === null && agentOf(ws2.id) === null, 15000).catch(() => undefined);
check("badge: removed after codex pid died", agentOf(ws1.id) === null && agentOf(ws2.id) === null);

for (const w of [ws1, ws2]) c.send({ t: "workspace.close", workspaceId: w.id });
await wait(300);
c.close();
console.log(results.every(Boolean) ? "CODEX OK" : "CODEX FAILED");
process.exit(results.every(Boolean) ? 0 : 1);
