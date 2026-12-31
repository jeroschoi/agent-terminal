import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import QRCode from "qrcode";
import { GOALS_OSC, countGoals, isEmptyBoard, parseGoalsOsc, toBoard, formatPairingCode, normalizePairingCode, type GoalBoard, type AgentEvent, type AgentInfo, type ClaudeAccountInfo, type ClaudeUsageInfo, type SurfaceInfo, type DeviceInfo, type ObserverMessage, type ServerMessage, type WorkspaceInfo } from "@agent-terminal/protocol";
import { DaemonSocket, type SocketState } from "./ws.js";
import { moveId, raiseId, sortByOrder } from "./order.js";
import { VisitHistory } from "./history.js";
import { buildScrollStrip } from "./scrollStrip.js";
import { applyTheme, isThemeMode, onSystemThemeChange, resolveTheme, TERM_THEMES, type ThemeMode } from "./theme.js";
import { matchesWorkspace, matchRanges, parseQuery } from "./search.js";
import { createSearchAddon, TermSearchBar } from "./termSearch.js";
import { TranscriptPanel } from "./transcriptPanel.js";
import { cancelJump, jumpToEdge, type Edge, type JumpJob, type JumpResult } from "./jump.js";
import { renderGoalsBody, type GoalDelegate } from "./goals.js";
import { formatReset, limitLabel, limitLevel, limitTooltip, remaining, staleText, summarize, tightest } from "./usage.js";

interface TermView { term: Terminal; fit: FitAddon; search: SearchAddon; host: HTMLElement }

// ⇧⌘T 로 되살릴 수 있게 남겨 두는, 방금 닫은 워크스페이스의 최소 정보.
// 셸(PTY)은 정말로 죽었으므로 스크롤백은 돌아오지 않는다 — 같은 디렉토리·계정으로 새로 열고, 에이전트가 돌던 중이면 그 세션만 잇는다.
interface ClosedWorkspace {
  cwd: string;
  name: string;
  group: string;
  claudeAccount: string | null;
  agent?: { kind: "claude" | "codex"; sessionId: string };
}

// 화면 구성: 왼쪽 워크스페이스 목록, 오른쪽에 surface 마다 xterm 인스턴스를 하나씩 두고 보이기만 바꾼다.
export class App {
  private socket = new DaemonSocket();
  // 창(그룹) 식별자. Electron 이 창마다 다른 ?group= 으로 연다. 브라우저에서 생략하면 "default".
  private group = new URLSearchParams(location.search).get("group") || "default";
  private workspaces: WorkspaceInfo[] = [];
  // 데몬이 아는 Claude Code 계정 목록(state 에 실려 옴). 새 워크스페이스 대화상자의 선택지와 Electron 메뉴가 쓴다.
  claudeAccounts: ClaudeAccountInfo[] = [];
  // 계정별 Claude 한도(claude.usage 로 실려 옴). 상태 바는 현재 워크스페이스의 계정만, 패널은 전부 보인다. 옛 데몬은 보내지 않으므로 비어 있으면 숨긴다.
  private usage: ClaudeUsageInfo[] = [];
  // 관찰자 스레드(workspaceId → 스레드). observer.thread 로 실려 오고, 패널은 현재 워크스페이스 것만 그린다.
  private observerThreads = new Map<string, { messages: ObserverMessage[]; busy: boolean }>();
  private observerOpen = readLocal(OBSERVER_KEY) === "on";
  private observerConfirmTimer: number | null = null;
  // 작업 패널: surfaceId → 그 세션이 알려 온 목록(null = 없음을 확인함). 터미널 출력(OSC 7420)으로만 오고 데몬의 화면 스냅샷에는
  // 실리지 않아서, 새로고침 뒤에도 보이도록 localStorage 에 함께 둔다.
  private goalBoards = new Map<string, GoalBoard | null>();
  // 켜 두면 현재 세션에 목록이 있을 때만 패널이 나타난다 — 목록이 생기면 저절로 뜨고, 없으면 자리를 차지하지 않는다.
  private goalsEnabled = readLocal(GOALS_KEY) !== "off";
  // 목록이 없는 세션에서 버튼을 눌러 켰을 때 안내를 보여 줄 surface. 눌러도 아무 일도 없어 보이는 것을 막는다(2026-12-29 사례).
  // 다른 세션으로 옮기면 안내는 따라가지 않는다 — 목록이 없는 세션마다 빈 패널이 자리를 차지하지 않게.
  private goalsHintFor: string | null = null;
  private views = new Map<string, TermView>();
  private current: string | null = null;
  // ⌘[ / ⌘] 로 오가는 방문 이력. select() 가 기록한다. lastHistoryStep 은 메뉴와 웹 키가 함께 부를 때 한 번으로 치기 위한 것이다.
  private visits = new VisitHistory();
  private lastHistoryStep = { delta: 0, at: 0 };
  // 내가 만든 워크스페이스는 생성되는 대로 선택한다.
  private pendingSelect: string | null = null;
  // 사이드바 순서(워크스페이스 id 목록). 창(그룹)마다 따로, 이 기기에만 저장한다.
  private order: string[] = [];
  // 응답이 온(작업 중 → 대기) 세션을 맨 위로 올릴지. 사이드바 머리의 ⇡ 버튼으로 켜고 끈다.
  private raiseOnResponse = readLocal(RAISE_KEY) !== "off";
  // 배색. 데스크톱 앱은 View ▸ 테마 메뉴가 setTheme 으로 밀어 넣고, 브라우저에서는 이 저장값이 그대로 쓰인다.
  private themeMode: ThemeMode = readThemeMode();
  // surface 별 직전 에이전트 상태. 작업 중에서 벗어나는 순간을 잡는 데 쓴다.
  private agentStatus = new Map<string, string>();
  // 끌고 있는 워크스페이스와 놓을 자리. 끄는 동안에는 목록을 다시 그리지 않는다(끌던 항목이 DOM 에서 사라지면 끌기가 끊긴다).
  private dragId: string | null = null;
  private dropTarget: { id: string; after: boolean } | null = null;

  private el = {
    list: document.getElementById("workspaces")!,
    sidebar: document.getElementById("sidebar")!,
    sidebarResizer: document.getElementById("sidebar-resizer")!,
    sidebarToggle: document.getElementById("sidebar-toggle") as HTMLButtonElement,
    sidebarStatus: document.getElementById("sidebar-status")!,
    main: document.getElementById("main")!,
    empty: document.getElementById("empty")!,
    conn: document.getElementById("conn")!,
    connText: document.getElementById("conn-text")!,
    statusWs: document.getElementById("status-ws")!,
    statusSize: document.getElementById("status-size")!,
    statusUsage: document.getElementById("status-usage") as HTMLButtonElement,
    usagePanel: document.getElementById("usage-panel")!,
    usageList: document.getElementById("usage-list")!,
    observer: document.getElementById("observer")!,
    observerToggle: document.getElementById("observer-toggle") as HTMLButtonElement,
    observerClose: document.getElementById("observer-close") as HTMLButtonElement,
    observerClear: document.getElementById("observer-clear") as HTMLButtonElement,
    observerWs: document.getElementById("observer-ws")!,
    observerMeta: document.getElementById("observer-meta")!,
    observerMessages: document.getElementById("observer-messages")!,
    observerForm: document.getElementById("observer-form") as HTMLFormElement,
    observerInput: document.getElementById("observer-input") as HTMLTextAreaElement,
    observerSend: document.getElementById("observer-send") as HTMLButtonElement,
    goals: document.getElementById("goals")!,
    goalsToggle: document.getElementById("goals-toggle") as HTMLButtonElement,
    goalsClose: document.getElementById("goals-close") as HTMLButtonElement,
    goalsResizer: document.getElementById("goals-resizer")!,
    goalsWs: document.getElementById("goals-ws")!,
    goalsCount: document.getElementById("goals-count")!,
    goalsBody: document.getElementById("goals-body")!,
    newBtn: document.getElementById("new-workspace")!,
    raiseToggle: document.getElementById("raise-toggle")!,
    titleCwd: document.getElementById("title-cwd")!,
    titleWs: document.getElementById("title-ws")!,
    titleBranch: document.getElementById("title-branch")!,
    titleGroup: document.getElementById("title-group")!,
    dialog: document.getElementById("new-ws") as HTMLDialogElement,
    dialogCwd: document.getElementById("new-ws-cwd") as HTMLInputElement,
    dialogAccount: document.getElementById("new-ws-account") as HTMLSelectElement,
    dialogAccountRow: document.getElementById("new-ws-account-row")!,
    dialogCancel: document.getElementById("new-ws-cancel")!,
    closeDialog: document.getElementById("close-ws") as HTMLDialogElement,
    closeDialogMsg: document.getElementById("close-ws-msg")!,
    closeDialogCancel: document.getElementById("close-ws-cancel")!,
    closeDialogOk: document.getElementById("close-ws-ok") as HTMLButtonElement,
    // 페어링(원격 기기가 코드 입력) · 기기 관리(코드 발급·QR·목록)
    pairDialog: document.getElementById("pair-dialog") as HTMLDialogElement,
    pairCode: document.getElementById("pair-code") as HTMLInputElement,
    pairName: document.getElementById("pair-name") as HTMLInputElement,
    pairError: document.getElementById("pair-error")!,
    accountFooter: document.getElementById("sidebar-footer")!,
    accountSelect: document.getElementById("account-select") as HTMLSelectElement,
    devicesDialog: document.getElementById("devices-dialog") as HTMLDialogElement,
    devicesClose: document.getElementById("devices-close")!,
    offerCode: document.getElementById("offer-code")!,
    offerTimer: document.getElementById("offer-timer")!,
    offerQr: document.getElementById("offer-qr") as HTMLCanvasElement,
    offerHosts: document.getElementById("offer-hosts")!,
    offerRefresh: document.getElementById("offer-refresh")!,
    deviceList: document.getElementById("device-list")!,
    findToggle: document.getElementById("find-toggle") as HTMLButtonElement,
    wsSearch: document.getElementById("ws-search") as HTMLInputElement,
    jumpStatus: document.getElementById("jump-status")!,
    wsSearchCount: document.getElementById("ws-search-count")!,
  };
  private offerExpiresAt = 0;
  private offerTimerHandle: number | null = null;
  // 닫기 확인창이 열려 있는 동안 대상 워크스페이스
  private closing: WorkspaceInfo | null = null;
  // 방금 닫은 워크스페이스 링버퍼(끝이 가장 최근). 창(그룹)마다 따로, 이 기기 localStorage 에만 남는다.
  private closed: ClosedWorkspace[] = [];
  private sidebarCollapsed = readLocal(SIDEBAR_COLLAPSED_KEY) === "on";
  // 현재 세션 찾기 막대(⌘F). 검색 애드온은 surface 마다 view 에 붙어 있고, 막대는 지금 보고 있는 것에 건다.
  private termSearch = new TermSearchBar({
    currentAddon: () => (this.current ? this.view(this.current).search : null),
    isAltScreen: () => !!this.current && this.view(this.current).term.buffer.active.type === "alternate",
    theme: () => resolveTheme(this.themeMode),
    focusTerminal: () => { if (this.current) this.view(this.current).term.focus(); },
    // 전체화면(대체 화면)이면 터미널에는 지금 화면만 있으므로 세션 기록 전체에서도 찾는다. 일반 화면은 스크롤백에 다 있어 목록을 닫는다.
    onQueryChange: (query, options) => {
      const alt = !!this.current && this.view(this.current).term.buffer.active.type === "alternate";
      if (alt) this.transcriptPanel.request(query, options); else this.transcriptPanel.hide();
    },
    onClose: () => this.transcriptPanel.hide(),
  });
  private transcriptPanel = new TranscriptPanel({
    workspaceId: () => this.currentWorkspace()?.id ?? null,
    send: (m) => this.socket.send({ t: "transcript.search", ...m }),
  });
  // 사이드바 워크스페이스 찾기(⇧⌘F). wsCursor 는 ↑↓ 로 고른 항목(워크스페이스 id) — 목록을 다시 그려도 유지된다.
  private wsTokens: string[] = [];
  private wsCursor: string | null = null;
  // 접힌 사이드바를 찾기 때문에 폈으면, 찾기를 마칠 때 다시 접는다.
  private wsSearchOpenedSidebar = false;
  private lastFindStepAt = 0;
  // 진행 중인 맨 위·맨 아래 이동(⌘PgUp·⌘PgDn). 전체화면 앱에서는 몇 초 걸릴 수 있어 새 이동·워크스페이스 전환 때 멈춘다.
  private jumpJob: JumpJob | null = null;
  private lastJump = { edge: "" as Edge | "", at: 0 };
  private jumpStatusTimer: number | null = null;
  // 답변 알림을 켠 워크스페이스 id 집합. 이 기기 localStorage 에만 남는다(워크스페이스 id 는 데몬마다 다르다).
  private notifyIds = readNotifyIds();
  // 사이드바 아래 고른 계정. 데몬이 모르는 이름이면 state 를 받을 때 기본 계정으로 되돌린다.
  private defaultAccount = readLocal(ACCOUNT_KEY) ?? "";

