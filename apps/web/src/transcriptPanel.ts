import type { ServerMessage, TranscriptHit } from "@agent-terminal/protocol";

// 세션 기록 찾기 결과 목록(2026-11-06). 전체화면 Claude("tui": "fullscreen")에서 ⌘F 를 쓰면 터미널에는 지금 화면만 있으므로,
// 찾기 막대 아래에 데몬이 세션 기록(transcript) 전체에서 찾은 항목을 최신순으로 보인다. 항목을 누르면 글이 펼쳐진다.
// 결과를 눌러도 Claude 화면이 그 위치로 스크롤되지는 않는다 — Claude 가 스크롤 위치를 터미널에 알려 주지 않는다.

type Results = Extract<ServerMessage, { t: "transcript.results" }>;

const DEBOUNCE_MS = 250;     // 입력하는 대로 보내되, 이만큼 멈췄을 때만 보낸다.
// 이 시간 안에 답이 없으면 데몬이 메시지를 모르는 것(재시작 전의 옛 데몬)으로 본다. 옛 데몬은 모르는 메시지를 조용히 버린다.
const NO_ANSWER_MS = 5000;
const ROLE_LABELS: Record<TranscriptHit["role"], string> = { user: "사람", assistant: "에이전트", tool_use: "도구", tool_result: "결과" };

export interface TranscriptQueryOptions { caseSensitive: boolean; regex: boolean }

export interface TranscriptPanelHost {
  // 지금 보고 있는 워크스페이스. 없으면 찾지 않는다.
  workspaceId(): string | null;
  send(m: { requestId: number; workspaceId: string; query: string } & TranscriptQueryOptions): void;
}

export class TranscriptPanel {
  private panel = document.getElementById("term-search-results")!;
  private head = document.getElementById("tsr-head")!;
  private list = document.getElementById("tsr-list")!;
  private requestId = 0;
  private debounce: number | null = null;
  private noAnswer: number | null = null;

  constructor(private host: TranscriptPanelHost) {}

  // 검색어·옵션이 바뀔 때마다 부른다. 빈 검색어면 목록을 닫는다.
  request(query: string, options: TranscriptQueryOptions) {
    this.clearTimers();
    const workspaceId = this.host.workspaceId();
    if (!query || !workspaceId) return this.hide();
    this.panel.hidden = false;
    this.head.textContent = "세션 기록에서 찾는 중…";
    this.debounce = window.setTimeout(() => this.send(workspaceId, query, options), DEBOUNCE_MS);
  }

  hide() {
    this.clearTimers();
    this.requestId++; // 날아오는 중인 답은 버린다.
    this.panel.hidden = true;
    this.list.replaceChildren();
  }

  show(m: Results) {
    if (m.requestId !== this.requestId || this.panel.hidden) return;
    this.clearTimers();
    this.head.textContent = headline(m);
    this.list.replaceChildren(...m.hits.map(renderHit));
    this.list.scrollTop = 0;
  }

  private send(workspaceId: string, query: string, options: TranscriptQueryOptions) {
    this.debounce = null;
    const requestId = ++this.requestId;
    this.host.send({ requestId, workspaceId, query, ...options });
    this.noAnswer = window.setTimeout(() => {
      if (requestId === this.requestId) this.head.textContent = "이 데몬은 세션 기록 찾기를 모릅니다 — 데몬을 재시작하면 쓸 수 있습니다";
    }, NO_ANSWER_MS);
  }

  private clearTimers() {
    if (this.debounce !== null) { clearTimeout(this.debounce); this.debounce = null; }
    if (this.noAnswer !== null) { clearTimeout(this.noAnswer); this.noAnswer = null; }
  }
}

function headline(m: Results): string {
  if (m.error) return `세션 기록: ${m.error}`;
  if (!m.file) return "세션 기록이 없습니다 (이 워크스페이스에서 에이전트 세션을 찾지 못함)";
  const where = m.live ? "세션 기록" : "지난 세션 기록";
  if (!m.total) return `${where}: 결과 없음`;
  return `${where}: ${m.total}곳 · 항목 ${m.hits.length}개${m.truncated ? " (최근 것만)" : ""} · 최신순`;
}

// 항목 하나: 역할·시각 줄과 일치 부분을 칠한 조각. 누르면 두 줄 말줄임을 풀어 조각 전체를 보인다.
function renderHit(h: TranscriptHit): HTMLElement {
  const li = document.createElement("li");
  li.className = `tsr-hit ${h.role}`;
  const meta = document.createElement("div");
  meta.className = "tsr-meta";
  meta.textContent = [ROLE_LABELS[h.role], h.at ? formatTime(h.at) : "", h.count > 1 ? `${h.count}곳` : ""].filter(Boolean).join(" · ");
  const snippet = document.createElement("div");
  snippet.className = "tsr-snippet";
  snippet.append(...markRanges(h.snippet, h.ranges));
  li.append(meta, snippet);
  li.onclick = () => li.classList.toggle("open");
  return li;
}

// 일치 구간을 <mark> 로 감싼 노드들. 글은 textContent 로만 넣어 기록 속 HTML 이 해석되지 않게 한다.
function markRanges(text: string, ranges: [number, number][]): Node[] {
  const nodes: Node[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    if (from < at) continue;
    nodes.push(document.createTextNode(text.slice(at, from)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(from, to);
    nodes.push(mark);
    at = to;
  }
  nodes.push(document.createTextNode(text.slice(at)));
  return nodes;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
