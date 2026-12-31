# slack-mention-digest 사용 안내

Slack 에서 나를 부른 멘션 가운데 **업무 요청·문의**만 골라, 요청 한 건마다 agent-terminal 사이드바에 Claude 세션을 하나씩 열어 주는 스킬입니다. 세션 제목은 요청 내용 요약이고, 열린 세션은 그 스레드를 읽어 정리한 뒤 기다립니다.

```
/slack-mention-digest 실행
  → Slack 검색: 직접 멘션 + 내가 속한 그룹 멘션
  → 스레드로 묶고 «아직 안 끝난 업무 요청·문의» 만 고름
  → 요청마다 새 세션 (제목 = 요청 요약)
       예) «A사 계약 종료일 변경 요청 (PROJ-123)»
  → 각 세션이 스레드를 읽고 요청 / 경과 / 내가 할 일 / 미결 / 다음 행동 정리
```

## 1. 필요한 것

| 필요한 것 | 확인 방법 |
|---|---|
| agent-terminal 앱과 데몬 | 앱이 떠 있으면 됩니다 |
| agent-terminal 저장소(로컬 클론 + `pnpm install`) | `ls ~/IdeaProjects/agent-terminal/scripts/at.mts` — 세션을 띄우는 `at` 명령이 저장소에만 있고 앱 번들에는 없습니다 |
| Claude Code 의 Slack 커넥터 | Claude 세션에서 `/mcp` 를 열어 «claude.ai Slack» 이 connected 인지 봅니다. 없으면 claude.ai 설정의 커넥터에서 Slack 을 연결합니다 |

agent-terminal 의 Slack 다리(봇, GUIDE 6장)와는 별개입니다. 이 스킬은 봇 토큰을 쓰지 않고, 내 계정 권한으로 Slack 을 검색합니다.

## 2. 설치

스킬 폴더를 전역 스킬 위치에 둡니다.

```bash
mkdir -p ~/.claude/skills/slack-mention-digest
cp <받은 폴더>/SKILL.md <받은 폴더>/README.md ~/.claude/skills/slack-mention-digest/
```

새로 연 Claude 세션부터 `/slack-mention-digest` 가 보입니다.

## 3. 처음 한 번 — 설정

agent-terminal 에서 Claude 세션을 열고 이렇게 실행합니다.

```
/slack-mention-digest --dry-run
```

설정 파일이 없으면 스킬이 먼저 묻습니다.

1. **나를 부르는 그룹 핸들** — 예: `my-team`, `on-call`. 직접 멘션은 묻지 않고 자동으로 잡습니다.
2. **순번제 그룹인지** — 당번일 때만 내 일인 그룹은 «목록으로만 보기» 로 둡니다.
3. **agent-terminal 저장소 경로** — 기본값 `~/IdeaProjects/agent-terminal` 과 다를 때만.

스킬이 그룹 ID 를 Slack 검색으로 찾아 `~/.agent-terminal/slack-mention-digest/config.json` 에 저장합니다. 직접 써도 됩니다.

```json
{
  "userId": "U0XXXXXXXXX",
  "groups": [
    {"handle": "my-team", "id": "S0XXXXXXXXX", "autoOpen": true},
    {"handle": "on-call", "id": "S0YYYYYYYYY", "autoOpen": false}
  ],
  "atRepo": "~/IdeaProjects/agent-terminal",
  "defaultCwd": "~/IdeaProjects",
  "maxOpen": 5
}
```

- 내 멤버 ID: Slack 프로필 → ⋯ → «멤버 ID 복사».
- 그룹 ID: 그 그룹이 멘션된 메시지를 Slack 검색 결과에서 보면 본문에 `<@S…>` 로 나옵니다. 스킬에게 «`@핸들` 의 그룹 ID 찾아줘» 라고 해도 됩니다.

`--dry-run` 은 세션을 열지 않고 «어떤 멘션을 요청으로 봤는지» 만 보여 줍니다. 분류가 마음에 들면 다음으로 넘어갑니다.

## 4. 쓰기

| 입력 | 동작 |
|---|---|
| `/slack-mention-digest` | 지난번 실행 이후(처음이면 최근 24시간)의 요청을 세션으로 엽니다 |
| `/slack-mention-digest 3d` | 최근 3일 |
| `/slack-mention-digest 2026-12-02` | 그 날짜부터 |
| `/slack-mention-digest --dry-run` | 세션을 열지 않고 분류 결과만 |
| `/slack-mention-digest --all-groups` | 순번제 그룹의 요청도 세션으로 엽니다(당번 주에) |
| `/loop 30m /slack-mention-digest` | 30분마다 반복(그 세션이 열려 있는 동안만) |

