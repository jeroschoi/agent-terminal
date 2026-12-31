import { BrowserWindow } from "electron";
import { readSlackConfig, writeSlackConfig, type SlackConfigForm } from "./slackAccess.js";
import { panelBackground, WINDOW_THEME_CSS } from "./theme.js";

// Slack 다리 설정(slack.json)을 앱 안에서 편집하는 창. 기본 앱(터미널·에디터)으로 파일을 여는 대신 폼으로 받는다.
// 폼 제출은 at-input://save?…  로 이동하려는 것을 will-navigate 에서 가로채 값을 읽으므로 preload·IPC 가 없다(prompt.ts 와 같은 방식).
// 저장하면 slack.json 에 쓰고(모르는 키 보존, 토큰이 있으면 0600) 데몬이 파일 변화를 보고 다리를 켜거나 다시 띄운다.
let current: BrowserWindow | null = null;

export function openSlackSettings(dataDir: string, onSaved: () => void) {
  if (current && !current.isDestroyed()) { current.focus(); return; }
  const win = new BrowserWindow({
    width: 600, height: 640, minWidth: 520, minHeight: 520, title: "Slack 다리 설정", backgroundColor: panelBackground(), show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  current = win;
  win.setMenu(null);
  win.webContents.on("will-navigate", (e, url) => {
    e.preventDefault();
    if (!url.startsWith("at-input://")) return;
    const u = new URL(url);
    if (u.host === "cancel") return win.close();
    const form = parseForm(u.searchParams);
    const problem = validate(form);
    if (problem) { void win.webContents.executeJavaScript(`document.getElementById('err').textContent = ${JSON.stringify(problem)}`); return; }
    try {
      writeSlackConfig(dataDir, form);
    } catch (err) {
      void win.webContents.executeJavaScript(`document.getElementById('err').textContent = ${JSON.stringify(`저장 실패: ${(err as Error).message}`)}`);
      return;
    }
    onSaved();
    win.close();
  });
  win.on("closed", () => { if (current === win) current = null; });
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html(readSlackConfig(dataDir), dataDir))}`);
  win.once("ready-to-show", () => win.show());
}

const lines = (s: string | null) => (s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

function parseForm(q: URLSearchParams): SlackConfigForm {
  return {
    botToken: (q.get("botToken") ?? "").trim(),
    appToken: (q.get("appToken") ?? "").trim(),
    defaultCwd: (q.get("defaultCwd") ?? "").trim() || "~/IdeaProjects",
    projectsRoot: (q.get("projectsRoot") ?? "").trim() || "~/IdeaProjects",
    group: (q.get("group") ?? "").trim() || "default",
    claudeArgs: lines(q.get("claudeArgs")),
    allowedUsers: lines(q.get("allowedUsers")).map((x) => x.toUpperCase()),
  };
}

function validate(f: SlackConfigForm): string | null {
  if (f.botToken && !/^xoxb-[A-Za-z0-9-]{20,}$/.test(f.botToken)) return "봇 토큰은 xoxb- 로 시작해야 합니다.";
  if (f.appToken && !/^xapp-[A-Za-z0-9-]{20,}$/.test(f.appToken)) return "앱 토큰은 xapp- 로 시작해야 합니다.";
  if (!!f.botToken !== !!f.appToken) return "봇 토큰과 앱 토큰은 둘 다 넣거나 둘 다 비워야 합니다(비우면 환경변수 SLACK_BOT_TOKEN/SLACK_APP_TOKEN 을 씁니다).";
  const bad = f.allowedUsers.find((id) => !/^[UW][A-Z0-9]{6,}$/.test(id));
  if (bad) return `Slack 사용자 ID 형식이 아닙니다: ${bad} (U 또는 W 로 시작)`;
  return null;
}

function html(c: SlackConfigForm, dataDir: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));
  return `<!doctype html><meta charset="utf-8"><style>${WINDOW_THEME_CSS}
    body{margin:0;padding:18px 22px 16px;background:var(--bg);color:var(--fg);font:13px -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif}
    h1{font-size:15px;margin:0 0 4px} .path{color:var(--muted);font-size:12px;margin-bottom:14px;font-family:ui-monospace,Menlo,monospace}
    label{display:block;margin:10px 0 4px;color:var(--strong)} small{color:var(--muted);font-weight:normal}
    input,textarea{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--fg);font:12.5px ui-monospace,Menlo,monospace}
    textarea{min-height:64px;resize:vertical}
    .two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:16px}
    button{padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:var(--btn-bg);color:var(--fg);font:13px inherit}
    button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
    #err{color:var(--err);font-size:12px;min-height:14px;flex:1}
  </style>
  <h1>Slack 다리 설정</h1><div class="path">${esc(dataDir)}/slack.json</div>
  <form action="at-input://save" method="get">
    <div class="two">
      <div><label>봇 토큰 <small>OAuth &amp; Permissions → Bot User OAuth Token</small></label><input name="botToken" value="${esc(c.botToken)}" placeholder="xoxb-…" autocomplete="off" spellcheck="false"></div>
      <div><label>앱 토큰 <small>Basic Information → App-Level Tokens (connections:write)</small></label><input name="appToken" value="${esc(c.appToken)}" placeholder="xapp-…" autocomplete="off" spellcheck="false"></div>
    </div>
    <div class="two">
      <div><label>새 세션 기본 디렉토리 <small>defaultCwd</small></label><input name="defaultCwd" value="${esc(c.defaultCwd)}"></div>
      <div><label><code>!at new &lt;이름&gt;</code> 을 찾는 루트 <small>projectsRoot</small></label><input name="projectsRoot" value="${esc(c.projectsRoot)}"></div>
    </div>
    <div class="two">
      <div><label>새 워크스페이스를 둘 창 <small>group</small></label><input name="group" value="${esc(c.group)}"></div>
      <div><label>claude 추가 인자 <small>한 줄에 하나, 예: --permission-mode / acceptEdits</small></label><textarea name="claudeArgs" style="min-height:34px">${esc(c.claudeArgs.join("\n"))}</textarea></div>
    </div>
    <label>허용된 Slack 사용자 ID <small>한 줄에 하나. 비어 있으면 아무도 봇을 쓸 수 없습니다. 프로필 → ⋯ → 멤버 ID 복사</small></label>
    <textarea name="allowedUsers">${esc(c.allowedUsers.join("\n"))}</textarea>
    <div class="row"><div id="err"></div><div><button type="button" onclick="location.href='at-input://cancel'">취소</button> <button class="primary" type="submit">저장</button></div></div>
  </form>
  <script>document.addEventListener('keydown',e=>{if(e.key==='Escape')location.href='at-input://cancel';if((e.metaKey||e.ctrlKey)&&e.key==='s'){e.preventDefault();document.querySelector('form').requestSubmit()}})</script>`;
}
