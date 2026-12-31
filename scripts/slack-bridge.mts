// 시나리오: Slack 다리 핵심(Bridge) — Slack 전송 없이 가짜 poster 로, 격리 데몬 + 실제 claude(haiku) 세션과 왕복한다.
//   격리 데몬은 AT_CLAUDE_SESSIONS_DIR=~/.claude/sessions 로 띄워야 실제 세션 뱃지가 붙는다. 모델 호출 3회.
//   1. 허용 목록 밖 사용자 → 자기 ID 를 알려 주는 거절 답글
//   2. `!at help` → 도움말
//   3. 첫 메시지 → 새 워크스페이스 + claude 세션, Stop 사건의 답변(PONG)이 스레드에 올라온다
//   4. 같은 스레드의 두 번째 메시지 → bracketed paste 주입 → 답변(PONG2)
//   4b. 살아 있는 claude 가 붙은 surface 에 다른 pid 가 보고한 hook 은 422 로 거부되고 스레드에 안 올라간다
//   4c. `!at yes` 는 기다리는 중이 아니면 거절. Bash 권한 대화상자 → ⏳ 알림 → 뱃지 waiting → `y` 가 Enter 를 보내 명령이 실행된다(AT_PERM_OK)
//   5. `!at list` 에 워크스페이스가 보이고 `!at status` 가 연결 정보를 낸다
//   5b. `!at screen` 은 화면을 ANSI 없이 코드 블록으로 올리고, `!at key` 는 모르는 이름을 거절하고 아는 키는 보낸 뒤 화면을 다시 보여 준다
//   6. 다른 스레드에서 `!at attach 1` → 같은 세션에 연결, 메시지 → 두 스레드 모두에 답변(PONG3)
//   7. `!at detach` 후 상태 없음
//   8. `!at end` → 워크스페이스가 데몬에서 사라지고, 같은 surface 의 다른 스레드(4.0)에도 닫힘 안내, 끝난 스레드의 글·status 는 안내만 되돌리고 세션을 만들지 않는다. 그 뒤 새 스레드의 detach 로 세션 없는 스레드도 처리
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge, type IncomingMessage } from "../apps/slack-bridge/src/bridge.ts";
import { DaemonClient } from "../apps/slack-bridge/src/daemon.ts";
import { Store } from "../apps/slack-bridge/src/store.ts";
import { allowSlackUser, dismissSlackRequest, readSlackAccess, readSlackConfig, revokeSlackUser, setSlackTokens, writeSlackConfig } from "../apps/desktop/src/slackAccess.ts";
import { formatShortcuts, parseShortcuts } from "../apps/desktop/src/shortcuts.ts";
import { DATA_DIR, PORT, wait } from "./lib/client.mts";

const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const hookScript = path.join(repo, "scripts", "claude-hook.sh");
const settings = path.join(os.tmpdir(), `at-bridge-settings-${process.pid}.json`);
const group = [{ hooks: [{ type: "command", command: `/bin/sh '${hookScript}'`, timeout: 3 }] }];
// PreToolUse 는 설치기와 같이 AskUserQuestion 에만 matcher 로 건다(4d).
fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: group, UserPromptSubmit: group, Stop: group, Notification: group, SessionEnd: group, PreToolUse: [{ matcher: "AskUserQuestion", ...group[0] }] } }));

const posts: { channel: string; threadTs: string; text: string }[] = [];
const poster = { post: async (channel: string, threadTs: string, text: string) => { posts.push({ channel, threadTs, text }); } };
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "at-bridge-"));
const store = new Store(dbDir);
const daemon = new DaemonClient(`ws://127.0.0.1:${PORT}/ws`, DATA_DIR);
daemon.start();
await new Promise<void>((r) => { const t = setInterval(() => { if (daemon.connected) { clearInterval(t); r(); } }, 50); });
await wait(300);
const bridge = new Bridge({
  botToken: "x", appToken: "x", port: PORT, dataDir: dbDir, allowedUsers: ["UME"], defaultCwd: repo, projectsRoot: path.dirname(repo), group: "default",
  // permission-mode default: Bash 가 권한 대화상자를 띄우게 해 Slack 에서 답하는 경로(4c)를 실제로 본다.
  claudeArgs: ["--model", "haiku", "--permission-mode", "default", "--settings", settings],
  claudeAccount: null,
}, daemon, store, poster, "UBOT");

