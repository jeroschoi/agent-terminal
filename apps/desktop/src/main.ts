import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, Menu, nativeTheme, shell, type Rectangle } from "electron";
import { DAEMON_URL, ensureDaemon } from "./daemon.js";
import { buildMenu } from "./menu.js";
import { NEW_WORKSPACE_FILE, readNewWorkspaceCommand, writeNewWorkspaceCommand } from "./newWorkspace.js";
import { promptText } from "./prompt.js";
import { ACCOUNTS_DIR, ACCOUNT_NAME_RE, readClaudeAccounts } from "./claudeAccounts.js";
import { openSlackSettings } from "./settingsWindow.js";
import { readShortcuts, SHORTCUTS_FILE } from "./shortcuts.js";
import { openShortcutsEditor } from "./shortcutsWindow.js";
import { allowSlackUser, dismissSlackRequest, readSlackAccess, revokeSlackUser, SLACK_ACCESS, SLACK_CONFIG } from "./slackAccess.js";
import { readThemeMode, windowBackground, writeThemeMode, type ThemeMode } from "./theme.js";

// 창 하나 = 워크스페이스 묶음(group) 하나. 창마다 다른 ?group= 으로 UI 를 열어 데몬이 그 group 의 워크스페이스만 보낸다.
// 열려 있던 창 목록(group·위치)은 userData/windows.json 에 저장해 다음 실행 때 그대로 복원한다.
interface SavedWindow { group: string; bounds?: Rectangle }

// package.json name(@agent-terminal/desktop) 대신 고정 이름을 써서 userData 가 ~/Library/Application Support/agent-terminal 로 잡히게 한다.
app.setName("agent-terminal");
const windowsFile = () => path.join(app.getPath("userData"), "windows.json");
const groups = new Map<BrowserWindow, string>();

// Finder/Dock 에서 띄우면 stdout 이 없으므로 메인 프로세스 사건을 ~/.agent-terminal/desktop.log 에 JSON Lines 로 남긴다.
const DATA_DIR = process.env.AT_DATA_DIR ?? path.join(app.getPath("home"), ".agent-terminal");
function dlog(level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, src: "desktop", pid: process.pid, msg, ...data }) + "\n";
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(path.join(DATA_DIR, "desktop.log"), line); } catch { /* 로그 실패는 무시 */ }
  console.log(line.trim());
}
const errorInfo = (e: unknown) => (e instanceof Error ? { error: e.message, stack: e.stack } : { error: String(e) });

// 배색. themeSource 하나로 창틀·네이티브 위젯·렌더러의 prefers-color-scheme 이 함께 움직이고,
// 웹 UI 는 렌더러의 setTheme 이 data-theme 과 터미널 팔레트를 바꾼다.
let themeMode = readThemeMode(DATA_DIR);
nativeTheme.themeSource = themeMode;
function setThemeMode(mode: ThemeMode) {
  themeMode = mode;
  nativeTheme.themeSource = mode;
  writeThemeMode(DATA_DIR, mode);
  for (const win of groups.keys()) pushTheme(win);
  refreshMenu();
  dlog("info", "theme changed", { mode, dark: nativeTheme.shouldUseDarkColors });
}
function pushTheme(win: BrowserWindow) {
  if (win.isDestroyed()) return;
  win.setBackgroundColor(windowBackground());
  win.webContents.executeJavaScript(`window.__app.setTheme(${JSON.stringify(themeMode)})`)
    .catch((e) => dlog("warn", "theme push failed", errorInfo(e)));
}
// 시스템 따라가기 중 OS 가 바뀌면 창 바탕색만 맞춘다(웹 UI 는 렌더러의 matchMedia 가 스스로 반응한다).
nativeTheme.on("updated", () => { for (const win of groups.keys()) if (!win.isDestroyed()) win.setBackgroundColor(windowBackground()); });

function loadSavedWindows(): SavedWindow[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(windowsFile(), "utf8")) as { windows?: SavedWindow[] };
    if (parsed.windows?.length) return uniqueByGroup(parsed.windows);
  } catch { /* 첫 실행이거나 파일이 깨짐 → 기본 창 하나 */ }
  return [{ group: "default" }];
}

