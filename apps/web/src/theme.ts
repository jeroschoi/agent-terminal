import type { ITheme } from "@xterm/xterm";

// 라이트/다크 배색. 고른 값은 localStorage("at.theme") 에 남고, 데스크톱 앱에서는 메뉴가 같은 값을 밀어 넣는다.
// "system" 은 OS 설정(prefers-color-scheme)을 따라가며, Electron 에서는 nativeTheme.themeSource 가 그 값을 몰아 준다.
export type ThemeMode = "light" | "dark" | "system";

export function isThemeMode(v: unknown): v is ThemeMode {
  return v === "light" || v === "dark" || v === "system";
}

export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode !== "system") return mode;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// style.css 의 :root / :root[data-theme="dark"] 토큰을 고르는 스위치. index.html 의 선(先) 적용 스크립트와 같은 속성을 쓴다.
export function applyTheme(resolved: "light" | "dark") {
  document.documentElement.dataset.theme = resolved;
}

export function onSystemThemeChange(cb: () => void) {
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", cb);
}

// 터미널 배색. 다크는 xterm 기본 ANSI 팔레트(어두운 바탕 전제)를 그대로 쓰지만,
// 흰 바탕에서는 노랑·밝은색이 사라지므로 라이트는 대비를 확보한 GitHub Light 계열 16색을 따로 준다.
export const TERM_THEMES: Record<"light" | "dark", ITheme> = {
  light: {
    background: "#ffffff", foreground: "#1f2430",
    cursor: "#1f2430", cursorAccent: "#ffffff", selectionBackground: "rgba(47,111,237,.20)",
    black: "#24292f", red: "#cf222e", green: "#116329", yellow: "#4d2d00",
    blue: "#0969da", magenta: "#8250df", cyan: "#1b7c83", white: "#6e7781",
    brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#1a7f37", brightYellow: "#633c01",
    brightBlue: "#218bff", brightMagenta: "#a475f9", brightCyan: "#3192aa", brightWhite: "#24292f",
  },
  dark: { background: "#111418", foreground: "#d8dee9" },
};
