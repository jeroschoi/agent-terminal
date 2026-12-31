// 시나리오: Claude Code hook 보고 → agent.event 브로드캐스트. 격리 데몬(AT_PORT/AT_DATA_DIR)에서 돌린다.
//   1. Stop 페이로드(last_assistant_message 포함) → 붙어 있는 클라이언트에 agent.event{event:"stop", text} 가 온다
//   2. last_assistant_message 가 없는 Stop → transcript(JSONL) 꼬리에서 마지막 턴의 assistant 텍스트를 모아 text 로 준다
//   3. UserPromptSubmit → prompt 사건, Notification → message·notificationType
//   4. 모르는 surface · 목록에 없는 hook(PreToolUse) · 깨진 JSON 은 거부된다 (422/400)
//   5. hook 의 cwd 가 surface.agentCwd 로 노출되고 그곳의 git 브랜치가 agentBranch 로 따라온다 · SessionEnd 면 둘 다 null (2026-10-07)
//   6. (실제 경로, AT_REAL_CLAUDE=1 일 때만) 워크스페이스 셸 안에서 claude -p 를 hook 설정과 함께 실행 → 셸이 물려준 AT_SURFACE_ID·AT_PORT 로 사건이 도달한다
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SecureClient, localCredentials, PORT, strip, wait } from "./lib/client.mts";

type Ws = { id: string; name: string; surfaces: { id: string; cwd?: string; agentCwd?: string | null; agentBranch?: string | null }[] };
type Ev = { t: string; event?: string; surfaceId?: string; text?: string; prompt?: string; message?: string; notificationType?: string; sessionId?: string; promptId?: string };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const c = await new SecureClient(localCredentials(), "claude-hook").connect();
const base = c.events.length;
c.send({ t: "workspace.create", cwd: "~", name: "claude-hook-t1" });
const created = await c.nextFrom(base, "workspace.created", 10000);
await c.until((x) => (x.state as Ws[] | null)?.some((w) => w.id === created.workspaceId));
const surfaceId = (c.state as Ws[]).find((w) => w.id === created.workspaceId)!.surfaces[0]!.id;
const events = () => (c.events as Ev[]).filter((e) => e.t === "agent.event");
const post = async (surface: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${surface}&pid=${process.pid}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return res.status;
};
const sessionId = "5477f6a2-0000-4000-8000-000000000001";
const common = { session_id: sessionId, cwd: "/tmp", transcript_path: "/nonexistent.jsonl" };

// 1. Stop + last_assistant_message
let n = events().length;
check("Stop accepted (204)", (await post(surfaceId, { ...common, hook_event_name: "Stop", prompt_id: "p1", last_assistant_message: "PONG" })) === 204);
await c.until(() => events().length > n, 3000).catch(() => undefined);
let ev = events()[n];
check("agent.event stop carries text=PONG and surface/session", ev?.event === "stop" && ev.text === "PONG" && ev.surfaceId === surfaceId && ev.sessionId === sessionId && ev.promptId === "p1");

// 2. Stop without last_assistant_message → transcript fallback
const transcript = path.join(os.tmpdir(), `at-claude-hook-${process.pid}.jsonl`);
const rows = [
  { type: "user", message: { role: "user", content: "first question" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } },
  { type: "user", message: { role: "user", content: [{ type: "text", text: "second question" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "let me check" }, { type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "final answer" }] } },
];
fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
n = events().length;
await post(surfaceId, { ...common, hook_event_name: "Stop", transcript_path: transcript });
await c.until(() => events().length > n, 3000).catch(() => undefined);
ev = events()[n];
check("transcript fallback joins the last turn's assistant text (after tool use)", ev?.event === "stop" && ev.text === "let me check\n\nfinal answer");
fs.rmSync(transcript, { force: true });

// 3. prompt · notification
n = events().length;
await post(surfaceId, { ...common, hook_event_name: "UserPromptSubmit", prompt: "hello there" });
await post(surfaceId, { ...common, hook_event_name: "Notification", message: "Claude needs your permission to use Bash", notification_type: "permission_prompt" });
await c.until(() => events().length >= n + 2, 3000).catch(() => undefined);
const [p, q] = events().slice(n);
check("prompt event carries the prompt text", p?.event === "prompt" && p.prompt === "hello there");
check("notification event carries message and type", q?.event === "notification" && q.notificationType === "permission_prompt" && (q.message ?? "").includes("permission"));