// 창 하나 = group 하나. 같은 group 이 여러 번 들어가면(닫을 때마다 keep 목록에 쌓이던 문제, 2026-09-18) 다음 실행에 창이 여러 벌 열리므로 첫 항목만 남긴다.
function uniqueByGroup(list: SavedWindow[]): SavedWindow[] {
  const seen = new Set<string>();
  return list.filter((w) => (seen.has(w.group) ? false : (seen.add(w.group), true)));
}

// 지금 열려 있는 창들을 저장한다. 닫힌 창은 group 에 워크스페이스가 남아 있을 때만 keep 목록으로 함께 남긴다.
const keptClosed: SavedWindow[] = [];
function saveWindows() {
  const open = [...groups.entries()].filter(([w]) => !w.isDestroyed()).map(([w, group]) => ({ group, bounds: w.getBounds() }));
  const kept = keptClosed.filter((k) => !open.some((o) => o.group === k.group));
  fs.mkdirSync(path.dirname(windowsFile()), { recursive: true });
  fs.writeFileSync(windowsFile(), JSON.stringify({ windows: uniqueByGroup([...open, ...kept]) }, null, 2));
}

function nextGroup(): string {
  const used = new Set([...groups.values(), ...keptClosed.map((k) => k.group)]);
  for (let n = 2; ; n++) if (!used.has(`win${n}`)) return `win${n}`;
}

// 창 닫기: 렌더러에 워크스페이스가 남아 있는지 물어보고, 남아 있으면 다음 실행 때 다시 열 수 있게 기억한 뒤 destroy 한다.
// close 사건 안에서 preventDefault 를 하면 Electron 은 앱 종료(quit)도 취소된 것으로 보므로(2026-09-18 13:45 — 창만 닫히고 프로세스가 남던 문제),
// 종료는 before-quit 에서 quitting 을 세우고 모든 창을 이 절차로 닫은 뒤 다시 quit 한다.
const closingWindows = new Set<BrowserWindow>();
let quitting = false;
async function closeWindowKeeping(win: BrowserWindow, group: string) {
  if (closingWindows.has(win) || win.isDestroyed()) return;
  closingWindows.add(win);
  const count = await win.webContents.executeJavaScript("window.__app.workspaces.length").catch(() => 0) as number;
  if (count > 0) keptClosed.push({ group, bounds: win.getBounds() });
  groups.delete(win);
  saveWindows();
  dlog("info", "window closed", { group, workspaces: count, keep: count > 0 });
  win.destroy();
}
app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  dlog("info", "quit requested", { windows: BrowserWindow.getAllWindows().length });
  Promise.all([...groups.entries()].map(([win, group]) => closeWindowKeeping(win, group)))
    .catch((err) => dlog("error", "quit window close failed", errorInfo(err)))
    .finally(() => app.quit());
});