const msg = (text: string, ts: string, threadTs?: string, user = "UME"): IncomingMessage => ({ channel: "D1", user, text, ts, threadTs });
const inThread = (threadTs: string) => posts.filter((p) => p.threadTs === threadTs);
const waitPost = (threadTs: string, pred: (t: string) => boolean, timeout = 90_000) => new Promise<boolean>((r) => {
  const t0 = Date.now();
  const t = setInterval(() => { if (inThread(threadTs).some((p) => pred(p.text))) { clearInterval(t); r(true); } else if (Date.now() - t0 > timeout) { clearInterval(t); r(false); } }, 100);
});

// 1. 허용 목록 밖 → 거절 + 접근 요청 기록 → (앱 메뉴 동작을 파일 조작으로 재현) 허용 → 같은 사용자의 `!at help` 가 통한다 → 해제 → 다시 거절
await bridge.handleMessage(msg("hello", "1.0", undefined, "USTRANGER"));
check("unlisted user gets a refusal that names their ID", inThread("1.0").some((p) => p.text.includes("USTRANGER")));
await bridge.handleMessage(msg("hello again", "1.1", undefined, "USTRANGER"));
let access = readSlackAccess(dbDir);
check("refusal is recorded as an access request with count", access.requests.length === 1 && access.requests[0]!.id === "USTRANGER" && access.requests[0]!.count === 2);
check("no slack.json yet → menu view says unconfigured, allowed empty", !access.configured && access.allowed.length === 0);
allowSlackUser(dbDir, "USTRANGER");
access = readSlackAccess(dbDir);
check("allow writes allowedUsers and clears the request", access.allowed.includes("USTRANGER") && access.requests.length === 0);
// 파일이 생기면 기동 설정(UME)이 아니라 파일이 진실원이므로 UME 도 파일에 넣는다.
allowSlackUser(dbDir, "UME");
await bridge.handleMessage(msg("!at help", "1.2", undefined, "USTRANGER"));
check("allowed user now gets the command list without restart", inThread("1.2").some((p) => p.text.includes("!at attach")));
revokeSlackUser(dbDir, "USTRANGER");
await bridge.handleMessage(msg("!at help", "1.3", undefined, "USTRANGER"));
check("revoked user is refused again and other keys survive", inThread("1.3").some((p) => p.text.includes("접근 요청")) && readSlackAccess(dbDir).allowed.join() === "UME");
dismissSlackRequest(dbDir, "USTRANGER");
check("dismiss removes the request", readSlackAccess(dbDir).requests.length === 0);
// 1b. 앱 메뉴 "봇 토큰 설정…" 의 파일 쪽: 다른 키 보존, 소유자만 읽기(0600), 메뉴에는 끝자리만
setSlackTokens(dbDir, { botToken: "xoxb-fake-token-for-test-only-uvwx", appToken: "xapp-fake-token-for-test-only-wxyz" });
const cfg = JSON.parse(fs.readFileSync(path.join(dbDir, "slack.json"), "utf8"));
check("tokens saved next to allowedUsers, other keys kept", cfg.botToken?.startsWith("xoxb-") && cfg.appToken?.startsWith("xapp-") && cfg.allowedUsers?.join() === "UME");
check("slack.json is owner-only (0600) once it holds tokens", (fs.statSync(path.join(dbDir, "slack.json")).mode & 0o777) === 0o600);
check("menu view shows token hint, not the token", readSlackAccess(dbDir).tokens.present && readSlackAccess(dbDir).tokens.botHint === "xoxb-…uvwx");
// 1c. 설정 편집 창의 파일 쪽: 읽기 → 폼 값으로 쓰기(모르는 키 보존, 빈 토큰은 키 삭제) → 다시 읽기
fs.writeFileSync(path.join(dbDir, "slack.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dbDir, "slack.json"), "utf8")), customKey: 1 }));
const form = readSlackConfig(dbDir);
check("settings form reads tokens, defaults and lists", form.botToken.startsWith("xoxb-") && form.defaultCwd === "~/IdeaProjects" && form.allowedUsers.join() === "UME");
writeSlackConfig(dbDir, { ...form, botToken: "", appToken: "", group: "win2", claudeArgs: ["--model", "haiku"], allowedUsers: ["UME", "UOTHER"] });
const saved = JSON.parse(fs.readFileSync(path.join(dbDir, "slack.json"), "utf8"));
check("settings save keeps unknown keys, drops empty tokens, writes lists", saved.customKey === 1 && !("botToken" in saved) && !("appToken" in saved) && saved.group === "win2" && saved.claudeArgs.join() === "--model,haiku" && saved.allowedUsers.join() === "UME,UOTHER");
writeSlackConfig(dbDir, { ...readSlackConfig(dbDir), allowedUsers: ["UME"] });
// 1d. 스킬 단축키 편집 텍스트 ↔ 목록(끝의 \ 는 Enter 없음, 빈 단축키는 메뉴 전용, 형식·중복 오류 검출)
const parsed = parseShortcuts("# 주석\nCmdOrCtrl+1 | mdlog | /mdlog\n | 정리 | 지금까지 한 일 정리해줘\\\nAlt+E | 리뷰 | /code-review | high");
check("shortcuts parse: accelerator/label/input/enter and '|' inside input", !parsed.error && parsed.shortcuts.length === 3
  && parsed.shortcuts[0]!.accelerator === "CmdOrCtrl+1" && parsed.shortcuts[0]!.input === "/mdlog" && parsed.shortcuts[0]!.enter
  && parsed.shortcuts[1]!.accelerator === "" && parsed.shortcuts[1]!.input === "지금까지 한 일 정리해줘" && !parsed.shortcuts[1]!.enter
  && parsed.shortcuts[2]!.input === "/code-review | high");
check("shortcuts format round-trips", parseShortcuts(formatShortcuts(parsed.shortcuts)).shortcuts.map((s) => JSON.stringify(s)).join() === parsed.shortcuts.map((s) => JSON.stringify(s)).join());
check("shortcuts parse rejects a bad accelerator and a duplicate", !!parseShortcuts("Cmd1 | a | /a").error && !!parseShortcuts("Alt+E | a | /a\nalt+e | b | /b").error);

// 2. help
await bridge.handleMessage(msg("<@UBOT> !at help", "2.0"));
check("!at help posts the command list", inThread("2.0").some((p) => p.text.includes("!at attach")));

// 3. 첫 메시지 → 새 세션만(그 글은 질의로 보내지 않음) → 다음 글이 첫 질의(PONG). 세션이 뜨기 전에 보낸 글도 --resume 을 치지 않고 기다렸다가 들어간다.
await bridge.handleMessage(msg("<@UBOT> 세션 만들어줘", "3.0"));
check("new session announced without sending the first text", inThread("3.0").some((p) => /새 (Claude|Codex) 세션/.test(p.text) && p.text.includes("보내지 않았습니다")));
const row = store.get("D1:3.0");
check("thread mapped to a workspace/surface/session", !!row && !!row.workspace_id && !!row.surface_id && !!row.session_id);
await bridge.handleMessage(msg("Reply with exactly the word PONG and nothing else.", "3.05", "3.0"));
check("first reply PONG arrives in the thread", await waitPost("3.0", (t) => /\bPONG\b/.test(t) && !/새 (Claude|Codex) 세션/.test(t)));
check("no stray --resume was typed (single session, prompt injected once)", !inThread("3.0").some((p) => p.text.includes("--resume")));
console.log("  posts so far:", inThread("3.0").map((p) => p.text.slice(0, 60)));

// 4. 같은 스레드 두 번째 메시지 → 주입 → PONG2
const before = inThread("3.0").length;
await bridge.handleMessage(msg("Now reply with exactly the word PONG2 and nothing else.", "3.1", "3.0"));
check("follow-up injected reply PONG2 arrives", await waitPost("3.0", (t) => /PONG2/.test(t)));
check("no echo of the injected prompt in the thread", !inThread("3.0").slice(before).some((p) => p.text.includes("터미널에서")));

// 4b. 곁가지 프로세스의 hook 은 거부된다 — 이 surface 에 살아 있는 claude 가 붙어 있는데 다른 pid(여기서는 테스트 자신)가 Stop 을 보고하면 422, 스레드에도 안 올라간다.
const intruder = await fetch(`http://127.0.0.1:${PORT}/hook/claude?surface=${row!.surface_id}&pid=${process.pid}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ hook_event_name: "Stop", session_id: "11111111-0000-4000-8000-000000000000", cwd: "/tmp", last_assistant_message: "INTRUDER" }),
});
await wait(500);
check("hook from a side process (other pid) is rejected (422)", intruder.status === 422);
check("side-process text never reaches the thread", !inThread("3.0").some((p) => p.text.includes("INTRUDER")));

// 4c. 권한 확인을 Slack 에서 답한다 — 기다리는 중이 아니면 거절, Bash 권한 대화상자가 뜨면 알림이 올라오고 `!at yes` 가 Enter 를 보내 실행된다.
await bridge.handleMessage(msg("!at yes", "3.15", "3.0"));
check("!at yes while idle is refused", inThread("3.0").at(-1)!.text.includes("기다리고 있지 않습니다"));
const beforePerm = inThread("3.0").length;
// printf/echo 같은 단순 명령은 Claude Code 가 승인 없이 실행하므로, 승인이 필요한 mkdir 를 앞에 붙인다.
const permDir = path.join(os.tmpdir(), `at-perm-${process.pid}`);
await bridge.handleMessage(msg(`Use the Bash tool to run exactly this one command: mkdir -p ${permDir} && printf 'AT_PERM_%s' OK — then reply with only the command output.`, "3.16", "3.0"));
check("permission notification posted with !at yes hint", await waitPost("3.0", (t) => t.includes("!at yes") && t.startsWith("⏳")));
const waiting = await daemon.waitUntil(() => daemon.surface(row!.surface_id)?.surface.agent?.status === "waiting", 10_000);
check("agent badge shows waiting", waiting);
await bridge.handleMessage(msg("y", "3.17", "3.0"));
check("bare y is taken as an answer", inThread("3.0").at(-1)!.text.includes("허용했습니다"));
check("command ran after approval: AT_PERM_OK in the reply", await waitPost("3.0", (t) => /AT_PERM_OK/.test(t) && !t.startsWith("⏳")));
console.log("  perm posts:", inThread("3.0").slice(beforePerm).map((p) => p.text.slice(0, 70)));

// 4d. AskUserQuestion — PreToolUse(matcher AskUserQuestion) → ❓ 질문+선택지 게시(따라오는 ⏳ 권한 알림은 억제) → 번호만 쓰면 숫자 키+Enter → 답변(ANSWER=Blue).
//     이어 같은 질문을 다시 시켜 글로 답하면 "직접 입력" 항목으로 들어간다(ANSWER=Green).
const beforeAsk = inThread("3.0").length;
await bridge.handleMessage(msg("Use the AskUserQuestion tool exactly once to ask me which color I prefer. Give exactly two options: Red and Blue. After I answer, reply with only the word ANSWER=<my choice>.", "3.18", "3.0"));
check("ask question posted with numbered options", await waitPost("3.0", (t) => t.startsWith("❓") && /1\. \*Red\*/.test(t) && /2\. \*Blue\*/.test(t)));
await wait(1500);
check("permission notification suppressed while a question is pending", !inThread("3.0").slice(beforeAsk).some((p) => p.text.startsWith("⏳")));
await bridge.handleMessage(msg("2", "3.19", "3.0"));
check("bare number answers the question", inThread("3.0").at(-1)!.text.includes("2번(Blue)"));
check("claude received the choice: ANSWER=Blue", await waitPost("3.0", (t) => /ANSWER=Blue/.test(t)));
await bridge.handleMessage(msg("Ask me the same color question once more with the same two options, then reply with only ANSWER=<my answer>.", "3.20", "3.0"));
check("second question posted", await waitPost("3.0", (t) => t.startsWith("❓") && inThread("3.0").filter((p) => p.text.startsWith("❓")).length >= 2));
await bridge.handleMessage(msg("!at answer Green", "3.21", "3.0"));
check("free-text answer goes through the 'type something' option", inThread("3.0").at(-1)!.text.includes("답을 넣었습니다"));
check("claude received the free text: ANSWER=Green", await waitPost("3.0", (t) => /ANSWER=Green/i.test(t)));

// 5. list · status
await bridge.handleMessage(msg("!at list", "3.2", "3.0"));
const list = inThread("3.0").at(-1)!.text;
check("!at list shows the workspace with (이 스레드) marker and claude badge", list.includes("(이 스레드)") && list.includes("claude"));
await bridge.handleMessage(msg("!at status", "3.3", "3.0"));
check("!at status names the session", inThread("3.0").at(-1)!.text.includes(row!.session_id!));

// 5b. screen · key — hook 없이 화면만 보고 답해야 하는 TUI 확인 창(폴더 신뢰 등) 대비 장치
await bridge.handleMessage(msg("!at screen 10", "3.4", "3.0"));
const screen = inThread("3.0").at(-1)!.text;
check("!at screen posts the terminal screen in a code block", screen.startsWith("🖥") && screen.includes("```"));
check("!at screen strips ANSI control sequences", !/\x1b/.test(screen));
await bridge.handleMessage(msg("!at key nosuchkey", "3.5", "3.0"));
check("!at key refuses an unknown key name instead of sending it", inThread("3.0").at(-1)!.text.includes("보낼 키를 적어 주세요"));
await bridge.handleMessage(msg("!at key esc", "3.6", "3.0"));
check("!at key sends the key and shows the screen after it", inThread("3.0").at(-1)!.text.startsWith("⌨️ 보냈습니다"));

// 6. 다른 스레드에서 attach → 같은 세션 → 두 스레드에 답변
await bridge.handleMessage(msg("!at list", "4.0"));
const idx = daemon.workspaces.findIndex((w) => w.id === row!.workspace_id) + 1;
await bridge.handleMessage(msg(`!at attach ${idx}`, "4.1", "4.0"));
check("attach by number links the second thread", store.get("D1:4.0")?.surface_id === row!.surface_id && inThread("4.0").at(-1)!.text.includes("연결됨"));
await bridge.handleMessage(msg("Now reply with exactly the word PONG3 and nothing else.", "4.2", "4.0"));
const both = await Promise.all([waitPost("4.0", (t) => /PONG3/.test(t)), waitPost("3.0", (t) => /PONG3/.test(t))]);
check("reply PONG3 reaches both mapped threads", both[0] && both[1]);

// 7. fuzzy attach · detach
await bridge.handleMessage(msg("!at attach slack-3", "5.0"));
check("fuzzy attach by name hint links", store.get("D1:5.0")?.surface_id === row!.surface_id);
await bridge.handleMessage(msg("!at detach", "5.1", "5.0"));
await bridge.handleMessage(msg("!at status", "5.2", "5.0"));
check("detach clears the mapping", !store.get("D1:5.0") && inThread("5.0").at(-1)!.text.includes("연결되지"));

// 8. `!at end` — 워크스페이스 닫기 + 스레드 닫힘. 3.0 이 끝내면 같은 surface 에 붙은 4.0 도 닫힌다.
await bridge.handleMessage(msg("!at end", "3.4", "3.0"));
check("!at end closes the workspace in the daemon", !daemon.workspaces.some((w) => w.id === row!.workspace_id) && inThread("3.0").at(-1)!.text.includes("닫았습니다"));
check("ended thread keeps its row with ended_at", !!store.get("D1:3.0")?.ended_at);
check("other thread on the same surface is told and ended", inThread("4.0").at(-1)!.text.includes("다른 스레드에서") && !!store.get("D1:4.0")?.ended_at);
const wsCount = daemon.workspaces.length;
await bridge.handleMessage(msg("Reply with PONG4.", "3.5", "3.0"));
check("message to an ended thread is refused without creating a session", inThread("3.0").at(-1)!.text.includes("닫혔습니다") && daemon.workspaces.length === wsCount);
await bridge.handleMessage(msg("!at status", "3.6", "3.0"));
check("!at status on an ended thread says it is closed", inThread("3.0").at(-1)!.text.includes("닫혔습니다"));
await bridge.handleMessage(msg("!at end", "3.7", "3.0"));
check("!at end twice is idempotent", inThread("3.0").at(-1)!.text.includes("닫혔습니다"));
await bridge.handleMessage(msg("!at end", "6.0"));
check("!at end on an unmapped thread is refused", inThread("6.0").at(-1)!.text.includes("연결되지"));

// 9. Codex 세션 — `!at new --agent codex <저장소>` 로 대화형 codex 를 띄우고(저장소 안이라 신뢰 확인 없음), SessionStart 사건으로 세션 ID 가 스레드에 적히고,
//    Stop 사건의 last_assistant_message(PONGC)가 올라온다. 이어 붙여넣기 주입(PONGC2)도 통한다. Codex hook 은 ~/.codex/hooks.json 에 설치·신뢰돼 있어야 한다.
await bridge.handleMessage(msg(`!at new --agent codex ${repo} Reply with exactly the word PONGC and nothing else.`, "9.0"));
check("codex session announced", /새 Codex 세션/.test(inThread("9.0").at(-1)!.text));
const crow = store.get("D1:9.0");
check("thread row records agent=codex without a preassigned session id", crow?.agent === "codex" && crow.session_id === null);
check("codex answer PONGC arrives via Stop hook", await waitPost("9.0", (t) => /\bPONGC\b/.test(t) && !/새 Codex/.test(t), 120_000));
check("session id filled from codex SessionStart", !!store.get("D1:9.0")?.session_id);
await bridge.handleMessage(msg("Now reply with exactly the word PONGC2 and nothing else.", "9.1", "9.0"));
check("codex follow-up via paste injection answers PONGC2", await waitPost("9.0", (t) => /PONGC2/.test(t), 120_000));
await bridge.handleMessage(msg("!at status", "9.2", "9.0"));
check("!at status shows the codex badge", inThread("9.0").at(-1)!.text.includes("codex"));
await bridge.handleMessage(msg("!at end", "9.3", "9.0"));
await wait(500);
daemon.stop();
fs.rmSync(settings, { force: true });
fs.rmSync(dbDir, { recursive: true, force: true });
fs.rmSync(permDir, { recursive: true, force: true });
const ok = results.every(Boolean);
console.log(ok ? "SLACK-BRIDGE OK" : "SLACK-BRIDGE FAIL");
process.exit(ok ? 0 : 1);
