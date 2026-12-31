import fs from "node:fs";
import readline from "node:readline";
import type { TranscriptHit } from "@agent-terminal/protocol";

// 세션 기록 찾기(2026-11-06). 전체화면 Claude("tui": "fullscreen")는 지난 대화를 터미널 버퍼에 남기지 않으므로,
// 터미널 찾기 대신 에이전트 세션 기록(transcript .jsonl) 전체를 줄 단위로 읽어 찾는다. 관찰자와 달리 모델을 부르지 않고 꼬리만 읽지도 않는다.
// 기록은 사용자 자신의 화면에 이미 나온 내용이라 비밀 마스킹은 하지 않는다(관찰자의 마스킹은 외부 모델로 보내기 전의 안전망이다).

const MAX_HITS = 200;        // 돌려줄 항목 수 상한(최근 것부터).
const SNIPPET_BEFORE = 60;   // 첫 일치 앞에 붙일 글자 수.
const SNIPPET_AFTER = 160;   // 첫 일치 뒤에 붙일 글자 수.

export interface TranscriptQuery { query: string; caseSensitive: boolean; regex: boolean }
export interface TranscriptSearchResult { hits: TranscriptHit[]; total: number; truncated: boolean }

type Role = TranscriptHit["role"];
interface Entry { role: Role; text: string }

// 1. 검색어를 정규식으로 만든다(틀리면 던진다) → 2. 기록을 한 줄(JSON 한 행)씩 읽어 항목으로 편다 → 3. 항목마다 일치를 세고 조각을 만든다
// → 4. 최근 MAX_HITS 개를 최신순으로 돌려준다.
export async function searchTranscript(file: string, q: TranscriptQuery): Promise<TranscriptSearchResult> {
  const pattern = buildPattern(q);
  const found: TranscriptHit[] = [];
  let total = 0, index = 0, dropped = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of lines) {
    const row = parseRow(raw);
    if (!row) continue;
    const at = timestampOf(row);
    for (const entry of entriesOf(row)) {
      const hit = matchEntry(entry, pattern, index++, at);
      if (!hit) continue;
      total += hit.count;
      found.push(hit);
      if (found.length > MAX_HITS) { found.shift(); dropped++; }
    }
  }
  return { hits: found.reverse(), total, truncated: dropped > 0 };
}

function buildPattern(q: TranscriptQuery): RegExp {
  const source = q.regex ? q.query : q.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, q.caseSensitive ? "g" : "gi");
  } catch {
    throw new Error("정규식 오류");
  }
}

function parseRow(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
}

function timestampOf(row: Record<string, unknown>): number | null {
  const t = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}

// 한 행을 찾을 항목들로 편다. Claude(type user/assistant + message.content 블록)와 Codex rollout(response_item) 둘 다 읽는다.
// Claude 의 isMeta 행(명령 확장·시스템 알림 등 사람이 쓰지 않은 글)은 뺀다.
function entriesOf(row: Record<string, unknown>): Entry[] {
  if (row.type === "user" || row.type === "assistant") return row.isMeta ? [] : claudeEntries(row);
  if (row.type === "response_item") return codexEntries(row.payload as CodexPayload | undefined);
  return [];
}

type Block = { type?: string; text?: string; name?: string; input?: unknown; content?: unknown };

function claudeEntries(row: Record<string, unknown>): Entry[] {
  const speaker: Role = row.type === "user" ? "user" : "assistant";
  const content = (row.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return [{ role: speaker, text: content }];
  if (!Array.isArray(content)) return [];
  const out: Entry[] = [];
  for (const b of content as Block[]) {
    if (b.type === "text" && b.text) out.push({ role: speaker, text: b.text });
    else if (b.type === "tool_use") out.push({ role: "tool_use", text: `${b.name ?? "?"} ${summarizeInput(b.input)}` });
    else if (b.type === "tool_result") out.push({ role: "tool_result", text: flatten(b.content) });
  }
  return out;
}

type CodexPayload = { type?: string; role?: string; content?: Block[]; name?: string; arguments?: string; output?: string };

function codexEntries(p: CodexPayload | undefined): Entry[] {
  if (!p) return [];
  if (p.type === "message") {
    const text = (p.content ?? []).map((c) => c.text ?? "").filter(Boolean).join("\n");
    return text ? [{ role: p.role === "user" ? "user" : "assistant", text }] : [];
  }
  if (p.type === "function_call") return [{ role: "tool_use", text: `${p.name ?? "?"} ${p.arguments ?? ""}` }];
  if (p.type === "function_call_output") return [{ role: "tool_result", text: p.output ?? "" }];
  return [];
}

// 도구 입력은 화면에 보이는 형태(Bash 는 명령, 파일 도구는 경로)를 앞에 두고, 그 밖에는 JSON 전체를 찾는다.
function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return String(input ?? "");
  const o = input as Record<string, unknown>;
  if (typeof o.command === "string") return o.command;
  if (typeof o.file_path === "string") return `${o.file_path} ${JSON.stringify(o)}`;
  return JSON.stringify(o);
}

function flatten(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return (content as Block[]).map((c) => c.text ?? "").join("\n");
  return content ? JSON.stringify(content) : "";
}

// 항목 안의 일치를 모두 세고, 첫 일치 둘레를 잘라 한 줄 조각과 그 안의 일치 구간을 만든다.
function matchEntry(entry: Entry, pattern: RegExp, index: number, at: number | null): TranscriptHit | null {
  const matches = allMatches(entry.text, pattern);
  if (!matches.length) return null;
  const first = matches[0]!;
  const from = Math.max(0, first[0] - SNIPPET_BEFORE);
  const to = Math.min(entry.text.length, first[1] + SNIPPET_AFTER);
  const head = from > 0 ? "…" : "";
  // 공백 문자를 한 글자 공백으로 바꿔 한 줄로 편다. 글자 수가 그대로라 일치 위치가 어긋나지 않는다.
  const body = entry.text.slice(from, to).replace(/\s/g, " ");
  const ranges = matches.filter(([s, e]) => s >= from && e <= to).map(([s, e]) => [s - from + head.length, e - from + head.length] as [number, number]);
  return { index, role: entry.role, at, snippet: `${head}${body}${to < entry.text.length ? "…" : ""}`, ranges, count: matches.length };
}

function allMatches(text: string, pattern: RegExp): [number, number][] {
  const out: [number, number][] = [];
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    // 빈 일치(예: 정규식 "a*")는 건너뛴다. 그대로 두면 같은 자리에서 끝없이 돈다.
    if (m[0].length === 0) { pattern.lastIndex++; continue; }
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}