// 1. 창 생성 → 2. 데몬 UI 를 group 과 함께 로드 → 3. 닫을 때 워크스페이스가 남아 있으면 다음 실행 때 복원 대상으로 기억
async function createWindow(saved: SavedWindow): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    ...(saved.bounds ?? { width: 1400, height: 900 }),
    minWidth: 700,
    minHeight: 400,
    title: "agent-terminal",
    backgroundColor: windowBackground(),
    titleBarStyle: "hiddenInset",
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  groups.set(win, saved.group);
  win.on("close", (e) => {
    if (closingWindows.has(win)) return;
    // 렌더러에 물어보는 동안 기본 닫기를 막고, 답이 오면 destroy 로 닫는다. 앱 종료 중이면 before-quit 이 같은 절차를 돌리므로 여기서는 손대지 않는다.
    e.preventDefault();
    if (!quitting) void closeWindowKeeping(win, saved.group);
  });
  // 터미널 안의 링크(http/https/file)는 앱 안에 새 창을 띄우지 않고 시스템 기본 브라우저(파일은 기본 앱)로 넘긴다.
  // 그 밖의 window.open 도 전부 막아 렌더러가 앱 창을 늘리지 못하게 한다.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|file):/i.test(url)) {
      dlog("info", "external link opened", { group: saved.group, url: url.slice(0, 300) });
      shell.openExternal(url).catch((e) => dlog("error", "external link failed", { url: url.slice(0, 300), error: String(e) }));
    } else {
      dlog("warn", "window.open blocked", { group: saved.group, url: url.slice(0, 300) });
    }
    return { action: "deny" };
  });
  // 앱 창 자체가 데몬 UI 밖으로 이동하는 것도 막는다 (드래그 앤 드롭된 URL 등).
  win.webContents.on("will-navigate", (e, url) => {
    if (url.startsWith(DAEMON_URL)) return;
    e.preventDefault();
    dlog("warn", "navigation blocked", { group: saved.group, url: url.slice(0, 300) });
    if (/^(https?|file):/i.test(url)) void shell.openExternal(url);
  });
  win.on("moved", saveWindows);
  win.on("resized", saveWindows);
  win.webContents.on("did-fail-load", (_e, code, desc, url) => dlog("error", "window load failed", { group: saved.group, code, desc, url }));
  dlog("info", "window created", { group: saved.group, bounds: win.getBounds() });
  await win.loadURL(`${DAEMON_URL}/?group=${encodeURIComponent(saved.group)}`);
  // 렌더러는 제 localStorage 로 시작하므로, 앱에서 고른 값(theme.json)을 진실로 삼아 덮어쓴다.
  pushTheme(win);
  win.show();
  win.focus();
  dlog("info", "window loaded", { group: saved.group, url: win.webContents.getURL() });
  // 자동 검증용: AT_SCREENSHOT=<png 경로> 가 있으면 로드 후 창을 캡처해 저장한다.
  if (process.env.AT_SCREENSHOT) {
    setTimeout(async () => {
      const img = await win.capturePage();
      fs.writeFileSync(process.env.AT_SCREENSHOT!, img.toPNG());
      console.log("[desktop] screenshot written", { path: process.env.AT_SCREENSHOT });
    }, 2500);
  }
  return win;
}

// 메뉴 "New Window": 새 group 으로 빈 창을 연다. 기존 창의 워크스페이스는 복제되지 않는다.
export async function newWindow() {
  const group = nextGroup();
  dlog("info", "new window requested", { group });
  try {
    // 앞 창과 같은 자리에 겹쳐 뜨면 새 창이 안 열린 것처럼 보이므로 30px 씩 비켜서 연다.
    const front = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const bounds = front ? { ...front.getBounds(), x: front.getBounds().x + 30, y: front.getBounds().y + 30 } : undefined;
    await createWindow({ group, bounds });
    saveWindows();
  } catch (e) {
    dlog("error", "new window failed", { group, ...errorInfo(e) });
    dialog.showErrorBox("agent-terminal", `새 창을 열지 못했습니다: ${(e as Error).message}`);
  }
}

