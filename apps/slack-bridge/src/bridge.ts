import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentEvent, WorkspaceInfo } from "@agent-terminal/protocol";
import { recordAccessRequest } from "./access.js";
import { readAllowedUsers, type BridgeConfig } from "./config.js";
import type { DaemonClient } from "./daemon.js";
import { cleanSlackText, KEYS, sessionTitle, parseKeys, pasteSequence, relativeTime, screenText, shellQuote, splitMessage, toMrkdwn } from "./format.js";
import { errorInfo, log } from "./log.js";
import type { Store, ThreadRow } from "./store.js";

// Slack 쪽에서 들어온 메시지(멘션·DM·매핑된 스레드의 답글). 전송 계층(socket mode)과 무관한 형태로 받는다.
export interface IncomingMessage { channel: string; user: string; text: string; ts: string; threadTs?: string }
// 스레드가 붙은 세션의 종류. 새 세션 명령(claude / codex)과 복구 명령(claude --resume / codex resume)이 갈린다.
export type AgentKind = "claude" | "codex";
// 답글을 올리는 쪽. 테스트에서는 가짜로 바꿔 끼운다. userName 은 접근 요청 기록에 붙일 표시 이름(없어도 된다).
export interface SlackPoster {
  post(channel: string, threadTs: string, text: string): Promise<void>;
  userName?(id: string): Promise<string | undefined>;
  // 채널 감시(watchChannels)가 쓰는 두 가지: 알림 글(DM 스레드 뿌리) 올리기 · 원 글의 permalink. 없으면 감시 기능이 꺼진다.
  postNew?(channel: string, text: string): Promise<{ channel: string; ts: string }>;
  permalink?(channel: string, ts: string): Promise<string>;
}

const HELP = [
  "*agent-terminal 다리 명령*",
  "`!at list` — 워크스페이스 목록(번호)",
  "`!at attach <번호|힌트>` — 이 스레드를 기존 세션에 연결 (`!at attach` 만 치면 목록)",
  "`!at new [--agent codex] [--account <계정>] [디렉토리] [첫 질문]` — 지정 디렉토리에서 새 세션 (기본 Claude. `--agent codex` 는 Codex — 디렉토리는 git 저장소여야 신뢰 확인 없이 뜬다. 계정은 `!at accounts` 목록의 이름, 생략하면 기본 계정)",
  "`!at accounts` — 데몬이 아는 Claude 계정 목록",
  "`!at status` — 이 스레드가 붙은 세션",
  "`!at ask <질문>` — 세션에 넣지 않고, 세션 기록(transcript)만 근거로 관찰자 모델이 답한다 (지금 뭘 하고 있나·왜 그렇게 했나·어디서 막혔나)",
  "`!at yes` / `!at no` — 세션이 권한 확인을 기다릴 때 허용 / 거부 (`y`·`n` 만 써도 된다)",
  "`!at screen [줄수]` — 지금 터미널 화면을 그대로 보여 준다 (기본 24줄). hook 이 없는 확인 창(폴더 신뢰 등)을 눈으로 볼 때",
  "`!at key <enter|esc|up|down|left|right|tab|space|backspace|ctrl-c|ctrl-d|0~9>` — 화면에 보이는 대로 키를 보낸다 (여러 개는 띄어쓰기: `!at key down enter`). 보낸 뒤 화면을 다시 보여 준다",
  "`!at answer <번호|글>` — 세션이 선택형 질문(❓)을 띄웠을 때 번호로 고르거나 글로 답한다 (질문이 떠 있는 동안은 번호만 써도 된다)",
  "`!at detach` — 연결 해제 (세션은 앱에 남는다)",
  "`!at end` — 세션과 워크스페이스를 끝내고 이 스레드를 닫는다 (이후 글은 무시, `!at new`·`!at attach` 로만 다시 연결)",
  "채널 감시(slack.json `watchEnabled: true` + `watchChannels`, 기본 꺼짐): 지정 채널에 새 글이 오면 담당자 DM 에 스레드를 만들고 그 스레드에 묶인 세션을 띄운다 — 채널에는 쓰지 않는다",
  "명령이 아닌 글은 연결된 세션에 그대로 들어간다. 연결이 없는 스레드의 첫 글은 세션만 만들고 질의로 보내지 않는다 (첫 질문까지 한 번에: `!at new [디렉토리] [첫 질문]`).",
].join("\n");

