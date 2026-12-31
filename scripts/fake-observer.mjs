#!/usr/bin/env node
// 테스트용 가짜 claude(관찰자). 인자·stdin 프롬프트·env 를 FAKE_OBSERVER_LOG 에 적고 `claude -p --output-format json` 형식으로 답한다.
//   프롬프트에 SLOW 가 있으면 1.5초 기다리고, FAIL 이 있으면 is_error 결과를 낸다. 답 본문은 "ANSWER <질문>".
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const log = process.env.FAKE_OBSERVER_LOG;
if (log) fs.appendFileSync(log, JSON.stringify({ args, prompt, env: process.env }) + "\n---\n");
const question = (prompt.match(/질문: (.*)$/s)?.[1] ?? "").trim();
const sessionId = args[args.indexOf("--session-id") + 1] ?? args[args.indexOf("--resume") + 1] ?? "fake-session";
const finish = () => {
  if (question.includes("FAIL")) process.stdout.write(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "fake failure", session_id: sessionId }));
  else process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: `ANSWER ${question}`, session_id: sessionId }));
};
setTimeout(finish, question.includes("SLOW") ? 1500 : 50);
