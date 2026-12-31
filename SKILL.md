---
name: makesth
description: >-
  Bidirectional Discord MCP skill for Gemini, ChatGPT, and Claude. Use whenever the user
  asks to summarize a chat to a Discord category/channel, read a Discord channel or thread
  (e.g. '2026 12 27 <주제 정하기>'), collect/research data based on Discord discussions,
  or upload structured Markdown summaries, files, and verified original source URLs into
  organized Discord threads. Also supports permission checks and previewing or creating
  Discord categories and grouped text channels for a project.
---

# makesth — Discord 양방향 요약 · 리서치 · 스레드 정리 스킬

## 핵심 원칙 (UX/UI & 데이터 무결성)
1. **Thread-First + Native Markdown 기본 적용 (`post_mode="thread_markdown"`)**
   - 메인 채널(`# 봇🤖`, `# 토론💡`, `# 정보` 등)에는 **짧은 인덱스 카드(Anchor Embed)**만 남기고, 상세 내용은 `YYYY MM DD <주제>` 형식의 스레드 안에서 **네이티브 Markdown**으로 작성한다.
   - 기존 스레드에 이어서 정리할 때는 `thread_name`을 지정해 해당 스레드 안에 바로 답글을 단다.
2. **인지 스키마(배경지식 · 논리구조) 공유 + 2-트랙 포맷 선택 + `<prompt>` 상단 기록**
   - **스키마 공유 원칙**: 채팅을 안 본 팀원도 산출물을 바로 이해할 수 있도록, 단순 결론만 던지지 말고 **① 배경지식·맥락(왜 이 작업이 나왔는지, 필요한 전제)** → **② 논리 구조(어떤 근거와 단계로 결론에 도달했는지)** → **③ 핵심 산출물/결론** 흐름이 자연스럽게 드러나게 작성한다.
   - **구조화 양식 (`tldr` + `key_points` / `decisions` / `action_items`)**: 회의록, 채팅 요약, 리서치+할 일 정리처럼 빠른 스캔이 중요할 때 사용한다.
   - **자유 마크다운 (`body_markdown`)**: 가이드/튜토리얼, 논문 첨언·논리 전개, 코드블록 예시, 짧은 스레드 답글처럼 자연스러운 문맥과 서사가 전달력을 결정할 때 사용한다.
   - 어떤 양식을 쓰든 **`user_prompt`에 사용자가 입력한 원본 채팅 요청을 반드시 담아** 글 맨 위에 `` `<prompt>` `` 인용구로 기록한다.
   - **디스코드 수식 깨짐 방지**: 디스코드는 LaTeX(`$...$`, `$$...$$`)를 렌더링하지 못하므로, `makesth` 서버가 본문의 LaTeX 수식을 자동으로 유니코드 수식(`α`, `πᵢ`, `gᵢ²`, `≤` 등)과 코드블록으로 변환해 이탤릭 깨짐을 막는다. 원문 LaTeX가 꼭 필요한 논문 수식은 `full_markdown_report` `.md` 파일에 함께 첨부한다.