  start() {
    if (navigator.userAgent.includes("Electron")) document.body.classList.add("electron");
    this.socket.group = this.group;
    this.order = readOrder(this.group);
    this.closed = readClosed(this.group);
    this.el.titleGroup.textContent = this.group === "default" ? "" : this.group;
    this.socket.onMessage = (m) => this.handle(m);
    this.socket.onOpen = () => { this.setConn(true); this.log("info", "socket open", { current: this.current, group: this.group, ua: navigator.userAgent }); if (this.current) this.attach(this.current); };
    this.socket.onClose = () => { this.setConn(false); console.warn("[at] socket closed"); };
    this.socket.onState = (s) => this.renderSocketState(s);
    this.socket.onNeedPairing = (reason) => this.openPairDialog(reason);
    this.socket.onPairResult = (ok, detail) => {
      if (ok) { this.el.pairDialog.close(); this.log("info", "paired", { deviceId: detail }); }
      else this.el.pairError.textContent = detail;
    };
    this.socket.connect();
    this.bindPairingUi();
    this.bindUsageUi();
    this.bindObserverUi();
    this.bindGoalsUi();
    this.bindWorkspaceSearch();
    this.bindFindKeys();
    this.el.newBtn.onclick = () => this.openNewWorkspaceDialog();
    this.el.dialogCancel.onclick = () => this.el.dialog.close("cancel");
    this.el.dialog.onclose = () => {
      const cwd = this.el.dialogCwd.value.trim();
      const claudeAccount = this.el.dialogAccount.value;
      if (this.el.dialog.returnValue === "ok" && cwd) { this.log("info", "workspace.create (dialog)", { cwd, claudeAccount }); this.socket.send({ t: "workspace.create", cwd, claudeAccount }); }
      if (this.current) this.view(this.current).term.focus();
    };
    this.el.closeDialogCancel.onclick = () => this.el.closeDialog.close("cancel");
    // 확정은 form submit(버튼 클릭·Enter)에서 바로 처리한다. dialog 의 close 이벤트는 비동기라 취소·포커스 복귀에만 쓴다.
    this.el.closeDialog.querySelector("form")!.onsubmit = () => {
      const w = this.closing;
      this.closing = null;
      if (w) this.closeWorkspace(w);
    };
    this.el.closeDialog.onclose = () => {
      this.closing = null;
      if (this.current) this.view(this.current).term.focus();
    };
    window.addEventListener("resize", () => this.fitCurrent());
    this.initSidebarResize();
    this.initReorder();
    this.el.raiseToggle.onclick = () => this.setRaiseOnResponse(!this.raiseOnResponse);
    this.setRaiseOnResponse(this.raiseOnResponse);
    this.el.sidebarToggle.onclick = () => this.toggleSidebar();
    this.toggleSidebar(this.sidebarCollapsed);
    this.applyThemeMode();
    onSystemThemeChange(() => { if (this.themeMode === "system") this.applyThemeMode(); });
  }

  // 데스크톱 메뉴(View ▸ 테마)가 부른다. 브라우저에서는 콘솔로도 바꿀 수 있다.
  setTheme(mode: ThemeMode) {
    if (!isThemeMode(mode) || mode === this.themeMode) return;
    this.themeMode = mode;
    writeLocal(THEME_KEY, mode === "system" ? null : mode);
    this.applyThemeMode();
    this.log("info", "theme changed", { mode });
  }

  private applyThemeMode() {
    const resolved = resolveTheme(this.themeMode);
    applyTheme(resolved);
    for (const v of this.views.values()) v.term.options.theme = TERM_THEMES[resolved];
  }

  private setRaiseOnResponse(on: boolean) {
    this.raiseOnResponse = on;
    writeLocal(RAISE_KEY, on ? null : "off");
    this.el.raiseToggle.classList.toggle("on", on);
    this.el.raiseToggle.setAttribute("aria-pressed", String(on));
    this.el.raiseToggle.title = `응답이 온 세션을 맨 위로 올리기: ${on ? "켜짐" : "꺼짐"}`;
  }