// Slack 메뉴: 허용 목록(slack.json)과 접근 요청(slack-access.json)을 읽어 메뉴를 만들고, 동작 뒤에는 바로 다시 그린다.
// 다리가 요청을 기록하거나 사용자가 파일을 손으로 고쳐도 반영되도록 dataDir 을 감시한다(감시가 실패하면 동작 때만 갱신).
function refreshMenu() {
  const view = readSlackAccess(DATA_DIR);
  const act = (what: string, id: string, fn: () => void) => {
    try { fn(); dlog("info", `slack access ${what}`, { id }); } catch (e) { dlog("error", `slack access ${what} failed`, { id, ...errorInfo(e) }); dialog.showErrorBox("agent-terminal", (e as Error).message); }
    refreshMenu();
  };
  Menu.setApplicationMenu(buildMenu({
    newWindow,
    warn: (msg, data) => dlog("warn", msg, data),
    theme: { mode: themeMode, set: setThemeMode },
    // Cmd+N 시작 명령: 입력 창에서 바꾸면 new-workspace.json 에 쓰고 메뉴를 다시 그린다. 비워서 저장하면 셸만 연다.
    newWorkspace: {
      command: readNewWorkspaceCommand(DATA_DIR),
      edit: () => void promptText({
        title: "새 워크스페이스 시작 명령", label: "Cmd+N 으로 만든 셸에서 먼저 실행할 명령", placeholder: "claude",
        hint: `지금: ${readNewWorkspaceCommand(DATA_DIR) || "(없음 — 셸만)"}. 비워 두고 확인하면 셸만 엽니다. 명령이 끝나면 같은 셸로 돌아옵니다.`,
      }).then((command) => {
        if (command === null) return;
        try { writeNewWorkspaceCommand(DATA_DIR, command); dlog("info", "new workspace command saved", { command }); } catch (e) { dlog("error", "new workspace command save failed", { command, ...errorInfo(e) }); dialog.showErrorBox("agent-terminal", (e as Error).message); }
        refreshMenu();
      }),
    },
    slack: {
      view,
      allow: (id) => act("allowed", id, () => allowSlackUser(DATA_DIR, id)),
      // Slack 사용자 ID 는 U 또는 W 로 시작하는 대문자·숫자 열(예: U0XXXXXXXXX). Slack 프로필 → 더보기 → "멤버 ID 복사" 로 얻는다.
      add: () => void promptText({
        title: "Slack 사용자 추가", label: "허용할 Slack 사용자 ID", placeholder: "U0XXXXXXXXX", pattern: /^[UW][A-Z0-9]{6,}$/,
        hint: "Slack 프로필 → ⋯ → 멤버 ID 복사. 추가하면 다음 글부터 바로 통합니다.",
      }).then((id) => { if (id) act("added", id, () => allowSlackUser(DATA_DIR, id)); }),
      revoke: (id) => act("revoked", id, () => revokeSlackUser(DATA_DIR, id)),
      dismiss: (id) => act("dismissed", id, () => dismissSlackRequest(DATA_DIR, id)),
      // 앱 안의 편집 창(settingsWindow.ts). 저장하면 slack.json 에 쓰이고 데몬이 파일 변화를 보고 다리를 켜거나 다시 띄운다.
      openSettings: () => openSlackSettings(DATA_DIR, () => { dlog("info", "slack settings saved"); refreshMenu(); }),
      revealConfig: () => shell.showItemInFolder(path.join(DATA_DIR, SLACK_CONFIG)),
      openLog: () => void shell.openPath(path.join(DATA_DIR, "slack-bridge.log")),
    },
    skills: {
      shortcuts: readShortcuts(DATA_DIR),
      edit: () => openShortcutsEditor(DATA_DIR, () => { dlog("info", "shortcuts saved"); refreshMenu(); }),
    },
    // 계정 추가/삭제는 포커스된 창의 렌더러가 데몬에 보낸다(창이 없으면 안내). 생성 뒤 그 계정으로 `claude auth login` 워크스페이스가 열린다.
    accounts: {
      accounts: readClaudeAccounts(DATA_DIR),
      // 대상 창은 입력 창을 띄우기 전에 잡는다. promptText 는 resolve 뒤에 입력 창을 닫으므로 then 안에서 포커스 창을 찾으면 입력 창이 잡혀 명령이 사라진다.
      add: () => {
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win) return dialog.showErrorBox("agent-terminal", "열린 창이 없어 계정을 만들 수 없습니다.");
        void promptText({
          title: "Claude 계정 추가", label: "계정 이름 (소문자·숫자·-·_)", placeholder: "work", pattern: ACCOUNT_NAME_RE,
          hint: "만들면 그 계정으로 워크스페이스가 열리고 claude auth login 이 실행됩니다. 브라우저에서 로그인하면 끝입니다.",
        }).then((name) => {
          if (!name || win.isDestroyed()) return;
          dlog("info", "claude account add", { name });
          win.webContents.executeJavaScript(`window.__app.createClaudeAccount(${JSON.stringify(name)})`).catch((e) => dlog("error", "claude account add failed", { name, ...errorInfo(e) }));
        });
      },
      remove: (name) => {
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win) return dialog.showErrorBox("agent-terminal", "열린 창이 없어 계정을 지울 수 없습니다.");
        dlog("info", "claude account remove", { name });
        win.webContents.executeJavaScript(`window.__app.removeClaudeAccount(${JSON.stringify(name)})`).catch((e) => dlog("error", "claude account remove failed", { name, ...errorInfo(e) }));
      },
      openFolder: () => void shell.openPath(path.join(DATA_DIR, ACCOUNTS_DIR)),
    },
    // 패키징 앱은 Resources/docs/GUIDE.html, 개발 중에는 저장소 docs/GUIDE.html. 기본 브라우저로 연다.
    help: {
      openGuide: () => {
        const file = app.isPackaged ? path.join(process.resourcesPath, "docs", "GUIDE.html") : path.resolve(__dirname, "..", "..", "..", "docs", "GUIDE.html");
        if (!fs.existsSync(file)) return dialog.showErrorBox("agent-terminal", `설명서를 찾지 못했습니다: ${file}`);
        void shell.openExternal(`file://${file}`);
      },
      openOnlineGuide: () => void shell.openExternal("https://github.com/jeroschoi/agent-terminal/blob/main/docs/GUIDE.md"),
    },
  }));
}

