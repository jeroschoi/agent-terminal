import { z } from "zod";

export * from "./crypto.js";
export * from "./goals.js";
import { GoalBoard } from "./goals.js";

// ---- 바깥 프레임(평문) ----
// 소켓이 열리면 먼저 이 프레임들로 페어링·핸드셰이크를 한다. 그 뒤의 모든 메시지는 sealed 안에만 실린다.
export const OuterFrame = z.discriminatedUnion("t", [
  // 핸드셰이크: 기기 id 와 24바이트 난수(base64). 데몬은 난수를 돌려주고 양쪽이 세션 키를 파생한다.
  z.object({ t: z.literal("hs.hello"), deviceId: z.string(), nonce: z.string() }),
  z.object({ t: z.literal("hs.ack"), nonce: z.string() }),
  z.object({ t: z.literal("hs.fail"), reason: z.enum(["unknown-device", "bad-request"]) }),
  // 페어링: 화면의 일회용 코드 + 새 기기 공개키. 성공하면 기기 id·데몬 공개키·코드 증명이 돌아온다.
  z.object({ t: z.literal("pair.request"), code: z.string(), devicePub: z.string(), name: z.string().max(64) }),
  z.object({ t: z.literal("pair.ok"), deviceId: z.string(), daemonPub: z.string(), proof: z.object({ nonce: z.string(), box: z.string() }) }),
  z.object({ t: z.literal("pair.fail"), reason: z.enum(["bad-code", "expired", "too-many-attempts"]) }),
  // 봉인 프레임: n 은 단조 증가 카운터, c 는 secretbox 결과(base64)
  z.object({ t: z.literal("sealed"), n: z.number().int().positive(), c: z.string() }),
]);
export type OuterFrame = z.infer<typeof OuterFrame>;

