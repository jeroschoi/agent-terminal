import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";

// 현재 세션(터미널 화면) 찾기 막대. 막대는 하나뿐이고, 워크스페이스를 바꾸면 닫힌다(App.select 가 close 를 부른다).
// 찾는 범위는 xterm 이 들고 있는 버퍼(스크롤백 5000줄 + 화면)다. 대체 화면(Claude Code 전체화면·vim)에서는 그 화면에 보이는 글만 찾는다.

// 찾은 글 배경색. 애드온이 #RRGGBB 형식만 받으므로 CSS 변수를 쓸 수 없어 테마별로 따로 둔다.
const DECORATIONS: Record<"light" | "dark", NonNullable<ISearchOptions["decorations"]>> = {
  light: { matchBackground: "#fff0a6", matchOverviewRuler: "#e0b000", activeMatchBackground: "#ffb547", activeMatchColorOverviewRuler: "#e07800" },
  dark: { matchBackground: "#5b4a14", matchOverviewRuler: "#b8941f", activeMatchBackground: "#b06a12", activeMatchColorOverviewRuler: "#f0a040" },
};
// 한 번에 표시하는 일치 개수 상한. 넘으면 개수 대신 "1000+" 로 보인다.
const HIGHLIGHT_LIMIT = 1000;

export interface TermSearchHost {
  // 지금 보고 있는 surface 의 검색 애드온. 워크스페이스가 없으면 null.
  currentAddon(): SearchAddon | null;
  theme(): "light" | "dark";
  // 대체 화면(Claude Code 전체화면 "tui": "fullscreen"·vim)이면 xterm 버퍼에 지금 화면만 있다. 개수 앞에 "화면" 을 붙여 그 사실을 알린다
  // (세션 기록 결과와 섞여 "결과 없음" 이 기록 전체의 결과로 읽히지 않게 — 2026-11-06).
  isAltScreen(): boolean;
  // 막대를 닫은 뒤 터미널로 포커스를 돌려준다.
  focusTerminal(): void;
  // 검색어·옵션이 바뀌었을 때(빈 글 포함)와 막대를 닫을 때. 전체화면이면 App 이 세션 기록 찾기를 함께 돌린다.
  onQueryChange(query: string, options: { caseSensitive: boolean; regex: boolean }): void;
  onClose(): void;
}

// surface 마다 하나씩 터미널에 붙인다(App.view).
export function createSearchAddon(): SearchAddon {
  return new SearchAddon({ highlightLimit: HIGHLIGHT_LIMIT });
}

export class TermSearchBar {
  private bar = document.getElementById("term-search")!;
  private input = document.getElementById("term-search-input") as HTMLInputElement;
  private count = document.getElementById("term-search-count")!;
  private caseBtn = document.getElementById("term-search-case") as HTMLButtonElement;
  private regexBtn = document.getElementById("term-search-regex") as HTMLButtonElement;
  // 결과 개수 알림을 받는 애드온. 워크스페이스를 바꾸면 새 애드온에 다시 건다.
  private listening: { addon: SearchAddon; off: { dispose(): void } } | null = null;

  constructor(private host: TermSearchHost) {
    this.input.oninput = () => this.find("up", true);
    // Enter 는 위(더 오래된 출력)로, ⇧⏎ 는 아래로. 터미널은 맨 아래가 최신이라 위로 거슬러 올라가는 쪽을 기본으로 둔다.
    this.input.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter") { e.preventDefault(); this.find(e.shiftKey ? "down" : "up"); }
      else if (e.key === "Escape") { e.preventDefault(); this.close(); }
    };
    document.getElementById("term-search-prev")!.onclick = () => this.find("up");
    document.getElementById("term-search-next")!.onclick = () => this.find("down");
    document.getElementById("term-search-close")!.onclick = () => this.close();
    for (const btn of [this.caseBtn, this.regexBtn]) btn.onclick = () => { btn.setAttribute("aria-pressed", String(!this.pressed(btn))); this.find("up", true); };
  }

  get isOpen() { return !this.bar.hidden; }

  // ⌘F. 이미 열려 있으면 입력창만 다시 고른다. 직전 검색어가 남아 있으면 바로 다시 찾는다(브라우저 찾기와 같은 동작).
  open() {
    this.bar.hidden = false;
    this.input.focus();
    this.input.select();
    if (this.input.value) this.find("up", true);
  }

  // 표시와 선택을 지우고 막대를 닫는다. 검색어는 다음 ⌘F 를 위해 남긴다.
  close(focusTerminal = true) {
    if (!this.isOpen) return;
    this.bar.hidden = true;
    this.listening?.addon.clearDecorations();
    this.stopListening();
    this.count.textContent = "";
    this.host.onClose();
    if (focusTerminal) this.host.focusTerminal();
  }

  // ⌘G / ⇧⌘G. 막대가 닫혀 있으면 열기만 한다.
  step(direction: "up" | "down") {
    if (!this.isOpen) return this.open();
    this.find(direction);
  }

  private find(direction: "up" | "down", retype = false) {
    const addon = this.host.currentAddon();
    if (!addon) return;
    this.listen(addon);
    const query = this.input.value;
    if (retype) this.host.onQueryChange(query, { caseSensitive: this.pressed(this.caseBtn), regex: this.pressed(this.regexBtn) });
    if (!query) { addon.clearDecorations(); this.setCount(""); return; }
    const options: ISearchOptions = { caseSensitive: this.pressed(this.caseBtn), regex: this.pressed(this.regexBtn), decorations: DECORATIONS[this.host.theme()] };
    try {
      // 글을 고치는 중이면(retype) 아래부터 다시 찾는다. findPrevious 는 검색어가 바뀌면 지금 선택을 넓히는 쪽을 먼저 시도한다.
      if (retype) addon.clearDecorations();
      const found = direction === "up" ? addon.findPrevious(query, options) : addon.findNext(query, options);
      if (!found) this.setCount("결과 없음");
    } catch {
      // 정규식 켬 상태에서 아직 덜 친 패턴(예: "(")은 RegExp 가 던진다.
      this.setCount("정규식 오류");
    }
  }

  private listen(addon: SearchAddon) {
    if (this.listening?.addon === addon) return;
    this.stopListening();
    const off = addon.onDidChangeResults(({ resultIndex, resultCount }) => {
      if (!resultCount) this.setCount("결과 없음");
      else this.setCount(resultIndex < 0 ? `${HIGHLIGHT_LIMIT}+` : `${resultIndex + 1}/${resultCount}`);
    });
    this.listening = { addon, off };
  }

  private stopListening() {
    this.listening?.off.dispose();
    this.listening = null;
  }

  private setCount(text: string) {
    this.count.textContent = text && this.host.isAltScreen() ? `화면 ${text}` : text;
    this.count.title = this.host.isAltScreen() ? "전체화면 앱이라 지금 보이는 화면 안에서 찾은 결과입니다. 지난 대화는 아래 세션 기록 목록에 있습니다." : "";
  }

  private pressed(btn: HTMLButtonElement) { return btn.getAttribute("aria-pressed") === "true"; }
}
