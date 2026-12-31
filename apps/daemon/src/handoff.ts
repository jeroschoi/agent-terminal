import path from "node:path";

// 재시작 인계 메모(2026-11-06 사용자 요청). 데몬을 내리기 전에 `at snapshot --summarize` 가 세션마다 transcript 를 요약해
// <dataDir>/handoff/<세션ID>.md 로 적어 두고, 기동 때 그 세션을 `claude --resume` 으로 열 수 없으면(기록이 지워졌거나 resume 이 곧바로 실패)
// 데몬이 이 메모를 첫 글로 넣은 **새 세션**을 띄운다(resume.ts). resume 이 되면 메모는 쓰이지 않는다 — 전체 기록이 요약보다 낫기 때문이다.
// 데몬과 CLI(scripts/at.mts) 가 같은 경로 규약·메모 형식을 써야 하므로 설정·로그에 의존하지 않는 순수 모듈로 둔다.

export const HANDOFF_DIR = "handoff";

export function handoffDir(dataDir: string): string {
  return path.join(dataDir, HANDOFF_DIR);
}

// 세션 ID 로만 찾는다 — resume.json 은 데몬이 매핑이 바뀔 때마다 다시 쓰므로 거기에 경로를 적어 두면 재시작 뒤 첫 기록에서 사라진다.
export function handoffFile(dataDir: string, sessionId: string): string {
  return path.join(handoffDir(dataDir), `${sessionId}.md`);
}

export interface HandoffMeta {
  name: string | null;
  sessionId: string;
  cwd: string;
  account: string | null;
  transcriptPath: string | null;
  savedAt: Date;
}

// 요약 모델(`claude -p`)에 주는 시스템 프롬프트. 관찰자와 같은 이유로 --system-prompt 로 통째로 바꾼다(기본 프롬프트가 남으면 코딩 에이전트처럼 행동한다).
export const SUMMARY_SYSTEM_PROMPT = [
  "당신은 코딩 에이전트 세션의 인계 메모를 쓰는 사람입니다. 아래에 그 세션의 최근 기록 발췌가 주어집니다.",
  "이 메모는 원 세션이 사라졌을 때 **새 세션이 첫 글로 읽고 작업을 이어 가기 위한 것**입니다. 기록에 있는 사실만 쓰고, 없는 것은 모른다고 적으세요.",
  "다음 항목을 한국어 마크다운 제목으로 나누어 쓰세요: 목표(사용자가 처음 요청한 것) · 지금까지 한 일(고친 파일·실행한 명령·확인한 사실) · 결정과 근거 · 현재 상태(마지막으로 하던 일, 미완성인 것) · 남은 일(순서대로) · 주의할 것(사용자의 지시·제약·실패했던 시도).",
  "파일 경로·명령·오류 메시지·식별자(티켓·브랜치·커밋)는 기록에 적힌 그대로 인용하세요. 추측으로 채우지 마세요.",
  "도구를 쓰지 말고 텍스트로만, 1,500자 안팎으로 답하세요. 응답 시각 스탬프 같은 형식 규칙은 적용하지 않습니다.",
].join(" ");

export function buildSummaryPrompt(meta: HandoffMeta, excerpt: string): string {
  const head = `워크스페이스 "${meta.name ?? meta.sessionId.slice(0, 8)}" (디렉토리 ${meta.cwd}) 의 Claude Code 세션 기록 발췌입니다. 이 세션은 agent-terminal 재시작으로 곧 끊깁니다.`;
  return `${head}\n\n<transcript>\n${excerpt || "(없음)"}\n</transcript>\n\n위 기록으로 인계 메모를 쓰세요.`;
}

// 메모 파일 본문. 머리의 안내문이 새 세션의 첫 글 역할을 하므로 파일 통째로 `claude "$(cat 파일)"` 에 넣는다(resume.ts).
export function buildHandoffNote(meta: HandoffMeta, summary: string): string {
  const title = meta.name ?? meta.sessionId.slice(0, 8);
  const lines = [
    `# 인계 메모 — ${title}`,
    "",
    `- 작성 시각: ${meta.savedAt.toISOString()}`,
    `- 원 세션: ${meta.sessionId}${meta.account ? ` (계정 ${meta.account})` : ""}`,
    `- 디렉토리: ${meta.cwd}`,
    `- 원 기록: ${meta.transcriptPath ?? "(모름)"}`,
    "",
    "agent-terminal 재시작으로 원 세션을 --resume 으로 열 수 없어 이 메모를 첫 글로 새 세션을 시작합니다. 아래 요약은 종료 직전 기록에서 뽑은 것이고 그 뒤의 일은 모릅니다.",
    "메모를 읽고 직전 작업과 남은 작업을 짧게 정리한 뒤, 이어 갈지 물어보고 지시를 기다려 주세요. 작업을 바로 재개하지 마세요. 원 기록 파일이 남아 있으면 필요한 부분만 읽어 확인해도 됩니다.",
    "",
    "## 요약",
    "",
    summary.trim(),
    "",
  ];
  return lines.join("\n");
}