3. **AI 에이전트 자율성 (사진 · 차트 · 파일 첨부 + 바로가기 링크 연결 + 용량 초과 폴백)**
   - 내용 이해를 돕는 이미지·차트·데이터(`.csv`, `.json`, `.md`, `.py`, `.png` 등)가 있다면 에이전트가 자율적으로 ① 본문 스레드에 직접 첨부(`post_summary`의 `attachments`)하거나, ② `#파일공유📁`에 먼저 분리 업로드(`upload_file`)한다.
   - **바로가기 하이퍼링크 필수 연결**: `#파일공유📁`에 파일을 먼저 올린 경우, `upload_file`이 반환한 `message_url` 또는 `attached_files[].url`을 본문 스레드 글 안에 클릭 가능한 링크(예: `[📎 파일명 (#파일공유 바로가기)](<message_url>)`)로 반드시 달아 팀원이 원클릭으로 바로 열어볼 수 있게 한다.
   - **10 MB 초과 시 자율 폴백 (`file_too_large`)**: 디스코드 무료 서버 첨부 한도(10 MB, 안전선 9.5 MB)를 넘는 파일은 Workers에서 자동 차단된다. 이때 같은 파일을 재시도하지 말고, 에이전트가 상황에 맞게 아래 대안을 자율 실행한다:
     1. **외부 저장소 공유 (권장)**: Google Drive · OneDrive · Notion · GitHub 등 연결된 서드파티에 전체 파일을 올리고 공유 링크를 받아, 디스코드에는 **배경·논리 요약 + 클릭 가능한 링크**를 올린다.
     2. **압축·발췌 또는 분할**: 이미지/PDF는 핵심 차트·페이지만 9.5 MB 이하로 경량화하고, 대용량 CSV/MD는 샘플(상위 행 + 요약 통계)만 첨부한다.
     3. **원본 URL 직접 링크**: 이미 공개 URL이 있는 파일은 재업로드하지 않고 `sources`에 클릭 링크로 남긴다.
4. **업로드 전 형식 제안 UX (어시스턴트 제안 체크)**
   - 사용자가 형식을 따로 지정하지 않았고 `"바로 올려줘"` / `"그냥 올려줘"` 같은 즉시 전송 지시도 없다면, `post_summary`를 호출하기 전에 **가장 잘 어울리는 형식을 추천하며 2~3개 선택지**를 짧게 제안하고 확인받는다.
     - 예: ① 구조화 요약 (TL;DR · 핵심 정리 · 할 일) / ② 자유 마크다운 (배경지식·논리구조 중심 서술) / ③ 짧은 스레드 답글 (+ 사진/파일 첨부 여부)
   - 사용자가 형식을 이미 말했거나 즉시 업로드를 원하면 묻지 않고 바로 올린다. 미리보기를 원하면 `dry_run=true`로 렌더링 결과를 먼저 보여준다.
5. **원본 출처 필수 기록 (`sources`)**
   - 웹 검색이나 공공데이터/논문 조사를 수행한 경우, 사용한 모든 원본 자료의 `{"title": "기관/문서명", "url": "https://...", "note": "핵심 내용"}`을 `sources`에 반드시 포함한다.
   - 확인되지 않은 URL을 추측하거나 꾸며내지 않는다.
6. **긴 표·리포트는 `.md` 첨부 병행 (`full_markdown_report`)**
   - 비교표(Markdown Table)나 3,500자 이상의 심층 리서치 결과는 요약 본문을 스레드 Markdown으로 깔끔히 올리고, 전체 표·원문은 `full_markdown_report`로 `.md` 파일을 함께 첨부한다. (Discord 네이티브 `.md` 미리보기에서 표가 깔끔하게 렌더링됨)
7. **스레드/채널 상호 매핑 링크 (`<#ID>`) · 수정(`edit_message`) · 2단계 안전 삭제 (`delete_target`)**
   - 다른 채널이나 스레드를 글 안에서 참조·매핑할 때는 일반 URL 대신 `list_channels`/`list_threads`가 반환한 **디스코드 네이티브 멘션(`<\#ID>`)**을 우선 사용해 클릭 가능한 링크로 연결한다.
   - 기존 봇 메시지를 고치거나 스레드 제목을 바꿀 때는 삭제 후 재업로드 대신 `edit_message`를 사용한다 (`dry_run=true`로 미리보기 가능).
   - **삭제 2단계 승인 강제 (항상 허용 상태여도 필수)**: `delete_target`은 파괴적 작업(`destructiveHint: true`)이다. 절대 한 턴에 미리보기와 삭제를 연달아 실행하지 않는다. ① 먼저 `confirm=false`로 대상과 1회용 `confirmation_token`을 받아온 뒤, ② **채팅에서 사용자에게 정확한 삭제 대상을 보여주고 승인 답장(`응`/`삭제해줘`)을 받은 다음 턴에만** `confirm=true` + `confirmation_token`으로 삭제를 실행한다.
