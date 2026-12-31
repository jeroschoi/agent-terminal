// 시나리오: 채널 감시(watchChannels) — Slack 전송 없이 가짜 poster 로, 격리 데몬 + 실제 claude(haiku) 세션과 왕복한다. 모델 호출 1회.
//   1. 감시 채널의 새 최상위 글 → notifyUser 와의 DM 에 알림 글(postNew) → 그 DM 스레드에 묶인 새 세션 + prompt({ts}·{permalink} 치환)가 첫 질의로 들어가 답변이 DM 스레드에 온다
//   2. 같은 원 글이 다시 오면(이벤트 중복) 세션을 또 띄우지 않는다
//   3. 감시 채널이 아닌 글·스레드 답글은 무시한다
//   4. postNew 가 없는 poster 면 감시가 조용히 꺼진다
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge, type IncomingMessage } from "../apps/slack-bridge/src/bridge.ts";
import { DaemonClient } from "../apps/slack-bridge/src/daemon.ts";
import { Store } from "../apps/slack-bridge/src/store.ts";
import { loadWatchRules, parseWatchRules } from "../apps/slack-bridge/src/config.ts";
import { DATA_DIR, PORT, wait } from "./lib/client.mts";

const results: boolean[] = [];
const check = (label: string, ok: boolean) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${label}`); };
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const posts: { channel: string; threadTs: string; text: string }[] = [];
const roots: { channel: string; text: string }[] = [];
let rootSeq = 0;
const poster = {
  post: async (channel: string, threadTs: string, text: string) => { posts.push({ channel, threadTs, text }); },
  postNew: async (channel: string, text: string) => { roots.push({ channel, text }); rootSeq++; return { channel: `D${channel}`, ts: `9.${rootSeq}` }; },
  permalink: async (channel: string, ts: string) => `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}`,
};
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "at-watch-"));
const store = new Store(dbDir);
const daemon = new DaemonClient(`ws://127.0.0.1:${PORT}/ws`, DATA_DIR);
daemon.start();
await new Promise<void>((r) => { const t = setInterval(() => { if (daemon.connected) { clearInterval(t); r(); } }, 50); });
await wait(300);

const rules = parseWatchRules([{ channel: "CWATCH", cwd: repo, notifyUser: "UME", name: "이슈채널", prompt: "Reply with exactly: WATCH {ts} {permalink}" }, { bad: true }]);
check("parseWatchRules keeps valid rules, defaults includeBots, drops bad ones", rules.length === 1 && rules[0]!.includeBots && rules[0]!.name === "이슈채널" && rules[0]!.cwd === repo);
// 스위치: 기본 꺼짐. watchEnabled 가 정확히 true 일 때만 규칙이 살아난다.
const ruleJson = [{ channel: "CWATCH", notifyUser: "UME", prompt: "x" }];
check("watchEnabled defaults off: rules ignored unless watchEnabled is exactly true", loadWatchRules({ watchChannels: ruleJson }).length === 0 && loadWatchRules({ watchEnabled: "true", watchChannels: ruleJson }).length === 0 && loadWatchRules({ watchEnabled: false, watchChannels: ruleJson }).length === 0 && loadWatchRules({ watchEnabled: true, watchChannels: ruleJson }).length === 1);

const bridge = new Bridge({
  botToken: "x", appToken: "x", port: PORT, dataDir: dbDir, allowedUsers: ["UME"], defaultCwd: repo, projectsRoot: path.dirname(repo), group: "default",
  claudeArgs: ["--model", "haiku", "--permission-mode", "acceptEdits"], claudeAccount: null, watchChannels: rules,
}, daemon, store, poster, "UBOT");

const inThread = (threadTs: string) => posts.filter((p) => p.threadTs === threadTs);
const waitPost = (threadTs: string, pred: (t: string) => boolean, timeout = 90_000) => new Promise<boolean>((r) => {
  const t0 = Date.now();
  const t = setInterval(() => { if (inThread(threadTs).some((p) => pred(p.text))) { clearInterval(t); r(true); } else if (Date.now() - t0 > timeout) { clearInterval(t); r(false); } }, 100);
});

// 1. 감시 채널 새 글(봇이 올린 것으로 가정: user 가 bot_id)
const source: IncomingMessage = { channel: "CWATCH", user: "B123", text: "[결제 오류] 무언가 이상합니다", ts: "1700000000.000100" };
await bridge.handleWatched(source);
check("notice posted to notifyUser DM with permalink and preview", roots.length === 1 && roots[0]!.channel === "UME" && roots[0]!.text.includes("p1700000000000100") && roots[0]!.text.includes("결제 오류"));
const row = store.get("DUME:9.1");
check("DM thread mapped to a new workspace/surface/session in rule cwd", !!row && !!row.workspace_id && !!row.session_id);
check("session announced in the DM thread, not in the channel", inThread("9.1").some((p) => /새 Claude 세션/.test(p.text)) && !posts.some((p) => p.channel === "CWATCH"));
check("prompt reply arrives with substituted ts and permalink", await waitPost("9.1", (t) => t.includes("WATCH") && t.includes("1700000000.000100") && t.includes("p1700000000000100")));

// 2. 중복 이벤트
await bridge.handleWatched(source);
check("duplicate source message does not open another session", roots.length === 1);

// 3. 무시 대상
await bridge.handleWatched({ channel: "COTHER", user: "U1", text: "x", ts: "1.0" });
await bridge.handleWatched({ channel: "CWATCH", user: "U1", text: "reply", ts: "1.1", threadTs: "1700000000.000100" });
check("non-watched channel and thread replies are ignored", roots.length === 1);

// 4. postNew 없는 poster
const quiet = new Bridge({ botToken: "x", appToken: "x", port: PORT, dataDir: dbDir, allowedUsers: [], defaultCwd: repo, projectsRoot: repo, group: "default", claudeArgs: [], claudeAccount: null, watchChannels: rules }, daemon, new Store(fs.mkdtempSync(path.join(os.tmpdir(), "at-watch2-"))), { post: poster.post }, "UBOT");
await quiet.handleWatched({ channel: "CWATCH", user: "U1", text: "y", ts: "2.0" });
check("poster without postNew → watch silently disabled", roots.length === 1);

// 정리: 띄운 워크스페이스 닫기
if (row) { try { await daemon.closeWorkspace?.(row.workspace_id); } catch { /* 선택 */ } }
daemon.stop();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
