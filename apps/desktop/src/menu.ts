import { app, BrowserWindow, dialog, Menu, type MenuItemConstructorOptions } from "electron";
import type { ClaudeAccountView } from "./claudeAccounts.js";
import type { Shortcut } from "./shortcuts.js";
import type { SlackAccessView } from "./slackAccess.js";
import type { ThemeMode } from "./theme.js";

// Slack 메뉴가 쓰는 자료와 동작. 자료(view)는 main 이 파일에서 읽어 넘기고, 동작은 파일을 고친 뒤 메뉴를 다시 만든다.
export interface SlackMenu {
  view: SlackAccessView;
  allow: (id: string) => void;
  add: () => void;
  revoke: (id: string) => void;
  dismiss: (id: string) => void;
  openSettings: () => void;
  revealConfig: () => void;
  openLog: () => void;
}

// 스킬 단축키 메뉴: 항목(shortcuts.json)과 편집 창 열기. 실행은 포커스된 창의 렌더러(window.__app.sendToCurrent)가 한다.
export interface SkillsMenu { shortcuts: Shortcut[]; edit: () => void }

// Claude 계정 메뉴: 목록(파일에서 읽음)과 추가/삭제(렌더러가 데몬에 accounts.create/remove 를 보냄).
export interface AccountsMenu { accounts: ClaudeAccountView[]; add: () => void; remove: (name: string) => void; openFolder: () => void }

// 도움말: 앱 안에 묶인 사용 설명서(Resources/docs/GUIDE.html)와 GitHub 에 있는 같은 문서.
export interface HelpMenu { openGuide: () => void; openOnlineGuide: () => void }

// 배색: 지금 고른 값(라디오 표시용)과 바꾸기. 고른 값은 theme.json 에 남는다.
export interface ThemeMenu { mode: ThemeMode; set: (mode: ThemeMode) => void }

// Cmd+N 으로 만든 워크스페이스에서 먼저 실행할 명령(new-workspace.json, 빈 글이면 셸만)과 그 값을 바꾸는 입력 창.
export interface NewWorkspaceMenu { command: string; edit: () => void }

interface MenuActions { newWindow: () => Promise<void>; newWorkspace: NewWorkspaceMenu; theme: ThemeMenu; slack: SlackMenu; skills: SkillsMenu; accounts: AccountsMenu; help: HelpMenu; warn: (msg: string, data?: Record<string, unknown>) => void }

