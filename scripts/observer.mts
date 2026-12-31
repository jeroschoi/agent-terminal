// 시나리오: 관찰자. 격리 데몬(AT_PORT/AT_DATA_DIR + AT_OBSERVER_CMD=<가짜 claude>)에서 돌린다. 모델 호출 없음.
//   가짜 claude 는 받은 인자·stdin 프롬프트를 로그 파일에 적고 `claude -p --output-format json` 형식의 결과를 낸다.
//   1. observer.history → 빈 스레드
//   2. Stop hook 으로 transcript 경로를 알린 뒤 observer.ask → pending 방송 → done 방송. 프롬프트에 도구 호출 요약이 있고 비밀은 가려졌고, --session-id·--model 이 붙는다
//   3. 두 번째 질문은 --resume <같은 세션> 으로 이어진다
//   4. 답하는 중에 또 물으면 error 로 거절된다
//   5. observer.clear → 빈 스레드, 다음 질문은 다시 --session-id
//   6. 기록이 없는 워크스페이스도 답한다(프롬프트에 "기록이 없습니다")
//   7. 가짜가 is_error 를 내면 status error
//   8. 워크스페이스를 닫으면 스레드도 지워진다
import fs from "node:fs";
import path from "node:path";
import { SecureClient, localCredentials, PORT, wait } from "./lib/client.mts";

type Msg = { id: string; role: string; text: string; status: string; account?: string | null; model?: string };
type Thread = { t: "observer.thread"; workspaceId: string; messages: Msg[]; busy: boolean };
const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };

const fakeLog = process.env.FAKE_OBSERVER_LOG;
if (!fakeLog) { console.error("FAKE_OBSERVER_LOG 을 주세요(가짜 claude 가 쓰는 로그 파일)"); process.exit(2); }
const calls = () => fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, "utf8").split("\n---\n").filter(Boolean).map((s) => JSON.parse(s) as { args: string[]; prompt: string; env: Record<string, string | undefined> }) : [];

const c = await new SecureClient(localCredentials(), "observer-test").connect();
const threads = (wsId: string) => (c.events as unknown as Thread[]).filter((e) => e.t === "observer.thread" && e.workspaceId === wsId);
const latest = (wsId: string) => threads(wsId).at(-1);
const create = async (name: string) => {
  const base = c.events.length;
  c.send({ t: "workspace.create", cwd: "~", name } as never);
  const ev = await c.nextFrom(base, "workspace.created", 10_000);
  await c.until(() => (c.state as { id: string }[]).some((w) => w.id === ev.workspaceId));
  return { workspaceId: ev.workspaceId, surfaceId: ev.surfaceId! };
};
const ask = async (wsId: string, question: string) => {
  const base = c.events.length;
  c.send({ t: "observer.ask", workspaceId: wsId, question } as never);
  await c.until(() => threads(wsId).some((t) => t.messages.at(-1)?.status !== "pending" && t.messages.length > 0 && c.events.indexOf(t as never) >= base), 15_000).catch(() => undefined);
  return latest(wsId);
};

const ws = await create("observer-ws");

// 1. 빈 스레드
c.send({ t: "observer.history", workspaceId: ws.workspaceId } as never);
await c.until(() => threads(ws.workspaceId).length > 0, 5000).catch(() => undefined);
check("observer.history returns an empty thread", latest(ws.workspaceId)?.messages.length === 0 && latest(ws.workspaceId)?.busy === false);

// 2. transcript + 첫 질문
const transcript = path.join(path.dirname(fakeLog), "transcript.jsonl");
fs.writeFileSync(transcript, [
  JSON.stringify({ type: "user", message: { content: "배포 스크립트를 고쳐줘" } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "먼저 상태를 봅니다." }, { type: "tool_use", name: "Bash", input: { command: "git status --short" } }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "M deploy.sh\nAWS_SECRET_ACCESS_KEY=abcdefghijklmnop123456 AKIAABCDEFGHIJKLMNOP" }] } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "deploy.sh 가 수정돼 있습니다. 토큰 sk-ant-api03-abcdefghijklmnopqrstuvwxyz 는 무시합니다." }] } }),
].join("\n") + "\n");
const sessionId = "11111111-2222-3333-4444-555555555555";
const hook = await fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${ws.surfaceId}&pid=${process.pid}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ hook_event_name: "Stop", session_id: sessionId, cwd: "/tmp", transcript_path: transcript, last_assistant_message: "x" }),
});
check("Stop hook with transcript_path accepted", hook.status === 204);
const base2 = c.events.length;
const t2 = await ask(ws.workspaceId, "지금까지 뭘 했어?");
const pendingSeen = (c.events.slice(base2) as unknown as Thread[]).some((e) => e.t === "observer.thread" && e.workspaceId === ws.workspaceId && e.busy && e.messages.at(-1)?.status === "pending");
check("a pending observer message is broadcast first (busy=true)", pendingSeen);
check("answer arrives as done with the fake result text", t2?.messages.length === 2 && t2.messages[1]!.role === "observer" && t2.messages[1]!.status === "done" && t2.messages[1]!.text === "ANSWER 지금까지 뭘 했어?" && t2.busy === false);
check("observer message carries model and account (null = default)", t2?.messages[1]!.model === "haiku" && t2.messages[1]!.account === null);
const call1 = calls()[0];
check("fake claude got -p json haiku --session-id and the system prompt", !!call1 && call1.args.includes("-p") && call1.args.includes("json") && call1.args.includes("haiku") && call1.args.includes("--session-id") && call1.args.includes("--system-prompt"));
check("prompt contains the tool call summary and the question", !!call1 && call1.prompt.includes("[도구 호출 Bash] git status --short") && call1.prompt.includes("질문: 지금까지 뭘 했어?") && call1.prompt.includes("세션이 끝났거나 붙어 있지 않음"));
check("secrets are redacted before the model sees them", !!call1 && !call1.prompt.includes("AKIAABCDEFGHIJKLMNOP") && !call1.prompt.includes("sk-ant-api03") && !call1.prompt.includes("abcdefghijklmnop123456") && call1.prompt.includes("[AWS KEY 가림]"));
check("child env has no AT_* / CLAUDE_CONFIG_DIR / *_KEY variables", !!call1 && !Object.keys(call1.env).some((k) => k.startsWith("AT_") && k !== "AT_OBSERVER") && !("CLAUDE_CONFIG_DIR" in call1.env) && !Object.keys(call1.env).some((k) => /API_KEY|TOKEN/i.test(k)));