// ---- 봉인 안: 클라이언트 → 데몬 ----
export const ClientMessage = z.discriminatedUnion("t", [
  // group: 이 클라이언트(창)가 다루는 워크스페이스 묶음. 데몬은 그 group 의 워크스페이스만 보낸다. 기본 "default".
  // group "*" 는 모든 창의 워크스페이스를 받는 관찰자(Slack 다리 등)용.
  z.object({ t: z.literal("hello"), client: z.string().optional(), group: z.string().optional() }),
  // cwd 를 주면 그 디렉토리, 없으면 fromWorkspaceId 의 셸이 지금 있는 디렉토리(cd 반영), 둘 다 없으면 홈
  // command: 셸이 뜬 뒤 실행할 명령(워커 세션 기동용). 데몬은 rc 를 읽는 대화형 셸로 명령을 먼저 돌리고 끝나면 셸을 다시 띄워 surface 를 유지한다.
  // group 을 주면 hello 의 group 대신 그 창에 만든다(관찰자 클라이언트가 default 창에 만들 때).
  // claudeAccount: 이 워크스페이스의 셸이 쓸 Claude Code 계정 이름(<dataDir>/claude-accounts/<이름> 을 CLAUDE_CONFIG_DIR 로 물려줌). 없으면 fromWorkspaceId 의 계정을 잇고, 그것도 없으면 기본 계정(~/.claude).
  z.object({ t: z.literal("workspace.create"), cwd: z.string().optional(), name: z.string().optional(), fromWorkspaceId: z.string().optional(), command: z.string().optional(), group: z.string().optional(), claudeAccount: z.string().optional() }),
  // Claude Code 계정 디렉토리 만들기/지우기. 결과는 state 의 claudeAccounts 로 돌아온다.
  z.object({ t: z.literal("accounts.create"), name: z.string() }),
  z.object({ t: z.literal("accounts.remove"), name: z.string() }),
  z.object({ t: z.literal("workspace.rename"), workspaceId: z.string(), name: z.string() }),
  // 한도 자동 전환(2026-09-23) 켜기/끄기. 켜진 워크스페이스에서 Claude 세션이 사용 한도로 멈추면 데몬이 다른 계정으로 같은 세션을 이어 간다.
  // 다른 계정의 한도를 쓰는 기능이라 워크스페이스마다 사람이 켜야 하고, 기본값은 꺼짐이다. 결과는 state 의 WorkspaceInfo.failover 로 돌아온다.
  z.object({ t: z.literal("workspace.failover"), workspaceId: z.string(), enabled: z.boolean() }),
  z.object({ t: z.literal("workspace.close"), workspaceId: z.string() }),
  z.object({ t: z.literal("surface.create"), workspaceId: z.string(), command: z.string().optional() }),
  z.object({ t: z.literal("surface.attach"), surfaceId: z.string(), cols: z.number().int().positive(), rows: z.number().int().positive() }),
  z.object({ t: z.literal("surface.detach"), surfaceId: z.string() }),
  z.object({ t: z.literal("surface.input"), surfaceId: z.string(), data: z.string() }),
  z.object({ t: z.literal("surface.resize"), surfaceId: z.string(), cols: z.number().int().positive(), rows: z.number().int().positive() }),
  z.object({ t: z.literal("surface.close"), surfaceId: z.string() }),
  // 붙지 않고 지금 화면만 한 번 받아 본다(답은 surface.snapshot). attach 와 달리 화면 크기를 바꾸지 않고 이후 출력도 받지 않는다 —
  // Slack 다리가 hook 이 없는 TUI 확인 창(폴더 신뢰 등)을 사람에게 보여 주려고 쓴다. 옛 데몬은 모르는 메시지라 무시한다.
  z.object({ t: z.literal("surface.peek"), surfaceId: z.string() }),
  // 클라이언트 쪽 사건(키 처리·연결·attach 등)을 데몬 로그 파일에 함께 남긴다. 나중에 문제를 추적하는 증거용.
  z.object({ t: z.literal("client.log"), level: z.enum(["debug", "info", "warn", "error"]), msg: z.string(), data: z.record(z.unknown()).optional() }),
  // 새 기기를 붙이기 위한 일회용 코드 발급. 이미 페어링된 기기(데스크톱 등)에서만 요청할 수 있다.
  // 관찰자(2026-09-22): 워크스페이스의 에이전트 세션 transcript 를 근거로 답하는 별도 대화. 세션에는 아무것도 넣지 않는다.
  //   ask: 질문 하나. 답은 observer.thread 로 돌아온다(질문 직후 pending, 답이 오면 done/error). 한 워크스페이스에 한 번에 하나만.
  //   history: 그 워크스페이스의 스레드를 보내 달라. clear: 스레드와 관찰자 세션을 지운다(다음 질문은 새 세션).
  z.object({ t: z.literal("observer.ask"), workspaceId: z.string(), question: z.string().min(1).max(8000) }),
  z.object({ t: z.literal("observer.history"), workspaceId: z.string() }),
  z.object({ t: z.literal("observer.clear"), workspaceId: z.string() }),
  // 세션 기록 찾기(2026-11-06): 워크스페이스의 에이전트 세션 기록(transcript .jsonl) 전체에서 찾는다. 전체화면 Claude("tui": "fullscreen")는
  // 지난 대화를 터미널 버퍼에 남기지 않아 터미널 찾기(⌘F)로는 지금 화면만 보이기 때문이다. 답은 요청한 클라이언트에만 transcript.results 로 간다.
  //   requestId: 클라이언트가 붙이는 번호. 입력하는 대로 다시 보내므로 늦게 도착한 옛 답을 버리는 데 쓴다.
  //   caseSensitive: 대소문자 구분. regex: query 를 정규식으로 해석(틀리면 error 가 채워진 답).
  z.object({ t: z.literal("transcript.search"), requestId: z.number().int(), workspaceId: z.string(), query: z.string().min(1).max(500), caseSensitive: z.boolean().default(false), regex: z.boolean().default(false) }),
  z.object({ t: z.literal("pair.offer") }),
  z.object({ t: z.literal("devices.list") }),
  z.object({ t: z.literal("devices.revoke"), deviceId: z.string() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// 이 surface 의 셸 아래에서 돌고 있는 코딩 에이전트 세션. 데몬이 에이전트의 세션 레지스트리(Claude: ~/.claude/sessions/<pid>.json)를
// 읽고 프로세스 조상 사슬로 surface 에 묶는다. status 는 에이전트가 스스로 보고한 값이다.
//   busy = 작업 중, waiting = 사용자 입력·권한 대기(waitingFor 에 사유), idle = 응답을 끝내고 쉼, unknown = 레지스트리에 status 가 없음
export const AgentInfo = z.object({
  kind: z.enum(["claude", "codex"]),
  pid: z.number(),
  sessionId: z.string(),
  // 사용자가 --name 으로 붙였거나 에이전트가 자동으로 만든 표시 이름
  name: z.string().nullable(),
  status: z.enum(["busy", "idle", "waiting", "unknown"]),
  waitingFor: z.string().nullable(),
  cwd: z.string(),
  updatedAt: z.number(),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

export const SurfaceInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  // 셸이 지금 있는 디렉토리(cd 반영). 옛 데몬 응답에는 없으므로 클라이언트는 WorkspaceInfo.cwd 로 대체한다.
  cwd: z.string().optional(),
  // cwd 의 git 브랜치(detached 면 짧은 해시, 저장소 밖이면 null). 옛 데몬 응답에는 없다.
  branch: z.string().nullable().optional(),
  // 이 셸 아래 에이전트 세션이 일하는 디렉토리(Claude hook 의 cwd — 세션 안에서 cd 하면 따라간다)와 그곳의 git 브랜치(2026-10-07).
  // 셸은 본체 저장소에 있고 세션은 worktree 에서 일하는 경우 cwd/branch 와 달라진다. 에이전트가 없거나 옛 데몬이면 null.
  agentCwd: z.string().nullable().optional(),
  agentBranch: z.string().nullable().optional(),
  alive: z.boolean(),
  pid: z.number().nullable(),
  createdAt: z.number(),
  // 에이전트 추적을 모르는 옛 데몬의 응답도 받아들이도록 기본값을 둔다.
  agent: AgentInfo.nullable().default(null),
  // 이 surface 의 에이전트 세션이 알려 온 목표와 작업 목록(작업 패널, goals.ts). 데몬이 PTY 출력의 OSC 7420 에서 읽는다. null = 목록 없음.
  // 터미널 출력은 그 surface 에 붙은 클라이언트에게만 가므로, 보고 있지 않은 세션의 목록도 따라오도록 state 에 싣는다(2026-12-29).
  // 필드가 아예 없으면 옛 데몬이다: 웹은 그때만 터미널 출력에서 직접 읽은 값으로 대신한다.
  goals: GoalBoard.nullable().optional(),
});
export type SurfaceInfo = z.infer<typeof SurfaceInfo>;

// Claude Code 계정(설정 디렉토리 하나). email 은 그 디렉토리의 .claude.json 에서 읽은 로그인 계정, 로그인 전이면 null.
export const ClaudeAccountInfo = z.object({ name: z.string(), email: z.string().nullable(), configDir: z.string() });
export type ClaudeAccountInfo = z.infer<typeof ClaudeAccountInfo>;

export const WorkspaceInfo = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
  // group 을 모르는 옛 데몬의 응답도 받아들이도록 기본값을 둔다.
  group: z.string().default("default"),
  // 이 워크스페이스의 셸이 쓰는 Claude Code 계정 이름. null = 기본 계정(~/.claude). 옛 데몬 응답에는 없다.
  claudeAccount: z.string().nullable().default(null),
  // 한도 자동 전환이 켜져 있는지. 전환이 일어나면 claudeAccount 가 넘겨받은 계정으로 바뀐다. 옛 데몬 응답에는 없다.
  failover: z.boolean().default(false),
  createdAt: z.number(),
  surfaces: z.array(SurfaceInfo),
});
export type WorkspaceInfo = z.infer<typeof WorkspaceInfo>;

export const DeviceInfo = z.object({
  id: z.string(),
  name: z.string(),
  // 데몬과 같은 맥에서 쓰는 기본 기기(데스크톱 앱·로컬 브라우저). 폐기할 수 없다.
  local: z.boolean(),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

// 에이전트 hook 사건. Claude Code 의 hook(Stop 등)이 데몬 POST /hook/claude 로 보고한 것을 surface 에 묶어 그대로 흘려보낸다.
// stop 의 text 는 그 턴의 마지막 assistant 메시지(Stop hook 의 last_assistant_message) — Slack 다리 등이 답변 본문으로 쓴다.
export const AgentEvent = z.object({
  t: z.literal("agent.event"),
  surfaceId: z.string(),
  workspaceId: z.string(),
  kind: z.enum(["claude", "codex"]),
  // ask: Claude 의 AskUserQuestion(PreToolUse hook, matcher AskUserQuestion) — questions 에 질문·선택지가 실린다. 답은 터미널 선택 UI 에 숫자 키 + Enter 로 넣는다(2026-09-18 실측).
  event: z.enum(["session_start", "prompt", "stop", "notification", "session_end", "ask"]),
  sessionId: z.string(),
  cwd: z.string(),
  at: z.number(),
  promptId: z.string().optional(),
  questions: z.array(z.object({
    question: z.string(),
    header: z.string().optional(),
    multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  })).optional(),
  // prompt: 사용자가 보낸 프롬프트 본문
  prompt: z.string().optional(),
  // stop: 마지막 assistant 메시지 본문(없으면 transcript 에서 읽는다)
  text: z.string().optional(),
  transcriptPath: z.string().optional(),
  // notification: 권한 요청·유휴 알림 등의 문구와 종류
  message: z.string().optional(),
  notificationType: z.string().optional(),
});
export type AgentEvent = z.infer<typeof AgentEvent>;

// Claude Code 한도 하나. Claude Code 가 /usage 로 받아 .claude.json 의 cachedUsageUtilization.utilization.limits[] 에 캐시한 값을 그대로 옮긴다(2026-09-22 실측).
//   kind: session = 5시간 창 · weekly_all = 주간 전체 · weekly_scoped = 특정 모델(model)에만 걸리는 주간 한도. 모르는 값도 버리지 않는다.
//   percent 는 "쓴 비율" 이다(잔량 = 100 - percent). severity 는 normal | critical(막힘).
//   five_hour 만 보면 안 된다 — 5시간 창이 14% 여도 weekly_scoped 의 Fable 이 100·critical 이면 이미 막혀 있다.
export const ClaudeUsageLimit = z.object({
  kind: z.string(),
  percent: z.number(),
  severity: z.string(),
  // 초기화 시각(epoch ms). 없으면 null.
  resetsAt: z.number().nullable(),
  // 이 한도가 지금 적용 대상인지(캐시의 is_active). 막힘 여부가 아니라 "현재 모델에 걸리는 한도" 표시로만 쓴다.
  isActive: z.boolean(),
  // weekly_scoped 의 모델 표시 이름(Fable 등), 그 밖에는 null.
  model: z.string().nullable(),
});
export type ClaudeUsageLimit = z.infer<typeof ClaudeUsageLimit>;

// 계정 하나의 한도 묶음. account null = 기본 계정(~/.claude.json), 그 밖에는 ClaudeAccountInfo.name.
// fetchedAt 은 Claude Code 가 서버에서 값을 받은 시각(캐시의 fetchedAtMs). 쉬고 있는 계정은 값이 낡으므로 클라이언트는 이 시각으로 신선도를 판정한다.
// limits 가 비어 있으면 그 계정에서 아직 /usage 값을 받은 적이 없다(로그인 전 포함).
export const ClaudeUsageInfo = z.object({
  account: z.string().nullable(),
  fetchedAt: z.number().nullable(),
  limits: z.array(ClaudeUsageLimit),
});
export type ClaudeUsageInfo = z.infer<typeof ClaudeUsageInfo>;

// 관찰자 스레드의 글 하나. role user = 사람이 물은 것, observer = 관찰자 모델의 답.
//   status pending = 답을 만드는 중(observer 글에만), done = 끝, error = 실패(text 에 사유).
//   account/model 은 답을 만든 관찰자의 Claude 계정(null = 기본)과 모델.
export const ObserverMessage = z.object({
  id: z.string(),
  role: z.enum(["user", "observer"]),
  text: z.string(),
  at: z.number(),
  status: z.enum(["pending", "done", "error"]),
  account: z.string().nullable().optional(),
  model: z.string().optional(),
});
export type ObserverMessage = z.infer<typeof ObserverMessage>;

// 세션 기록 찾기 결과 하나 = 기록의 항목(대화 글·도구 호출·도구 결과) 하나.
//   index: 기록에서 몇 번째 항목인지(0부터, 오래된 순). role: user 사람, assistant 에이전트, tool_use 도구 호출(명령·경로 요약), tool_result 도구 결과.
//   at: 항목 시각(ms, 기록에 없으면 null). snippet: 첫 일치 앞뒤를 잘라 한 줄로 편 글(잘렸으면 앞뒤에 …).
//   ranges: snippet 안의 일치 구간 [시작, 끝). count: 그 항목 전체의 일치 수.
export const TranscriptHit = z.object({
  index: z.number(),
  role: z.enum(["user", "assistant", "tool_use", "tool_result"]),
  at: z.number().nullable(),
  snippet: z.string(),
  ranges: z.array(z.tuple([z.number(), z.number()])),
  count: z.number(),
});
export type TranscriptHit = z.infer<typeof TranscriptHit>;

// ---- 봉인 안: 데몬 → 클라이언트 ----
export const ServerMessage = z.discriminatedUnion("t", [
  AgentEvent,
  // 워크스페이스 하나의 관찰자 스레드 전체(스레드는 짧으므로 매번 통째로 보낸다). ask·history·clear 뒤와 답이 끝날 때 모든 클라이언트에 방송한다.
  // busy 는 지금 답을 만드는 중이라 새 질문을 받지 않는다는 뜻. 옛 데몬은 보내지 않는다.
  z.object({ t: z.literal("observer.thread"), workspaceId: z.string(), messages: z.array(ObserverMessage), busy: z.boolean() }),
  // transcript.search 의 답. file: 찾은 기록 파일(없으면 null — 에이전트 세션 기록이 없는 워크스페이스). live: 지금 돌고 있는 세션의 기록인지.
  // hits: 최근 항목부터 최대 200개. total: 전체 일치 수. truncated: hits 가 잘렸는지. error: 정규식 오류·읽기 실패 사유.
  z.object({
    t: z.literal("transcript.results"), requestId: z.number(), workspaceId: z.string(), file: z.string().nullable(), live: z.boolean(),
    hits: z.array(TranscriptHit), total: z.number(), truncated: z.boolean(), error: z.string().optional(),
  }),
  // 모든 계정의 Claude Code 한도. hello 직후 한 번, 그 뒤 어느 계정의 .claude.json 이 바뀔 때마다 전체를 다시 보낸다(옛 데몬은 보내지 않는다).
  z.object({ t: z.literal("claude.usage"), accounts: z.array(ClaudeUsageInfo) }),
  // claudeAccounts: 데몬이 아는 Claude Code 계정 목록. 옛 데몬 응답에는 없다.
  z.object({ t: z.literal("state"), workspaces: z.array(WorkspaceInfo), claudeAccounts: z.array(ClaudeAccountInfo).default([]) }),
  // surfaceId·command 는 command 를 아는 데몬만 채운다. 옛 데몬 응답에는 없으므로 클라이언트(at spawn)는 그때 입력 주입으로 대체한다.
  z.object({ t: z.literal("workspace.created"), workspaceId: z.string(), surfaceId: z.string().optional(), command: z.string().optional() }),
  z.object({ t: z.literal("surface.snapshot"), surfaceId: z.string(), data: z.string(), cols: z.number(), rows: z.number() }),
  z.object({ t: z.literal("surface.output"), surfaceId: z.string(), data: z.string() }),
  z.object({ t: z.literal("surface.title"), surfaceId: z.string(), title: z.string() }),
  z.object({ t: z.literal("surface.exit"), surfaceId: z.string(), exitCode: z.number() }),
  z.object({ t: z.literal("error"), message: z.string() }),
  // 페어링 코드. hosts 는 새 기기가 붙을 수 있는 데몬 주소 후보(host:port), url 은 QR 에 담는 at://pair 링크.
  z.object({ t: z.literal("pair.offer"), code: z.string(), hosts: z.array(z.string()), url: z.string(), expiresAt: z.number() }),
  // 어떤 기기가 방금 페어링을 끝냈다 (코드 화면을 닫으라는 신호)
  z.object({ t: z.literal("pair.done"), device: DeviceInfo }),
  z.object({ t: z.literal("devices"), devices: z.array(DeviceInfo) }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
