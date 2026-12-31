import { BrowserWindow } from "electron";
import { panelBackground, WINDOW_THEME_CSS } from "./theme.js";

// Electron 에는 입력 대화상자가 없어 작은 창 하나로 대신한다. 폼 제출이 at-input://done?value=… 로 이동하려는 것을
// will-navigate 에서 가로채 값을 읽으므로 preload·IPC 가 필요 없다. 취소·창 닫기는 null.
export function promptText(opts: { title: string; label: string; placeholder?: string; pattern?: RegExp; hint?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const parent = BrowserWindow.getFocusedWindow() ?? undefined;
    const win = new BrowserWindow({
      width: 460, height: 190, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      parent, modal: !!parent, title: opts.title, backgroundColor: panelBackground(), show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    let done = false;
    const finish = (value: string | null) => { if (done) return; done = true; resolve(value); if (!win.isDestroyed()) win.close(); };
    win.webContents.on("will-navigate", (e, url) => {
      e.preventDefault();
      if (!url.startsWith("at-input://")) return;
      const u = new URL(url);
      if (u.host === "cancel") return finish(null);
      const value = (u.searchParams.get("value") ?? "").trim();
      if (opts.pattern && !opts.pattern.test(value)) {
        void win.webContents.executeJavaScript(`document.getElementById('err').textContent = ${JSON.stringify(`형식이 맞지 않습니다: ${value || "(비어 있음)"}`)}`);
        return;
      }
      finish(value);
    });
    win.on("closed", () => finish(null));
    win.setMenu(null);
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html(opts))}`);
    win.once("ready-to-show", () => win.show());
  });
}

function html(opts: { label: string; placeholder?: string; hint?: string }): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  return `<!doctype html><meta charset="utf-8"><style>${WINDOW_THEME_CSS}
    body{margin:0;padding:18px 20px;background:var(--bg);color:var(--fg);font:13px -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif}
    label{display:block;margin-bottom:8px}
    input{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid var(--border);border-radius:6px;background:var(--input-bg);color:var(--fg);font:13px ui-monospace,Menlo,monospace}
    .row{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
    button{padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:var(--btn-bg);color:var(--fg);font:13px inherit}
    button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
    #hint{color:var(--muted);margin-top:6px;font-size:12px} #err{color:var(--err);margin-top:6px;font-size:12px;min-height:14px}
  </style>
  <form action="at-input://done" method="get">
    <label for="v">${esc(opts.label)}</label>
    <input id="v" name="value" autofocus autocomplete="off" spellcheck="false" placeholder="${esc(opts.placeholder ?? "")}">
    <div id="hint">${esc(opts.hint ?? "")}</div><div id="err"></div>
    <div class="row"><button type="button" onclick="location.href='at-input://cancel'">취소</button><button class="primary" type="submit">추가</button></div>
  </form>
  <script>document.addEventListener('keydown',e=>{if(e.key==='Escape')location.href='at-input://cancel'})</script>`;
}
