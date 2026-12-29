# makesth

**Discord 프로젝트 공간 생성, 스레드 조회와 출처가 있는 자료 정리를 지원하는 로컬 Python MCP · Cloudflare Worker · Agent Skill**

---

## 전체 파이프라인 아키텍처

```text
[AI 채팅 (Gemini / ChatGPT / Claude)]
    │  1. "@makesth <고용패널조사> <토론> 2026 12 27 주제 정하기 읽고 데이터 수집해줘"
    ▼
[makesth Python MCP Server (stdio, 로컬 실행)]
    ├─ list_channels / list_threads  ──▶ 이모지·공백 무시 퍼지 매칭 ("봇" → "# 봇🤖")
    ├─ check_permissions             ──▶ 봇의 서버·카테고리 권한 확인
    ├─ create_workspace              ──▶ 카테고리와 하위 텍스트 채널 미리보기 및 생성
    ├─ read_messages                 ──▶ 스레드 원문 + 기존 URL/첨부파일 추출
    │
    │  2. AI가 웹 검색·데이터 수집·출처 검증 수행
    │
    ├─ post_summary (기본: thread_markdown)
    │    ├─ 부모 채널: 짧은 인덱스 카드(Anchor Embed) 1개 게시
    │    ├─ 자동 스레드 생성: `YYYY MM DD <주제>` (기존 스레드 지정 시 바로 답글)
    │    ├─ 스레드 내부: 네이티브 Markdown 본문 (2,000자 안전 자동 분할 + 링크 미리보기 도배 차단)
    │    └─ 선택 첨부: 긴 비교표/원문은 `.md` 파일로 함께 첨부 (Discord 표 네이티브 미리보기)
    └─ upload_file                   ──▶ 로컬 CSV/XLSX/PDF/MD 파일을 출처와 함께 업로드
```

---

## 1. Discord 봇 3분 설정 (필수)

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → 이름: `makesth`
2. 좌측 **Bot** 메뉴:
   - **Reset Token** 클릭 후 봇 토큰 복사 (`DISCORD_BOT_TOKEN`)
   - **Privileged Gateway Intents**에서 **`MESSAGE CONTENT INTENT`** 를 **반드시 ON** (스레드 메시지 본문 읽기에 필수)
3. 좌측 **OAuth2 → URL Generator**:
   - **Scopes**: `bot` 체크
   - **Bot Permissions**:
     - `View Channels`
     - `Read Message History`
     - `Send Messages`
     - `Send Messages in Threads`
     - `Create Public Threads`
     - `Embed Links`
     - `Attach Files`
     - 카테고리·채널 생성 시 `Manage Channels` 추가. 관리자 역할 전체는 필요하지 않습니다.
   - 생성된 URL로 접속해 내 Discord 서버(예: `공모전`)에 봇 초대
4. Discord 앱 설정 → 고급 → **개발자 모드 ON** → 서버 아이콘 우클릭 → **서버 ID 복사** (`DISCORD_GUILD_ID`)

---

## 2. 로컬 설치 및 환경변수 설정

Python 3.10 이상이 필요합니다.

```bash
git clone <your-github-repo-url> makesth
cd makesth

# 가상환경 생성 및 설치 (uv 또는 pip)
python -m venv .venv
.venv\Scripts\activate
pip install -e ".[dev]"
```

프로젝트 루트의 `env.local` 파일을 열어 아래 항목에 값을 입력합니다 (`env.local`은 `.gitignore`에 등록되어 있어 GitHub에 올라가지 않습니다):

```env
DISCORD_BOT_TOKEN=여기에_봇_토큰_입력
DISCORD_GUILD_ID=여기에_서버_ID_입력
MAKESTH_BOT_LABEL=makesth · AI Research & Summary
MAKESTH_DEFAULT_THEME=summary
```

단위 테스트 실행:

```bash
pytest
```

---

## 3. AI 클라이언트 연동 (MCP + Skill)

### A. MCP 서버 등록 (Gemini CLI / Claude Desktop / MCP 지원 클라이언트)

클라이언트의 MCP 설정 JSON(`settings.json` 또는 `claude_desktop_config.json`)에 아래 항목을 추가합니다:

```json
{
  "mcpServers": {
    "makesth": {
      "command": "C:\\Users\\<사용자명>\\...\\makesth\\.venv\\Scripts\\python.exe",
      "args": ["-m", "makesth.server"],
      "env": {
        "DISCORD_BOT_TOKEN": "여기에_봇_토큰_입력",
        "DISCORD_GUILD_ID": "여기에_서버_ID_입력"
      }
    }
  }
}
```

### B. Agent Skill (`SKILL.md`) 등록

이 레포지토리 루트의 `SKILL.md`는 **Open Agent Skills** 표준 형식을 따릅니다.
- **Gemini CLI**: `gemini skills link <makesth 폴더 경로> --scope user`
- **Codex / Claude Code**: `~/.agents/skills/makesth/` 폴더에 `SKILL.md`와 `references/` 복사

---

## 4. 사용 예시

1. **채팅 내용 → 스레드 정리 업로드**
   > `@makesth 디스코드 <2027 고용패널조사 학술대회> <봇> 채널에 방금 대화 내용 요약해줘`
