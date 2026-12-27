# makesth

**Gemini · ChatGPT · Claude에서 Discord 서버의 스레드를 읽고, 리서치·요약 후 출처와 함께 스레드 기반 Markdown으로 정리해 주는 로컬 Python MCP 플러그인 + Agent Skill**

---

## 전체 파이프라인 아키텍처

```text
[AI 채팅 (Gemini / ChatGPT / Claude)]
    │  1. "@makesth <고용패널조사> <토론> 2026 12 27 주제 정하기 읽고 데이터 수집해줘"
    ▼
[makesth Python MCP Server (stdio, 로컬 실행)]
    ├─ list_channels / list_threads  ──▶ 이모지·공백 무시 퍼지 매칭 ("봇" → "# 봇🤖")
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
