import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import type { IncomingMessage, SlackPoster } from "./bridge.js";
import { errorInfo, log } from "./log.js";

// Slack 전송 계층: Socket Mode(아웃바운드 WebSocket, 공개 URL 불필요)로 사건을 받고 Web API 로 답글을 올린다.
// 받는 사건: app_mention(채널 멘션) · message(DM 은 전부, 채널은 이미 매핑된 스레드의 답글만 — 판단은 shouldHandle 콜백).
//   + 감시 채널(watchChannels)의 새 최상위 글은 kind "watch" 로 넘긴다 — 봇(Reacji Channeler)이 올린 글도 포함(2026-10-07).
interface SlackEvent { type: string; subtype?: string; bot_id?: string; user?: string; username?: string; text?: string; channel: string; channel_type?: string; ts: string; thread_ts?: string; files?: unknown[] }
export type MessageKind = "mention" | "dm" | "thread" | "watch";
const WATCH_SKIP_SUBTYPES = new Set(["channel_join", "channel_leave", "channel_topic", "channel_purpose", "pinned_item", "message_changed", "message_deleted", "thread_broadcast"]);

const DISCONNECT_LIMIT_MS = 3 * 60_000;
const TICK_MS = 30_000;

export class SlackTransport implements SlackPoster {
  readonly web: WebClient;
  private readonly socket: SocketModeClient;
  // app_mention 과 message.channels 가 같은 메시지를 두 번 주므로 최근 ts 로 거른다.
  private seen: string[] = [];
  private connected = false;
  private lastConnectedAt = Date.now();

  constructor(botToken: string, appToken: string, private readonly onMessage: (m: IncomingMessage, kind: MessageKind) => Promise<void>, private readonly shouldHandle: (m: IncomingMessage, kind: MessageKind) => boolean, private readonly watched: Map<string, { includeBots: boolean }> = new Map()) {
    this.web = new WebClient(botToken);
    this.socket = new SocketModeClient({ appToken });
    // socket-mode 2.x 의 slack_event 는 { type: envelope 종류, body: payload } 를 준다 — 이벤트 본문은 body.event 다(event 인자는 없다, 2026-09-18 실측).
    this.socket.on("slack_event", async ({ type, body, ack }: { type: string; body?: { event?: SlackEvent }; ack: () => Promise<void> }) => {
      await ack();
      if (type !== "events_api" || !body?.event) return;
      const event = body.event;
      log.debug("slack event", { type: event.type, channel: event.channel, user: event.user, thread: event.thread_ts });
      try { await this.route(event); } catch (e) { log.error("slack event failed", { type: event.type, ...errorInfo(e) }); }
    });
    this.socket.on("connected", () => { this.connected = true; this.lastConnectedAt = Date.now(); log.info("slack socket connected"); });
    this.socket.on("disconnected", () => { this.connected = false; log.warn("slack socket disconnected"); });
  }

  async botUserId(): Promise<string> {
    const r = await this.web.auth.test();
    return String(r.user_id);
  }

  async start() {
    await this.socket.start();
    // socket-mode 의 재연결 백오프는 상한 없이 늘어나므로(2026-07-20 사후분석) 오래 끊겨 있으면 스스로 죽어 launchd 가 새로 띄우게 한다.
    let lastTick = Date.now();
    setInterval(() => {
      const now = Date.now();
      const slept = now - lastTick > TICK_MS + 90_000;
      lastTick = now;
      if (slept) { log.warn("wake from sleep detected, restarting"); process.exit(1); }
      if (!this.connected && now - this.lastConnectedAt > DISCONNECT_LIMIT_MS) { log.error("slack socket down too long, restarting"); process.exit(1); }
    }, TICK_MS).unref();
  }

  private async route(ev: SlackEvent) {
    if (!ev || (ev.type !== "app_mention" && ev.type !== "message")) return;
    // 감시 채널의 새 최상위 글: 봇 글(포워딩)도 받고, 시스템 서브타입만 거른다. 멘션 사본(app_mention)은 seen 으로 합쳐진다.
    const rule = ev.type === "message" && !ev.thread_ts ? this.watched.get(ev.channel) : undefined;
    if (rule) {
      if (ev.subtype && WATCH_SKIP_SUBTYPES.has(ev.subtype)) return;
      if (ev.bot_id && !rule.includeBots) return;
      if (!ev.text?.trim() && !ev.files?.length) return;
    } else if (ev.bot_id || !ev.user || (ev.subtype && ev.subtype !== "file_share")) return;
    const id = `${ev.channel}:${ev.ts}`;
    if (this.seen.includes(id)) return;
    const msg: IncomingMessage = { channel: ev.channel, user: ev.user ?? ev.bot_id ?? "bot", text: ev.text ?? "", ts: ev.ts, threadTs: ev.thread_ts };
    const kind: MessageKind = rule ? "watch" : ev.type === "app_mention" ? "mention" : ev.channel_type === "im" ? "dm" : "thread";
    // 거절한 사본은 seen 에 남기지 않는다. 최상위 멘션은 message 사본(거절)이 app_mention 사본보다 먼저 올 수 있어(2026-11-06 실측),
    // 먼저 기록하면 멘션 사본까지 중복으로 버려진다. 처리한 사본만 기록해도 뒤따르는 중복 사본(감시 채널의 멘션 사본 포함)은 걸러진다.
    if (!this.shouldHandle(msg, kind)) return;
    this.seen.push(id);
    if (this.seen.length > 200) this.seen.shift();
    await this.onMessage(msg, kind);
  }

  async post(channel: string, threadTs: string, text: string) {
    await this.web.chat.postMessage({ channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false });
  }

  // 스레드 뿌리가 될 새 글. 사용자 ID(U…)를 channel 로 주면 그 사람과의 DM 에 올라가고, 응답의 channel 이 DM 채널 ID(D…)다.
  async postNew(channel: string, text: string): Promise<{ channel: string; ts: string }> {
    const r = await this.web.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false });
    return { channel: String(r.channel), ts: String(r.ts) };
  }

  async permalink(channel: string, ts: string): Promise<string> {
    try {
      const r = await this.web.chat.getPermalink({ channel, message_ts: ts });
      if (r.permalink) return String(r.permalink);
    } catch (e) { log.debug("getPermalink failed", { channel, ts, ...errorInfo(e) }); }
    return `https://slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  }

  // 접근 요청 기록에 붙일 표시 이름. users:read 권한이 없으면 실패하므로 그때는 이름 없이 기록한다.
  async userName(id: string): Promise<string | undefined> {
    try {
      const r = await this.web.users.info({ user: id });
      return r.user?.real_name || r.user?.name || undefined;
    } catch (e) {
      log.debug("users.info failed", { user: id, ...errorInfo(e) });
      return undefined;
    }
  }
}