// AskUserQuestion 을 스레드에 올리는 글: 질문 + 번호 붙은 선택지(설명) + 답하는 법.
function askText(questions: NonNullable<AgentEvent["questions"]>): string {
  const q = questions[0]!;
  const lines = [
    `❓ *${q.header ? `[${q.header}] ` : ""}${q.question}*${q.multiSelect ? " _(여러 개 선택 가능 — Slack 에서는 하나만 고를 수 있습니다)_" : ""}`,
    ...q.options.map((o, i) => `${i + 1}. *${o.label}*${o.description ? ` — ${o.description}` : ""}`),
    `${q.options.length + 1}. 직접 입력`,
    `답: 번호만 쓰거나 \`!at answer <번호|글>\`${questions.length > 1 ? ` (질문 ${questions.length}개 중 첫 번째. 나머지는 앱에서)` : ""}`,
  ];
  return lines.join("\n");
}

// 스레드 하나 = 워크스페이스(세션) 하나. 들어온 글은 그 세션의 터미널에 타이핑해 넣고, 데몬의 agent.event(stop)로 답변을 받아 스레드에 올린다.
export class Bridge {
  // 우리가 넣은 프롬프트는 prompt 사건으로 되돌아오므로 그것은 스레드에 다시 올리지 않는다. surfaceId → 마지막 주입 텍스트
  private injected = new Map<string, string>();
  // `!at list` 가 보여 준 번호표. 스레드 열쇠 → 워크스페이스 id 목록(그 시점 스냅샷)
  private lists = new Map<string, string[]>();
  // 터미널에 떠 있는 AskUserQuestion. surfaceId → 질문 목록. 답(stop)이나 다음 프롬프트가 오면 지운다.
  private pendingAsk = new Map<string, NonNullable<AgentEvent["questions"]>>();
  // 채널 감시로 이미 세션을 띄운 원 글(채널:ts). 전송 계층의 seen 과 별개로 다리 쪽에서도 한 번 더 막는다.
  private watchedSeen = new Set<string>();

  constructor(
    private readonly config: BridgeConfig,
    private readonly daemon: DaemonClient,
    private readonly store: Store,
    private readonly slack: SlackPoster,
    private readonly botUserId: string,
  ) {
    daemon.onEvent = (e) => void this.onEvent(e).catch((err) => log.error("event handling failed", { event: e.event, surfaceId: e.surfaceId, ...errorInfo(err) }));
  }

  // ---- 채널 감시 ---------------------------------------------------------------------------------------

  // 감시 채널에 새 최상위 글이 올라오면: 1. 규칙 찾기 → 2. notifyUser 와의 DM 에 알림 글(스레드 뿌리) → 3. 그 DM 스레드에 묶인 새 세션을
  // 규칙의 cwd 에서 띄우고 prompt 를 첫 질의로 넣는다. 채널 자체에는 쓰지 않는다. 허용 사용자 검사는 하지 않는다(채널 글은 명령이 아니라 관찰 대상).
  async handleWatched(msg: IncomingMessage) {
    const rule = this.config.watchChannels.find((r) => r.channel === msg.channel);
    if (!rule || msg.threadTs) return;
    if (!this.slack.postNew) { log.warn("watch rule matched but poster cannot postNew — ignoring", { channel: msg.channel }); return; }
    const sourceKey = `${msg.channel}:${msg.ts}`;
    if (this.watchedSeen.has(sourceKey)) return;
    this.watchedSeen.add(sourceKey);
    if (this.watchedSeen.size > 500) this.watchedSeen.delete(this.watchedSeen.values().next().value!);
    const permalink = (await this.slack.permalink?.(msg.channel, msg.ts)) ?? `https://slack.com/archives/${msg.channel}/p${msg.ts.replace(".", "")}`;
    const prompt = rule.prompt.replaceAll("{ts}", msg.ts).replaceAll("{channel}", msg.channel).replaceAll("{permalink}", permalink);
    const preview = cleanSlackText(msg.text, this.botUserId).replace(/\s+/g, " ").slice(0, 160);
    const head = await this.slack.postNew(rule.notifyUser, `👀 *${rule.name}* 새 글 → 분석 세션을 띄웁니다\n${permalink}${preview ? `\n> ${preview}` : ""}\n_이 스레드가 그 세션입니다. 권한 확인(⏳)은 \`y\`, 질문(❓)은 번호로 답하고, 끝나면 \`!at end\`._`);
    const key = `${head.channel}:${head.ts}`;
    const reply = (text: string) => this.slack.post(head.channel, head.ts, text);
    log.info("watched message", { rule: rule.name, source: sourceKey, dm: key, cwd: rule.cwd });
    try {
      // 세션 이름은 글의 첫 줄로 짓는다 — 기본 이름(slack-<ts>)으로는 사이드바에서 어떤 글의 세션인지 알 수 없다.
      await this.newSession(key, head.channel, head.ts, rule.cwd, prompt, reply, "", this.config.claudeAccount, "claude", sessionTitle(msg.text, this.botUserId));
    } catch (e) {
      log.error("watched session failed", { source: sourceKey, ...errorInfo(e) });
      await reply(`세션을 띄우지 못했습니다: ${(e as Error).message}`);
    }
  }