function watchSlackAccess() {
  let timer: NodeJS.Timeout | null = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // recursive: claude-accounts/<이름>/.claude.json 이 로그인으로 채워질 때도 메뉴(이메일)를 다시 그린다.
    fs.watch(DATA_DIR, { recursive: true }, (_event, file) => {
      const f = String(file ?? "");
      if (f !== SLACK_CONFIG && f !== SLACK_ACCESS && f !== SHORTCUTS_FILE && f !== NEW_WORKSPACE_FILE && !f.startsWith(ACCOUNTS_DIR)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(refreshMenu, 300);
    });
  } catch (e) {
    dlog("warn", "slack access watch failed", errorInfo(e));
  }
}

// 포커스된 창(없으면 첫 창)의 렌더러에서 새 워크스페이스를 만든다. Dock 메뉴용.
function newWorkspaceInFrontWindow() {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!win) return void newWindow();
  win.focus();
  win.webContents.executeJavaScript(`window.__app.createWorkspaceFromCurrent(${JSON.stringify(readNewWorkspaceCommand(DATA_DIR))})`).catch((e) => dlog("error", "dock new workspace failed", errorInfo(e)));
}

app.whenReady().then(async () => {
  dlog("info", "app ready", { url: DAEMON_URL, packaged: app.isPackaged, version: app.getVersion(), exe: process.execPath });
  try {
    await ensureDaemon();
    dlog("info", "daemon ok");
  } catch (e) {
    dlog("error", "daemon failed", errorInfo(e));
    dialog.showErrorBox("agent-terminal", (e as Error).message);
    app.quit();
    return;
  }
  refreshMenu();
  watchSlackAccess();
  // Dock 아이콘 우클릭 메뉴
  app.dock?.setMenu(Menu.buildFromTemplate([
    { label: "New Workspace", click: () => newWorkspaceInFrontWindow() },
    { label: "New Window", click: () => void newWindow() },
  ]));
  for (const saved of loadSavedWindows()) {
    try { await createWindow(saved); } catch (e) { dlog("error", "restore window failed", { group: saved.group, ...errorInfo(e) }); }
  }
  saveWindows();
  // 자동 검증용: AT_EXTRA_WINDOWS=N 이면 기동 직후 새 창을 N개 더 연다(newWindow 경로 점검).
  for (let i = 0; i < Number(process.env.AT_EXTRA_WINDOWS ?? 0); i++) await newWindow();
  // Dock 클릭: 창이 하나도 없으면 저장된 창들을 다시 연다.
  // activate 는 `open` 한 번에 두 번 올 수 있어(2026-09-18 실측) 복원 중이면 건너뛴다 — 아니면 저장된 창이 두 벌 열린다.
  let restoring = false;
  app.on("activate", async () => {
    dlog("info", "activate", { windows: BrowserWindow.getAllWindows().length, restoring });
    if (restoring || BrowserWindow.getAllWindows().length > 0) return;
    restoring = true;
    try { for (const saved of loadSavedWindows()) await createWindow(saved); } finally { restoring = false; }
  });
});
process.on("uncaughtException", (e) => dlog("error", "uncaught exception", errorInfo(e)));
process.on("unhandledRejection", (e) => dlog("error", "unhandled rejection", errorInfo(e)));

// macOS 관례: 창을 닫아도 앱은 남고, 데몬과 셸은 어차피 별도 프로세스라 계속 산다.
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