// 브라우저 감각을 따른다 — Cmd+T 새 워크스페이스, Cmd+W 닫기(창이 아니라 현재 워크스페이스, 확인창 경유),
// Cmd+Shift+T 방금 닫은 워크스페이스 다시 열기. Cmd+L 은 여전히 예약하지 않는다(터미널이 화면 지우기에 쓴다).
// 창 닫기는 메뉴에서만(단축키 없음). 새 창은 Cmd+Alt+N — 새 group 으로 열려 기존 창의 워크스페이스를 복제하지 않는다.
export function buildMenu(actions: MenuActions): Menu {
  // 워크스페이스 명령은 지금 포커스된 창의 렌더러에서 실행한다.
  const run = (js: string) => BrowserWindow.getFocusedWindow()?.webContents.executeJavaScript(js).catch(() => {});
  const newWorkspaceCommand = actions.newWorkspace.command;
  // 계정은 창(사이드바 아래 고르개)이 정하므로 메뉴는 시작 명령만 넘긴다.
  const createHere = (command: string) => `window.__app.createWorkspaceFromCurrent(${JSON.stringify(command)})`;
  // 같은 accelerator 가 둘이면 먼저 등록된 쪽이 이겨 스킬 단축키가 조용히 안 먹는다. 스킬이 가져간 키는 워크스페이스 메뉴에서 빼고 로그를 남긴다.
  const taken = new Set(actions.skills.shortcuts.filter((s) => s.accelerator).map((s) => normalizeAccelerator(s.accelerator)));
  const yieldToSkills = (items: MenuItemConstructorOptions[]) => items.filter((item) => {
    const accelerator = typeof item.accelerator === "string" ? item.accelerator : "";
    if (!accelerator || !taken.has(normalizeAccelerator(accelerator))) return true;
    actions.warn("menu accelerator taken by skill shortcut", { label: String(item.label), accelerator });
    return false;
  });
  const workspaceJumps = Array.from({ length: 9 }, (_, i) => ({ label: `Workspace ${i + 1}`, accelerator: `CmdOrCtrl+${i + 1}`, click: () => run(`window.__app.selectWorkspaceAt(${i})`) }));
  const template: MenuItemConstructorOptions[] = [
    { label: app.name, submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { type: "separator" }, { role: "quit" }] },
    {
      label: "Workspace",
      submenu: [
        // Cmd+N·Cmd+T 는 셸만 연다. "시작 명령 설정…" 에 명령을 적어 두면(기본값은 비어 있음) 그 셸에서 먼저 실행하고,
        // 그때에도 Ctrl+Cmd+N 은 언제나 셸만 연다.
        ...yieldToSkills([
          { label: newWorkspaceCommand ? `New Workspace Here (${newWorkspaceCommand})` : "New Workspace Here (셸)", accelerator: "CmdOrCtrl+N", click: () => run(createHere(newWorkspaceCommand)) },
          { label: "New Workspace Here (탭)", accelerator: "CmdOrCtrl+T", click: () => run(createHere(newWorkspaceCommand)) },
          { label: "New Shell Workspace Here", accelerator: "Ctrl+CmdOrCtrl+N", click: () => run(createHere("")) },
          { label: "New Workspace in Folder…", accelerator: "CmdOrCtrl+Shift+N", click: () => run("window.__app.openNewWorkspaceDialog()") },
          { label: "시작 명령 설정…", click: actions.newWorkspace.edit },
          { label: "Close Workspace", accelerator: "CmdOrCtrl+W", click: () => run("window.__app.closeCurrentWorkspace()") },
          { label: "Reopen Closed Workspace", accelerator: "CmdOrCtrl+Shift+T", click: () => run("window.__app.reopenClosedWorkspace()") },
        ]),
        { type: "separator" },
        ...yieldToSkills([
          { label: "Previous Workspace", accelerator: "CmdOrCtrl+Shift+[", click: () => run("window.__app.selectAdjacentWorkspace(-1)") },
          { label: "Next Workspace", accelerator: "CmdOrCtrl+Shift+]", click: () => run("window.__app.selectAdjacentWorkspace(1)") },
          // 브라우저의 뒤로·앞으로(2026-11-11): 사이드바 순서가 아니라 방문 순서로 오간다. 웹도 같은 키를 직접 받는다(두 번 불려도 웹이 하나로 친다).
          { label: "뒤로 (이전에 보던 워크스페이스)", accelerator: "CmdOrCtrl+[", click: () => run("window.__app.navigateHistory(-1)") },
          { label: "앞으로", accelerator: "CmdOrCtrl+]", click: () => run("window.__app.navigateHistory(1)") },
        ]),
        { type: "separator" },
        ...yieldToSkills(workspaceJumps),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "copy" }, { role: "paste" }, { role: "selectAll" },
        { type: "separator" },
        // 찾기(2026-11-06): ⌘F 는 지금 보고 있는 세션의 터미널, ⇧⌘F 는 사이드바 워크스페이스 목록. ⌘G·⇧⌘G 는 터미널 찾기의 위·아래.
        ...yieldToSkills([
          { label: "현재 세션에서 찾기", accelerator: "CmdOrCtrl+F", click: () => run("window.__app.openTerminalSearch()") },
          { label: "위로 찾기", accelerator: "CmdOrCtrl+G", click: () => run("window.__app.stepTerminalSearch('up')") },
          { label: "아래로 찾기", accelerator: "CmdOrCtrl+Shift+G", click: () => run("window.__app.stepTerminalSearch('down')") },
          { label: "워크스페이스 찾기", accelerator: "CmdOrCtrl+Shift+F", click: () => run("window.__app.openWorkspaceSearch()") },
        ]),
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "테마", submenu: themeSubmenu(actions.theme) },
        ...yieldToSkills([
          { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: () => run("window.__app.toggleSidebar()") },
          // 관찰자 패널: 세션에 주입하지 않고 transcript 를 근거로 묻는 대화(2026-09-22).
          { label: "관찰자 패널", accelerator: "CmdOrCtrl+J", click: () => run("window.__app.toggleObserver()") },
          { label: "작업 패널", accelerator: "CmdOrCtrl+E", click: () => run("window.__app.toggleGoalsPanel()") },
          // 메인 화면 맨 위·맨 아래(2026-11-06). 웹도 같은 키를 직접 받으므로 메뉴는 보이기 위한 것이다(두 번 불려도 웹이 하나로 친다).
          { label: "맨 위로", accelerator: "CmdOrCtrl+PageUp", click: () => run("window.__app.jumpToEdge('top')") },
          { label: "맨 아래로", accelerator: "CmdOrCtrl+PageDown", click: () => run("window.__app.jumpToEdge('bottom')") },
        ]),
        { type: "separator" },
        { role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "togglefullscreen" },
      ],
    },
    { label: "Skills", submenu: skillsSubmenu(actions.skills, run) },
    { label: "Claude 계정", submenu: accountsSubmenu(actions.accounts, yieldToSkills, run, newWorkspaceCommand) },
    { label: "Slack", submenu: slackSubmenu(actions.slack) },
    {
      label: "Window",
      submenu: [
        { label: "New Window", accelerator: "CmdOrCtrl+Alt+N", click: () => { void actions.newWindow(); } },
        { type: "separator" },
        { role: "minimize" },
        { role: "zoom" },
        { label: "Close Window", click: () => BrowserWindow.getFocusedWindow()?.close() },
      ],
    },
    { role: "help", submenu: [
      { label: "사용 설명서 (앱에 포함)", click: actions.help.openGuide },
      { label: "사용 설명서 (GitHub)", click: actions.help.openOnlineGuide },
    ] },
  ];
  return Menu.buildFromTemplate(template);
}