  // 1. 허용 사용자 확인 → 2. 명령이면 처리 → 3. 매핑된 스레드면 프롬프트 주입 → 4. 아니면 새 세션
  async handleMessage(msg: IncomingMessage) {
    const threadTs = msg.threadTs ?? msg.ts;
    const key = `${msg.channel}:${threadTs}`;
    const reply = (text: string) => this.slack.post(msg.channel, threadTs, text);
    // 허용 목록은 파일(slack.json)이 진실원이고 메시지마다 다시 읽는다 — 앱 메뉴에서 허용하면 즉시 통한다. 파일이 없을 때만 기동 설정을 쓴다.
    const allowed = readAllowedUsers(this.config.dataDir) ?? this.config.allowedUsers;
    if (!allowed.includes(msg.user)) {
      const name = await this.slack.userName?.(msg.user);
      const request = recordAccessRequest(this.config.dataDir, msg.user, msg.channel, name);
      log.warn("message from unlisted user", { user: msg.user, name, channel: msg.channel, count: request.count });
      return reply(`허용된 사용자만 쓸 수 있습니다. 이 계정(\`${msg.user}\`)의 접근 요청을 기록했습니다 — 관리자가 agent-terminal 앱 메뉴 *Slack → 접근 요청* 에서 허용하면 바로 쓸 수 있습니다.`);
    }
    const text = cleanSlackText(msg.text, this.botUserId);
    if (!text) return;
    log.info("message", { key, user: msg.user, length: text.length, command: text.startsWith("!at") });
    try {
      if (/^!at\b/.test(text)) return await this.command(key, msg.channel, threadTs, text.replace(/^!at\s*/, ""), reply);
      const row = this.store.get(key);
      if (row?.ended_at) return await reply(endedText(row));
      // 연결된 세션이 권한 확인을 기다리는 동안의 짧은 y/n 은 프롬프트가 아니라 답으로 본다.
      if (row && /^(y|yes|n|no)$/i.test(text) && this.daemon.surface(row.surface_id)?.surface.agent?.status === "waiting") {
        return await this.answer(key, /^y/i.test(text), reply);
      }
      // 선택형 질문(❓)이 떠 있는 동안의 글은 프롬프트로 넣지 않는다 — 번호는 선택, 그 밖의 글은 "직접 입력" 답으로 넣는다(선택 UI 위에 글자가 타이핑되면 엉킨다).
      if (row && this.pendingAsk.has(row.surface_id)) return await this.answerAsk(key, text, reply);
      if (row) return await this.sendPrompt(row, text, reply);
      // 연결이 없는 스레드의 첫 글은 세션만 만들고 질의로 보내지 않는다 — "세션 만들어줘" 같은 글이 그대로 Claude 에 들어가던 문제(2026-09-18).
      // 첫 질문까지 한 번에 보내려면 `!at new [디렉토리] [첫 질문]` 을 쓴다.
      return await this.newSession(key, msg.channel, threadTs, this.config.defaultCwd, "", reply,
        "방금 글은 질의로 보내지 않았습니다. 질의는 다음 글부터 들어가며, 첫 질문까지 한 번에 보내려면 `!at new [디렉토리] [첫 질문]` 을 쓰세요.");
    } catch (e) {
      log.error("message handling failed", { key, ...errorInfo(e) });
      await reply(`실패: ${(e as Error).message}`);
    }
  }