8. **디스코드 첨부 문서·이미지 직접 읽기 (`read_attachment`)**
   - `#파일공유📁`나 스레드에 `.hwp`, `.hwpx`, `.docx`, `.pdf`, `.csv`, `.md`, `.txt`, `.json` 문서나 `.png`/`.jpg`/`.webp`/`.gif` 이미지가 올라와 있으면 "열 수 없다"고 하지 말고 **`read_attachment`**로 본문 텍스트나 이미지를 직접 읽어 분석한다. (URL 정책 차단을 피하기 위해 `attachment_url` 대신 `channel` + `filename`(또는 `message_id`)로 호출하는 방식을 우선 사용한다.)
9. **대량 채팅 읽기 · 워크스페이스 증분 캐시 & 인지 스키마 경로최적화 (`read_messages` v2)**
   - 100개 이상의 긴 채널·스레드를 읽을 때는 `read_messages(..., limit=500~1000, compact=true, skip_noise=true)`로 토큰을 60~70% 절약해 가져온다. (더 과거 대화가 필요하면 `before_message_id=oldest_message_id`로 이어 읽는다.)
   - 로컬/워크스페이스 파일 접근이 가능한 환경에서는 읽은 대화를 매번 다시 통째로 불러오지 말고 아래 3단계 **토큰 절약 + 경로최적화 프로세스**를 적용한다 (상세 템플릿: `references/workspace_token_schema_process.md`):
     1. **증분 캐시 (Delta Sync)**: `.makesth_cache/raw/<채널>_<스레드>.txt`에 압축 로그와 `newest_message_id`를 저장해 두고, 다음번에는 **`after_message_id=<저장된 ID>`**로 새 메시지만 추가 동기화한다.
     2. **인지 스키마 증류**: 원문 로그를 `.makesth_cache/schemas/<채널>_<스레드>.schema.md`로 1회 압축한다 (`배경·전제 → 핵심 논리 흐름 → 합의된 결정 → 열린 논점 → 근거·첨부·message_id 인덱스`).
     3. **경로 최적화 (Schema-First Lookup)**: 후속 질문·분석·작성 시에는 원문 대신 **`.schema.md`(~1,000토큰)를 먼저 읽어 전체 맥락과 탐색 경로를 잡은 뒤**, 세부 확인이 꼭 필요한 구간만 해당 `message_id` 범위나 `read_attachment`로 핀포인트 조회한다.

## 표준 실행 파이프라인

### 프로젝트 카테고리 및 채널 구성

1. 공간 구성을 요청받으면 `list_channels`로 서버 관례와 기존 구조를 확인한다. `check_permissions`로 봇의 권한을 확인한다. 관리 도구가 안 보이면 원격 관리자 인증과 도구 목록 갱신 여부를 안내한다. 키를 채팅에 요청하지 않는다.
2. 카테고리는 `create_category`, 기존 카테고리의 텍스트 채널은 `create_channel`, 여러 채널과 카테고리는 `create_workspace(category, channels, dry_run=true)`로 미리 본다. 카테고리와 각 채널은 이모지를 포함한 정확한 이름을 쓴다. 하위 채널의 공백은 하이픈으로 정규화된다.
3. 사용자가 생성을 요청한 범위에서만 `dry_run=false`로 실행한다. 미리보기·업데이트·검토 요청만으로는 생성하지 않는다. 역할, 권한, 이름 변경 또는 삭제는 이 절차에서 수행하지 않는다.
4. `completed`에서 생성·재사용 항목과 소속, 링크를 확인한다. `partial`이나 응답 유실 시 목록을 다시 읽고 같은 요청을 미리 본다. 이미 존재하는 항목은 유지하고 남은 항목만 진행한다. 이름이 모호하면 임의로 대상을 정하지 않는다.
5. 자료 정리와 게시까지 요청받았을 때 아래 업로드 절차를 적용한다. 생성된 채널 간 안내에는 반환된 `mention`을 사용한다. 사용자 계정 정보, 토큰, 개인 연락처를 게시하지 않는다.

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
