---
name: makesth
description: >-
  Bidirectional Discord MCP skill for Gemini, ChatGPT, and Claude. Use whenever the user
  asks to summarize a chat to a Discord category/channel, read a Discord channel or thread
  (e.g. '2026 12 27 <주제 정하기>'), collect/research data based on Discord discussions,
  or upload structured Markdown summaries, files, and verified original source URLs into
  organized Discord threads.
---

# makesth — Discord 양방향 요약 · 리서치 · 스레드 정리 스킬

## 핵심 원칙 (UX/UI & 데이터 무결성)
1. **Thread-First + Native Markdown 기본 적용 (`post_mode="thread_markdown"`)**
   - 메인 채널(`# 봇🤖`, `# 토론💡`, `# 정보` 등)에는 **짧은 인덱스 카드(Anchor Embed)**만 남기고, 상세 내용은 `YYYY MM DD <주제>` 형식의 스레드 안에서 **네이티브 Markdown**으로 작성한다.
   - 기존 스레드에 이어서 정리할 때는 `thread_name`을 지정해 해당 스레드 안에 바로 답글을 단다.
2. **내용 성격에 따른 2-트랙 포맷 선택 (획일화 방지) + `<prompt>` 상단 기록**
   - **구조화 양식 (`tldr` + `key_points` / `decisions` / `action_items`)**: 회의록, 채팅 요약, 리서치+할 일 정리처럼 빠른 스캔이 중요할 때 사용한다.
   - **자유 마크다운 (`body_markdown`)**: 가이드/튜토리얼, 논문 첨언·논리 전개, 코드블록 예시, 짧은 스레드 답글처럼 자연스러운 문맥과 서사가 전달력을 결정할 때 사용한다.
   - 어떤 양식을 쓰든 **`user_prompt`에 사용자가 입력한 원본 채팅 요청을 반드시 담아** 글 맨 위에 `` `<prompt>` `` 인용구로 기록한다.
3. **원본 출처 필수 기록 (`sources`)**
   - 웹 검색이나 공공데이터/논문 조사를 수행한 경우, 사용한 모든 원본 자료의 `{"title": "기관/문서명", "url": "https://...", "note": "핵심 내용"}`을 `sources`에 반드시 포함한다.
   - 확인되지 않은 URL을 추측하거나 꾸며내지 않는다.
4. **긴 표·리포트는 `.md` 첨부 병행 (`full_markdown_report`)**
   - 비교표(Markdown Table)나 3,500자 이상의 심층 리서치 결과는 요약 본문을 스레드 Markdown으로 깔끔히 올리고, 전체 표·원문은 `full_markdown_report`로 `.md` 파일을 함께 첨부한다. (Discord 네이티브 `.md` 미리보기에서 표가 깔끔하게 렌더링됨)

## 표준 실행 파이프라인

### 워크플로 A: 현재 채팅 내용 → 디스코드 요약 업로드
사용 예: `@makesth 디스코드 <2027 고용패널조사 학술대회> <봇> 폴더에 해당 채팅 내용 요약해줘`
1. 필요 시 `list_channels`로 카테고리·채널 구조를 확인한다. (이모지·공백은 자동 매칭됨)
2. 현재 채팅 내용을 아래 구조로 압축한다:
   - `title`: 핵심 주제명 (날짜 접두사는 자동 부착)
   - `tldr`: 1~2문장 핵심 요약
   - `key_points`: 핵심 논점 3~7개
   - `decisions` / `action_items`: 합의 사항 및 체크리스트
   - `sources`: 대화 중 인용된 URL이 있으면 포함
3. `post_summary(..., post_mode="thread_markdown")`를 호출해 업로드하고, 완료된 카테고리·채널·스레드명을 사용자에게 짧게 보고한다.

### 워크플로 B: 디스코드 스레드 읽기 → 리서치/데이터 수집 → 출처 포함 업로드
사용 예: `@makesth <고용패널조사 학술대회> <토론>의 2026 12 27 주제 정하기 스레드 읽고 관련 데이터 수집해서 출처랑 같이 올려줘`
1. `read_messages(category="고용패널조사 학술대회", channel="토론", thread_name="2026 12 27 주제 정하기")`로 스레드 원문과 기존 링크/첨부파일을 읽는다.
   - 스레드 이름이 불확실하면 먼저 `list_threads`로 목록을 조회한다.
2. AI의 웹 검색·분석 도구로 스레드에서 요구한 데이터·공공통계·논문·기관 자료를 조사한다.
3. 조사 결과를 `theme="research"`로 구조화해 `post_summary`로 업로드한다.
   - 원본 출처(`sources`)를 빠짐없이 기입한다.
   - 표가 포함된 상세 데이터 정리본은 `full_markdown_report`에 넣어 `.md` 파일로 함께 첨부한다.
   - CSV/XLSX/PDF 같은 로컬 산출물을 생성했다면 `upload_file`로 `# 파일공유📂` 채널 또는 해당 스레드에 업로드한다.

## 오류 및 모호성 처리
- `status == "ambiguous"`가 반환되면 임의로 전송하지 말고 후보 목록(`available_categories` / `available_channels` / `available_threads`)을 사용자에게 보여주고 선택받는다.
- 중요한 리포트 업로드 전 확인이 필요하면 `dry_run=True`로 먼저 대상 경로와 청크 수를 검증한다.

## 상세 템플릿 참고
카드 테마별 작성 규칙과 예시는 `references/discord_ux_templates.md`를 참고한다.