  private async command(key: string, channel: string, threadTs: string, rest: string, reply: (t: string) => Promise<void>) {
    const [verb = "help", ...args] = rest.split(/\s+/);
    const arg = rest.slice(verb.length).trim();
    switch (verb) {
      case "list": return reply(this.listText(key));
      case "attach": return this.attach(key, channel, threadTs, arg, reply);
      case "new": {
        // `--account <이름>` 은 어디에 있어도 되고, 나머지 첫 단어가 디렉토리, 그 뒤가 첫 질문이다.
        let account: string | null = this.config.claudeAccount;
        let agent: AgentKind = "claude";
        const rest: string[] = [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--account") { account = args[++i] ?? null; continue; }
          if (args[i] === "--agent") { const a = args[++i]; if (a !== "claude" && a !== "codex") return reply(`--agent 는 claude 또는 codex 입니다: ${a ?? "(없음)"}`); agent = a; continue; }
          rest.push(args[i]!);
        }
        if (account && !this.daemon.claudeAccounts.some((a) => a.name === account)) return reply(`모르는 계정입니다: ${account}\n${this.accountsText()}`);
        const [dir, ...promptWords] = rest;
        const cwd = dir ? this.resolveDir(dir) : this.config.defaultCwd;
        if (!cwd) return reply(`디렉토리를 찾지 못했습니다: ${dir}`);
        return this.newSession(key, channel, threadTs, cwd, promptWords.join(" "), reply, "", account, agent);
      }
      case "accounts": return reply(this.accountsText());
      case "status": {
        const row = this.store.get(key);
        if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
        if (row.ended_at) return reply(endedText(row));
        const found = this.daemon.surface(row.surface_id);
        if (!found) return reply(`연결된 워크스페이스(${row.workspace_id})가 데몬에 없습니다. \`!at attach\` 로 다시 연결하세요.`);
        return reply(`연결됨: *${found.workspace.name}* (${found.surface.cwd ?? found.workspace.cwd}) · ${agentLabel(found.workspace)} · 세션 ${row.session_id ?? found.surface.agent?.sessionId ?? "?"}`);
      }
      // 관찰자: 세션에 주입하지 않는다. 데몬이 transcript 를 읽어 별도 모델로 답하고 observer.thread 로 돌려준다(최대 3분).
      case "ask": case "물어": {
        if (!arg) return reply("질문을 적어 주세요: `!at ask <질문>`");
        const row = this.store.get(key);
        if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
        if (row.ended_at) return reply(endedText(row));
        try {
          const answer = await this.daemon.askObserver(row.workspace_id, arg);
          return reply(answer.status === "error" ? `관찰자 ${answer.text}` : `👀 ${answer.text}`);
        } catch (e) { return reply(`관찰자 실패: ${(e as Error).message}`); }
      }
      case "detach": {
        this.store.delete(key);
        return reply("연결을 해제했습니다. 다음 글은 새 세션을 만듭니다.");
      }
      case "screen": case "화면": return this.screen(key, arg, reply);
      case "key": case "키": return this.key(key, arg, reply);
      case "yes": case "y": case "허용": return this.answer(key, true, reply);
      case "no": case "n": case "거부": return this.answer(key, false, reply);
      case "answer": case "답": return this.answerAsk(key, arg, reply);
      case "end": case "끝": return this.end(key, reply);
      default: return reply(HELP);
    }
  }

  // ---- 화면 보기 · 생키 보내기 ---------------------------------------------------------------------------

  // hook 이 돌지 않는 TUI 확인 창(폴더 신뢰 등)은 사건으로 오지 않는다. 그럴 때 사람이 화면을 직접 보고 키로 답하는 길이다.
  private async screen(key: string, arg: string, reply: (t: string) => Promise<void>) {
    const row = this.store.get(key);
    if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
    const found = this.daemon.surface(row.surface_id);
    if (!found?.surface.alive) return reply("워크스페이스 셸이 없습니다. `!at status` 로 확인하세요.");
    const lines = Math.min(60, Math.max(5, Number(arg) || 24));
    try {
      const text = screenText(await this.daemon.peek(row.surface_id), lines);
      log.info("screen peeked", { key, surfaceId: row.surface_id, lines, length: text.length });
      return reply(text.trim() ? `🖥 _${found.workspace.name} 화면 마지막 ${lines}줄_\n\`\`\`\n${text}\n\`\`\`` : "화면이 비어 있습니다.");
    } catch (e) { return reply(`화면을 읽지 못했습니다: ${(e as Error).message} (데몬이 옛 버전이면 재시작이 필요합니다)`); }
  }