agent-terminal 의 **Skills → 단축키 편집…** 에 `CmdOrCtrl+Shift+M | 멘션 정리 | /slack-mention-digest` 처럼 한 줄 넣으면 단축키로 실행됩니다.

실행하면 사이드바에 요청 제목으로 된 워크스페이스가 생깁니다.

- 새 세션이 **빨간 뱃지(waiting)** 로 멈춰 있으면 클릭해서 Slack 도구 사용을 허용합니다. 그 세션에서 Slack 도구를 처음 쓸 때 한 번 묻습니다.
- 정리가 끝나면 그 세션에서 그대로 이어서 일합니다(코드 조사, 답변 초안 등).
- 일을 마치면 Cmd+W 로 닫습니다. 스킬은 세션을 자동으로 닫지 않습니다.
- 한 번 세션을 연 스레드는 다시 열지 않습니다(`~/.agent-terminal/slack-mention-digest/state.json` 의 `opened`). 같은 스레드를 다시 열고 싶으면 그 항목을 지웁니다.

## 5. 무엇을 요청으로 보나

| 분류 | 예 | 세션 |
|---|---|---|
| 요청·문의 (열림) | «~ 보정 요청드립니다», «~ 확인 부탁드립니다», 답이 안 달린 질문 | 엽니다 |
| 요청·문의 (끝남) | 내가 «작업 완료» 라고 답했거나 다른 사람이 처리한 건 | 목록에만 |
| 요청 아님 | 감사 인사, cc 공유, 부재 일정, 정기 보고 | 건수만 |
| 봇 멘션 | PR 리뷰 알림, 배포 공지 | 수집하지 않음 |

애매하면 «열림» 으로 봅니다. 분류가 자주 어긋나면 `SKILL.md` 3절의 기준을 자기 채널에 맞게 고칩니다.

## 6. 알아 둘 것

- **실시간이 아닙니다.** 스킬을 실행한 시점까지의 멘션을 검색합니다. Slack 커넥터는 요청할 때만 조회하므로 멘션이 오는 순간 세션이 뜨지는 않습니다.
- **비용.** 새 세션 하나가 시작할 때 10만 토큰 이상을 씁니다. 그래서 끝난 요청은 열지 않고, 한 번에 5개(`maxOpen`)를 넘으면 먼저 묻습니다.
- **Slack 에 쓰지 않습니다.** 수집하는 세션도, 새로 열린 세션도 메시지·리액션을 보내지 않습니다. 답글이 필요하면 열린 세션에서 직접 지시합니다.
- **`@channel`·`@here` 는 잡지 않습니다.**
- **검색 범위.** 내 계정이 볼 수 있는 공개·비공개 채널과 DM 입니다. 방금 올라온 글은 Slack 검색 색인이 늦어 다음 실행에서 잡힐 수 있습니다.
- **순번제 그룹.** 내가 이번 주 당번인지는 스킬이 알 수 없습니다. `autoOpen: false` 로 두고 당번 주에만 `--all-groups` 를 붙입니다.

## 7. 문제가 생기면

| 증상 | 확인 |
|---|---|
| 그룹 멘션이 하나도 안 잡힌다 | `config.json` 의 그룹 `id` 가 `S` 로 시작하는 ID 인지. 핸들이나 `<!subteam^…>` 형식은 검색에 안 잡힙니다 |
| 세션이 안 열린다 | `cd <atRepo> && ./node_modules/.bin/tsx scripts/at.mts list` 가 목록을 내는지(데몬·저장소·`pnpm install`) |
| 세션이 열렸는데 아무것도 안 한다 | 사이드바 뱃지가 waiting 인지. 클릭해서 권한을 허용합니다 |
| 같은 요청이 또 열린다 | `state.json` 이 지워졌거나 스레드가 아니라 새 최상위 글로 다시 올라온 경우입니다 |
| 요청인데 안 열렸다 | `--dry-run` 으로 분류를 보고, «끝남» 으로 잘못 본 것이면 그 스레드 링크를 주며 «이 스레드로 세션 열어줘» 라고 합니다 |
