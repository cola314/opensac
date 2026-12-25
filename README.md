# opensac

예술의전당 음악당 공연 정보를 작곡가/곡 단위로 검색·필터링하는 웹 앱.

## 구성

- `web/` — Express + React (CDN, no build) 단일 페이지
- `ml/` — Python 파이프라인 (LLM 추출 + 정규화 + SQLite)
- `Dockerfile` — node:22-slim + python3 단일 컨테이너
- `.github/workflows/docker-publish.yml` — main push 시 Docker Hub로 push

## 로컬 실행

```bash
cd web
npm install
ADMIN_USER=admin ADMIN_PASS=test123 \
  OPENROUTER_API_KEY=sk-or-... \
  node server.js
# http://localhost:3000          (사용자 화면)
# http://localhost:3000/admin    (관리자, basic auth)
```

데이터 추가:
```bash
cd ml
pip install -r requirements.txt
# CSV 준비 후
OPENROUTER_API_KEY=sk-or-... python run_pipeline.py --month 2026-05 --csv data/sac_2026_05.csv
```

## Docker

```bash
docker build -t opensac .
docker run --rm -p 3000:3000 \
  -e ADMIN_USER=admin -e ADMIN_PASS=secret \
  -e OPENROUTER_API_KEY=sk-or-... \
  -v $(pwd)/data:/data \
  opensac
```

## 환경변수

| 이름 | 필수 | 기본 | 설명 |
|---|---|---|---|
| `PORT` | | 3000 | HTTP 포트 |
| `DATA_DIR` | | `/data` | SQLite + JSON 위치 |
| `OPENROUTER_API_KEY` | ✓ | | LLM 추출/정규화용 |
| `OPENROUTER_MODEL` | | `google/gemini-3.5-flash` | 추출·정규화 모델. 모델이 내려가 404 나면 이것만 바꾼다 |
| `ADMIN_USER` | (admin 활성 시) | | 관리자 ID |
| `ADMIN_PASS` | (admin 활성 시) | | 관리자 비번 |

| `METRICS_PORT` | | 9100 | Prometheus `/metrics` 전용 포트(공개 포트엔 없음). 0 이면 끔 |
| `JOB_TIMEOUT_MS` | | 5400000 | 월 업데이트 작업 제한 시간 |

`ADMIN_USER`/`ADMIN_PASS` 미설정 시 `/admin`은 503 반환.

## 관리자 (/admin)

- **월 업데이트**: 월 선택 → 실행. 크롤·LLM 은 `DATA_DIR/admin/staging` 에서 돌고 서비스 데이터는 그대로. 끝나면 미리보기(공연·곡·작곡가 수 변화, 추가/사라진 공연, 새 작곡가, 샘플, 경고). `반영`을 눌러야 교체된다. 한 번에 하나, 취소·시간 제한 있음, 상태는 `admin/job.json` 에 남아 새로고침·재시작에도 보인다(재시작 시 실행 중이던 작업은 실패 처리).
- **검증**: 0건·스키마 오류면 반영 불가. 해당 월 공연이 기대치(같은 달 기존 건수, 없으면 다른 달 중앙값)의 50% 미만, 전체가 절반 미만, 곡목 없는 공연이 과반이면 경고 → 체크해야 반영.
- **버전**: 반영·롤백 직전 상태를 `admin/versions/` 에 최근 3개 보관. `버전·기록` 탭에서 롤백.
- **공연 수정**: 목록(월·검색·작곡가 필터) → 상세에서 필드·곡목(추가/삭제/순서) 수정, 숨기기. 수정은 `admin/overrides.json`(SN 기준 키)에 따로 저장되어 다음 월 업데이트 후에도 적용된다. 미리보기에 적용 수·충돌(공연이 사라짐, 파이프라인 곡목이 바뀜)이 표시된다.
- **작곡가**: 이름 수정·병합(A → B). 역시 override 로 유지.
- **기록**: 모든 수정·롤백은 `admin/audit.jsonl` 에 누가/언제/전후값. 수정마다 되돌리기 가능.
- 보안: basic auth + (배포) oauth2-proxy 관문, POST 는 CSRF 토큰(`X-CSRF-Token`)+Origin 검사, IP 당 rate limit, 로그의 API 키 마스킹, `spawn` 인자 배열.

## 테스트

```bash
cd web && npm test        # 오케스트레이션·반영·롤백·수정 (크롤/LLM 은 test/fake-ml 로 mock)
npm run lint
npm run e2e               # Playwright: desktop · iPhone 13 · Pixel 7
cd ../ml && python3 -m unittest test_run_pipeline   # run_pipeline (LLM mock)
```

## 배포

ColaServerInfra의 `oci/argocd/opensac/` manifest로 ArgoCD가 자동 sync. GitHub Actions가 main push마다 `cola314/opensac:latest` 빌드/푸시.

### 검수한 새 공연 등록 (관리자)

관리자 화면의 **공연 일괄 등록**에서 예술의전당 공식 일정과 공개된 곡목을
확인해 작성한 JSON 파일을 선택하거나 붙여넣습니다. 한 파일에는 한 달(최대
150건)만 넣습니다. 공연별로 공식 페이지의 SN, 공연명, 날짜(YYYY-MM-DD),
장소와 곡목 배열을 입력합니다. 시간(HH:MM)과 가격은 선택입니다. 곡목이
미공개면 빈 배열로 남깁니다. 작곡가 기존 표기를 우선 사용하고, 확인된 새
작곡가만 최상위 newComposers에 이름을 명시합니다.

미리보기에서 새 공연, 등록 제외된 공연, 신규 작곡가의 표기를 확인한 후
등록합니다. 재등록 시 기존 공연은 덮어쓰지 않습니다. 이 기능은 크롤러나
LLM을 실행하지 않고, 수동 등록 데이터는 DATA_DIR/admin/manual-concerts.json에
독립 보관되어 기존 월 업데이트와 데이터 버전 롤백으로 사라지지 않습니다.
이 파일과 같은 디렉터리의 overrides.json을 운영 백업에 포함하세요. 등록된
공연의 수정 및 숨기기는 **공연 수정**에서 할 수 있습니다.