// 4. rejections
n = events().length;
check("unknown surface rejected (422)", (await post("no-such-surface", { ...common, hook_event_name: "Stop", last_assistant_message: "x" })) === 422);
check("unlisted hook (PreToolUse) rejected (422)", (await post(surfaceId, { ...common, hook_event_name: "PreToolUse", tool_name: "Bash" })) === 422);
check("broken JSON rejected (400)", (await post(surfaceId, "{not json")) === 400);
await wait(300);
check("no event broadcast for rejected reports", events().length === n);

// 5. hook cwd → agentCwd / agentBranch (셸은 홈에 있고 세션은 다른 저장소에서 일하는 상황)
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "at-hook-repo-"));
fs.mkdirSync(path.join(repo, ".git"));
fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/agent-dir\n");
const surf = () => (c.state as Ws[]).find((w) => w.id === created.workspaceId)?.surfaces[0];
await post(surfaceId, { ...common, cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "where" });
await c.until(() => surf()?.agentCwd === repo && surf()?.agentBranch === "feat/agent-dir", 4000).catch(() => undefined);
check("hook cwd is exposed as agentCwd with that directory's git branch, apart from the shell cwd", surf()?.agentCwd === repo && surf()?.agentBranch === "feat/agent-dir" && surf()?.cwd !== repo);
fs.writeFileSync(path.join(repo, ".git", "HEAD.lock"), "ref: refs/heads/feat/switched\n");
fs.renameSync(path.join(repo, ".git", "HEAD.lock"), path.join(repo, ".git", "HEAD"));
await c.until(() => surf()?.agentBranch === "feat/switched", 4000).catch(() => undefined);
check("checkout in the agent directory updates agentBranch", surf()?.agentBranch === "feat/switched");
await post(surfaceId, { ...common, cwd: repo, hook_event_name: "SessionEnd" });
await c.until(() => surf()?.agentCwd === null, 4000).catch(() => undefined);
check("SessionEnd clears agentCwd and agentBranch", surf()?.agentCwd === null && surf()?.agentBranch === null);
fs.rmSync(repo, { recursive: true, force: true });

// 6. real claude -p inside the workspace shell (opt-in: costs one tiny model call)
if (process.env.AT_REAL_CLAUDE === "1") {
  const hookScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "claude-hook.sh");
  const settings = path.join(os.tmpdir(), `at-claude-hook-settings-${process.pid}.json`);
  const group = (ev: string) => [{ hooks: [{ type: "command", command: `/bin/sh '${hookScript}'`, timeout: 3 }] }];
  fs.writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: group("UserPromptSubmit"), Stop: group("Stop") } }));
  c.send({ t: "surface.attach", surfaceId, cols: 120, rows: 30 });
  await c.next("surface.snapshot");
  await wait(800);
  n = events().length;
  c.send({ t: "surface.input", surfaceId, data: `env -u CLAUDECODE claude -p 'Reply with exactly the word PONG and nothing else.' --model haiku --settings '${settings}' < /dev/null; echo CLAUDE_DONE\r` });
  await c.until((x) => strip(x.out[surfaceId] ?? "").includes("CLAUDE_DONE"), 90000).catch(() => undefined);
  const real = events().slice(n);
  const stop = real.find((e) => e.event === "stop");
  console.log("real events", real.map((e) => [e.event, e.text ?? e.prompt]));
  check("real claude -p in workspace shell: prompt + stop events reach the daemon with PONG", real.some((e) => e.event === "prompt") && stop?.text?.trim() === "PONG" && stop.surfaceId === surfaceId);
  fs.rmSync(settings, { force: true });
} else {
  console.log("SKIP real claude -p path (set AT_REAL_CLAUDE=1)");
}

c.send({ t: "workspace.close", workspaceId: created.workspaceId });
await wait(300);
c.close();
const ok = results.every(Boolean);
console.log(ok ? "CLAUDE-HOOK OK" : "CLAUDE-HOOK FAIL");
process.exit(ok ? 0 : 1);