const THEME_LABELS: [ThemeMode, string][] = [["light", "라이트"], ["dark", "다크"], ["system", "시스템 따라가기"]];
function themeSubmenu(theme: ThemeMenu): MenuItemConstructorOptions[] {
  return THEME_LABELS.map(([mode, label]) => ({ label, type: "radio", checked: theme.mode === mode, click: () => theme.set(mode) }));
}

// Slack 다리 접근 권한: 허용된 ID 목록(누르면 해제)과 접근 요청(누르면 허용/지우기). 다리는 slack.json 의 allowedUsers 만 믿으므로
// 여기 없는 사람은 봇을 멘션해도 거절당하고 그 시도가 "접근 요청" 에 뜬다. 항목을 누르면 확인창을 거친다.
function slackSubmenu(slack: SlackMenu): MenuItemConstructorOptions[] {
  const { view } = slack;
  const label = (id: string, name?: string) => (name ? `${name} (${id})` : id);
  const allowed: MenuItemConstructorOptions[] = view.allowed.length
    ? view.allowed.map((id) => ({
        label: label(id, view.requests.find((r) => r.id === id)?.name),
        click: () => confirmThen(`${id} 의 Slack 접근을 해제할까요?`, "다음 글부터 거절되고 접근 요청에 다시 뜹니다.", "해제", () => slack.revoke(id)),
      }))
    : [{ label: "(허용된 사용자 없음 — 아무도 봇을 쓸 수 없습니다)", enabled: false }];
  const requests: MenuItemConstructorOptions[] = view.requests.length
    ? view.requests.map((r) => ({
        label: `${label(r.id, r.name)} · ${r.count}회 · ${relativeTime(r.lastSeen)}`,
        click: () => {
          const choice = dialog.showMessageBoxSync({
            type: "question", buttons: ["허용", "요청 지우기", "취소"], defaultId: 0, cancelId: 2,
            message: `${label(r.id, r.name)} 의 Slack 접근을 허용할까요?`,
            detail: `마지막 시도 ${new Date(r.lastSeen).toLocaleString()} · 채널 ${r.channel} · ${r.count}회.\n허용하면 slack.json 의 allowedUsers 에 들어가고 다음 글부터 바로 통합니다.`,
          });
          if (choice === 0) slack.allow(r.id);
          else if (choice === 1) slack.dismiss(r.id);
        },
      }))
    : [{ label: "(접근 요청 없음)", enabled: false }];
  const tokenStatus = view.tokens.present
    ? `봇 토큰: 설정됨 (${view.tokens.botHint})`
    : view.configured ? "봇 토큰: slack.json 에 없음 (환경변수 SLACK_BOT_TOKEN/SLACK_APP_TOKEN 이 있으면 그것을 씀)" : "봇 토큰: 없음 — 다리가 꺼져 있습니다";
  return [
    { label: tokenStatus, enabled: false },
    { label: "설정 편집… (토큰·디렉토리·허용 사용자)", accelerator: "CmdOrCtrl+,", click: slack.openSettings },
    { type: "separator" },
    { label: view.configured ? "허용된 사용자" : "허용된 사용자 (slack.json 없음)", enabled: false },
    ...allowed,
    { label: "ID 직접 추가…", click: slack.add },
    { type: "separator" },
    { label: "접근 요청", enabled: false },
    ...requests,
    { type: "separator" },
    { label: "Finder 에서 slack.json 보기", click: slack.revealConfig },
    { label: "다리 로그 열기 (slack-bridge.log)", click: slack.openLog },
  ];
}

