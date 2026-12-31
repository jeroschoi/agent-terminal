import { BrowserWindow } from "electron";
import { formatShortcuts, listInstalledSkills, parseShortcuts, readShortcuts, writeShortcuts } from "./shortcuts.js";
import { panelBackground, WINDOW_THEME_CSS } from "./theme.js";

// 스킬 단축키 편집 창. 한 줄에 하나 `단축키 | 라벨 | 입력`. settingsWindow 와 같은 will-navigate 방식.
let current: BrowserWindow | null = null;

export function openShortcutsEditor(dataDir: string, onSaved: () => void) {
  if (current && !current.isDestroyed()) { current.focus(); return; }
  const win = new BrowserWindow({
    width: 640, height: 560, minWidth: 520, minHeight: 420, title: "스킬 단축키", backgroundColor: panelBackground(), show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  current = win;
  win.setMenu(null);
  win.webContents.on("will-navigate", (e, url) => {
    e.preventDefault();
    if (!url.startsWith("at-input://")) return;
    const u = new URL(url);
    if (u.host === "cancel") return win.close();
    const { shortcuts, error } = parseShortcuts(u.searchParams.get("text") ?? "");
    if (error) { void win.webContents.executeJavaScript(`document.getElementById('err').textContent = ${JSON.stringify(error)}`); return; }
    try { writeShortcuts(dataDir, shortcuts); } catch (err) {
      void win.webContents.executeJavaScript(`document.getElementById('err').textContent = ${JSON.stringify(`저장 실패: ${(err as Error).message}`)}`);
      return;
    }
    onSaved();
    win.close();
  });
  win.on("closed", () => { if (current === win) current = null; });
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html(formatShortcuts(readShortcuts(dataDir)), listInstalledSkills()))}`);
  win.once("ready-to-show", () => win.show());
}

function html(text: string, skills: string[]): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));
  const example = text.trim() ? "" : "\n# 예:\n# CmdOrCtrl+Shift+1 | 데일리 리캡 | /daily-recap\n# Alt+E | 리뷰 | /code-review\n# CmdOrCtrl+Shift+M | 정리 요청 | 지금까지 한 일을 정리해줘\\";
  return `<!doctype html><meta charset="utf-8"><style>${WINDOW_THEME_CSS}
    body{margin:0;padding:18px 22px 16px;background:var(--bg);color:var(--fg);font:13px -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif;display:flex;flex-direction:column;height:100vh;box-sizing:border-box}
    h1{font-size:15px;margin:0 0 6px} p{margin:0 0 10px;color:var(--muted);font-size:12px;line-height:1.5} code{color:var(--strong)}
    textarea{flex:1;width:100%;box-sizing:border-box;padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--fg);font:12.5px ui-monospace,Menlo,monospace;resize:none;min-height:160px}
    .skills{margin:8px 0 0;color:var(--muted);font-size:11.5px;line-height:1.6;max-height:64px;overflow:auto}
    .skills span{cursor:pointer;color:var(--link);margin-right:8px;white-space:nowrap}
    .row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:12px}
    button{padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:var(--btn-bg);color:var(--fg);font:13px inherit}
    button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
    #err{color:var(--err);font-size:12px;min-height:14px;flex:1}
  </style>
  <h1>스킬 단축키</h1>
  <p>한 줄에 하나: <code>단축키 | 메뉴 라벨 | 터미널에 넣을 글</code>. 단축키는 Electron 문법(<code>CmdOrCtrl+Shift+1</code>, <code>Alt+D</code>), 비우면 메뉴 클릭으로만 실행.
  글 끝에 <code>\\</code> 를 붙이면 Enter 를 치지 않고 프롬프트에 채워만 둔다. 저장하면 메뉴 <b>Skills</b> 에 바로 나타난다.</p>
  <form action="at-input://save" method="get" style="display:contents">
    <textarea name="text" spellcheck="false" id="t">${esc(text + example)}</textarea>
    <div class="skills">설치된 스킬(클릭하면 줄 추가): ${skills.map((s) => `<span onclick="add('${esc(s)}')">/${esc(s)}</span>`).join("")}</div>
    <div class="row"><div id="err"></div><div><button type="button" onclick="location.href='at-input://cancel'">취소</button> <button class="primary" type="submit">저장</button></div></div>
  </form>
  <script>
    function add(s){const t=document.getElementById('t');t.value=t.value.replace(/\\s+$/,'')+'\\n | '+s+' | /'+s;t.focus();t.selectionStart=t.selectionEnd=t.value.length}
    document.addEventListener('keydown',e=>{if(e.key==='Escape')location.href='at-input://cancel';if((e.metaKey||e.ctrlKey)&&e.key==='s'){e.preventDefault();document.querySelector('form').requestSubmit()}})
  </script>`;
}
