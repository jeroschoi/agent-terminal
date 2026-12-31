// 텍스트 변환 모음: 셸 인용, 마크다운 → Slack mrkdwn, 긴 답변 분할, 멘션 제거.

// 셸 한 인자를 작은따옴표로 안전하게 감싼다.
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Slack 본문에서 봇 멘션(<@Uxxx>)과 앞뒤 공백을 걷어낸다. 채널 이름·링크 표기(<#C…|name>, <http…|text>)는 텍스트로 편다.
export function cleanSlackText(text: string, botUserId: string): string {
  return text
    .replace(new RegExp(`<@${botUserId}>`, "g"), " ")
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .trim();
}

// 채널 글에서 세션 이름으로 쓸 한 줄을 뽑는다(채널 감시). 내용이 있는 첫 줄에서 강조 기호·링크 주소·멘션을 걷어내고 max 자로 자른다.
//   "*[KT 계열 3사 계약 및 조직 삭제 요청]*" → "KT 계열 3사 계약 및 조직 삭제 요청". 쓸 글자가 없으면 "" (호출부가 기본 이름으로 대신한다).
export function sessionTitle(text: string, botUserId: string, max = 40): string {
  const lines = cleanSlackText(text, botUserId).split("\n").map((line) =>
    line
      .replace(/\(https?:\/\/[^)]*\)/g, " ")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/<[@!][^>]*>/g, " ")
      .replace(/[*_~`>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\[([^\[\]]+)\]$/, "$1"));
  const title = lines.find((line) => line.length > 0) ?? "";
  return title.length > max ? `${title.slice(0, max - 1).trimEnd()}…` : title;
}

// Claude 의 마크다운을 Slack mrkdwn 으로 대강 맞춘다. 코드 블록 안은 건드리지 않는다.
//   **굵게** → *굵게*, ## 제목 → *제목*, [글](url) → <url|글>, `- ` 목록은 • 로.
export function toMrkdwn(md: string): string {
  const parts = md.split(/(```[\s\S]*?```)/g);
  return parts.map((p, i) => (i % 2 === 1 ? p : convertProse(p))).join("");
}

function convertProse(s: string): string {
  return s
    .split("\n")
    .map((line) => {
      const h = line.match(/^#{1,6}\s+(.*)$/);
      if (h) return `*${h[1]!.replace(/\*\*/g, "")}*`;
      return line
        .replace(/^(\s*)[-*]\s+/, "$1• ")
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "<$2|$1>");
    })
    .join("\n");
}

// Slack 메시지 하나가 너무 길면 문단 경계(없으면 줄 경계)에서 나눈다. 코드 블록이 잘리면 양쪽에 ``` 를 보탠다.
export function splitMessage(text: string, limit = 3500): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  let openFence = false;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    let chunk = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, "");
    const fences = (chunk.match(/```/g) ?? []).length;
    if (openFence) chunk = "```\n" + chunk;
    openFence = (fences + (openFence ? 1 : 0)) % 2 === 1;
    if (openFence) chunk += "\n```";
    out.push(chunk);
  }
  out.push(openFence ? "```\n" + rest : rest);
  return out;
}

// bracketed paste 로 감싼 입력 + Enter. 줄바꿈이 제출로 해석되지 않도록 붙여넣기 형식으로 넣는다.
export function pasteSequence(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

// 터미널 화면(ANSI 제어열이 섞인 직렬화 문자열)을 Slack 코드 블록에 넣을 평문으로 바꾼다.
// 색·커서 이동 같은 제어열을 지우고, 빈 줄을 접은 뒤 마지막 lines 줄만 남긴다(화면 아래쪽이 지금 상태다).
export function screenText(data: string, lines = 24): string {
  const plain = data
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b[[\]][0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][B0]/g, "")
    .replace(/\x1b[=>78]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const kept = plain.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
  return kept.slice(-lines).join("\n");
}

// Slack 에서 보낼 수 있는 생키 이름 → 터미널이 받는 바이트. 화면에만 뜨는 TUI 확인 창을 답할 때 쓴다.
export const KEYS: Record<string, string> = {
  enter: "\r", esc: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C",
  tab: "\t", space: " ", backspace: "\x7f", "ctrl-c": "\x03", "ctrl-d": "\x04",
};

// "enter" · "down enter" · "2 enter" 처럼 이름과 한 자리 숫자를 띄어쓰기로 늘어놓은 글을 키 목록으로 바꾼다.
// 모르는 이름이 하나라도 있으면 null — 잘못 누르는 것보다 안 누르는 편이 낫다.
export function parseKeys(text: string): string[] | null {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const out: string[] = [];
  for (const w of words) {
    if (/^[0-9]$/.test(w)) { out.push(w); continue; }
    const key = KEYS[w];
    if (!key) return null;
    out.push(key);
  }
  return out;
}

export function relativeTime(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}