// 스킬 단축키: 각 항목은 accelerator 로도, 클릭으로도 실행된다. 글은 JSON 으로 감싸 렌더러에 넘긴다.
function skillsSubmenu(skills: SkillsMenu, run: (js: string) => void): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = skills.shortcuts.length
    ? skills.shortcuts.map((s) => ({
        label: s.label,
        ...(s.accelerator ? { accelerator: s.accelerator } : {}),
        click: () => run(`window.__app.sendToCurrent(${JSON.stringify(s.input)}, ${s.enter})`),
      }))
    : [{ label: "(단축키 없음 — 아래에서 추가)", enabled: false }];
  return [...items, { type: "separator" }, { label: "단축키 편집…", click: skills.edit }];
}

// Claude 계정: 새 워크스페이스가 쓸 계정은 창 안(사이드바 아래 고르개)에서 고른다. 메뉴는 ⌘D 전환과 계정 관리만 맡는다.
function accountsSubmenu(m: AccountsMenu, yieldToSkills: (items: MenuItemConstructorOptions[]) => MenuItemConstructorOptions[], run: (js: string) => void, command: string): MenuItemConstructorOptions[] {
  const manage: MenuItemConstructorOptions[] = m.accounts.length
    ? m.accounts.map((a) => ({
        label: `${a.name} 지우기…`,
        click: () => confirmThen(`계정 '${a.name}' 을 지울까요?`, "그 계정의 자격증명과 대화 기록 디렉토리가 삭제됩니다. ~/.claude 원본은 그대로 남습니다.", "지우기", () => m.remove(a.name)),
      }))
    : [{ label: "(추가된 계정 없음 — 기본 계정 ~/.claude 만 씁니다)", enabled: false }];
  return [
    { label: "새 워크스페이스가 쓸 계정은 사이드바 아래에서 고릅니다", enabled: false },
    ...yieldToSkills([
      { label: "다음 계정으로 새 워크스페이스", accelerator: "CmdOrCtrl+D", click: () => run(`window.__app.createWorkspaceWithNextAccount(${JSON.stringify(command)})`) },
    ]),
    { type: "separator" },
    ...manage,
    { label: "계정 추가… (새 로그인)", click: m.add },
    { label: "계정 폴더 열기", click: m.openFolder },
  ];
}

// "CmdOrCtrl+Shift+1" 과 "shift+command+1" 을 같은 것으로 본다(대소문자·공백·수식자 순서 무시, 별칭 통일).
// CmdOrCtrl 은 실제로 눌리는 키까지 풀어야 한다 — 맥에서 스킬의 "Cmd+T" 와 메뉴의 "CmdOrCtrl+T" 는 같은 키다.
const CMD_OR_CTRL = process.platform === "darwin" ? "cmd" : "ctrl";
const MODIFIER_ALIASES: Record<string, string> = { commandorcontrol: CMD_OR_CTRL, cmdorctrl: CMD_OR_CTRL, command: "cmd", control: "ctrl", option: "alt" };
function normalizeAccelerator(a: string): string {
  const keys = a.toLowerCase().replace(/\s+/g, "").split("+").map((k) => MODIFIER_ALIASES[k] ?? k);
  const key = keys.pop() ?? "";
  return `${keys.sort().join("+")}+${key}`;
}

function confirmThen(message: string, detail: string, okLabel: string, ok: () => void) {
  const choice = dialog.showMessageBoxSync({ type: "question", buttons: [okLabel, "취소"], defaultId: 0, cancelId: 1, message, detail });
  if (choice === 0) ok();
}

function relativeTime(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}
