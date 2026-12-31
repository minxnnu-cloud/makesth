# makesth 워크스페이스 토큰 절약 & 스키마 경로최적화 프로세스

긴 디스코드 채널·스레드(200~1,000+ 메시지)를 매번 통째로 AI 컨텍스트에 넣으면 토큰 소모가 크고 탐색 경로가 길어집니다. 워크스페이스 캐시와 **인지 스키마 인덱스**를 분리해두면 토큰을 70~90% 절약하면서도 필요한 원문은 정확히 핀포인트 조회할 수 있습니다.

## 1. 워크스페이스 폴더 구조 (권장)
```text
.makesth_cache/
├── state.json                             # 채널·스레드별 newest_message_id 기록 (증분 동기화용)
├── raw/
│   └── <채널>_<스레드>.compact.txt        # read_messages(compact=true, skip_noise=true) 누적 로그
└── schemas/
    └── <채널>_<스레드>.schema.md          # 1회 증류된 인지 스키마 + message_id 경로 인덱스
```

## 2. 3단계 실행 흐름

### Step 1. 초회 수집 & 증분 동기화 (Delta Sync)
- **처음 읽을 때**: `read_messages(channel=..., thread_name=..., limit=500, compact=true, skip_noise=true)` 호출 → `transcript`를 `.makesth_cache/raw/`에 저장하고 `newest_message_id`를 `state.json`에 기록.
- **다시 읽을 때**: `read_messages(..., after_message_id=<state.json의 newest_message_id>, compact=true, skip_noise=true)`로 **새 메시지만** 가져와 기존 로그 끝에 이어붙임.

### Step 2. 인지 스키마 증류 (`.schema.md` 템플릿)
원문을 매번 다시 읽지 않도록 아래 5개 블록으로 1회 정리해 저장합니다.

```markdown
# Schema: <카테고리 / #채널 > 스레드명>
- last_synced_message_id: <newest_message_id>
- total_messages_indexed: <숫자>
- related_mentions: <#스레드ID>

## 1. 배경 · 전제 (Context)
- 이 논의가 시작된 이유와 팀원이 알아야 할 핵심 전제 2~4줄

## 2. 핵심 논리 흐름 (Reasoning Path)
- [단계 1] 문제 제기 / 가설 (ref: msg <id>)
- [단계 2] 반론 · 데이터 근거 · 비교 (ref: msg <id>)
- [단계 3] 잠정 결론 / 방향성 (ref: msg <id>)

## 3. 합의된 결정 & 액션 아이템
- [x] 결정/완료 사항 (담당자, ref: msg <id>)
- [ ] 남은 할 일

## 4. 열린 논점 (Open Questions)
- 아직 결론이 나지 않았거나 추가 리서치가 필요한 질문

## 5. 근거 · 첨부파일 · 핀포인트 경로 인덱스
- `AI_.hwp` (#파일공유, msg <id>) — 핵심 내용 1줄 요약
- [참고 링크 제목](URL) — 어떤 주장의 근거인지 1줄
```

### Step 3. 경로 최적화 (Schema-First Lookup)
1. 후속 질문이나 문서 작성이 들어오면 **먼저 `.schema.md`만 읽어** 전체 배경·논리·결정 사항을 ~1,000토큰 안에 파악합니다.
2. 원문 인용이나 수치 검증이 필요한 특정 구간만 인덱스된 `msg <id>`를 기준으로 `read_messages(before_message_id=..., limit=20)` 또는 `read_attachment(channel=..., filename=...)`로 **필요한 조각만 핀포인트 조회**합니다.