  // 화면에 보이는 대로 키를 보낸다. 상태를 따지지 않으므로(뱃지가 없는 창도 답해야 한다) 보낸 뒤 화면을 다시 보여 준다.
  private async key(key: string, arg: string, reply: (t: string) => Promise<void>) {
    const row = this.store.get(key);
    if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
    const found = this.daemon.surface(row.surface_id);
    if (!found?.surface.alive) return reply("워크스페이스 셸이 없습니다. `!at status` 로 확인하세요.");
    const keys = parseKeys(arg);
    if (!keys) return reply(`보낼 키를 적어 주세요: \`!at key <${Object.keys(KEYS).join("|")}|0~9>\` (띄어쓰기로 여러 개: \`!at key down enter\`)`);
    for (const k of keys) {
      this.daemon.input(row.surface_id, k);
      await new Promise((r) => setTimeout(r, 150));
    }
    this.store.touch(key);
    log.info("keys sent", { key, surfaceId: row.surface_id, count: keys.length, arg });
    await new Promise((r) => setTimeout(r, 400));
    const text = await this.daemon.peek(row.surface_id).then((d) => screenText(d, 24)).catch(() => "");
    return reply(`⌨️ 보냈습니다: \`${arg.trim()}\`${text ? `\n\`\`\`\n${text}\n\`\`\`` : ""}`);
  }

  // ---- 권한 확인 답하기 ----------------------------------------------------------------------------------

  // Claude Code 의 권한 대화상자는 첫 항목("Yes")이 선택된 채 뜨므로 Enter 가 허용, Esc 가 거부다. 세션이 실제로
  // 기다리는 중(waiting)일 때만 키를 보낸다 — 아니면 프롬프트에 빈 Enter/Esc 가 들어가 엉뚱한 동작을 한다.
  private async answer(key: string, allow: boolean, reply: (t: string) => Promise<void>) {
    const row = this.store.get(key);
    if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
    const found = this.daemon.surface(row.surface_id);
    if (!found?.surface.alive) return reply("워크스페이스 셸이 없습니다. `!at status` 로 확인하세요.");
    const agent = found.surface.agent;
    if (!agent || agent.status !== "waiting") return reply(`세션이 지금 확인을 기다리고 있지 않습니다(${agent ? agentLabel(found.workspace) : "세션 없음"}).`);
    this.daemon.input(row.surface_id, allow ? "\r" : "\x1b");
    this.store.touch(key);
    log.info("permission answered", { key, surfaceId: row.surface_id, allow, waitingFor: agent.waitingFor });
    return reply(allow ? "허용했습니다." : "거부했습니다.");
  }

  // AskUserQuestion 답하기(2026-09-18 실측: 선택 UI 는 "1. A  2. B  3. Type something.  4. Chat about this", 숫자 키가 그 항목을 고르고 Enter 가 확정).
  //   번호 → 그 숫자 키 + Enter. 글 → "Type something"(선택지 수 + 1 번) 키 → 글 붙여넣기 → Enter.
  //   질문이 여러 개(questions.length > 1)면 첫 질문에만 답하고 나머지는 앱에서 마저 답하라고 안내한다(탭 전환 키는 미실측).
  private async answerAsk(key: string, text: string, reply: (t: string) => Promise<void>) {
    const row = this.store.get(key);
    if (!row) return reply("이 스레드는 아직 세션에 연결되지 않았습니다.");
    const questions = this.pendingAsk.get(row.surface_id);
    if (!questions?.length) return reply("지금 떠 있는 질문이 없습니다.");
    const q = questions[0]!;
    const answer = text.trim();
    if (!answer) return reply(`답을 적어 주세요: \`!at answer <번호|글>\`\n${askText(questions)}`);
    const n = /^\d+$/.test(answer) ? Number(answer) : null;
    if (n !== null && (n < 1 || n > q.options.length)) return reply(`번호는 1~${q.options.length} 입니다.`);
    if (n !== null) {
      this.daemon.input(row.surface_id, String(n));
      await new Promise((r) => setTimeout(r, 150));
      this.daemon.input(row.surface_id, "\r");
    } else {
      this.daemon.input(row.surface_id, String(q.options.length + 1));
      await new Promise((r) => setTimeout(r, 300));
      this.daemon.input(row.surface_id, pasteSequence(answer.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")));
      await new Promise((r) => setTimeout(r, 150));
      this.daemon.input(row.surface_id, "\r");
    }
    this.pendingAsk.delete(row.surface_id);
    this.store.touch(key);
    log.info("ask answered", { key, surfaceId: row.surface_id, choice: n ?? "text", questions: questions.length });
    return reply(n !== null ? `${n}번(${q.options[n - 1]!.label})을 골랐습니다.${questions.length > 1 ? " 남은 질문은 앱에서 답해 주세요." : ""}` : `답을 넣었습니다: ${answer.slice(0, 80)}${questions.length > 1 ? " 남은 질문은 앱에서 답해 주세요." : ""}`);
  }

  // `!at end`: 1. 워크스페이스를 닫아 셸과 Claude 를 끝낸다 → 2. 그 surface 에 붙은 스레드를 전부 끝난 것으로 표시 → 3. 각 스레드에 알린다.
  // 워크스페이스가 이미 없으면(앱에서 닫음·데몬 재시작) 표시만 한다. 끝난 스레드는 글을 써도 세션을 만들지 않는다.
  private async end(key: string, reply: (t: string) => Promise<void>) {
    const row = this.store.get(key);
    if (!row) return reply("이 스레드는 세션에 연결되지 않았습니다.");
    if (row.ended_at) return reply(endedText(row));
    const found = this.daemon.surface(row.surface_id);
    if (found) await this.daemon.closeWorkspace(row.workspace_id);
    const others = this.store.bySurface(row.surface_id).filter((r) => r.key !== key);
    this.store.endBySurface(row.surface_id);
    this.injected.delete(row.surface_id);
    log.info("thread ended", { key, workspaceId: row.workspace_id, surfaceId: row.surface_id, closed: !!found, otherThreads: others.length });
    for (const r of others) await this.slack.post(r.channel, r.thread_ts, "_다른 스레드에서 이 세션을 끝냈습니다. 이 스레드도 닫힙니다 — `!at new` 또는 `!at attach` 로 다시 연결할 수 있습니다._");
    return reply(found ? "세션을 끝내고 워크스페이스를 닫았습니다. 이 스레드는 닫혔습니다." : "워크스페이스는 이미 없었습니다. 이 스레드를 닫았습니다.");
  }

  // ---- 새 세션 -------------------------------------------------------------------------------------------

  // claudeAccount: 데몬이 그 계정의 CLAUDE_CONFIG_DIR 을 셸에 물려주므로 새 세션도, 나중의 --resume 도 같은 계정으로 돈다. null 이면 설정의 기본 계정.
  // agent: Claude 는 세션 ID 를 미리 정해 넘기고(--session-id), Codex 는 정할 수 없어 SessionStart 사건(session_start)이 오면 그때 스레드에 적는다.
  private async newSession(key: string, channel: string, threadTs: string, cwd: string, prompt: string, reply: (t: string) => Promise<void>, note = "", claudeAccount: string | null = this.config.claudeAccount, agent: AgentKind = "claude", title = "") {
    if (!this.daemon.connected) throw new Error("데몬에 연결되어 있지 않습니다");
    const name = title || `slack-${threadTs.replace(".", "-")}`;
    const sessionId = agent === "claude" ? randomUUID() : null;
    const args = agent === "claude" ? ["claude", "--name", name, "--session-id", sessionId!, ...this.config.claudeArgs] : ["codex"];
    if (prompt) args.push(prompt);
    const command = args.map(shellQuote).join(" ");
    const { workspaceId, surfaceId } = await this.daemon.createWorkspace(cwd, name, command, this.config.group, claudeAccount);
    this.store.upsert({ key, channel, thread_ts: threadTs, workspace_id: workspaceId, surface_id: surfaceId, session_id: sessionId, agent });
    if (prompt) this.injected.set(surfaceId, prompt);
    log.info("session created", { key, workspaceId, surfaceId, sessionId, cwd, agent, claudeAccount });
    await reply(`새 ${agent === "codex" ? "Codex" : "Claude"} 세션을 만들었습니다: *${name}* (${cwd}${claudeAccount ? ` · 계정 ${claudeAccount}` : ""})${prompt ? "" : "\n이제 이 스레드에 글을 쓰면 세션에 들어갑니다."}${note ? `\n_${note}_` : ""}`);
  }

  private accountsText(): string {
    const list = this.daemon.claudeAccounts;
    const lines = list.map((a) => `• \`${a.name}\`${a.email ? ` — ${a.email}` : " — (로그인 전)"}${a.name === this.config.claudeAccount ? " (기본)" : ""}`);
    const head = list.length ? "*Claude 계정*" : "*Claude 계정* — 추가된 계정이 없어 기본 계정(~/.claude)만 씁니다. 앱 메뉴 Claude 계정 → 계정 추가… 로 만듭니다.";
    return [head, ...lines, "`!at new --account <이름> [디렉토리] [첫 질문]` 으로 그 계정의 세션을 만듭니다."].join("\n");
  }

  // `!at new <이름>` 의 이름을 절대 경로 · ~ 경로 · projectsRoot 아래 디렉토리 순으로 찾는다.
  private resolveDir(dir: string): string | null {
    const candidates = [dir, dir.startsWith("~") ? path.join(process.env.HOME ?? "", dir.slice(1)) : "", path.join(this.config.projectsRoot, dir)].filter(Boolean);
    return candidates.find((c) => { try { return fs.statSync(c).isDirectory(); } catch { return false; } }) ?? null;
  }

  // ---- 프롬프트 주입 -------------------------------------------------------------------------------------

  // 세션이 살아 있으면 붙여넣기 형식으로 넣고 Enter. 셸만 남아 있으면(세션 종료·데몬 재시작) 먼저 --resume 으로 되살린다.
  private async sendPrompt(row: ThreadRow, text: string, reply: (t: string) => Promise<void>) {
    const found = this.daemon.surface(row.surface_id);
    if (!found) throw new Error(`연결된 워크스페이스가 데몬에 없습니다. \`!at attach\` 로 다시 연결하거나 \`!at detach\` 후 새로 시작하세요.`);
    if (!found.surface.alive) throw new Error("워크스페이스 셸이 종료되었습니다. `!at detach` 후 새로 시작하세요.");
    // 세션이 막 만들어졌거나 되살아나는 중이면(뱃지가 아직 없음) 잠시 기다린다 — 곧바로 --resume 을 치면 그 명령줄이 뜨고 있는 Claude 의 입력창에 글자로 들어간다.
    if (!found.surface.agent) {
      const recent = Date.now() - row.updated_at < 60_000;
      await this.daemon.waitUntil(() => !!this.daemon.surface(row.surface_id)?.surface.agent, recent ? 25_000 : 3_000);
      if (this.daemon.surface(row.surface_id)?.surface.agent) await new Promise((r) => setTimeout(r, 800));
    }
    if (!this.daemon.surface(row.surface_id)?.surface.agent) {
      const sessionId = row.session_id;
      if (!sessionId) throw new Error("세션이 없고 되살릴 세션 ID 도 없습니다. `!at attach` 로 연결하세요.");
      const resumeCmd = row.agent === "codex" ? ["codex", "resume", sessionId] : ["claude", "--resume", sessionId, ...this.config.claudeArgs];
      log.info("resuming session", { key: row.key, surfaceId: row.surface_id, sessionId, agent: row.agent ?? "claude" });
      this.daemon.input(row.surface_id, resumeCmd.map(shellQuote).join(" ") + "\r");
      const up = await this.daemon.waitUntil(() => !!this.daemon.surface(row.surface_id)?.surface.agent, 25_000);
      if (!up) throw new Error("세션을 되살리지 못했습니다(25초). 앱에서 워크스페이스를 확인하세요.");
      await new Promise((r) => setTimeout(r, 800));
    }
    const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    this.injected.set(row.surface_id, clean);
    this.daemon.input(row.surface_id, pasteSequence(clean));
    await new Promise((r) => setTimeout(r, 150));
    this.daemon.input(row.surface_id, "\r");
    this.store.touch(row.key);
    log.info("prompt injected", { key: row.key, surfaceId: row.surface_id, length: clean.length });
    void reply;
  }

  // ---- 사건 → 스레드 ------------------------------------------------------------------------------------

  private async onEvent(e: AgentEvent) {
    const rows = this.store.bySurface(e.surfaceId);
    if (!rows.length) return;
    let text: string | null = null;
    switch (e.event) {
      case "stop":
        text = e.text?.trim() ? toMrkdwn(e.text) : "_(빈 응답)_";
        this.injected.delete(e.surfaceId);
        this.pendingAsk.delete(e.surfaceId);
        break;
      case "ask":
        // 질문이 떠 있는 동안 들어오는 글은 답으로 처리된다(handleMessage). 같은 도구 호출로 권한 알림(permission_prompt)도 따라오는데 그것은 notification 에서 걸러 낸다.
        if (!e.questions?.length) return;
        this.pendingAsk.set(e.surfaceId, e.questions);
        text = askText(e.questions);
        break;
      case "prompt": {
        // 우리가 넣은 프롬프트의 메아리는 건너뛰고, 터미널에서 직접 친 것만 기록으로 남긴다. hook 이 두 번 등록된 환경에서는
        // 같은 prompt 사건이 두 번 오므로, 기록은 첫 메아리에서 지우지 않고 답변(stop)이 올 때 지운다.
        if (this.injected.get(e.surfaceId) === e.prompt) return;
        text = `💬 _터미널에서:_ ${(e.prompt ?? "").slice(0, 500)}`;
        break;
      }
      case "notification":
        if (e.notificationType === "idle_prompt" || e.notificationType === "auth_success") return;
        // AskUserQuestion 이 떠 있으면 같이 오는 "Claude needs your permission" 은 질문의 일부다 — ❓ 안내가 이미 올라갔으니 ⏳ 는 올리지 않는다.
        if (this.pendingAsk.has(e.surfaceId)) return;
        text = `⏳ ${e.message ?? "확인이 필요합니다"} — \`!at yes\` 허용 · \`!at no\` 거부 (앱에서 답해도 됩니다)`;
        break;
      case "session_start":
        for (const r of rows) if (r.session_id !== e.sessionId) this.store.setSession(r.key, e.sessionId);
        return;
      case "session_end": text = "_세션이 종료되었습니다. 다음 글을 쓰면 같은 세션을 되살립니다._"; break;
    }
    if (!text) return;
    for (const r of rows) for (const chunk of splitMessage(text)) await this.slack.post(r.channel, r.thread_ts, chunk);
    log.info("event posted", { event: e.event, surfaceId: e.surfaceId, threads: rows.length, length: text.length });
  }

  // ---- 목록 · 연결 -------------------------------------------------------------------------------------

  private listText(key: string): string {
    const list = this.daemon.workspaces;
    this.lists.set(key, list.map((w) => w.id));
    if (!list.length) return "워크스페이스가 없습니다.";
    const mapped = this.store.get(key)?.workspace_id;
    const lines = list.map((w, i) => `${i + 1}. *${w.name}*${w.id === mapped ? " (이 스레드)" : ""} — ${w.surfaces[0]?.cwd ?? w.cwd} · ${agentLabel(w)}`);
    return lines.join("\n") + "\n`!at attach <번호>` 로 연결";
  }

  private async attach(key: string, channel: string, threadTs: string, arg: string, reply: (t: string) => Promise<void>) {
    if (!arg) return reply(this.listText(key));
    let target: WorkspaceInfo | undefined;
    if (/^\d+$/.test(arg)) {
      const ids = this.lists.get(key) ?? this.daemon.workspaces.map((w) => w.id);
      const id = ids[Number(arg) - 1];
      target = this.daemon.workspaces.find((w) => w.id === id);
      if (!target) return reply(`${arg}번이 없습니다. \`!at list\` 로 다시 확인하세요.`);
    } else {
      const hits = fuzzyMatch(this.daemon.workspaces, arg);
      if (!hits.length) return reply(`'${arg}' 에 맞는 워크스페이스가 없습니다.\n${this.listText(key)}`);
      if (hits.length > 1) {
        this.lists.set(key, hits.map((w) => w.id));
        return reply("여러 개가 맞습니다. 번호로 고르세요:\n" + hits.map((w, i) => `${i + 1}. *${w.name}* — ${w.surfaces[0]?.cwd ?? w.cwd} · ${agentLabel(w)}`).join("\n"));
      }
      target = hits[0];
    }
    const surface = target!.surfaces[0];
    if (!surface) return reply("그 워크스페이스에는 터미널이 없습니다.");
    // 종류는 뱃지에서 읽는다(codex 세션에 attach 하면 복구도 codex resume 으로).
    this.store.upsert({ key, channel, thread_ts: threadTs, workspace_id: target!.id, surface_id: surface.id, session_id: surface.agent?.sessionId ?? null, agent: surface.agent?.kind ?? "claude" });
    log.info("thread attached", { key, workspaceId: target!.id, surfaceId: surface.id, sessionId: surface.agent?.sessionId });
    const note = surface.agent ? "" : "\n지금은 에이전트가 떠 있지 않습니다. 글을 쓰면 `claude` 를 새로 띄웁니다(되살릴 세션 ID 가 없어 새 대화가 됩니다).";
    return reply(`연결됨: *${target!.name}* (${surface.cwd ?? target!.cwd}) · ${agentLabel(target!)}${note}`);
  }
}

// 뱃지 한 줄: "claude · 작업 중 · 3분 전", 에이전트가 없으면 "에이전트 없음"
// 끝낸 스레드에 글이 오면 되돌려 주는 안내
function endedText(row: ThreadRow): string {
  return `이 스레드는 닫혔습니다(${relativeTime(row.ended_at!)}, 세션 ${row.session_id ?? "?"}). 새 스레드에서 시작하거나 \`!at new\` · \`!at attach\` 로 다시 연결하세요.`;
}

function agentLabel(w: WorkspaceInfo): string {
  const a = w.surfaces[0]?.agent;
  if (!a) return "에이전트 없음";
  const status = { busy: "작업 중", waiting: `대기: ${a.waitingFor ?? "입력"}`, idle: "대기 중", unknown: "?" }[a.status];
  return `${a.kind}${a.name ? ` ${a.name}` : ""} · ${status} · ${relativeTime(a.updatedAt)}`;
}

// 힌트의 토큰이 이름·디렉토리·세션 이름·창 제목 어디에든 들어 있으면 후보. 더 많이 맞은 것부터.
export function fuzzyMatch(list: WorkspaceInfo[], hint: string): WorkspaceInfo[] {
  const tokens = hint.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = list.map((w) => {
    const s = w.surfaces[0];
    const hay = [w.name, w.cwd, s?.cwd, s?.title, s?.agent?.name, s?.agent?.sessionId].filter(Boolean).join(" ").toLowerCase();
    return { w, score: tokens.filter((t) => hay.includes(t)).length };
  }).filter((x) => x.score > 0);
  const best = Math.max(0, ...scored.map((x) => x.score));
  return scored.filter((x) => x.score === best).map((x) => x.w);
}