2. **스레드 읽기 → 데이터 리서치 → 출처 포함 답글 + `.md` 표 첨부**
   > `@makesth 디스코드 <고용패널조사 학술대회> <토론>의 2026 12 27 주제 정하기 스레드 읽고, 필요한 공공데이터 출처랑 수집 방법 조사해서 해당 스레드에 올려줘`
3. **데이터 파일 업로드**
   > `@makesth 방금 만든 dataset_summary.csv를 <2027 고용패널조사 학술대회> <파일공유>에 원본 출처랑 같이 올려줘`

## 5. 카테고리와 텍스트 채널 만들기

| 도구 | 입력 | 동작 |
|---|---|---|
| `check_permissions` | `category` 생략 가능 | 서버 권한과 지정한 카테고리의 실제 권한을 읽습니다. |
| `create_category` | `category` | 카테고리 한 개를 만들거나 같은 이름의 카테고리를 재사용합니다. |
| `create_channel` | `category`, `channel` | 일치하는 기존 카테고리에 텍스트 채널을 한 개 만듭니다. |
| `create_workspace` | `category`, `channels` | 카테고리와 하위 텍스트 채널 1~50개를 한 번에 요청합니다. |

세 생성 도구는 `dry_run`을 생략하거나 `true`로 두면 미리보기만 반환합니다. 아래는 `create_workspace`의 미리보기 인수입니다.

```json
{
  "category": "2027 AI 신약 설계 공모전",
  "channels": ["정보📚", "선행연구🔬", "연구설계🧬", "실험결과📊", "파일공유📁", "토론👂", "작업물📝", "결론🔚"],
  "dry_run": true
}
```

1. `check_permissions`로 서버의 채널 보기 및 관리 권한을 확인합니다. 기존 카테고리라면 역할·멤버별 권한도 반영합니다.
2. 미리보기에서 `create`와 `reuse`를 확인합니다. 요청 범위에 대한 생성 승인이 있으면 불리언 `dry_run=false`로 실행합니다. 텍스트 채널 이름은 소문자로 바뀌고 공백은 하이픈으로 바뀝니다. 이모지는 유지합니다. 이름은 NFC 정규화 후 UTF-16 기준 1~100자여야 합니다.
3. 중복 확인은 봇이 볼 수 있는 목록에서 같은 부모 아래의 정확한 이름을 기준으로 합니다. 여러 개가 일치하거나 유형이 다르면 중단합니다. 생성 시 역할이나 접근 권한을 변경하지 않으므로 기존 서버·카테고리 권한을 먼저 확인합니다.
4. 생성 직후마다 목록을 다시 읽고 ID와 소속을 대조합니다. `completed`에는 `created` 또는 `reuse`, 하위 채널 링크와 멘션이 담깁니다. `partial` 또는 응답 유실 시에는 같은 요청을 미리보기로 다시 확인한 뒤 남은 항목만 생성합니다. 기존 항목은 삭제하지 않습니다.

서로 다른 Worker 인스턴스에서 동시에 쓴 경우와 봇이 볼 수 없는 항목까지 중복 방지를 보장하지는 않습니다. 대규모 요청은 Discord 속도 제한 또는 Worker 요청 한도에 따라 나누어 실행할 수 있습니다.

## 6. 원격 관리자 인증

로컬 Python은 설정된 봇을 쓰는 신뢰된 stdio 클라이언트에서 10개 도구를 제공합니다. Cloudflare Worker는 일반 연결에 9개, 관리자로 인증한 연결에 총 13개 도구를 제공합니다. 서버는 도구 목록 조회와 직접 호출 모두에서 관리자 인증을 검사합니다.

- Worker Secret `MAKESTH_ADMIN_KEY`에 별도 난수를 설정하고 관리자 클라이언트에서는 동일한 값을 HTTP Authorization Bearer로 전송합니다. 비어 있거나 일반 키와 같으면 관리 기능을 사용할 수 없습니다. 표시 이름, URL 파라미터, 일반 키에는 관리 권한이 없습니다.
- Codex에서는 사용자 환경 변수에 관리자 키를 등록하고 기존 `[mcp_servers.makesth]` 항목에 `bearer_token_env_var = "MAKESTH_ADMIN_KEY"`를 넣습니다. 설정 파일, URL, 대화, 저장소에 키 값을 기록하지 않습니다. 새 환경 변수를 읽도록 앱을 완전히 종료한 후 다시 엽니다.
- 기존 일반 도구의 접근 정책은 유지됩니다. `MAKESTH_API_KEY`가 비어 있으면 기존 일반 도구에는 별도 인증이 적용되지 않습니다. 일반 도구를 제한할 경우 사용 중인 클라이언트도 함께 설정해야 합니다.
- 원격 배포 시 `worker/index.js`와 `worker/workspace.mjs`가 함께 필요합니다. 저장소 루트에서 Wrangler로 빌드합니다. `wrangler deploy --dry-run --keep-vars`는 빌드 검사만 수행합니다.

### 회귀 테스트

```bash
python -m pytest -q
node --test tests/worker_workspace.test.mjs
```

테스트는 Discord 응답을 모의 처리합니다. 운영 확인에는 `tools/list`, `check_permissions`, 생성 도구의 미리보기와 전후 채널 목록 대조를 사용합니다.
