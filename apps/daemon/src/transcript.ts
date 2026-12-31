import fs from "node:fs";

// 에이전트 세션 기록(transcript)을 모델에 넣을 발췌로 펼치고 비밀을 가린다. 관찰자(observer.ts)와 재시작 인계 메모(scripts/at.mts snapshot --summarize)가
// 함께 쓰므로 데몬 설정·로그에 의존하지 않는 순수 모듈로 둔다(2026-11-06 분리). CLI 가 tsx 로 이 파일을 직접 import 한다.

const TAIL_BYTES = 4 * 1024 * 1024;
const BLOCK_CHARS = 700;
const RESULT_CHARS = 400;

// 최근 maxTurns 개의 항목을 한 줄씩 "[역할] 내용" 으로 펼친다. Claude(type user/assistant + message.content 블록)와
// Codex rollout(response_item payload) 둘 다 읽는다. 도구 호출은 이름과 입력 요약, 도구 결과는 앞부분만 남긴다 — 전체를 넣지 않는다.
// 파일을 읽지 못하면 빈 문자열(호출자가 로그를 남긴다).
export function excerptOf(file: string, maxTurns: number, maxChars: number): string {
  const tail = readTail(file);
  if (tail === null) return "";
  const lines: string[] = [];
  for (const raw of tail.split("\n")) {
    if (!raw.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
    const rendered = renderClaude(row) ?? renderCodex(row);
    if (rendered) lines.push(rendered);
  }
  const recent = lines.slice(-maxTurns);
  let out = recent.join("\n");
  if (out.length > maxChars) out = "…(앞부분 생략)\n" + out.slice(out.length - maxChars);
  return out;
}

// 파일 꼬리 TAIL_BYTES 만 읽는다(긴 세션은 수백 MB 가 되므로 전체를 올리지 않는다).
function readTail(file: string): string | null {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

type Block = { type?: string; text?: string; name?: string; input?: unknown; content?: unknown; thinking?: string };

function renderClaude(row: Record<string, unknown>): string | null {
  const type = row.type;
  if (type !== "user" && type !== "assistant") return null;
  const msg = row.message as { content?: unknown } | undefined;
  const content = msg?.content;
  if (typeof content === "string") return `[${type === "user" ? "사용자" : "에이전트"}] ${clip(content, BLOCK_CHARS)}`;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content as Block[]) {
    if (b.type === "text" && b.text) parts.push(`[${type === "user" ? "사용자" : "에이전트"}] ${clip(b.text, BLOCK_CHARS)}`);
    else if (b.type === "tool_use") parts.push(`[도구 호출 ${b.name ?? "?"}] ${clip(summarizeInput(b.input), BLOCK_CHARS)}`);
    else if (b.type === "tool_result") parts.push(`[도구 결과] ${clip(flatten(b.content), RESULT_CHARS)}`);
  }
  return parts.length ? parts.join("\n") : null;
}

function renderCodex(row: Record<string, unknown>): string | null {
  if (row.type !== "response_item") return null;
  const p = row.payload as { type?: string; role?: string; content?: Block[]; name?: string; arguments?: string; output?: string } | undefined;
  if (!p) return null;
  if (p.type === "message") {
    const text = (p.content ?? []).map((c) => c.text ?? "").filter(Boolean).join("\n");
    return text ? `[${p.role === "user" ? "사용자" : "에이전트"}] ${clip(text, BLOCK_CHARS)}` : null;
  }
  if (p.type === "function_call") return `[도구 호출 ${p.name ?? "?"}] ${clip(p.arguments ?? "", BLOCK_CHARS)}`;
  if (p.type === "function_call_output") return `[도구 결과] ${clip(p.output ?? "", RESULT_CHARS)}`;
  return null;
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return String(input ?? "");
  const o = input as Record<string, unknown>;
  // 자주 쓰는 도구는 핵심 필드만: Bash 는 command, 파일 도구는 경로, 그 밖에는 JSON 전체.
  if (typeof o.command === "string") return o.command;
  if (typeof o.file_path === "string") return String(o.file_path);
  if (typeof o.pattern === "string") return `pattern=${String(o.pattern)}`;
  return JSON.stringify(o);
}

function flatten(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return (content as Block[]).map((c) => c.text ?? "").join("\n");
  return content ? JSON.stringify(content) : "";
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

// ---- 비밀 마스킹 -------------------------------------------------------------------------------------------

// 모델에 보내기 직전의 안전망. 완전한 보장이 아니라 흔한 형태만 가린다(aside 의 원칙과 같다: redaction is a safety net, not a proof).
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE KEY 가림]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[AWS KEY 가림]"],
  [/\b(?:sk|rk)-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, "[API KEY 가림]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[SLACK TOKEN 가림]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[GITHUB TOKEN 가림]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[JWT 가림]"],
  [/\b(Authorization|X-Api-Key|X-Management-Key)\s*:\s*\S+/gi, "$1: [가림]"],
  [/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY)[A-Z0-9_]*)\s*[=:]\s*["']?[^\s"']{6,}["']?/gi, "$1=[가림]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}
