import fs from "node:fs";
import path from "node:path";
import { nativeTheme } from "electron";

// 배색 선택: View ▸ 테마 메뉴에서 고르면 <dataDir>/theme.json 에 남아 다음 실행에도 이어진다.
//   "system" = OS 설정을 따라감. nativeTheme.themeSource 에 그대로 넣으면 신호등 버튼·네이티브 대화상자·
//   렌더러의 prefers-color-scheme 까지 한꺼번에 몰린다.
export const THEME_FILE = "theme.json";

export type ThemeMode = "light" | "dark" | "system";

export function readThemeMode(dataDir: string): ThemeMode {
  try {
    const { mode } = JSON.parse(fs.readFileSync(path.join(dataDir, THEME_FILE), "utf8")) as { mode?: unknown };
    if (mode === "light" || mode === "dark" || mode === "system") return mode;
  } catch { /* 첫 실행이거나 파일이 깨짐 */ }
  return "system";
}

export function writeThemeMode(dataDir: string, mode: ThemeMode) {
  const file = path.join(dataDir, THEME_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ mode }, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

// 페이지가 그려지기 전 잠깐 보이는 색이라 웹 UI 의 --bg 와 같아야 번쩍이지 않는다.
export const windowBackground = () => (nativeTheme.shouldUseDarkColors ? "#111418" : "#ffffff");
// 보조 창(입력·설정·단축키)은 웹 UI 의 --panel 계열.
export const panelBackground = () => (nativeTheme.shouldUseDarkColors ? "#1b1f24" : "#f3f5f8");

// 보조 창 세 곳이 함께 쓰는 배색 토큰. themeSource 가 prefers-color-scheme 를 몰아 주므로 메뉴에서 테마를 바꾸면 이 창들도 따라 바뀐다.
export const WINDOW_THEME_CSS = `
    :root{color-scheme:light dark;--bg:#f3f5f8;--fg:#1f2430;--strong:#333a47;--muted:#667085;--border:#cfd6e0;--input-bg:#ffffff;--btn-bg:#e6eaf1;--accent:#2f6fed;--link:#2f6fed;--err:#d92d20}
    @media (prefers-color-scheme: dark){:root{--bg:#1b1f24;--fg:#e6e9ee;--strong:#c9d1d9;--muted:#8a93a0;--border:#3a4250;--input-bg:#0f1216;--btn-bg:#262c35;--accent:#2f6fed;--link:#9fb4ff;--err:#ff7b72}}`;