// 3. 두 번째 질문은 resume
await ask(ws.workspaceId, "다음은?");
const call2 = calls()[1];
const sid1 = call1 ? call1.args[call1.args.indexOf("--session-id") + 1] : "";
check("second question resumes the same observer session", !!call2 && call2.args.includes("--resume") && call2.args[call2.args.indexOf("--resume") + 1] === sid1);

// 4. 바쁠 때 거절
const base4 = c.events.length;
c.send({ t: "observer.ask", workspaceId: ws.workspaceId, question: "SLOW 천천히" } as never);
await wait(200);
c.send({ t: "observer.ask", workspaceId: ws.workspaceId, question: "끼어들기" } as never);
await c.until(() => c.events.slice(base4).some((e) => e.t === "error"), 5000).catch(() => undefined);
const err4 = c.events.slice(base4).find((e) => e.t === "error") as { message?: string } | undefined;
check("asking while busy is rejected with an error", !!err4?.message?.includes("답하는 중"));
await c.until(() => latest(ws.workspaceId)?.busy === false && latest(ws.workspaceId)?.messages.length === 6, 15_000).catch(() => undefined);
check("the slow answer still completes (6 messages, not busy)", latest(ws.workspaceId)?.messages.length === 6 && latest(ws.workspaceId)?.busy === false);

// 5. clear
const base5 = c.events.length;
c.send({ t: "observer.clear", workspaceId: ws.workspaceId } as never);
await c.until(() => c.events.slice(base5).some((e) => e.t === "observer.thread"), 5000).catch(() => undefined);
check("observer.clear empties the thread", latest(ws.workspaceId)?.messages.length === 0);
await ask(ws.workspaceId, "새 세션?");
check("after clear the next question starts a new session (--session-id again)", calls().at(-1)?.args.includes("--session-id") === true && calls().at(-1)?.args[calls().at(-1)!.args.indexOf("--session-id") + 1] !== sid1);

// 6. 기록 없는 워크스페이스
const ws2 = await create("observer-empty");
const t6 = await ask(ws2.workspaceId, "뭐 하고 있어?");
check("workspace without a transcript still gets an answer", t6?.messages[1]?.status === "done" && calls().at(-1)!.prompt.includes("아직 읽을 수 있는 세션 기록이 없습니다") && calls().at(-1)!.prompt.includes("(없음)"));

// 7. 모델 오류
const t7 = await ask(ws2.workspaceId, "FAIL 해줘");
check("is_error from the model becomes status error with the reason", t7?.messages.at(-1)?.status === "error" && t7.messages.at(-1)!.text.includes("실패:") && t7.messages.at(-1)!.text.includes("fake failure"));

// 8. 워크스페이스 닫기 → 스레드 삭제
c.send({ t: "workspace.close", workspaceId: ws2.workspaceId } as never);
await c.until(() => !(c.state as { id: string }[]).some((w) => w.id === ws2.workspaceId), 5000);
const base8 = c.events.length;
c.send({ t: "observer.history", workspaceId: ws2.workspaceId } as never);
await c.until(() => c.events.slice(base8).some((e) => e.t === "observer.thread"), 5000).catch(() => undefined);
check("closing the workspace deletes its observer thread", latest(ws2.workspaceId)?.messages.length === 0);

c.send({ t: "workspace.close", workspaceId: ws.workspaceId } as never);
await wait(300);
c.close();
const ok = results.every(Boolean);
console.log(ok ? "OBSERVER OK" : "OBSERVER FAIL");
process.exit(ok ? 0 : 1);