  // 사이드바 끌어 옮기기(HTML5 drag and drop). 항목은 매번 새로 그려지므로 목록(ul)에 한 번만 건다.
  private initReorder() {
    const list = this.el.list;
    list.addEventListener("dragstart", (e) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-id]");
      if (!li || !e.dataTransfer) return;
      this.dragId = li.dataset.id!;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", this.dragId);
      li.classList.add("dragging");
    });
    list.addEventListener("dragover", (e) => {
      if (!this.dragId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.markDropTarget(e.clientY);
    });
    list.addEventListener("drop", (e) => {
      if (!this.dragId) return;
      e.preventDefault();
      this.applyDrop();
    });
    // 목록 밖에 놓거나 Esc 로 취소해도 dragend 는 온다. 표시를 지우고 미뤄 둔 그리기를 마저 한다.
    document.addEventListener("dragend", () => this.finishDrag());
  }

  // 포인터 높이에서 놓을 자리를 정한다: 가운데가 포인터보다 아래에 있는 첫 항목의 앞, 없으면 마지막 항목의 뒤.
  private markDropTarget(clientY: number) {
    const items = Array.from(this.el.list.querySelectorAll<HTMLElement>("li[data-id]"));
    const next = items.find((li) => { const r = li.getBoundingClientRect(); return clientY < r.top + r.height / 2; });
    const target = next ?? items[items.length - 1];
    if (!target) return;
    this.dropTarget = { id: target.dataset.id!, after: !next };
    for (const li of items) {
      li.classList.toggle("drop-before", li === target && !!next);
      li.classList.toggle("drop-after", li === target && !next);
    }
  }

  private applyDrop() {
    if (!this.dragId || !this.dropTarget) return;
    const ids = this.workspaces.map((w) => w.id);
    const moved = moveId(ids, this.dragId, this.dropTarget.id, this.dropTarget.after);
    this.log("info", "workspace reordered", { workspaceId: this.dragId, from: ids.indexOf(this.dragId), to: moved.indexOf(this.dragId) });
    this.saveOrder(moved);
    this.workspaces = sortByOrder(this.workspaces, this.order);
    this.finishDrag();
  }

  private finishDrag() {
    if (!this.dragId) return;
    this.dragId = null;
    this.dropTarget = null;
    this.renderList();
  }

  private saveOrder(ids: string[]) {
    if (ids.length === this.order.length && ids.every((id, i) => id === this.order[i])) return;
    this.order = ids;
    writeLocal(orderKey(this.group), JSON.stringify(ids));
  }

  // 데몬이 준 목록에 저장된 순서를 입힌다. 닫힌 워크스페이스는 빠지고 새 워크스페이스는 맨 아래에 붙은 상태로 다시 저장한다.
  private applyOrder(list: WorkspaceInfo[]): WorkspaceInfo[] {
    const sorted = sortByOrder(list, this.order);
    this.saveOrder(sorted.map((w) => w.id));
    return sorted;
  }

  // 에이전트가 작업 중에서 벗어난(응답을 마쳤거나 입력·권한을 기다리는) 워크스페이스를 맨 위로 올린다.
  // 지금 보고 있는 워크스페이스는 이미 눈앞에 있으므로 올리지 않는다.
  private raiseResponded(list: WorkspaceInfo[]) {
    const seen = new Map<string, string>();
    for (const w of list) for (const s of w.surfaces) {
      const now = s.agent?.status ?? "none";
      seen.set(s.id, now);
      const responded = this.agentStatus.get(s.id) === "busy" && (now === "idle" || now === "waiting");
      const watching = s.id === this.current && document.hasFocus();
      if (!this.raiseOnResponse || !responded || watching) continue;
      this.log("info", "workspace raised on response", { workspaceId: w.id, status: now });
      this.saveOrder(raiseId(this.order, w.id));
    }
    this.agentStatus = seen;
  }

  // 사이드바 폭 조절: 손잡이를 끌면 폭이 따라오고(160~600px), 놓을 때 저장하고 터미널을 다시 맞춘다(끄는 동안 매번 맞추면 PTY 에 SIGWINCH 가 쏟아진다).
  // 더블클릭은 기본 폭(CSS 260px)으로 되돌린다. 좁은 화면(폰)에서는 CSS 가 150px 로 고정하므로 저장값을 적용하지 않는다.
  private initSidebarResize() {
    const sidebar = this.el.sidebar, handle = this.el.sidebarResizer;
    const narrow = () => window.matchMedia("(max-width: 700px)").matches;
    const apply = (w: number) => { sidebar.style.width = `${Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)))}px`; };
    const saved = Number(readLocal(SIDEBAR_WIDTH_KEY));
    if (!narrow() && saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX) apply(saved);
    // 더블클릭은 dblclick 이벤트 대신 pointerdown 간격으로 직접 판정한다 — 포인터 캡처·터치·자동화 입력에서도 같은 경로로 동작한다.
    let lastDown = 0;
    handle.onpointerdown = (e) => {
      const now = performance.now();
      if (now - lastDown < 350) { lastDown = 0; sidebar.style.width = ""; writeLocal(SIDEBAR_WIDTH_KEY, null); this.fitCurrent(); return; }
      lastDown = now;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      document.body.classList.add("resizing-sidebar");
      const left = sidebar.getBoundingClientRect().left;
      handle.onpointermove = (ev) => apply(ev.clientX - left);
      handle.onpointerup = handle.onpointercancel = () => {
        handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
        handle.classList.remove("dragging");
        document.body.classList.remove("resizing-sidebar");
        writeLocal(SIDEBAR_WIDTH_KEY, String(Math.round(sidebar.getBoundingClientRect().width)));
        this.fitCurrent();
        this.log("debug", "sidebar resized", { width: sidebar.style.width });
      };
    };
  }

  private handle(m: ServerMessage) {
    switch (m.t) {
      case "state": {
        this.claudeAccounts = m.claudeAccounts ?? [];
        this.renderAccountPicker();
        this.raiseResponded(m.workspaces);
        this.workspaces = this.applyOrder(m.workspaces);
        this.renderList();
        const pending = this.pendingSelect && this.workspaces.find((w) => w.id === this.pendingSelect)?.surfaces[0];
        if (pending) { this.pendingSelect = null; this.select(pending.id); }
        else if (!this.current) { const first = this.firstSurfaceId(); if (first) this.select(first); }
        break;
      }
      case "workspace.created": this.pendingSelect = m.workspaceId; {
        const s = this.workspaces.find((w) => w.id === m.workspaceId)?.surfaces[0];
        if (s) { this.pendingSelect = null; this.select(s.id); }
        break;
      }
      case "surface.snapshot": {
        const v = this.view(m.surfaceId);
        v.term.reset();
        v.term.write(m.data);
        break;
      }
      case "surface.output": this.view(m.surfaceId).term.write(m.data); break;
      // 제목은 state 없이 이 메시지로만 오므로 들고 있는 목록에도 써 넣어야 상단 바·사이드바가 따라온다.
      case "surface.title": {
        for (const w of this.workspaces) for (const s of w.surfaces) if (s.id === m.surfaceId) s.title = m.title;
        this.renderList();
        break;
      }
      case "surface.exit": this.log("info", "surface.exit received", { surfaceId: m.surfaceId, exitCode: m.exitCode }); this.view(m.surfaceId).term.write(`\r\n\x1b[90m[process exited: ${m.exitCode}]\x1b[0m\r\n`); break;
      // 데몬 오류는 데몬이 이미 자기 로그에 남긴다. 여기서 다시 client.log 로 보내면 구버전 데몬(client.log 를 모름)과 무한 왕복하므로 콘솔에만 남긴다.
      case "error": console.error("[at] daemon error:", m.message); break;
      case "transcript.results": this.transcriptPanel.show(m); break;
      case "observer.thread": {
        this.observerThreads.set(m.workspaceId, { messages: m.messages, busy: m.busy });
        if (this.currentWorkspace()?.id === m.workspaceId) this.renderObserver();
        break;
      }
      // 에이전트 hook 사건. 답변 완료·권한 요청·질문은 알림을 켠 워크스페이스에 한해 macOS 알림으로 띄운다.
      case "agent.event": this.notifyOnEvent(m); break;
      case "claude.usage": {
        this.usage = m.accounts;
        this.renderUsage();
        // 계정 고르개의 선택지 뒤에도 잔량이 붙는다.
        this.renderAccountPicker();
        break;
      }
      case "pair.offer": this.renderOffer(m); break;
      case "devices": this.renderDevices(m.devices); break;
      // 어떤 기기가 페어링을 마쳤다 → 코드 화면은 소모됐으니 목록만 갱신하고 새 코드는 사용자가 원할 때 발급한다.
      case "pair.done": {
        this.el.offerCode.textContent = `연결됨: ${m.device.name}`;
        this.el.offerTimer.textContent = "";
        this.stopOfferTimer();
        this.socket.send({ t: "devices.list" });
        break;
      }
    }
  }

  // ---- 페어링 UI ----
  private bindPairingUi() {
    this.el.pairDialog.querySelector("form")!.onsubmit = (e) => {
      e.preventDefault();
      const code = normalizePairingCode(this.el.pairCode.value);
      if (code.length !== 8) { this.el.pairError.textContent = "코드는 8자리입니다"; return; }
      this.el.pairError.textContent = "";
      this.socket.pair(code, this.el.pairName.value.trim() || defaultDeviceName());
    };
    // 페어링 전에는 닫을 수 없다 (Esc 무시)
    this.el.pairDialog.oncancel = (e) => e.preventDefault();
    this.el.devicesClose.onclick = () => this.el.devicesDialog.close();
    this.el.devicesDialog.onclose = () => { this.stopOfferTimer(); if (this.current) this.view(this.current).term.focus(); };
    this.el.offerRefresh.onclick = () => this.socket.send({ t: "pair.offer" });
  }

  private openPairDialog(reason: "no-credentials" | "unknown-device") {
    if (this.el.pairDialog.open) return;
    this.el.pairError.textContent = reason === "unknown-device" ? "이 기기의 등록이 해제되었습니다. 다시 페어링하세요." : "";
    this.el.pairName.value = this.el.pairName.value || defaultDeviceName();
    this.el.pairCode.value = "";
    this.el.pairDialog.showModal();
    this.el.pairCode.focus();
  }

  // 기기 페어링 창. 사이드바의 버튼은 계정 고르개에 자리를 내줬으므로, 폰을 붙일 때 콘솔이나 메뉴에서 부른다.
  openDevicesDialog() {
    if (this.socket.state !== "ready") return;
    this.el.offerCode.textContent = "--------";
    this.el.offerTimer.textContent = "";
    this.el.deviceList.replaceChildren();
    this.el.devicesDialog.showModal();
    this.socket.send({ t: "devices.list" });
    this.socket.send({ t: "pair.offer" });
  }

  private renderOffer(m: Extract<ServerMessage, { t: "pair.offer" }>) {
    this.el.offerCode.textContent = formatPairingCode(m.code);
    this.el.offerHosts.replaceChildren(...m.hosts.map((h) => { const li = document.createElement("li"); li.textContent = `http://${h}/`; return li; }));
    if (!m.hosts.length) this.el.offerHosts.innerHTML = `<li class="note">데몬이 루프백에만 묶여 있습니다. ~/.agent-terminal/config.json 에 {"host":"0.0.0.0"} 을 두고 데몬을 재시작하세요.</li>`;
    QRCode.toCanvas(this.el.offerQr, m.url, { width: 180, margin: 1 }).catch((e: unknown) => console.warn("[at] qr failed", e));
    this.offerExpiresAt = m.expiresAt;
    this.stopOfferTimer();
    const tick = () => {
      const left = Math.max(0, Math.round((this.offerExpiresAt - Date.now()) / 1000));
      this.el.offerTimer.textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} 남음` : "만료됨 — 새 코드를 발급하세요";
      if (left <= 0) this.stopOfferTimer();
    };
    tick();
    this.offerTimerHandle = window.setInterval(tick, 1000);
  }

  private stopOfferTimer() {
    if (this.offerTimerHandle !== null) { clearInterval(this.offerTimerHandle); this.offerTimerHandle = null; }
  }

  private renderDevices(devices: DeviceInfo[]) {
    const me = this.socket.credentials?.deviceId;
    this.el.deviceList.replaceChildren(...devices.map((d) => {
      const li = document.createElement("li");
      li.classList.toggle("me", d.id === me);
      const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "접속 기록 없음";
      li.innerHTML = `<div><div class="dname">${escapeHtml(d.name)}</div><div class="dsub">${escapeHtml(d.id)} · 마지막 접속 ${escapeHtml(seen)}</div></div>`;
      if (!d.local) {
        const btn = document.createElement("button");
        btn.className = "revoke"; btn.textContent = "폐기";
        btn.onclick = () => { this.log("info", "devices.revoke", { deviceId: d.id }); this.socket.send({ t: "devices.revoke", deviceId: d.id }); };
        li.appendChild(btn);
      }
      return li;
    }));
  }

  private renderSocketState(s: SocketState) {
    const text = { connecting: "connecting…", pairing: "페어링 필요", handshake: "handshake…", ready: "connected" }[s];
    if (s !== "ready") this.el.connText.textContent = text;
  }

  // Cmd+N: 현재 워크스페이스 셸이 지금 있는 디렉토리에 묻지 않고 바로 만든다.
  // command(데스크톱 앱의 new-workspace.json, 기본 `claude`)가 있으면 새 셸에서 그 명령을 먼저 실행한다. 없으면 셸만 연다.
  // 계정은 사이드바 아래에서 고른 값을 쓴다(빈 글 = 기본 계정 ~/.claude). 빈 글도 실어 보내야 현재 워크스페이스의 계정을 잇지 않는다.
  createWorkspaceFromCurrent(command?: string) {
    const from = this.currentWorkspace();
    const startCommand = command?.trim() || undefined;
    this.log("info", "workspace.create (from current)", { fromWorkspaceId: from?.id, cwd: from?.cwd, command: startCommand, claudeAccount: this.defaultAccount });
    this.socket.send({ t: "workspace.create", fromWorkspaceId: from?.id, command: startCommand, claudeAccount: this.defaultAccount });
  }

  // 사이드바 아래의 계정 고르개. 등록된 계정이 없으면 고를 것이 없으므로 숨긴다.
  // 고른 값은 이 기기에만 남고, 새 워크스페이스(⌘N·⌘T·+ 버튼)는 모두 이 값을 쓴다.
  private renderAccountPicker() {
    const accounts = this.claudeAccounts;
    this.el.accountFooter.hidden = accounts.length === 0;
    if (!accounts.length) return;
    // 지웠거나 아직 데몬이 모르는 계정이 남아 있으면 기본 계정으로 되돌린다.
    if (this.defaultAccount && !accounts.some((a) => a.name === this.defaultAccount)) this.setDefaultAccount("");
    this.el.accountSelect.replaceChildren(
      new Option("기본 계정", ""),
      ...accounts.map((a) => new Option(accountOptionLabel(a, summarize(this.usageOf(a.name))), a.name)),
    );
    this.el.accountSelect.value = this.defaultAccount;
    this.el.accountSelect.onchange = () => this.setDefaultAccount(this.el.accountSelect.value);
  }

  setDefaultAccount(name: string) {
    this.defaultAccount = name;
    writeLocal(ACCOUNT_KEY, name || null);
    this.el.accountSelect.value = name;
    this.log("info", "새 워크스페이스 계정 변경", { claudeAccount: name || "(기본)" });
  }

  // ⌘D: 다음 계정으로 넘어가 사이드바 고르개까지 그 계정으로 바꾸고, 그 계정으로 새 워크스페이스를 연다.
  // 순서는 [기본 계정, 등록된 계정…] 이고 끝에서 처음으로 감긴다. 고르개와 실제로 열리는 계정이 어긋나지 않게 둘을 함께 움직인다.
  createWorkspaceWithNextAccount(command?: string) {
    if (!this.claudeAccounts.length) return this.log("info", "계정 전환: 등록된 계정이 없음");
    const names = ["", ...this.claudeAccounts.map((a) => a.name)];
    const at = names.indexOf(this.defaultAccount);
    const next = names[(at < 0 ? 0 : at + 1) % names.length]!;
    this.setDefaultAccount(next);
    this.createWorkspaceWithAccount(next, command);
  }

  // 계정을 지정해 새 워크스페이스를 연다. 빈 글은 "명시적으로 기본 계정(~/.claude)" 을 뜻해 현재 워크스페이스의 계정을 잇지 않는다.
  createWorkspaceWithAccount(claudeAccount: string, command?: string) {
    const from = this.currentWorkspace();
    const startCommand = command?.trim() || undefined;
    this.log("info", "workspace.create (account)", { fromWorkspaceId: from?.id, claudeAccount, command: startCommand });
    this.socket.send({ t: "workspace.create", fromWorkspaceId: from?.id, command: startCommand, claudeAccount });
  }

  // ⇧⌘N / + 버튼: 폴더를 지정해 만든다. 기본값은 현재 워크스페이스의 시작 디렉토리.
  openNewWorkspaceDialog() {
    this.el.dialogCwd.value = this.currentWorkspace()?.cwd ?? "~/";
    // 계정 선택: 데몬이 계정을 하나라도 알 때만 보이고, 기본값은 사이드바 아래에서 고른 계정이다.
    this.el.dialogAccount.replaceChildren(
      new Option("(기본 계정 · ~/.claude)", ""),
      ...this.claudeAccounts.map((a) => new Option(accountOptionLabel(a, summarize(this.usageOf(a.name))), a.name)),
    );
    this.el.dialogAccount.value = this.defaultAccount;
    this.el.dialogAccountRow.hidden = this.claudeAccounts.length === 0;
    this.el.dialog.showModal();
    this.el.dialogCwd.focus();
    this.el.dialogCwd.select();
  }

  // ⌘W: 현재 워크스페이스를 닫는다. 실수로 셸을 죽이지 않도록 반드시 확인창을 거친다.
  closeCurrentWorkspace() {
    const w = this.currentWorkspace();
    if (w) this.confirmClose(w);
  }

  // ⇧⌘T: 브라우저의 '닫은 탭 다시 열기'. 링버퍼에서 가장 최근 것을 꺼내 같은 디렉토리·이름·계정으로 새로 연다.
  // 닫힐 때 에이전트가 돌던 중이었으면 그 세션을 잇는 명령까지 실어 보낸다(스크롤백은 PTY 가 죽었으므로 돌아오지 않는다).
  reopenClosedWorkspace() {
    // 같은 group 을 여러 창이 함께 열 수 있어 메모리 스냅샷은 낡는다. 꺼내기 직전에 링버퍼를 다시 읽는다.
    this.closed = readClosed(this.group);
    const last = this.closed.pop();
    if (!last) { this.log("info", "reopen: 다시 열 워크스페이스가 없음", { group: this.group }); return false; }
    writeLocal(closedKey(this.group), JSON.stringify(this.closed));
    const command = resumeCommand(last.agent);
    this.log("info", "workspace.create (reopen)", { cwd: last.cwd, name: last.name, command, left: this.closed.length });
    this.socket.send({ t: "workspace.create", cwd: last.cwd, name: last.name, group: last.group, claudeAccount: last.claudeAccount ?? undefined, command });
    return true;
  }

  private rememberClosed(w: WorkspaceInfo) {
    const agent = w.surfaces[0]?.agent;
    this.closed = [...readClosed(this.group), {
      cwd: w.cwd,
      name: w.name,
      group: w.group,
      claudeAccount: w.claudeAccount,
      ...(agent ? { agent: { kind: agent.kind, sessionId: agent.sessionId } } : {}),
    }].slice(-CLOSED_MAX);
    writeLocal(closedKey(this.group), JSON.stringify(this.closed));
  }

  // 로컬 HTML 파일을 데몬의 /open-local(루프백 전용)로 연다. 원격 기기(폰)에서는 403 이라 아무 일도 없다.
  // OSC 8 링크는 출력한 프로그램이 주소를 정하므로 http(s) 와 로컬 HTML 만 열고 나머지 스킴은 버린다.
  private openOscLink(e: MouseEvent, uri: string) {
    if (/^https?:\/\//i.test(uri)) return openLink(e, uri);
    if (/^file:\/\/.+\.html?$/i.test(uri)) return this.openLocalHtml(uri);
    this.log("warn", "osc link ignored", { uri: uri.slice(0, 300) });
  }

  private openLocalHtml(uri: string) {
    const file = uri.startsWith("file://") ? decodeURIComponent(new URL(uri).pathname) : uri;
    fetch("/open-local", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: file }) })
      .then((r) => { if (!r.ok) this.log("warn", "open-local refused", { file, status: r.status }); })
      .catch((e) => this.log("error", "open-local failed", { file, error: String(e) }));
  }

  // 사이드바 × 버튼과 ⌘W 가 같은 확인창을 쓴다. Electron 은 window.confirm 도 네이티브 모달이라 <dialog> 로 통일한다.
  private confirmClose(w: WorkspaceInfo) {
    if (this.el.closeDialog.open) return;
    this.closing = w;
    this.el.closeDialogMsg.textContent = `'${w.name}' 워크스페이스를 닫을까요?`;
    this.el.closeDialog.showModal();
    // autofocus 를 못 받는 경우(이미 열렸다 닫힌 dialog 등)를 대비해 닫기 버튼을 명시적으로 기본 선택으로 둔다.
    this.el.closeDialogOk.focus();
  }

  // 스킬 단축키(Electron 메뉴 Skills): 현재 워크스페이스 터미널에 글을 타이핑해 넣고, enter 면 잠시 뒤 Enter 를 친다.
  // `/스킬명` 처럼 짧은 글이라 붙여넣기 형식이 아니라 키 입력 그대로 보낸다(Claude Code 의 슬래시 자동완성이 열려도 Enter 로 실행된다).
  sendToCurrent(text: string, enter = true) {
    const surfaceId = this.current;
    if (!surfaceId) return false;
    this.log("info", "shortcut input", { surfaceId, length: text.length, enter });
    this.socket.send({ t: "surface.input", surfaceId, data: text });
    if (enter) setTimeout(() => this.socket.send({ t: "surface.input", surfaceId, data: "\r" }), 120);
    this.view(surfaceId).term.focus();
    return true;
  }

  // Electron 메뉴 "Claude 계정 → 계정 추가…": 데몬에 계정 디렉토리를 만들게 하고, 그 계정으로 워크스페이스를 하나 열어 `claude auth login` 을 띄운다.
  // 브라우저 로그인만 마치면 그 디렉토리에 자격증명이 들어가 이후 그 계정의 워크스페이스에서 바로 쓰인다.
  createClaudeAccount(name: string) {
    this.log("info", "accounts.create", { name });
    this.socket.send({ t: "accounts.create", name });
    this.socket.send({ t: "workspace.create", cwd: "~", name: `login-${name}`, claudeAccount: name, command: "claude auth login" });
  }

  removeClaudeAccount(name: string) {
    this.log("info", "accounts.remove", { name });
    this.socket.send({ t: "accounts.remove", name });
  }

  // 사이드바 순서 기준 n번째 워크스페이스로 전환 (Cmd+1..9)
  selectWorkspaceAt(index: number) {
    const s = this.workspaces[index]?.surfaces[0];
    if (s) this.select(s.id);
  }

  // ⇧⌘[ / ⇧⌘]: 사이드바에 보이는 순서대로 이전·다음 워크스페이스로 옮긴다. 끝에서는 반대편으로 감긴다.
  // this.workspaces 는 이미 이 창(group)의 것만 applyOrder 순서로 들고 있으므로 다른 창으로 넘어갈 일은 없다.
  selectAdjacentWorkspace(delta: 1 | -1) {
    const count = this.workspaces.length;
    if (!count) return;
    const at = this.workspaces.findIndex((w) => w.surfaces.some((s) => s.id === this.current));
    const index = at < 0 ? (delta > 0 ? 0 : count - 1) : (((at + delta) % count) + count) % count;
    this.selectWorkspaceAt(index);
  }

  // ⌘[ / ⌘]: 브라우저의 뒤로·앞으로처럼 직전에 보던 워크스페이스로 돌아가고 다시 나아간다.
  // ⇧⌘[·⇧⌘] 는 사이드바 순서를 따르고, 이쪽은 방문 순서를 따른다. 닫힌 워크스페이스는 건너뛴다.
  // step 이 위치를 먼저 옮겨 두므로 select() 안의 visit() 는 같은 id 를 만나 이력을 바꾸지 않는다.
  navigateHistory(delta: 1 | -1) {
    const now = performance.now();
    if (this.lastHistoryStep.delta === delta && now - this.lastHistoryStep.at < FIND_STEP_DEDUP_MS) return;
    this.lastHistoryStep = { delta, at: now };
    const id = this.visits.step(delta, (sid) => this.workspaces.some((w) => w.surfaces.some((s) => s.id === sid)));
    if (id) this.select(id);
    else this.log("info", "history: 더 갈 곳이 없음", { delta });
  }

  // ⌘B / 타이틀바(신호등 옆)의 토글 버튼. 접으면 사이드바가 폭 0 으로 사라지고, 버튼은 타이틀바에 그대로 남아 다시 편다.
  // 워크스페이스 목록만 감출 뿐이라 접힌 채로도 ⌘1~9·⇧⌘[·⇧⌘] 전환은 그대로 동작한다.
  toggleSidebar(collapsed = !this.sidebarCollapsed) {
    this.sidebarCollapsed = collapsed;
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    this.el.sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
    writeLocal(SIDEBAR_COLLAPSED_KEY, collapsed ? "on" : null);
    this.fitCurrent();
  }

  private select(surfaceId: string) {
    // 워크스페이스를 만들면 state 와 workspace.created 가 잇달아 도착해 같은 surface 를 두 번 고르게 된다.
    // 그대로 두면 attach 가 한 번 더 나가 스냅샷 재전송과 화면 reset 이 겹치므로, 이미 보고 있는 surface 면 포커스만 돌려준다.
    if (this.current === surfaceId && this.views.has(surfaceId)) return this.view(surfaceId).term.focus();
    if (this.current && this.current !== surfaceId) this.socket.send({ t: "surface.detach", surfaceId: this.current });
    // 찾기 표시는 이전 터미널에 붙어 있으므로 닫는다. 검색어는 남아 다음 ⌘F 에 다시 쓰인다.
    this.termSearch.close(false);
    this.cancelJump();
    this.current = surfaceId;
    this.visits.visit(surfaceId);
    for (const [id, v] of this.views) v.host.classList.toggle("visible", id === surfaceId);
    this.view(surfaceId).host.classList.add("visible");
    this.el.empty.style.display = "none";
    this.attach(surfaceId);
    this.renderList();
    this.revealActive();
  }

  // ⌘1~9·⇧⌘[·⇧⌘] 로 바꾸면 터미널만 바뀌고 사이드바 스크롤은 그대로라, 선택된 항목이 목록 밖에 숨어 지금 어느 창인지 안 보인다.
  // 선택할 때만 맞춘다: state 갱신마다 맞추면 사용자가 스크롤해 둔 위치를 빼앗는다. nearest 라 이미 보이면 움직이지 않는다.
  private revealActive() {
    this.el.list.querySelector<HTMLElement>("li.active")?.scrollIntoView({ block: "nearest" });
  }

  private renderTitle() {
    const w = this.currentWorkspace();
    // 에이전트가 일하는 디렉토리가 있으면 그것, 없으면 셸이 cd 한 현재 디렉토리(둘 다 데몬이 추적). 옛 데몬은 surface cwd 를 안 주므로 워크스페이스 생성 디렉토리로 대체한다.
    const { cwd, branch, agent } = w?.surfaces[0] ? workingDir(w.surfaces[0]) : { cwd: w?.cwd ?? "", branch: null, agent: false };
    this.el.titleCwd.textContent = cwd;
    this.el.titleCwd.title = agent ? `에이전트 세션이 일하는 디렉토리 (셸: ${w?.surfaces[0]?.cwd ?? ""})` : "";
    this.el.titleWs.textContent = w ? workspaceTitle(w) : "";
    // 그 디렉토리의 git 브랜치(데몬이 .git/HEAD 를 읽어 줌). 저장소 밖이거나 옛 데몬이면 비운다.
    this.el.titleBranch.textContent = branch ? `⎇ ${branch}` : "";
    this.el.titleBranch.title = branch ? `git 브랜치 ${branch}${agent ? " (에이전트 세션의 디렉토리 기준)" : ""}` : "";
    this.el.statusWs.textContent = w ? `${w.name} · ${cwd}${branch ? ` · ⎇ ${branch}` : ""}` : "";
    const suffix = this.group === "default" ? "agent-terminal" : `agent-terminal · ${this.group}`;
    document.title = w ? `${w.name} — ${suffix}` : suffix;
    this.renderSize();
    this.renderUsage();
    this.syncObserverWorkspace();
    this.renderGoals();
  }

  private usageOf(account: string | null): ClaudeUsageInfo | undefined {
    return this.usage.find((u) => u.account === (account || null));
  }

  // 상태 바: 현재 워크스페이스 계정의 한도를 칩으로. 한도가 하나도 없으면(옛 데몬·로그인 전) 버튼을 숨긴다.
  // 초기화 시각은 가장 빡빡한 한도의 것만 보이고, 나머지는 칩의 툴팁에 있다. 30초마다 다시 그려 남은 시간이 흐른다.
  private renderUsage() {
    // 지금 surface 에서 Codex 가 돌고 있으면 Claude 계정·한도는 그 세션과 무관하다(Codex 는 CODEX_HOME 을 쓰고 셸의 CLAUDE_CONFIG_DIR 을 보지 않는다).
    // 그대로 두면 `@work` 같은 Claude 계정이 Codex 세션의 계정처럼 보이므로 Codex 표시로 바꾼다(2026-09-23).
    const agent = this.currentWorkspace()?.surfaces.find((s) => s.id === this.current)?.agent;
    if (agent?.kind === "codex") return this.renderCodexStatus();
    const account = this.currentWorkspace()?.claudeAccount ?? null;
    const info = this.usageOf(account);
    const btn = this.el.statusUsage;
    if (!info || !info.limits.length) { btn.hidden = true; btn.replaceChildren(); if (!this.el.usagePanel.hidden) this.renderUsagePanel(); return; }
    const now = Date.now();
    const stale = staleText(info.fetchedAt, now);
    btn.hidden = false;
    btn.classList.toggle("stale", stale !== null);
    const parts: HTMLElement[] = [];
    if (account) parts.push(el("span", "uacct", `@${account}`));
    for (const l of info.limits) parts.push(usageChip(l, now));
    const reset = formatReset(tightest(info.limits)?.resetsAt ?? null, now);
    if (reset) parts.push(el("span", "ureset", `초기화 ${reset.at} (${reset.left})`));
    if (stale) parts.push(el("span", "ustale", stale));
    btn.replaceChildren(...parts);
    btn.title = [`Claude 한도 잔량 · ${account ? `@${account}` : "기본 계정"}`, ...info.limits.map((l) => limitTooltip(l, now)), stale ?? "", "클릭: 모든 계정 보기"].filter(Boolean).join("\n");
    if (!this.el.usagePanel.hidden) this.renderUsagePanel();
  }

  // Codex 세션용 상태 바 칩. Codex 는 아직 계정 분리를 하지 않아 늘 기본 설정 디렉토리(~/.codex, 또는 데몬이 물려받은 CODEX_HOME)로 돈다.
  private renderCodexStatus() {
    const btn = this.el.statusUsage;
    btn.hidden = false;
    btn.classList.remove("stale");
    btn.replaceChildren(el("span", "uacct", "codex"), el("span", "ureset", "기본 계정 (~/.codex)"));
    btn.title = "Codex 세션 · Codex 는 워크스페이스의 Claude 계정과 무관하게 기본 설정(~/.codex)의 로그인으로 돕니다\n클릭: Claude 계정 잔량 보기";
    if (!this.el.usagePanel.hidden) this.renderUsagePanel();
  }

  // 모든 계정의 잔량 패널. 기본 계정이 맨 위, 현재 워크스페이스의 계정은 강조. 줄을 누르면 그 계정으로 새 워크스페이스를 연다.
  private renderUsagePanel() {
    const current = this.currentWorkspace()?.claudeAccount ?? null;
    const now = Date.now();
    const rows = [{ name: null as string | null, email: null as string | null }, ...this.claudeAccounts.map((a) => ({ name: a.name as string | null, email: a.email }))];
    this.el.usageList.replaceChildren(...rows.map((a) => {
      const info = this.usageOf(a.name);
      const li = document.createElement("li");
      li.classList.toggle("current", a.name === current);
      const name = el("div", "uname");
      name.append(el("span", "uacct", a.name ? `@${a.name}` : "기본 계정"));
      if (a.email) name.append(el("span", "uemail", a.email));
      const stale = staleText(info?.fetchedAt ?? null, now);
      if (stale) name.append(el("span", "ustale", stale));
      li.append(name);
      const limits = el("div", "ulimits");
      if (!info?.limits.length) limits.append(el("span", "uempty", "아직 한도 값이 없음 (이 계정으로 Claude Code 를 한 번 실행하면 채워짐)"));
      for (const l of info?.limits ?? []) {
        limits.append(usageChip(l, now));
        const reset = formatReset(l.resetsAt, now);
        if (reset) limits.append(el("span", "ureset", `↻ ${reset.at} (${reset.left})`));
      }
      li.append(limits);
      li.title = a.name ? `@${a.name} 계정으로 새 워크스페이스` : "기본 계정으로 새 워크스페이스";
      li.onclick = () => { this.toggleUsagePanel(false); this.createWorkspaceWithAccount(a.name ?? ""); };
      return li;
    }));
  }

  toggleUsagePanel(open = this.el.usagePanel.hidden) {
    this.el.usagePanel.hidden = !open;
    if (open) this.renderUsagePanel();
    else if (this.current) this.view(this.current).term.focus();
  }

  private bindUsageUi() {
    this.el.statusUsage.onclick = (e) => { e.stopPropagation(); this.toggleUsagePanel(); };
    this.el.usagePanel.onclick = (e) => e.stopPropagation();
    // 패널 밖을 누르거나 Esc 를 치면 닫힌다.
    document.addEventListener("click", () => { if (!this.el.usagePanel.hidden) this.toggleUsagePanel(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !this.el.usagePanel.hidden) this.toggleUsagePanel(false); });
    window.setInterval(() => this.renderUsage(), 30_000);
  }

  // ---- 찾기 ----------------------------------------------------------------------------------------------

  // ⌘F (Edit ▸ 현재 세션에서 찾기). 워크스페이스가 없으면 찾을 터미널이 없다.
  openTerminalSearch() {
    if (this.current) this.termSearch.open();
  }

  // ⌘G 위로 · ⇧⌘G 아래로. 막대가 닫혀 있으면 연다.
  // 웹의 키 처리와 Edit 메뉴가 같은 키를 함께 받는 경우(메뉴가 렌더러보다 먼저 키를 가져가지 못한 경우)에 두 칸 움직이지 않도록 바로 뒤 호출은 버린다.
  // 열기·워크스페이스 찾기는 두 번 불러도 결과가 같아 막지 않는다.
  stepTerminalSearch(direction: "up" | "down") {
    const now = performance.now();
    if (now - this.lastFindStepAt < FIND_STEP_DEDUP_MS) return;
    this.lastFindStepAt = now;
    if (this.current) this.termSearch.step(direction);
  }

  // ⇧⌘F. 사이드바가 접혀 있으면 펴고(찾기를 마치면 다시 접는다) 입력창을 고른다.
  openWorkspaceSearch() {
    if (this.sidebarCollapsed) { this.toggleSidebar(false); this.wsSearchOpenedSidebar = true; }
    this.el.wsSearch.focus();
    this.el.wsSearch.select();
  }

  // 입력하는 대로 목록을 거른다. ↑↓ 로 고르고 Enter 로 열며, Esc 는 검색어를 지우고 한 번 더 누르면 터미널로 돌아간다.
  private bindWorkspaceSearch() {
    this.el.findToggle.onclick = () => this.openTerminalSearch();
    const input = this.el.wsSearch;
    input.oninput = () => { this.wsTokens = parseQuery(input.value); this.wsCursor = null; this.renderList(); };
    input.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); this.moveWorkspaceCursor(e.key === "ArrowDown" ? 1 : -1); }
      else if (e.key === "Enter") { e.preventDefault(); this.openWorkspaceCursor(); }
      else if (e.key === "Escape") { e.preventDefault(); if (input.value) this.clearWorkspaceSearch(); else this.finishWorkspaceSearch(); }
    };
  }

  private visibleWorkspaces(): WorkspaceInfo[] {
    return this.wsTokens.length ? this.workspaces.filter((w) => matchesWorkspace(w, this.wsTokens)) : this.workspaces;
  }

  // Enter 로 열릴 항목: ↑↓ 로 고른 것, 없으면 검색 중일 때 첫 결과.
  private workspaceCursor(visible: WorkspaceInfo[]): string | null {
    if (this.wsCursor && visible.some((w) => w.id === this.wsCursor)) return this.wsCursor;
    return this.wsTokens.length ? visible[0]?.id ?? null : null;
  }

  private moveWorkspaceCursor(delta: 1 | -1) {
    const visible = this.visibleWorkspaces();
    if (!visible.length) return;
    const at = visible.findIndex((w) => w.id === this.workspaceCursor(visible));
    const next = at < 0 ? (delta > 0 ? 0 : visible.length - 1) : (at + delta + visible.length) % visible.length;
    this.wsCursor = visible[next]!.id;
    this.renderList();
    this.el.list.querySelector("li.cursor")?.scrollIntoView({ block: "nearest" });
  }

  // 고른 워크스페이스로 옮기고 찾기를 마친다(검색어도 지운다 — 빠른 전환 용도).
  private openWorkspaceCursor() {
    const id = this.workspaceCursor(this.visibleWorkspaces());
    const s = this.workspaces.find((w) => w.id === id)?.surfaces[0];
    if (!s) return;
    this.log("info", "workspace search select", { workspaceId: id, tokens: this.wsTokens.length });
    this.clearWorkspaceSearch();
    this.finishWorkspaceSearch();
    this.select(s.id);
  }

  private clearWorkspaceSearch() {
    this.el.wsSearch.value = "";
    this.wsTokens = [];
    this.wsCursor = null;
    this.renderList();
  }

  private finishWorkspaceSearch() {
    this.wsCursor = null;
    if (this.wsSearchOpenedSidebar) { this.wsSearchOpenedSidebar = false; this.toggleSidebar(true); }
    this.el.wsSearch.blur();
    if (this.current) this.view(this.current).term.focus();
  }

  // ⌘F·⇧⌘F·⌘G·⇧⌘G 를 웹이 직접 받는다. 데스크톱 앱도 Edit 메뉴를 다시 패키징하기 전에는 이 경로로만 동작한다(2026-11-06 사용자 보고:
  // 웹만 갈아 끼운 앱에서 ⌘F 가 먹지 않았다). 터미널(xterm)보다 먼저 받으려고 캡처 단계에 건다. 브라우저 자체 찾기는 화면에 그려진 줄만 보므로 막는다.
  // Cmd 조합은 xterm 이 셸로 보내지 않으므로 Claude Code·셸의 키를 빼앗지 않는다.
  // ⌘PgUp·⌘PgDn(맥북은 fn+⌘↑·fn+⌘↓)도 같은 자리에서 받는다. 그냥 두면 xterm 이 수식키 붙은 PgUp(ESC[5;9~)을 앱에 보낸다.
  private bindFindKeys() {
    document.addEventListener("keydown", (e) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      const key = e.key.toLowerCase();
      if (key === "f") { if (e.shiftKey) this.openWorkspaceSearch(); else this.openTerminalSearch(); }
      else if (key === "g") this.stepTerminalSearch(e.shiftKey ? "down" : "up");
      else if ((key === "pageup" || key === "pagedown") && !e.shiftKey) this.jumpToEdge(key === "pageup" ? "top" : "bottom");
      // ⌘[·⌘] 는 자판 배열·한글 입력과 상관없이 같은 자리의 키로 받으려고 e.code 로 본다. Shift 가 붙으면 메뉴의 사이드바 순서 이동이다.
      else if ((e.code === "BracketLeft" || e.code === "BracketRight") && !e.shiftKey) this.navigateHistory(e.code === "BracketLeft" ? -1 : 1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }

  // ---- 맨 위·맨 아래로 가기 -------------------------------------------------------------------------------

  // ⌘PgUp 맨 위 · ⌘PgDn 맨 아래(View 메뉴). 메뉴와 웹 키 처리가 함께 부르면 바로 뒤 같은 호출은 버린다.
  jumpToEdge(edge: Edge) {
    const now = performance.now();
    if (!this.current || (this.lastJump.edge === edge && now - this.lastJump.at < FIND_STEP_DEDUP_MS)) return;
    this.lastJump = { edge, at: now };
    this.cancelJump();
    const job: JumpJob = { cancelled: false };
    this.jumpJob = job;
    const surfaceId = this.current;
    const term = this.view(surfaceId).term;
    term.focus();
    if (term.buffer.active.type === "alternate") this.setJumpStatus(edge === "top" ? "맨 위로 이동 중… (키를 누르면 멈춤)" : "맨 아래로 이동 중… (키를 누르면 멈춤)");
    void jumpToEdge(term, edge, job).then((result) => this.finishJump(job, { surfaceId, edge, result, ms: Math.round(performance.now() - now) }));
  }

  private finishJump(job: JumpJob, info: { surfaceId: string; edge: Edge; result: JumpResult; ms: number }) {
    if (this.jumpJob === job) this.jumpJob = null;
    this.log("info", "jump to edge", info);
    if (info.result === "unsupported") this.setJumpStatus("이 전체화면 앱은 마우스 스크롤을 받지 않아 맨 위·아래로 갈 수 없습니다", 2500);
    else if (info.result === "gave-up") this.setJumpStatus("화면이 계속 바뀌어 끝을 찾지 못하고 멈췄습니다", 2500);
    else if (info.result !== "cancelled" || !this.jumpJob) this.setJumpStatus(null);
  }

  private cancelJump() {
    if (this.jumpJob) cancelJump(this.jumpJob);
    this.jumpJob = null;
    this.setJumpStatus(null);
  }

  // 전체화면 앱에서 이동이 몇 초 걸리는 동안, 또는 이동할 수 없을 때 터미널 위에 한 줄 안내를 띄운다. hideAfter 가 있으면 그 뒤 지운다.
  private setJumpStatus(text: string | null, hideAfter?: number) {
    if (this.jumpStatusTimer !== null) { clearTimeout(this.jumpStatusTimer); this.jumpStatusTimer = null; }
    this.el.jumpStatus.textContent = text ?? "";
    this.el.jumpStatus.hidden = !text;
    if (text && hideAfter) this.jumpStatusTimer = window.setTimeout(() => this.setJumpStatus(null), hideAfter);
  }

  // ---- 관찰자 패널 ----------------------------------------------------------------------------------------

  // ⌘J / 타이틀바 버튼. 열면 현재 워크스페이스의 스레드를 데몬에 청한다. 입력창이 있어 Escape 닫기는 두지 않는다.
  toggleObserver(open = !this.observerOpen) {
    this.observerOpen = open;
    this.el.observer.hidden = !open;
    this.el.observerToggle.setAttribute("aria-pressed", String(open));
    writeLocal(OBSERVER_KEY, open ? "on" : null);
    this.fitCurrent();
    if (open) { this.syncObserverWorkspace(); this.el.observerInput.focus(); }
    else if (this.current) this.view(this.current).term.focus();
  }

  // 워크스페이스가 바뀌면 그 스레드를 보인다. 아직 받은 적이 없으면 history 를 청한다.
  private syncObserverWorkspace() {
    if (!this.observerOpen) return;
    const w = this.currentWorkspace();
    if (w && !this.observerThreads.has(w.id)) this.socket.send({ t: "observer.history", workspaceId: w.id });
    this.renderObserver();
  }

  private renderObserver() {
    const w = this.currentWorkspace();
    const thread = w ? this.observerThreads.get(w.id) : undefined;
    this.el.observerWs.textContent = w ? workspaceTitle(w) : "";
    const last = thread?.messages.filter((m) => m.role === "observer").at(-1);
    const account = last?.account !== undefined ? last.account : w?.claudeAccount ?? null;
    this.el.observerMeta.replaceChildren(el("span", "", "관찰자 계정 "), el("span", "uacct", account ? `@${account}` : "기본"), el("span", "", ` · 모델 ${last?.model ?? "haiku"} · 질문마다 관찰자 한도를 씁니다`));
    const busy = thread?.busy ?? false;
    this.el.observerSend.disabled = !w || busy;
    this.el.observerInput.disabled = !w;
    const list = this.el.observerMessages;
    const stuck = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
    if (!w) { list.replaceChildren(el("div", "ohint", "워크스페이스를 선택하세요.")); return; }
    if (!thread || !thread.messages.length) { list.replaceChildren(el("div", "ohint", "세션을 건드리지 않고 세션에 대해 묻습니다. 답은 이 워크스페이스의 세션 기록만 근거로 합니다.")); return; }
    list.replaceChildren(...thread.messages.map((m) => {
      const node = el("div", `omsg ${m.role}${m.status === "pending" ? " pending" : ""}${m.status === "error" ? " error" : ""}`);
      node.textContent = m.status === "pending" ? "기록을 읽고 답을 만드는 중…" : m.text;
      const time = new Date(m.at);
      node.append(el("span", "otime", `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`));
      return node;
    }));
    if (stuck || busy) list.scrollTop = list.scrollHeight;
  }

  private askObserver() {
    const w = this.currentWorkspace();
    const question = this.el.observerInput.value.trim();
    if (!w || !question || this.observerThreads.get(w.id)?.busy) return;
    this.log("info", "observer.ask", { workspaceId: w.id, chars: question.length });
    this.socket.send({ t: "observer.ask", workspaceId: w.id, question });
    this.el.observerInput.value = "";
  }

  private bindObserverUi() {
    this.el.observerToggle.onclick = () => this.toggleObserver();
    this.el.observerClose.onclick = () => this.toggleObserver(false);
    this.el.observerForm.onsubmit = (e) => { e.preventDefault(); this.askObserver(); };
    // Enter 전송, ⇧⏎ 줄바꿈. IME 조합 중 Enter 는 조합 확정이므로 건드리지 않는다.
    this.el.observerInput.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.askObserver(); } };
    // 지우기는 되돌릴 수 없으므로 두 번 눌러 확정한다(3초 안에).
    this.el.observerClear.onclick = () => {
      const w = this.currentWorkspace();
      if (!w) return;
      if (!this.el.observerClear.classList.contains("confirm")) {
        this.el.observerClear.classList.add("confirm"); this.el.observerClear.textContent = "정말 지우기?";
        this.observerConfirmTimer = window.setTimeout(() => this.resetObserverClear(), 3000);
        return;
      }
      this.resetObserverClear();
      this.log("info", "observer.clear", { workspaceId: w.id });
      this.socket.send({ t: "observer.clear", workspaceId: w.id });
    };
    this.toggleObserver(this.observerOpen);
  }

  private resetObserverClear() {
    if (this.observerConfirmTimer !== null) { clearTimeout(this.observerConfirmTimer); this.observerConfirmTimer = null; }
    this.el.observerClear.classList.remove("confirm");
    this.el.observerClear.textContent = "지우기";
  }

  private renderSize() {
    const v = this.current ? this.views.get(this.current) : undefined;
    this.el.statusSize.textContent = v ? `${v.term.cols}×${v.term.rows}` : "";
  }

  // attach: 현재 뷰 크기를 맞춘 뒤 데몬에 attach → 스냅샷이 오면 화면이 복원된다.
  private attach(surfaceId: string) {
    const v = this.view(surfaceId);
    v.fit.fit();
    this.log("info", "surface.attach", { surfaceId, cols: v.term.cols, rows: v.term.rows });
    this.socket.send({ t: "surface.attach", surfaceId, cols: v.term.cols, rows: v.term.rows });
    v.term.focus();
  }

  // ---- 작업 패널 ------------------------------------------------------------------------------------------

  // 데몬이 state 에 목록을 실어 주면 그 값이 기준이다(보고 있지 않은 세션의 갱신도 온다).
  // goals 필드가 없는 옛 데몬일 때만, 터미널 출력에서 직접 읽어 둔 값(goalBoards·localStorage)으로 대신한다.
  private goalBoard(surfaceId: string): GoalBoard | undefined {
    const fromDaemon = this.workspaces.flatMap((w) => w.surfaces).find((s) => s.id === surfaceId)?.goals;
    if (fromDaemon !== undefined) return fromDaemon ?? undefined;
    if (!this.goalBoards.has(surfaceId)) this.goalBoards.set(surfaceId, readGoalBoard(surfaceId));
    return this.goalBoards.get(surfaceId) ?? undefined;
  }

  // 빈 목록도 의미가 있다: 세션이 새로 시작됐거나 목록을 비웠다는 뜻이라 이전 목록을 지운다.
  private onGoalsOsc(surfaceId: string, data: string) {
    const parsed = parseGoalsOsc(data);
    if (!parsed) return;
    const board = isEmptyBoard(parsed) ? null : parsed;
    this.log("debug", "goals.update", { surfaceId, tasks: parsed.tasks.length });
    this.goalBoards.set(surfaceId, board);
    writeGoalBoard(surfaceId, board);
    if (surfaceId === this.current) this.renderGoals();
  }

  // 타이틀바 버튼. 끄면 목록이 있어도 패널을 띄우지 않는다(버튼의 "작업 3/5" 는 계속 보인다).
  toggleGoals(enabled = !this.goalsEnabled) {
    this.goalsEnabled = enabled;
    this.goalsHintFor = enabled ? this.current : null;
    writeLocal(GOALS_KEY, enabled ? null : "off");
    this.renderGoals();
    if (this.current) this.view(this.current).term.focus();
  }

  // ⌘E 와 메뉴가 함께 쓰는 입구: «패널이 지금 보이는가» 를 뒤집는다.
  // 단축키 한 번이 웹의 keydown 과 메뉴의 accelerator 양쪽으로 들어와도 두 번 뒤집히지 않게, 바로 이어진 호출은 버린다.
  // 버튼 클릭은 이 입구를 거치지 않는다(빠르게 두 번 누른 것을 버리면 안 된다).
  private lastGoalsToggleAt = 0;
  toggleGoalsPanel() {
    const now = performance.now();
    if (now - this.lastGoalsToggleAt < 200) return;
    this.lastGoalsToggleAt = now;
    this.toggleGoals(this.el.goals.hidden);
  }

  private renderGoals() {
    const board = this.current ? this.goalBoard(this.current) : undefined;
    const { done, total } = countGoals(board);
    const btn = this.el.goalsToggle;
    btn.textContent = total ? `작업 ${done}/${total}` : "작업";
    btn.setAttribute("aria-pressed", String(this.goalsEnabled));
    const show = this.goalsEnabled && (!!board || (!!this.current && this.goalsHintFor === this.current));
    const changed = this.el.goals.hidden === show;
    this.el.goals.hidden = !show;
    if (show) {
      const w = this.currentWorkspace();
      this.el.goalsWs.textContent = w ? workspaceTitle(w) : "";
      this.el.goalsCount.textContent = total ? `${done}/${total}` : "";
      if (board) renderGoalsBody(this.el.goalsBody, board, (ref) => this.resolveDelegate(ref));
      else this.el.goalsBody.replaceChildren(el("div", "ghint", GOALS_EMPTY_HINT));
    }
    // 패널이 나타나거나 사라지면 터미널이 쓸 폭이 바뀐다.
    if (changed) this.fitCurrent();
  }

  // 작업을 넘겨받은 세션을 이 창이 아는 워크스페이스에서 찾는다. 세션이 적어 준 값은 세션 ID(앞 6자 이상이면 앞부분만으로도 찾는다)·
  // 세션 이름·워크스페이스 이름 중 하나다. 에이전트 쪽 값을 먼저 보고, 없으면 워크스페이스 이름으로 찾는다(세션이 끝나 셸만 남은 경우).
  private findDelegate(ref: string): { w: WorkspaceInfo; s: SurfaceInfo } | undefined {
    for (const w of this.workspaces) for (const s of w.surfaces) {
      const a = s.agent;
      if (a && (a.sessionId === ref || (ref.length >= 6 && a.sessionId.startsWith(ref)) || a.name === ref)) return { w, s };
    }
    const byName = this.workspaces.find((w) => w.name === ref && w.surfaces.length > 0);
    return byName ? { w: byName, s: byName.surfaces[0] } : undefined;
  }

  // 넘겨받은 세션의 지금 상태. 상태는 데몬이 state 로 알려 주는 에이전트 보고값이라, 그 세션을 보고 있지 않아도 바뀌는 대로 따라온다.
  private resolveDelegate(ref: string): GoalDelegate {
    const hit = this.findDelegate(ref);
    if (!hit) return { label: shortSessionRef(ref), state: "gone", stateText: "세션 없음", detail: `${ref}\n이 창의 워크스페이스에서 이 세션을 찾지 못했습니다(닫혔거나 다른 창에 있습니다).` };
    const a = hit.s.agent, title = workspaceTitle(hit.w);
    const open = () => this.select(hit.s.id);
    if (!a) return { label: title, state: "gone", stateText: "세션 없음", detail: `${title}\n셸은 남아 있고 에이전트 세션은 없습니다(끝났거나 아직 시작 전). 클릭: 이 워크스페이스로 이동`, open };
    // 넘겨받은 세션 자신의 목록 진행. 데몬이 실어 준 값만 쓴다(웹이 직접 읽은 값은 보고 있지 않은 세션에서는 낡았을 수 있다).
    const { done, total } = countGoals(hit.s.goals);
    return { label: a.sessionId.slice(0, 8), name: a.name ?? title, progress: total ? `${done}/${total}` : undefined, state: a.status, stateText: delegateStateText(a), detail: `${title}\n세션 ${a.sessionId}\n클릭: 이 세션으로 이동`, open };
  }

  private bindGoalsUi() {
    // 버튼은 «패널이 지금 보이는가» 를 뒤집는다. 켜져 있어도 목록이 없어 패널이 안 보이는 상태에서 누르면, 끄는 대신 안내를 띄운다.
    this.el.goalsToggle.onclick = () => this.toggleGoals(this.el.goals.hidden);
    // ⌘E 를 웹이 직접 받는다. 메뉴(View → 작업 패널)에도 같은 단축키가 있지만, 웹만 갈아 끼운 앱과 브라우저에서도 되게 하려는 것이다.
    // Cmd 조합은 xterm 이 셸로 보내지 않아서 셸·Claude Code 의 키를 빼앗지 않는다(Ctrl+E 는 셸의 «줄 끝으로» 라서 쓰지 않았다).
    // 한글 입력 중에도 같은 자리의 키로 받으려고 e.code 로 본다. 터미널(xterm)보다 먼저 받으려고 캡처 단계에 건다.
    document.addEventListener("keydown", (e) => {
      if (!e.metaKey || e.altKey || e.ctrlKey || e.shiftKey || e.code !== "KeyE") return;
      e.preventDefault();
      e.stopPropagation();
      // 누르고 있어서 반복되는 입력은 받지 않는다.
      if (!e.repeat) this.toggleGoalsPanel();
    }, true);
    this.el.goalsClose.onclick = () => this.toggleGoals(false);
    this.initGoalsResize();
    this.renderGoals();
  }

  // 작업 패널 폭 조절: 사이드바 손잡이(initSidebarResize)와 같은 방식이다. 패널이 오른쪽에 붙어 있어 폭은 «패널의 오른쪽 끝 − 포인터» 다.
  // 끄는 동안에는 폭만 바꾸고, 놓을 때 저장하고 터미널을 다시 맞춘다(끄는 동안 매번 맞추면 PTY 에 SIGWINCH 가 쏟아진다). 더블클릭은 기본 폭(CSS 280px).
  private initGoalsResize() {
    const panel = this.el.goals, handle = this.el.goalsResizer;
    const apply = (w: number) => { panel.style.width = `${Math.round(Math.min(GOALS_MAX, Math.max(GOALS_MIN, w)))}px`; };
    const saved = Number(readLocal(GOALS_WIDTH_KEY));
    if (saved >= GOALS_MIN && saved <= GOALS_MAX) apply(saved);
    let lastDown = 0;
    handle.onpointerdown = (e) => {
      const now = performance.now();
      if (now - lastDown < 350) { lastDown = 0; panel.style.width = ""; writeLocal(GOALS_WIDTH_KEY, null); this.fitCurrent(); return; }
      lastDown = now;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      document.body.classList.add("resizing-goals");
      const right = panel.getBoundingClientRect().right;
      handle.onpointermove = (ev) => apply(right - ev.clientX);
      handle.onpointerup = handle.onpointercancel = () => {
        handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
        handle.classList.remove("dragging");
        document.body.classList.remove("resizing-goals");
        writeLocal(GOALS_WIDTH_KEY, String(Math.round(panel.getBoundingClientRect().width)));
        this.fitCurrent();
      };
    };
  }

  private fitCurrent() {
    if (!this.current) return;
    const v = this.view(this.current);
    v.fit.fit();
    this.socket.send({ t: "surface.resize", surfaceId: this.current, cols: v.term.cols, rows: v.term.rows });
  }

  private view(surfaceId: string): TermView {
    let v = this.views.get(surfaceId);
    if (v) return v;
    const host = document.createElement("div");
    host.className = "term-host";
    this.el.main.appendChild(host);
    const term = new Terminal({
      fontFamily: "JetBrains Mono, Menlo, 'Apple SD Gothic Neo', monospace", fontSize: 13, cursorBlink: true, scrollback: 5000,
      theme: TERM_THEMES[resolveTheme(this.themeMode)], allowProposedApi: true,
      // OSC 8 하이퍼링크(Claude Code 가 PR 링크 등에 쓴다)는 WebLinksAddon 이 아니라 이 처리기를 탄다.
      // 비워 두면 xterm 기본 처리기가 confirm 을 띄운 뒤 주소 없는 window.open() 을 불러 setWindowOpenHandler 에서 about:blank 로 거부된다(2026-11-20 실측, desktop.log "window.open blocked").
      linkHandler: { activate: (e, uri) => this.openOscLink(e, uri) },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = createSearchAddon();
    term.loadAddon(search);
    // 링크는 새 탭/외부로 연다. 애드온 기본 핸들러는 빈 창을 먼저 열고 주소를 넣는 방식이라 Electron 에서는 앱 안에 창이 떠 버린다.
    // URL 을 바로 넘기면 데스크톱은 setWindowOpenHandler 가 기본 브라우저로 보내고, 브라우저에서는 새 탭이 된다.
    term.loadAddon(new WebLinksAddon(openLink));
    // 로컬 HTML 파일 경로(/…/x.html, file://…)도 링크로 인식한다. http 출처의 페이지는 file:// 를 열 수 없으므로 데몬에 부탁해 맥의 기본 앱으로 연다.
    term.loadAddon(new WebLinksAddon((_e, uri) => this.openLocalHtml(uri), { urlRegex: LOCAL_HTML_REGEX }));
    term.open(host);
    // 세션이 터미널에 쓴 작업 목록(OSC 7420, goals.ts)을 받는다. true 를 돌려주어 xterm 이 더 처리하지 않게 한다.
    term.parser.registerOscHandler(GOALS_OSC, (data) => { this.onGoalsOsc(surfaceId, data); return true; });
    term.onData((data) => this.socket.send({ t: "surface.input", surfaceId, data }));
    // 대체 화면(Claude Code 전체화면·vim)으로 들어가면 xterm 스크롤바가 사라지므로 스크롤 스트립을 대신 보인다.
    const syncAlt = () => host.classList.toggle("alt", term.buffer.active.type === "alternate");
    term.buffer.onBufferChange(syncAlt);
    syncAlt();
    host.appendChild(buildScrollStrip(term));
    // 일반 화면에서 앱이 마우스 추적을 켜 두면 휠이 앱으로 넘어가 스크롤백을 못 본다. 그때는 휠로 뷰포트를 직접 굴린다.
    term.attachCustomWheelEventHandler((e) => {
      if (term.buffer.active.type !== "normal" || term.modes.mouseTrackingMode === "none") return true;
      term.scrollLines(Math.sign(e.deltaY) * 3);
      return false;
    });
    term.onResize(({ cols, rows }) => { this.socket.send({ t: "surface.resize", surfaceId, cols, rows }); this.renderSize(); this.log("debug", "surface.resize", { surfaceId, cols, rows }); });
    // Shift+Enter 는 xterm 기본으로는 Enter 와 같은 CR 이라 Claude Code 등에서 줄바꿈이 안 된다.
    // VS Code·iTerm2 의 claude /terminal-setup 과 같은 ESC+CR 을 keydown 에서 보낸다. IME 조합 중에는 건드리지 않는다.
    // keydown 만 가로채면 xterm 이 이어지는 keypress 에서 CR 을 한 번 더 보내 줄바꿈 직후 제출돼 버리므로(_keyDownHandled 가 false 로 남음)
    // keypress·keyup 도 같이 삼킨다.
    term.attachCustomKeyEventHandler((e) => {
      if (e.key !== "Enter" || !e.shiftKey || e.isComposing) return true;
      e.preventDefault();
      if (e.type === "keydown") {
        this.socket.send({ t: "surface.input", surfaceId, data: "\x1b\r" });
        this.log("debug", "shift+enter -> ESC CR", { surfaceId, repeat: e.repeat });
      }
      return false;
    });
    v = { term, fit, search, host };
    this.views.set(surfaceId, v);
    return v;
  }

  private renderList() {
    this.renderTitle();
    this.renderStripStatus();
    // 끄는 동안 온 갱신은 finishDrag 가 한 번에 그린다.
    if (this.dragId) return;
    const visible = this.visibleWorkspaces();
    const cursor = this.workspaceCursor(visible);
    const searching = this.wsTokens.length > 0;
    this.el.wsSearchCount.textContent = searching ? `${visible.length}/${this.workspaces.length}` : "";
    const items = visible.map((w) => this.renderWorkspaceItem(w, w.id === cursor));
    // 걸러진 목록에서 끌어 옮기면 보이지 않는 항목 사이 어디에 놓일지 알 수 없으므로, 찾는 동안에는 끌기를 막는다.
    if (searching) for (const li of items) li.draggable = false;
    if (searching && !items.length) items.push(el("li", "ws-empty", "일치하는 워크스페이스가 없습니다"));
    this.el.list.replaceChildren(...items);
  }

  // cursor: 찾기 입력창에서 Enter 로 열릴 항목. 강조는 입력창에 포커스가 있을 때만 CSS 가 보인다.
  private renderWorkspaceItem(w: WorkspaceInfo, cursor: boolean): HTMLElement {
    const s = w.surfaces[0];
    const mark = (text: string) => highlight(text, this.wsTokens);
    const li = document.createElement("li");
    li.dataset.id = w.id;
    li.draggable = true;
    li.classList.toggle("active", !!s && s.id === this.current);
    li.classList.toggle("cursor", cursor);
    const title = workspaceTitle(w);
    // 브랜치는 제목 옆에 끼우지 않고 제 줄에 둔다 — 제목 옆 40% 폭으로는 feature/PROJ-1234-… 같은 이름이 늘 잘렸다(2026-10-07).
    // 디렉토리·브랜치는 에이전트가 일하는 곳을 우선한다(셸은 본체에 있고 세션은 worktree 에서 일하는 경우).
    const dir = s ? workingDir(s) : { cwd: w.cwd, branch: null, agent: false };
    const branch = dir.branch ? `<div class="branch-line"><span class="branch${dir.agent ? " agent" : ""}" title="git 브랜치 ${escapeHtml(dir.branch)}${dir.agent ? " (에이전트 세션의 디렉토리 기준)" : ""}">⎇ ${mark(dir.branch)}</span></div>` : "";
    const acct = w.claudeAccount ? `<span class="acct" title="Claude 계정 ${escapeHtml(w.claudeAccount)}">${mark(`@${w.claudeAccount}`)}</span> ` : "";
    // 한도 자동 전환 토글. 넘겨받을 계정이 있어야 의미가 있으므로 등록된 계정이 있을 때만 그린다.
    const failover = this.claudeAccounts.length ? `<button class="failover${w.failover ? " on" : ""}" title="${w.failover ? FAILOVER_ON_TITLE : FAILOVER_OFF_TITLE}">⇄</button>` : "";
    const notifyOn = this.notifyIds.has(w.id);
    const notify = `<button class="notify${notifyOn ? " on" : ""}" title="${notifyOn ? NOTIFY_ON_TITLE : NOTIFY_OFF_TITLE}">${notifyOn ? "🔔" : "🔕"}</button>`;
    li.innerHTML = `<div class="name"><span class="dot ${s?.alive ? "" : "dead"}"></span><span class="label">${mark(title)}</span>${notify}${failover}<button class="close" title="닫기">×</button></div>${branch}<div class="sub" title="${dir.agent ? `에이전트 세션이 일하는 디렉토리 (셸: ${escapeHtml(s?.cwd ?? "")})` : ""}">${acct}${mark(dir.cwd)}</div>`;
    if (s?.agent) li.appendChild(this.renderAgentBadge(s.agent));
    this.bindWorkspaceItem(li, w);
    return li;
  }

  private bindWorkspaceItem(li: HTMLElement, w: WorkspaceInfo) {
    const s = w.surfaces[0];
    li.onclick = () => { if (s) this.select(s.id); };
    const toggle = li.querySelector<HTMLButtonElement>(".failover");
    if (toggle) toggle.onclick = (e) => { e.stopPropagation(); this.toggleFailover(w); };
    li.querySelector<HTMLButtonElement>(".notify")!.onclick = (e) => { e.stopPropagation(); this.toggleNotify(w); };
    li.querySelector<HTMLButtonElement>(".close")!.onclick = (e) => {
      e.stopPropagation();
      this.confirmClose(w);
    };
  }

  // 한도 자동 전환 켜기/끄기. 결과는 데몬이 state 로 다시 알려 준다.
  private toggleFailover(w: WorkspaceInfo) {
    const enabled = !w.failover;
    this.log("info", "workspace.failover", { workspaceId: w.id, enabled });
    this.socket.send({ t: "workspace.failover", workspaceId: w.id, enabled });
  }

  // 접으면 워크스페이스 목록이 안 보여 waiting·busy 를 놓치므로, 이 창 전체 상태를 타이틀바 토글 버튼 위 점 하나로 요약한다.
  // waiting 이 하나라도 있으면 그게 최우선이고(맥박), 없고 busy 만 있으면 정적 주황, 둘 다 없으면 점을 감춘다.
  private renderStripStatus() {
    const statuses = this.workspaces.flatMap((w) => w.surfaces.map((s) => s.agent?.status));
    const summary = statuses.includes("waiting") ? "waiting" : statuses.includes("busy") ? "busy" : "";
    this.el.sidebarStatus.className = summary;
    this.el.sidebarStatus.hidden = !summary;
    this.el.sidebarStatus.title = summary === "waiting" ? "입력·권한을 기다리는 세션이 있습니다 (⌘B 로 사이드바 표시)"
      : summary === "busy" ? "작업 중인 세션이 있습니다 (⌘B 로 사이드바 표시)" : "";
  }

  // 이 워크스페이스 셸 아래에서 돌고 있는 에이전트 세션 뱃지. 상태 점 + 세션 이름, 툴팁에 세션 ID.
  // 클릭하면 나중에 되살릴 수 있는 resume 명령을 클립보드에 복사한다 (워크스페이스 선택은 막는다).
  // ---- 답변 알림 ----
  private toggleNotify(w: WorkspaceInfo) {
    if (this.notifyIds.has(w.id)) this.notifyIds.delete(w.id); else this.notifyIds.add(w.id);
    writeLocal(NOTIFY_KEY, JSON.stringify([...this.notifyIds]));
    this.log("info", "notify toggled", { workspaceId: w.id, on: this.notifyIds.has(w.id) });
    // 처음 켤 때 허가를 받아 둔다(Electron 은 기본 허용, 브라우저는 묻는다). 거부돼도 토글은 남겨 두고 사건 때 조용히 건너뛴다.
    if (this.notifyIds.has(w.id) && typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission();
    this.renderList();
  }

  // 알림을 켠 워크스페이스의 답변 완료·권한 요청·질문을 시스템 알림으로. 그 세션을 보고 있고 창이 앞에 있으면 띄우지 않는다.
  private notifyOnEvent(m: AgentEvent) {
    if (!this.notifyIds.has(m.workspaceId)) return;
    if (m.event !== "stop" && m.event !== "notification" && m.event !== "ask") return;
    if (m.surfaceId === this.current && document.hasFocus()) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const w = this.workspaces.find((x) => x.id === m.workspaceId);
    // tag 가 같으면 먼저 뜬 알림을 갈아 끼운다 — 한 세션의 알림이 알림 센터에 쌓이지 않게.
    const n = new Notification(`${w ? workspaceTitle(w) : "agent-terminal"} · ${notificationTitle(m)}`, { body: notificationBody(m), tag: `at-${m.surfaceId}`, silent: false });
    n.onclick = () => { window.focus(); this.select(m.surfaceId); n.close(); };
    this.log("info", "notification shown", { workspaceId: m.workspaceId, event: m.event });
  }

  private renderAgentBadge(a: AgentInfo): HTMLElement {
    const el = document.createElement("div");
    el.className = `agent ${a.status}`;
    const label = a.name ?? a.sessionId.slice(0, 8);
    el.innerHTML = `<span class="adot"></span><span class="akind">${a.kind}</span><span class="aname">${highlight(label, this.wsTokens)}</span><span class="astatus">${escapeHtml(agentStatusText(a))}</span>`;
    const resume = a.kind === "claude" ? `claude --resume ${a.sessionId}` : `codex resume ${a.sessionId}`;
    el.title = `${a.kind} 세션 ${a.sessionId}\n${a.cwd}\n클릭: '${resume}' 복사`;
    el.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(resume).then(
        () => { this.flashBadge(el, "복사됨"); this.log("info", "agent resume command copied", { sessionId: a.sessionId }); },
        () => this.flashBadge(el, "복사 실패"),
      );
    };
    return el;
  }

  private flashBadge(el: HTMLElement, text: string) {
    const status = el.querySelector<HTMLElement>(".astatus");
    if (!status) return;
    const prev = status.textContent;
    status.textContent = text;
    window.setTimeout(() => { status.textContent = prev; }, 1200);
  }

  // 닫은 뒤에는 사이드바에서 가장 가까운 다른 워크스페이스로 넘어간다.
  private closeWorkspace(w: WorkspaceInfo) {
    this.log("info", "workspace.close", { workspaceId: w.id, cwd: w.cwd, wasCurrent: w.surfaces.some((s) => s.id === this.current) });
    this.rememberClosed(w);
    const index = this.workspaces.findIndex((x) => x.id === w.id);
    const neighbor = this.workspaces[index + 1] ?? this.workspaces[index - 1];
    for (const s of w.surfaces) { this.views.get(s.id)?.host.remove(); this.views.get(s.id)?.term.dispose(); this.views.delete(s.id); this.goalBoards.delete(s.id); writeGoalBoard(s.id, null); if (this.current === s.id) this.current = null; }
    this.socket.send({ t: "workspace.close", workspaceId: w.id });
    this.workspaces = this.workspaces.filter((x) => x.id !== w.id);
    const next = neighbor && neighbor.id !== w.id ? neighbor.surfaces[0] : undefined;
    if (!this.current && next) this.select(next.id);
    this.el.empty.style.display = this.current ? "none" : "flex";
    this.renderList();
  }

  private currentWorkspace(): WorkspaceInfo | undefined {
    return this.workspaces.find((w) => w.surfaces.some((s) => s.id === this.current));
  }

  private firstSurfaceId(): string | null {
    return this.workspaces[0]?.surfaces[0]?.id ?? null;
  }

  // 클라이언트 쪽 사건을 콘솔과 데몬 로그 파일(~/.agent-terminal/daemon.log) 양쪽에 남긴다.
  private log(level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) {
    console[level === "debug" ? "log" : level](`[at] ${msg}`, data ?? "");
    this.socket.send({ t: "client.log", level, msg, data });
  }

  private setConn(ok: boolean) {
    this.el.connText.textContent = ok ? "connected" : "reconnecting…";
    this.el.conn.classList.toggle("ok", ok);
  }
}

// 한도 자동 전환 토글의 안내문. 켜면 다른 계정의 한도를 쓰게 되므로 무엇이 일어나는지 툴팁에 적는다.
const FAILOVER_ON_TITLE = "한도 자동 전환 켜짐 · 이 워크스페이스의 Claude 세션이 사용 한도로 멈추면 잔량이 남은 다른 계정으로 같은 세션을 이어 갑니다 (세션당 횟수·최소 잔량은 ~/.agent-terminal/failover.json) · 클릭: 끄기";
const FAILOVER_OFF_TITLE = "한도 자동 전환 꺼짐 · 클릭: 켜기 (사용 한도로 멈추면 다른 계정으로 같은 세션을 이어 갑니다. 다른 계정의 한도를 씁니다)";
// 답변 알림 토글의 안내문.
const NOTIFY_ON_TITLE = "답변 알림 켜짐 · 이 워크스페이스의 세션이 답변을 마치거나 권한·질문을 기다리면 알림을 띄웁니다 (보고 있는 세션은 제외) · 클릭: 끄기";
const NOTIFY_OFF_TITLE = "답변 알림 꺼짐 · 클릭: 켜기";
const NOTIFY_KEY = "at.notifyWorkspaces";
const FIND_STEP_DEDUP_MS = 80;
const SIDEBAR_WIDTH_KEY = "at.sidebarWidth";
const SIDEBAR_COLLAPSED_KEY = "at.sidebarCollapsed";
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 600;
const RAISE_KEY = "at.raiseOnResponse";
// 새 워크스페이스가 쓸 Claude 계정. 빈 글은 기본 계정(~/.claude). 이 기기 localStorage 에만 남는다.
const ACCOUNT_KEY = "at.claudeAccount";
// 관찰자 패널 열림 상태(이 기기, 창 공통).
const OBSERVER_KEY = "at.observerOpen";
const GOALS_KEY = "at.goalsPanel";
const GOALS_WIDTH_KEY = "at.goalsWidth";
// 세션 ID 는 길어서 앞 8자만 보인다(전체는 툴팁). 이름으로 적어 준 값은 그대로 둔다.
const shortSessionRef = (ref: string) => (/^[0-9a-f-]{20,}$/.test(ref) ? ref.slice(0, 8) : ref);
// 넘긴 작업 옆의 상태 문구. idle 은 사이드바 뱃지의 «대기 중» 과 같은 상태지만, 넘긴 쪽에서 궁금한 것은 «응답을 끝냈는가» 라서 그렇게 적는다.
function delegateStateText(a: AgentInfo): string {
  switch (a.status) {
    case "busy": return "작업 중";
    case "waiting": return a.waitingFor ? `대기: ${a.waitingFor}` : "입력 대기";
    case "idle": return "응답 끝";
    default: return "";
  }
}
const GOALS_MIN = 200, GOALS_MAX = 640;
const GOALS_EMPTY_HINT = "이 세션이 알려 온 목표·작업 목록이 아직 없습니다. 세션이 목록을 등록하면 여기에 나타나고, 그때는 버튼을 누르지 않아도 패널이 열립니다.";
// surface 마다 키를 따로 둔다. 창(group)마다 보는 워크스페이스가 달라서, 한 키에 모아 두면 창끼리 서로의 목록을 덮어쓴다.
const goalBoardKey = (surfaceId: string) => `at.goals.${surfaceId}`;
// index.html 의 선(先) 적용 스크립트가 같은 열쇠를 읽는다 — 바꾸면 거기도 같이 고쳐야 한다.
const THEME_KEY = "at.theme";
const orderKey = (group: string) => `at.order.${group}`;
const CLOSED_MAX = 10;
const closedKey = (group: string) => `at.closed.${group}`;

// 화면에 보일 디렉토리와 브랜치. 에이전트 세션이 일하는 디렉토리(hook 의 cwd)가 있으면 그쪽, 없으면 셸의 것.
// 옛 데몬은 agentCwd 를 주지 않으므로(undefined) 셸 값으로 떨어진다.
function workingDir(s: SurfaceInfo): { cwd: string; branch: string | null; agent: boolean } {
  if (s.agentCwd) return { cwd: s.agentCwd, branch: s.agentBranch ?? null, agent: true };
  return { cwd: s.cwd ?? "", branch: s.branch ?? null, agent: false };
}

function readNotifyIds(): Set<string> {
  try { const v = JSON.parse(readLocal(NOTIFY_KEY) ?? "[]"); return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []); } catch { return new Set(); }
}

// 알림 제목의 사건 이름과 본문. 본문은 첫 줄만 — 답변 전체는 터미널에 있다.
function notificationTitle(m: AgentEvent): string {
  switch (m.event) {
    case "stop": return "답변 완료";
    case "ask": return "질문";
    case "notification": return m.notificationType === "permission_prompt" ? "권한 요청" : "알림";
    default: return m.event;
  }
}

function notificationBody(m: AgentEvent): string {
  const raw = m.event === "ask" ? (m.questions?.[0]?.question ?? "") : m.event === "notification" ? (m.message ?? "") : (m.text ?? "");
  const line = raw.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

// 다시 열 때 실을 셸 명령. sessionId 는 데몬이 에이전트의 세션 파일에서 읽어 온 값이라 셸에 넣기 전에 형식을 확인한다.
function resumeCommand(agent: ClosedWorkspace["agent"]): string | undefined {
  if (!agent || !/^[A-Za-z0-9._-]+$/.test(agent.sessionId)) return undefined;
  return agent.kind === "codex" ? `codex resume ${agent.sessionId}` : `claude --resume ${agent.sessionId}`;
}

// 저장된 '방금 닫은 워크스페이스' 목록. 값이 깨져 있으면 빈 목록으로 시작한다.
function readClosed(group: string): ClosedWorkspace[] {
  try {
    const parsed: unknown = JSON.parse(readLocal(closedKey(group)) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is ClosedWorkspace => !!x && typeof x === "object" && typeof (x as ClosedWorkspace).cwd === "string").slice(-CLOSED_MAX);
  } catch { return []; }
}

function readThemeMode(): ThemeMode {
  const saved = readLocal(THEME_KEY);
  return isThemeMode(saved) ? saved : "system";
}

// 저장된 사이드바 순서. 값이 깨져 있으면 빈 목록(데몬 순서 그대로)으로 시작한다.
function readOrder(group: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readLocal(orderKey(group)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

// localStorage 는 비공개 창 등에서 던질 수 있어 감싼다.
function readGoalBoard(surfaceId: string): GoalBoard | null {
  try { return toBoard(JSON.parse(readLocal(goalBoardKey(surfaceId)) ?? "null")); } catch { return null; }
}
function writeGoalBoard(surfaceId: string, board: GoalBoard | null) {
  writeLocal(goalBoardKey(surfaceId), board ? JSON.stringify(board) : null);
}
function readLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLocal(key: string, value: string | null) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* ignore */ }
}

// 한도 하나의 칩: "5시간 99%" — 잔량이 적으면 색이 바뀐다. 툴팁에 사용률·초기화 시각.
function usageChip(l: Parameters<typeof limitTooltip>[0], now: number): HTMLElement {
  const chip = el("span", `uchip ${limitLevel(l)}`);
  chip.append(el("span", "ulabel", limitLabel(l)), el("span", "uval", `${remaining(l)}%`));
  chip.title = limitTooltip(l, now);
  return chip;
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 계정 고르개·새 워크스페이스 대화상자의 선택지 글: "이름 · 이메일 · 남음 48%". 잔량은 데몬이 알려줄 때만 붙는다.
function accountOptionLabel(a: ClaudeAccountInfo, usage: string | null): string {
  const parts = [a.name, a.email ?? "(로그인 전)"];
  if (usage) parts.push(usage);
  return parts.join(" · ");
}

// 사이드바 항목과 상단 바에 보이는 워크스페이스 제목: 셸이 보낸 창 제목, 없으면 워크스페이스 이름.
function workspaceTitle(w: WorkspaceInfo): string {
  return w.surfaces[0]?.title || w.name;
}

// 페어링 화면의 기본 기기 이름: UA 로 폰/브라우저를 대강 구분한다.
function defaultDeviceName() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android phone";
  if (/iPhone|iPad/i.test(ua)) return "iPhone";
  return "browser";
}

// 에이전트가 보고한 상태를 한국어 한 단어로. waiting 은 사유(입력 필요·권한 요청 등)가 있으면 그것을 보인다.
function agentStatusText(a: AgentInfo): string {
  switch (a.status) {
    case "busy": return "작업 중";
    case "waiting": return a.waitingFor ? `대기: ${a.waitingFor}` : "입력 대기";
    case "idle": return "대기 중";
    default: return "";
  }
}

// 절대 경로 또는 file:// 로 적힌 .html/.htm 파일. 경로에 공백·따옴표는 없다고 본다(터미널 출력의 통상 형태).
// 앞 글자가 영숫자·콜론·점·슬래시면 제외해 http://host/a.html 의 뒷부분이나 ./rel.html 을 로컬 경로로 오인하지 않는다.
const LOCAL_HTML_REGEX = /(?:file:\/\/|(?<![\w:./])\/)[^\s"'<>()\[\]]+\.html?\b/;
function openLink(_e: MouseEvent, uri: string) {
  window.open(uri, "_blank", "noopener");
}

// 찾기 토큰과 일치한 부분을 <mark> 로 감싼 HTML. 토큰이 없으면 escapeHtml 과 같다.
function highlight(text: string, tokens: string[]): string {
  let html = "", at = 0;
  for (const [from, to] of matchRanges(text, tokens)) {
    html += `${escapeHtml(text.slice(at, from))}<mark>${escapeHtml(text.slice(from, to))}</mark>`;
    at = to;
  }
  return html + escapeHtml(text.slice(at));
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
