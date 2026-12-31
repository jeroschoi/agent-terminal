#!/bin/sh
# agent-terminal Claude Code hook. ~/.claude/settings.json 의 SessionStart/UserPromptSubmit/Stop/Notification/SessionEnd/PreToolUse/StopFailure 에 체이닝되어 실행된다.
# agent-terminal 워크스페이스 셸 아래(AT_SURFACE_ID 가 있음)에서만 데몬에 사건을 보고하고, 그 밖에서는 아무 일도 하지 않는다.
# 보고 실패는 무시하고 아무것도 출력하지 않는다 — hook 이 Claude 를 막거나 답변을 바꾸어서는 안 된다.
if [ -z "$AT_SURFACE_ID" ]; then cat >/dev/null 2>&1; exit 0; fi
port="${AT_PORT:-7420}"
curl -s -o /dev/null --connect-timeout 0.3 --max-time 1.5 --noproxy 127.0.0.1 \
  -X POST "http://127.0.0.1:${port}/hook/claude?surface=${AT_SURFACE_ID}&pid=${PPID}" \
  -H 'content-type: application/json' --data-binary @- >/dev/null 2>&1 || :
exit 0
