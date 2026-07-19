# 내부 개발·수집기 참고 문서(공개 제품 문서 아님)

> 이 문서는 과거 수집기·레거시 source MCP의 개발 기록입니다. 공개 제품의 기능,
> 이용허락 또는 배포 범위를 설명하지 않습니다. 공개 제품 문서는 저장소 루트의
> `README.md`를 기준으로 합니다.

사용자가 만들려는 서비스·분석·제품을 설명하면, 버전된 대한민국 공공데이터
메타데이터에서 적합한 데이터를 찾아 조합 순서·결합 키·예상 결과·제약을
설계하는 **정적 공공데이터 추천 MCP**입니다.

> 법적 출시 상태: 현재 v1 snapshot은 개발·권리 마이그레이션 자료입니다. 권리·개인정보
> 근거가 해시 결합된 legal gate를 통과하기 전에는 공개·상업 배포 승인본이 아니며,
> 라이선스 불명 자료는 자동 추천하지 않습니다. 상세 정책은
> [LEGAL-SAFETY.md](LEGAL-SAFETY.md)와 [PRIVACY.md](PRIVACY.md)를 확인하세요.

권리·개인정보 이의제기와 긴급 차단 절차는 [TAKEDOWN.md](TAKEDOWN.md), 배포 전
권리 고지는 [NOTICE.md](NOTICE.md)에 정리되어 있습니다.

이 서버는 공공 API를 대신 호출하는 통합 프록시가 아닙니다. 사용자 요청 시
외부 포털에 접속하지 않고 마지막 정상 메타데이터 스냅샷만 읽습니다. 실제
데이터 값이나 파일을 복제하지 않으며 사용자 API 키를 입력받거나 저장하지
않습니다. 과거 소스별 MCP 런타임과 실제 API 호출 코드는 내부 조사 자료로만
보존하며 메인 서버의 도구 또는 공개 패키지 실행 파일로 제공하지 않습니다.

## 현재 상태

- 정적 메타데이터 MCP: 필수 7개 도구 구현 및 stdio 통합 테스트 완료
- 현재 v1 런타임: 커버리지·소스 현황만 조회 가능. 검색·상세·추천·설계·결합 판정은
  hash-bound 레코드별 법적 게이트 전까지 `LEGAL_COMPLIANCE_GATE_NOT_PASSED`로 차단
- 최초 기술 검증 LKG: `kr-public-data-2026-07-18-c42a5d797ee01c99-7f87524aa32f` (법적 승인본 아님)
- 게시 검색 인덱스: 1,287,833 typed projection, SQLite 7.58 GiB, 요청 시 네트워크 0
- 법적 마이그레이션 기준선: license 미기록 1,096,321건(85.13%); legal gate `NOT_PASSED`
- 현재 정확-ID 기준 접근 단위: 746,343 → exact 중복 제거 후 551,867
- 현재 정확-ID 기준 논리 dataset: 450,346 → exact 중복 제거 후 259,117
- 현재 게시 snapshot registry: 94개 소스 중 17개가 수집 레코드를 보유
- 현재 운영 registry: 공식 소스 심층감사 25개를 추가한 119개. 새 25개는 전수 열거·검증 뒤 다음 snapshot에 반영되며, 그전까지 MCP는 검증된 94개 LKG만 사용
- 발견 후보 상태: 미판정 `VERIFYING` 40개. 신규 공식 소스가 3회 연속 0개가 되는 수렴 조건은 아직 미달
- 자동 갱신: 주간 재열거+ledger diff, 월간 전체 실행, 재시도·timeout·동시실행 잠금·비밀 redaction·drift hold·원자 게시·LKG 복구 구현
- 전국 소스 발견·전수 열거는 계속 진행 중이며 259,117을 대한민국 최종 총수로 주장하지 않음
- 공개 메인 MCP 도구 표면: 아래 정적 공공데이터 도구 정확히 7개
- 레거시 소스별 MCP·`call_api`: 내부 연구용 소스만 보존, 공개 bin·npm payload에서 제외
- npm 패키지: 의도적으로 `private`인 출시 전 상태
- 우발적 배포 방지: `prepublishOnly`가 법적 승인 절차 완료 전 항상 게시를 거부

## 정적 공공데이터 도구

- `list_public_data_sources`: 공식 소스와 수집·검토 상태 조회
- `search_public_datasets`: 제목·설명·제공기관·분류·필드 메타데이터와 구조 필터 검색
- `get_public_dataset_details`: 정확 ID·identity·exact alias 상세 및 연결 접근 단위 조회
- `recommend_data_combination`: 목적별 데이터 후보, 충족/미충족 요구와 결합 계획 추천
- `design_public_data_product`: 예상 결과물·데이터 흐름·갱신 전략 설계
- `check_combination_feasibility`: 입력 데이터들의 exact alias, 공통 키, blocker, 인증·라이선스 검사
- `get_inventory_coverage_status`: snapshot 해시와 원시/typed/중복 제거 전후 수치 조회

예시 입력:

```json
{
  "goal": "아이 키우기 좋은 서울 동네 추천 서비스",
  "data_needs": [
    "어린이집",
    "학교",
    "공원",
    "병원",
    "대기질",
    "교통사고",
    "주택가격"
  ],
  "regions": ["서울"]
}
```

결과는 공식 URL, 추천 근거, 지역 교차 확인 여부, 필드·join-key 증거,
결합 순서, 인증·라이선스, 스키마 미열거와 지역 적용 불확실성을 포함합니다.
확인되지 않은 필드나 실제 데이터 값은 추정하지 않습니다.

## 실행

요구사항: Node.js 22.13 이상

```powershell
npm install
npm run build
npm test
npm start
```

저장소에서 정적 도구를 사용하려면 `inventory/snapshots/current.json`이 가리키는
검증된 검색 인덱스가 있어야 합니다. 다른 위치를 사용할 때만
`KOREA_PUBLIC_DATA_INDEX_PATH`에 읽기 전용 SQLite 경로를 지정합니다.

자동 갱신·검증 명령:

```powershell
# 수집기를 실행하지 않고 계획·수동 검토 대상을 확인
$env:INVENTORY_REFRESH_DRY_RUN = "1"
npm run inventory:refresh:incremental
Remove-Item Env:INVENTORY_REFRESH_DRY_RUN

# 스케줄러에서 주 1회 / 월 1회 실행할 단일 명령
npm run inventory:refresh:weekly
npm run inventory:refresh:monthly

# 후보 및 게시된 LKG 검증
npm run inventory:verify:snapshot
$env:INVENTORY_VERIFY_PUBLISHED = "1"
npm run inventory:verify:snapshot
Remove-Item Env:INVENTORY_VERIFY_PUBLISHED

# 권리 근거·raw 격리·legal gate 출시 차단 상태
npm run inventory:legal-status
```

현재 `INCREMENTAL`은 각 소스의 native delta API가 아니라 재열거 후 ledger diff
전략입니다. 소스별 실행이 `COMPLETE`가 아니거나 대량 삭제·변경 검증을 통과하지
못하면 새 snapshot은 게시되지 않고 기존 LKG가 유지됩니다.

`npm start`는 stdio MCP 서버를 실행하므로 터미널에서 일반 입력을 받지 않습니다. stdout은 MCP JSON-RPC 전용이며 진단 로그는 stderr로만 출력합니다.

MCP 호스트 설정 예시:

```json
{
  "mcpServers": {
    "korea-public-data-catalog": {
      "command": "node",
      "args": ["E:/E에서코딩/korea-open-api-mcp/dist/index.js"]
    }
  }
}
```

MCP Inspector로 확인하려면 먼저 빌드한 뒤 실행합니다.

```powershell
npm run build
npm run inspect
```

## 독립 소스 MCP 런타임 (실험적)

공통 런타임의 별도 진입점은 `--source <source-id>`로 하나의 소스만 선택해 독립 stdio MCP 서버로 실행합니다. 현재 등록된 소스는 `ai-hub`, `ecos`, `open-dart`, `data-go-kr-live-catalog`, `data-go-kr-api-contracts`, `data-go-kr-standard-members`, `data-one-window`, `localdata`, `vworld`, `kosis`, `law-openapi`, `seoul-open-data`, `busan-data`, `gyeonggi-data-dream` 14개이며 모두 아직 stable 또는 배포 가능한 패키지가 아닙니다. 기존 카탈로그 MCP의 진입점과 도구에는 영향을 주지 않습니다. 카탈로그에 기록한 14개 로컬 진입점의 실제 stdio 도구 목록과 credential 비노출을 회귀 테스트합니다.

AI Hub 런타임이 제공하는 도구:

- `search_datasets`: 공식 화면의 주·외부 카탈로그를 완전 열거하고 shell 접근 목록과 대조해 검색. 두 화면의 같은 숫자 ID는 `data:<id>`와 `extrldata:<id>`로 분리하며 패키지는 선택적으로 포함. `cursor`/`next_cursor`로 모든 일치 결과 순회 가능
- `get_dataset_details`: `shell_file_tree_available=true`인 항목에 대해 shell과 공식 AJAX의 `fileSn`·전체 경로를 교차검증하고 exact 바이트 크기를 제한된 페이지로 조회
- `get_operation_schema`: manifest가 허용한 호스트·경로·인자·상한 조회
- `call_api`: manifest에 선언된 operation만 호출
- `get_credential_requirements`: 환경변수 이름과 설정 여부 조회. 값은 반환하지 않음

개발 실행 또는 빌드 후 실행:

```powershell
npm run source:dev -- --source ai-hub

npm run build
npm run source:start -- --source ai-hub

npm run source:start -- --source ecos

npm run source:start -- --source open-dart

npm run source:start -- --source data-go-kr-live-catalog

npm run source:start -- --source data-go-kr-api-contracts

npm run source:start -- --source data-go-kr-standard-members

npm run source:start -- --source localdata

npm run source:start -- --source vworld

npm run source:start -- --source kosis

npm run source:start -- --source law-openapi

npm run source:start -- --source seoul-open-data

npm run source:start -- --source busan-data

npm run source:start -- --source gyeonggi-data-dream
```

MCP 호스트에 로컬 소스 런타임을 직접 연결할 때는 먼저 `npm run build`를 실행한 뒤 다음처럼 설정합니다. 이것은 이 저장소의 경로를 쓰는 개발용 실행법이지, npm 설치법이 아닙니다.

```json
{
  "mcpServers": {
    "ai-hub-source": {
      "command": "node",
      "args": [
        "E:/E에서코딩/korea-open-api-mcp/dist/source-mcp/index.js",
        "--source",
        "ai-hub"
      ]
    }
  }
}
```

공식 화면 카탈로그, 공개 shell 목록·파일트리, exact AJAX 파일 목록 조회에는 키가 필요하지 않습니다. 검색 결과의 `coverage_scope`는 화면 `catalog_total`, 주·외부 namespace별 총계, `shell_access_total`, 화면에만 있고 shell 파일트리가 없는 수를 함께 반환합니다. 승인된 단일 소형 파일 요청을 사용할 때만 실행 프로세스의 환경변수에 사용자의 키와 명시적 opt-in을 설정합니다. 키를 CLI 인자나 MCP 도구 인자에 넣으면 안 됩니다.

```powershell
$env:AIHUB_API_KEY = "<사용자 키>"
$env:AIHUB_ALLOW_SMALL_DOWNLOADS = "true"
npm run source:start -- --source ai-hub
```

다운로드 호출은 위 opt-in 외에도 `confirm_download: true`가 필요합니다. shell과 AJAX 양쪽에 같은 숫자 `fileSn`·전체 경로가 있어야 하며, 크기 판정은 shell의 반올림 표시가 아니라 AJAX `fileSize` exact 바이트를 사용합니다. 기본 256 KiB·호출별 상한·절대 5 MiB 상한을 모두 통과해야 합니다. `all`, 크기를 모르는 파일, 두 공식 표면이 불일치하는 파일은 차단합니다. 사용자 계정에서 해당 데이터셋 이용 승인을 받은 상태여야 실제 상류 요청이 성공합니다.

런타임은 임의 URL을 받지 않고 manifest의 정확한 HTTPS 호스트·GET 경로·인자만 조립합니다. 비표준 포트, URL 사용자정보, 비공개·예약 DNS 주소, 상류 리디렉션을 차단하며 DNS를 포함한 timeout과 Content-Length·실제 스트림 응답 크기 제한을 적용합니다. 인증값은 도구 인자가 아니라 환경변수에서 읽고, manifest가 고정한 헤더·쿼리·경로 위치 중 하나에만 주입합니다. 원문 및 URL/form/JSON/base64 변형은 오류·응답 결과에서 제거합니다. AI Hub 키는 이 중 고정 `apikey` 헤더 방식만 사용합니다.

AI Hub 공개 shell 목록·파일트리 엔드포인트는 현재 유효한 공식 형식의 본문과 함께 HTTP `502`를 반복 반환하는 특성이 확인되었습니다. 이 네 공개 operation만 manifest가 `200`과 `502`를 허용하며, 검색·상세 adapter는 상태 허용 후에도 목록 표지와 UTF-8 파일트리 표지를 검증합니다. 인증 다운로드 operation은 실키로 성공 상태를 검증하지 않았으므로 `200`만 허용합니다.

### 한국은행 ECOS

ECOS adapter는 공식 `sample` 접근의 10행 제한을 지키면서 `StatisticTableList`의 모든 페이지를 순회합니다. 2026-07-19 실호출에서 보고 총계 834개와 고유 통계표 834개, 검색 가능 표 609개와 분류 노드 225개를 exact 대조했습니다. `get_dataset_details`는 선택한 표의 `StatisticItemList`도 끝 페이지까지 순회해 그룹·항목·주기·수록기간을 반환합니다.

통계표·항목 검색에는 키가 필요하지 않습니다. `StatisticSearch`를 호출할 때만 실행 프로세스의 `ECOS_API_KEY`를 ECOS가 요구하는 고정 경로 자리에 넣습니다. 키는 도구 인자로 받지 않으며, 호출 전 공식 카탈로그에서 통계표가 검색 가능하고 해당 주기·그룹·항목 코드가 실제 존재하는지 확인합니다. 개인 키를 이용한 성공 응답은 아직 검증하지 않았으므로 상태는 `experimental`입니다.

```powershell
$env:ECOS_API_KEY = "<사용자 키>"
npm run source:start -- --source ecos
```

### 금융감독원 Open DART

Open DART adapter는 inventory에서 전수 확인한 공식 개발가이드 85개 기능을 키 없이 검색합니다. 생성 계약은 JSON 82개, XML 82개, ZIP 3개로 전체 167개 접근점을 모두 별도 manifest operation으로 고정하며, 계약 SHA-256은 `ce6607bf653ca6051f5600f3a7ba050466d66bbff43c66d65e06b5acd570a56b`입니다. 공식 기능·접근점 수나 계약 내용이 바뀌면 생성기가 일부만 조용히 반영하지 않고 재감사를 요구합니다.

API 계약 검색과 요청·응답 필드 상세 조회에는 키가 필요하지 않습니다. 실제 호출에만 실행 프로세스의 40자리 `DART_API_KEY`를 고정 `crtfc_key` 쿼리에 주입합니다. 공시검색 날짜의 실제 달력 유효성·시작/종료 순서·회사번호 없는 3개월 제한과 API별 사업연도 하한을 네트워크 전에 검사합니다. 가짜 키를 이용한 공식 서버 실호출에서 HTTP 200, `application/json`, 상태 `010`(`등록되지 않은 인증키입니다.`)과 credential 비노출까지 확인했지만, 사용자 개인 키의 성공 응답은 아직 검증하지 않았습니다.

```powershell
$env:DART_API_KEY = "<사용자 40자리 키>"
npm run source:start -- --source open-dart

# 공시서류·XBRL·회사 고유번호 ZIP 3개 접근점에만 추가로 필요
$env:DART_ALLOW_DOWNLOADS = "true"
```

ZIP 호출은 위 opt-in 외에 `confirm_download: true`가 필요하고 응답 상한은 16 MiB입니다. 더 큰 원본 파일의 저장·재개·스트리밍은 아직 지원하지 않습니다.

### 공공데이터포털 실시간 카탈로그

`data-go-kr-live-catalog` adapter는 공식 GET
`https://www.data.go.kr/tcs/dss/selectDataSetList.do`의 `FILE`, `API`,
`STD`, `LINKED` 네 목록만 검색합니다. 검색마다 같은 검색어로 네 유형의
첫 페이지를 먼저 읽어 보고 총계를 고정하고, 전역 `cursor`와 `limit`에
필요한 50행 페이지들만 추가로 요청합니다. 페이지 행수, 첫 페이지와 후속
페이지의 총계, 요청에 사용된 페이지 사이의 같은 `TYPE:id` 중복이 하나라도
어긋나면 일부 결과를 반환하지 않고 실패합니다. ID가 유형 사이에서
겹칠 수 있으므로 공개 ID는 `FILE:15122054`처럼 항상 유형 namespace를
보존합니다. 활성 99,464건에는 숫자가 아닌 안전한 영문·숫자 LINKED ID도
5개 있으므로 목록키를 숫자로 강제 변환하지 않습니다.

2026-07-19 읽기 전용 실호출에서 보고 총계는 FILE 83,463개, API 11,931개,
STD 300개(기관별 행 12,433건), LINKED 3,770개였고 네 목록 합계 99,464개는
기존 converged registry와 일치했습니다. 이 확인은 전체 99,464건을 DB에 다시
쓰지 않고 첫 페이지와 소수의 경계·상세 페이지만 읽어 수행했습니다.

검색과 landing page 확인에는 키가 없습니다. `get_dataset_details`는
`FILE:<id>`, `API:<id>`, `STD:<id>`, `LINKED:<id>`만 받고 유형별 고정 공식
경로의 exact `og:url`, 화면 표지, 공개 OG 기본 메타를 확인합니다. 유형별
상세 스키마 전체를 파싱하거나 실제 원천 API·파일을 호출하지 않습니다.
manifest는 목록의 `dType`, `keyword`, `sort=updtDt`, `perPage=50`,
`currentPage` 다섯 쿼리와 유형별 landing 경로만 허용합니다.

```powershell
npm run source:start -- --source data-go-kr-live-catalog
```

### 공공데이터포털 API 계약 봉인 로컬 카탈로그

`data-go-kr-api-contracts` 런타임은 최종 수렴 보고서, 두 finalization receipt,
content-addressed portable JSONL만으로 만든 읽기 전용 카탈로그입니다. 가변 DB를
읽지 않으며 API 부모 12,061건을 한 줄씩 담은 projection을 매 요청 처음부터
끝까지 스트리밍 검증합니다. 부모 구성은 CONTRACT 7,134건, LINK 4,776건,
UPSTREAM_MISSING BLOCKER 151건이고, 붙어 있는 operation 스키마 요약은
12,184건입니다. 계약별 선언 operation 12,061건 외에 blocker 37건에서 보존한
비종결 부분 operation 123건이 포함됩니다.

operation 중 complete는 12,087건, incomplete는 97건입니다. 보존 모드는
정식 계약 12,061건, `PARTIAL_API_EVIDENCE` 87건,
`DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION` 36건이며 strict normalization
error가 있는 직접 보존 operation도 정확히 36건입니다. projection SHA-256은
`08c6a5ffdc54e5c0abda00b4175c75ebcf9710d91b1aa0537afcdb7e2ea7f27f`,
runtime seal payload SHA-256은
`198e2c0807531093cb6749314a859eb415dd2a6ccfbfaf3c84b932bfee9d761f`입니다.

여기서 `CONVERGED`는 두 무제한 FULL 실행에서 같은 `PARTIAL` artifact와 retained
semantics가 반복됐다는 뜻입니다. terminal API는 11,910건이고 blocker 151건이
남아 있으므로 전국 API 계약 수집이 `COMPLETE`라는 뜻이 아닙니다. API 호출,
credential, 데이터 값은 제공하지 않으며 모든 부모와 operation 요약은
non-callable입니다.

```powershell
npm run inventory:export:data-go-kr-api-contract-catalog
npm run inventory:test:data-go-kr-api-contract-catalog
npm run source:start -- --source data-go-kr-api-contracts
```

### 공공데이터포털 표준데이터 제공기관 봉인 로컬 카탈로그

`data-go-kr-standard-members` 런타임은 표준데이터 정의 300건과 그 아래 개별
제공기관 파일 관계 12,434건을 봉인해 검색합니다. 300개 정의 중 179개에는
member가 있고 121개는 0건 레이아웃이며, 고유 제공기관명은 497개입니다.
공식 전역 표시는 12,433건이지만 정의별 전수 열거는 12,434건입니다. 반복
reconciliation 증거가 수용한 delta 1을 숨기거나 임의로 맞추지 않습니다.

이 수집의 `CONVERGED`는 표준 정의와 member 관계가 반복 실행에서 안정됐다는
뜻일 뿐 전국 공공데이터 전체가 `COMPLETE`라는 뜻이 아닙니다. 범위는 표준 정의의
member-list 메타데이터로 한정됩니다. 파일 본문, 다운로드, landing page 이동,
원격 API 호출은 모두 지원하지 않으며 manifest의 `operations`와 `credentials`는
빈 배열입니다. 모든 정의와 member 관계는 non-callable입니다.

```powershell
npm run inventory:export:data-go-kr-standard-members-source
npm run inventory:test:data-go-kr-standard-members-source
npm run source:start -- --source data-go-kr-standard-members
```

### 지방행정 인허가·생활편의정보 (구 LOCALDATA)

`localdata` adapter는 구 LOCALDATA 서비스의 공공데이터포털 전환 공지와
converged 공식 export를 embedded 계약으로 사용합니다. 지방행정 업종별
인허가 195종과 생활편의정보 14종, 총 209개 논리 데이터셋마다 API 1개와
FILE 1개를 보존해 정확히 418개 접근 단위를 노출합니다. 논리 ID는
`LOGICAL:0001`, 접근 단위는 `API:15154458`, `FILE:15045025`처럼 유형
namespace를 유지합니다.

생성기는 DB나 네트워크가 아니라
`inventory/exports/localdata-access-units.json`만 읽고 count·중복·연속
sequence·API/FILE pair·공식 data.go.kr landing URL을 검증한 뒤
`src/source-mcp/generated/localdata-contracts.json`을 결정적으로 만듭니다.

```powershell
npm run inventory:export:localdata-source-contracts
npm run source:start -- --source localdata
```

동일 export를 두 번 생성한 byte와 hash를 대조했습니다. source export
SHA-256은
`146eda282bdd29152034077f1a03ebceb9d523b975259fd8990f1e0ca707de45`,
생성 payload SHA-256은
`cc55b10adb8a0af17365d855c43c3dd946a966b38cf5289da4a186c43252b914`입니다.
`search_datasets`와 `get_dataset_details`는 전부 embedded라 키와 네트워크가
필요 없습니다. `call_api`도 generated 418개 접근 단위의 공식
`openapi.do`·`fileData.do` landing page GET만 허용합니다. 실제 인허가 API
호출, 파일 다운로드, 공유 서비스키는 지원하지 않습니다. 목록은 완전
열거됐지만 원문 콘텐츠를 받지 않았으므로 `content_capture_status`는
`PARTIAL_NOT_DOWNLOADED`로 유지합니다.

### VWorld 공간정보 다운로드 카탈로그

`vworld` adapter의 v1 범위는 공식 무키 다운로드 카탈로그의 목록 조회와
검색뿐입니다. `api.vworld.kr`에 고정된 다음 네 operation을 공통 소스 MCP
도구를 통해 사용합니다.

- `list_download_classes`: 다운로드 분류 목록 조회
- `list_download_datasets`: 분류별 다운로드 데이터셋 목록 조회
- `list_download_resources_by_dataset_id`: 데이터셋별 파일 리소스 메타데이터 조회
- `search_download_resources_by_name`: 데이터셋명 기반 리소스 메타데이터 검색

2026-07-18 converged inventory에서 다운로드 분류 16개, 데이터셋 737개,
리소스 메타데이터 142,506건을 전수 대조했습니다. `연속지적도`,
`VWorld 공간정보`, `공간정보 다운로드 목록` 같은 질의에는 카탈로그가
`vworld-source`를 추천합니다. 이 v1 실행에는 키가 필요하지 않으며
credential 목록도 비어 있습니다.

```powershell
npm run source:start -- --source vworld
```

이 범위에는 `VWORLD_API_KEY`가 필요한 2D 데이터 API, WMS/WFS,
국가중점데이터 API 호출이 포함되지 않습니다. VWorld 로그인·세션이 필요한
파일 다운로드도 지원하지 않으며 파일 리소스 메타데이터만 반환합니다.
`call_api` 역시 위 네 무키 카탈로그 operation 외의 임의 URL이나 바이너리
다운로드를 허용하지 않습니다.

### 국가통계포털 KOSIS 통계목록

`kosis` adapter의 키 없는 embedded 검색·상세 범위는 공식 12개 서비스뷰 전체가
아니라 `MT_ZTITLE/A111` 한 branch에서 반복 대조한 총조사인구 통계표 19개뿐입니다.
예를 들어 `101/DT_1IN0001`은 `총조사인구 총괄(읍면동/성/연령별)` 표입니다.
이 snapshot의 coverage는 명시적으로 `PARTIAL`이며, 검색되지 않은 표가 KOSIS에
없다는 증거로 사용할 수 없습니다.

더 넓은 live 통계표 메타데이터 탐색은 실행 프로세스의 사용자
`KOSIS_API_KEY`를 고정 `apiKey` 쿼리에 주입하는 다음 두 읽기 전용 operation만
지원합니다.

- `list_statistics_tree`: 공식 서비스뷰의 지정한 한 목록 노드 조회
- `search_statistics_tables`: 공식 KOSIS 통합 통계표 검색

`list_statistics_tree`는 인증 성공 partial fixture를 검증했습니다.
`search_statistics_tables`는 공식 계약과 키가 없을 때의 인증 오류까지 검증했지만,
사용자 개인 키의 성공 응답 fixture는 아직 없습니다. 현 공식 운영기관 명칭은
국가데이터처이며, `통계청`은 기존 질의를 찾기 위한 레거시 검색어로만 남깁니다.

```powershell
$env:KOSIS_API_KEY = "<사용자 키>"
npm run source:start -- --source kosis
```

통계값 `statisticsData`·`parameterData`, 차원 파라미터 기반 수치 조회, 대량자료,
통계설명, 지표, 파일 다운로드는 v1 범위가 아닙니다. 따라서 embedded 19개 표나
두 원격 operation을 KOSIS 전체 전수 목록 또는 수치 데이터 지원으로 해석하면
안 됩니다.

### 국가법령정보센터 Open API

`law-openapi` adapter의 키 없는 embedded 범위는 hash로 봉인한 공식
`lsNwListGuide` 한 건(`guide:lsNwListGuide`, 현행법령 공포일 목록 조회)뿐입니다.
공식 가이드 목록 화면에는 191건으로 표시되지만 DOM에서는 서로 다른
`htmlName` 문서 195개가 관찰됐습니다. 이 차이를 임의로 맞추지 않았고 coverage는
명시적으로 `PARTIAL`입니다. 따라서 embedded 검색에 나오지 않는 다른 가이드가
없다는 증거나 191/195개 전체 가이드를 구현했다는 주장으로 사용할 수 없습니다.

원격 호출은 다음 읽기 전용 operation 하나만 지원합니다.

- `search_current_laws_by_name`: `GET https://www.law.go.kr/DRF/lawSearch.do`에서 `target=law`, `type=JSON`, `search=1`을 고정하고 비어 있지 않은 `query` 법령명과 선택적 `display`·`page`만 사용

호출할 때는 국가법령정보 공동활용에서 사용자가 발급한 OC를 실행 프로세스의
`LAW_OPEN_API_OC`에 설정합니다. OC는 CLI나 MCP 도구 인자로 받지 않고 고정
`OC` 쿼리에만 주입하며 결과와 오류에는 반환하지 않습니다.

```powershell
$env:LAW_OPEN_API_OC = "<사용자 OC>"
npm run source:start -- --source law-openapi
```

공식 sample의 HTTP 200 JSON 성공 응답은 검증했지만 사용자 소유 OC의 성공
fixture는 아직 없습니다. 응답은 upstream JSON을 정규화하지 않고 그대로
반환합니다. 공식 응답 표의 `공포번호` 중복과 가이드의 `공동부령구분`·관찰
JSON의 `공동부령정보` 차이도 임의의 통합 스키마로 바꾸지 않습니다.

법령 본문과 본문 전체검색(`search=2`), 판례, 행정규칙, `law` 이외의 target,
별표·서식 파일과 다운로드는 v1 범위가 아닙니다. 이 한 가이드·한 operation을
국가법령정보센터 Open API 전체 지원으로 해석하면 안 됩니다.

### 서울·부산·경기 봉인 로컬 카탈로그

지역 카탈로그 세 곳은 수집 증거 전체를 감사용 산출물로 보존하면서,
실행 시에는 작은 seal과 결정적 JSONL만 읽습니다. 대형 JSON을
top-level import하거나 전체 카탈로그를 `Map`에 캐시하지 않습니다.
`search_datasets`와 `get_dataset_details`는 매 요청에서 원본 바이트 SHA-256,
바이트·행 수, 마지막 LF, UTF-8 JSON, 행 크기, 정렬·중복·부모 관계와
전체 집계를 끝까지 재검증한 뒤 제한된 페이지만 반환합니다.

- `seoul-open-data`: 서울 현재 UI 8,257개 데이터셋·16,554개 접근 단위. UI·SHEET 대칭은 맞지만 인증 카탈로그 API는 전수가 아니므로 전체 상태는 `PARTIAL`입니다.
- `busan-data`: 부산 12,392개 데이터셋·15,319개 접근유형 관계. operation metadata 423개는 method 증거가 0이어서 실행하지 않습니다.
- `gyeonggi-data-dream`: 경기 2,287개 데이터셋·5,684개 배포 관계, 31개 시군·72개 제공기관 관계. 집계 불일치와 upstream 오류를 숨기지 않고 `PARTIAL` blocker로 보존합니다.

세 manifest는 모두 `operations=[]`, `credentials=[]`입니다. 카탈로그에
OPEN API·FILE·LINK 배포가 보인다는 사실을 실제 호출·다운로드 계약으로
바꾸지 않습니다. `call_api`는 임의 operation ID를 DNS·fetch 전에
`UNKNOWN_OPERATION`으로 거부합니다. 추천기의 `catalog_only` 범위도 실제
API 호출·값 조회·다운로드 요청에 이 세 MCP를 추천하지 않도록 검증합니다.

```powershell
npm run build
npm run source:start -- --source seoul-open-data
npm run source:start -- --source busan-data
npm run source:start -- --source gyeonggi-data-dream
```

`npm run build`는 TypeScript 산출물 뒤에 봉인된 JSONL을
`dist/source-mcp/assets` 상대 경로로 복사하며, 소스에서 삭제된 asset이
이전 빌드에 남지 않도록 source-relative 대응이 없는 목적지 항목만 제거합니다.

소스 MCP 전용 검증:

```powershell
npm run check
npm run source:test
npm run build
```

현재 일반화 경계도 명시적으로 남아 있습니다. 공통 source MCP 전송층은 GET과 고정된 헤더·쿼리·경로 인증 주입을 지원하지만, 소스별 공식 응답 형식은 adapter가 따로 파싱해야 하며 현재 실제 등록된 adapter는 14개입니다. 이 중 공공데이터포털 API 계약·표준데이터 제공기관과 서울·부산·경기 5개는 봉인된 로컬 `catalog_only` adapter라 네트워크를 사용하지 않습니다. 대용량 파일의 저장·재개·스트리밍 전송은 지원하지 않습니다. 공통 런타임은 DNS 사전검사와 실제 `fetch`의 이름 해석 사이를 단일 IP에 고정하지 않으므로, 악의적으로 제어되는 새 호스트를 manifest에 추가하려면 DNS pinning 가능한 전송 계층이 필요합니다. `data-go-kr-api-contracts` inventory 수집기의 별도 DNS pinning은 수집 단계에만 적용되며 14개 source MCP 전체에 적용된다고 해석하면 안 됩니다. 각 새 소스는 공식 근거, compact manifest, fixture와 네트워크 경계 테스트를 통과하기 전에는 등록하면 안 됩니다.

## 설계 경계

```text
사용자 목적
  → AI가 데이터 요구사항 분리
  → 이 카탈로그 MCP가 검증 상태와 함께 소스별 MCP 추천
  → 사용자가 배포 MCP를 설치하거나, 검증된 local_execution을 자기 환경에서 실행
  → 필요한 기능에만 사용자 자신의 API 키를 환경변수로 설정
  → 선택한 소스 MCP가 사용자 환경에서 해당 원천 공공데이터를 직접 호출
```

이 프로젝트가 하지 않는 일:

- 공공 API 프록시 또는 호출량 대행
- 사용자 비밀 키의 입력·저장·검증
- 추천한 MCP의 자동 설치나 실행
- 검증되지 않은 패키지명 또는 API 문서 생성
- 별도 웹서비스와 사용자 계정 운영

## 카탈로그 확장 규칙

카탈로그는 [`src/data/catalog.json`](src/data/catalog.json)에 있습니다. `planned`는 `install`과 `local_execution`을 모두 가질 수 없습니다. `experimental`은 검증일과 함께 실제 배포 설치 정보 또는 빌드·stdio handshake를 검증한 `local_execution` 중 하나가 필요합니다. `stable`은 검증된 배포 artifact의 `install`과 모든 공식 출처 검증이 필수입니다.

엔트리를 `experimental` 또는 `stable`로 올리기 전에 최소한 다음을 확인해야 합니다.

1. 원천기관의 실제 데이터셋 이름, 공식 문서 URL과 API ID
2. 활용신청 및 인증 방식과 환경변수 이름
3. 지역 범위, 갱신 주기, 과거 데이터 시작 시점
4. 로컬 experimental이면 실제 빌드 진입점·source ID·stdio handshake, 배포 상태면 실제 설치 명령
5. 배포 상태일 때만 고정 패키지 버전, publisher, source URL, artifact digest와 검증일
6. 설치 환경변수가 credential 선언과 일치하고 값은 `<required>` 형태의 placeholder인지 여부
7. 계획한 도구 이름과 입출력 계약
8. 정상·빈 결과·인증 오류·상류 장애 테스트

`verified: false`인 출처와 `last_verified_at: null`인 엔트리는 검증된 데이터처럼 표시하면 안 됩니다.

## 공공데이터포털 API 상세 계약 전수 수집

`data-go-kr-api-contracts`는 활성 `data-go-kr-metadata-list` 중
`DATA_GO_KR_METADATA_API` 12,061개를 정확히 부모 집합으로 사용합니다. 먼저
메타데이터 목록을 DB에 가져온 뒤 실행해야 합니다. 수집 전에 이
활성 행들이 하나의 동일한 import run에서 온 coherent snapshot인지 검증합니다.
부모 run의 source·epoch·mode·종료 상태·종료 시각, run notes의 API 수,
활성 행 수, snapshot membership, `external_id`/payload hash 집합과 숫자 API ID
순서가 하나라도 다르면 네트워크 요청 전에 실패합니다.

```powershell
npm run inventory:test:data-go-kr-api-contracts
$env:DATA_GO_API_CONTRACT_MAX_APIS='10' # PARTIAL 스모크 실행
npm run inventory:crawl:data-go-kr-api-contracts
Remove-Item Env:DATA_GO_API_CONTRACT_MAX_APIS
npm run inventory:crawl:data-go-kr-api-contracts # 12,061개 전수 실행
npm run inventory:verify:data-go-kr-api-contract-convergence
```

수집기는 parser v8로 상세 페이지를 `LEGACY`, 내장/외부 Swagger·OpenAPI,
`LINK`, `WITHDRAWN`, `UPSTREAM_MISSING`으로 분류합니다. LEGACY는 공식
operation 상세 endpoint에 필요한 세 필드만 POST하고, 발견한 모든
operation의 URL·HTTP/HTTPS·인증 위치·요청/응답 필드를 정규화합니다.
외부 계약은 strict JSON 또는 YAML 1.2 core schema로 읽으며, YAML 고유 키·문법
경고·alias 수를 검사합니다. 잘못된 LEGACY 행, 외부·미해결·순환 `$ref`,
문서 node·깊이·ref·field budget 초과는 일부 필드로 조용히 축소하지 않고
`DATA_GO_KR_API_CONTRACT_BLOCKER`와 `PARTIAL`로 fail-closed 처리합니다.
모든 원문 응답과 재시도는 실행별 gzip JSONL로 보존됩니다.
raw gzip은 `fetched_at`과 동시 요청의 완료 순서를 포함하는 실행별
occurrence 증거이므로 실행 간 byte/hash 동일성을 요구하지 않습니다. 해당
occurrence 내에서는 기록된 SHA-256으로 불변성을 검증합니다. 반복 실행의
zero-delta 판정은 payload뿐 아니라 MCP에 보이는 title, description, classification,
provider code/name, landing URL과 payload를 함께 비교합니다. 비활성 행이 다시
나타나면 `reactivatedCount`로 따로 집계하며 semantic delta에도 포함합니다.
제한 실행은 기존 활성 행을 비활성화하지 않고, 전수 `PARTIAL` 실행도
종료가 입증된 API의 stale 행만 비활성화하며 `UPSTREAM_MISSING`의 마지막
정상 계약은 보존합니다.

실행 디렉터리의 `normalized-contract-snapshot.json`은 시간·run ID·raw hash를
빼고 정렬한 `record_type`, `external_id`, payload/observation SHA-256만 담은
불변 semantic snapshot입니다. 이와 독립적으로,
`inventory/exports/data-go-kr-api-contracts-<sha256>.jsonl`은 전체 title·provider·URL·계약
payload를 담은 canonical, content-addressed portable export입니다. portable JSONL에는
실행 시각과 run ID가 없고, 파일명 hash·행별 payload/observation hash·정렬·합산 hash를
SQLite 없이도 재검증할 수 있습니다.

실행별 `contract-registry.json`과 COMPLETE에서만 교체되는
`inventory/exports/data-go-kr-api-contracts.json`의 schema는
`data-go-kr-api-contract-coverage-index-v1`입니다. 파일명에 `registry`가 남아 있어도
이 파일은 API별 상태·카운트·blocker와 위 두 artifact 위치를 가리키는
**coverage index**이며, 자체로 전체 계약 payload를 대체하지 않습니다.

12,061개 메타데이터 ID, `openapi.do` raw 응답, API 종료 상태,
발견 operation과 파싱 operation 수가 모두 일치할 때만 `COMPLETE`입니다.
`LINK`와 공식 철회 페이지는 종료 상태이지만, 상류 오류·파싱 실패·수집
상한은 반드시 `PARTIAL`입니다. 전수 미제한 `COMPLETE` 실행에서만 stable
coverage index를 교체합니다.

현재 수렴 증거는 uncapped v6/v8 `FULL` run
`data-go-kr-api-contracts-full-20260718220003000`과
`data-go-kr-api-contracts-full-20260718222159708`입니다. 둘 다 API
12,061개 중 terminal 11,910개와 비종결 blocker 151개, operation 발견/파싱/완전
12,185/12,148/12,087개, staged observation 24,245개를 기록한 `PARTIAL`입니다.
unclassified blocker는 0개이며, 새로 분류된 세 건은 서비스 일시 중단 2개와
catalog metadata-only 1개로 모두 비종결 blocker입니다.

검증기는 두 post-COMMIT receipt의 identity와 모든 artifact의 byte 길이/SHA-256을
실제 파일에서 다시 검증했습니다. 두 normalized snapshot v2는 SHA-256
`12a3ff9bbeab9ece7939e940c21ad7d07a1ba4f9494cef00adcbea92b7d8fffd`로 같고,
전체 24,245개 및 retained 32개의 exact 정렬 entry 비교도 모두 일치했습니다.
retained payload/observation aggregate SHA-256은 각각
`185f0b5aadc2d48227813aee4bb7a11b00c6415d3a3a885c9b30c5e328320717`와
`2196bb96603960cc8796adf67c0c8bcd95d7effc863a8af90c7f2e45b112a0a7`입니다.
후행 mutation은 new/changed/reactivated/deactivated가 모두 0입니다. persistence
v2의 역사적 `missingCount=32`는 mutation delta에서 제외하는 대신, 두 run의
retained exact set이 동일하고 `deactivated=0 + retained=32`로 전부 대사될 때만
수렴을 허용합니다. 그 결과는
`inventory/reports/data-go-kr-api-contract-convergence-20260718224302614.json`의
`CONVERGED`입니다. 이는 동일한 `PARTIAL` 근거의 재현을 뜻할 뿐 `COMPLETE`,
한국 공공데이터 전체 계약 수집, 또는 전국 MCP coverage를 뜻하지 않습니다.

상세·외부 계약 HTTP 요청은 data.go 전용 전송층을 사용합니다. 각 redirect
hop마다 모든 DNS 응답이 공개 주소인지 다시 검증한 뒤, Undici socket lookup을
그 검증된 주소 집합에만 고정합니다. URL·HTTP Host·TLS SNI는 원래 hostname을
유지하고 HTTPS downgrade와 비공개·예약·혼합 DNS 응답은 차단합니다. 이는 위의
공통 source MCP 런타임의 DNS 사전검사/`fetch` 경합 주의사항을 없애지 않습니다.
수집기·artifact·수렴 판정의 세부 근거는
[`inventory/evidence/data-go-kr-api-contracts.md`](inventory/evidence/data-go-kr-api-contracts.md)에 있습니다.

조정 값은 `DATA_GO_API_CONTRACT_CONCURRENCY`(8),
`DATA_GO_API_CONTRACT_RETRIES`(4), `DATA_GO_API_CONTRACT_TIMEOUT_MS`(45000),
`DATA_GO_API_CONTRACT_MAX_RESPONSE_BYTES`(33554432),
`DATA_GO_API_CONTRACT_MAX_TOTAL_RESPONSE_BYTES`(48 GiB),
`DATA_GO_API_CONTRACT_MAX_RAW_EVIDENCE_BYTES`(64 GiB),
`DATA_GO_API_CONTRACT_MAX_DERIVED_ARTIFACT_BYTES`(32 GiB),
`DATA_GO_API_CONTRACT_MAX_DATABASE_GROWTH_BYTES`(32 GiB),
`DATA_GO_API_CONTRACT_PUBLICATION_CONTROL_ALLOWANCE_BYTES`(16 MiB),
`DATA_GO_API_CONTRACT_MIN_FREE_DISK_BYTES`(24 GiB),
`DATA_GO_API_CONTRACT_IN_FLIGHT_MEMORY_MULTIPLIER`(4),
`DATA_GO_API_CONTRACT_MAX_IN_FLIGHT_RESPONSE_BYTES`(1 GiB),
`DATA_GO_API_CONTRACT_DATABASE` 입니다. 메모리 입장 제어는 단순 응답 합계가
아니라 `동시성 × 응답 상한 × multiplier`로 계산합니다. multiplier 4는 stream
chunk, 조립된 byte body, 최악의 UTF-16 문자열, 파서 작업 메모리를 보수적으로
각각 한 벌씩 반영하는 최소값이라 더 작게 낮출 수 없습니다.

디스크 preflight에서는 raw gzip 확장 여유, 실제 byte를 선차감하는 derived
artifact, SQLite 본체+WAL 순증가, journal/receipt 고정 여유, 실행 중 유지할
free-space reserve를 서로 다른 항목으로 계산합니다. DB 본체와 WAL 크기는 시작과
종료 resource evidence에 함께 기록되며 128 API마다 성장 상한과 현재 free-space를
다시 검사합니다. run registry와 RUNNING/최종/FAILED report는 임시 파일을 열기 전에
정확한 UTF-8 byte를 derived budget에 차감합니다. journal/receipt는 최대 구조가
작고 고정되어 있어 16 MiB를 별도 예약합니다. `MAX_APIS`가 있는 실행은 절대
기존 활성 observation을 비활성화하지 않고, reconciliation을 해결된
전수 실행으로 계산하지 않습니다.

## 다음 구현 순서

1. AI Hub 소형 파일과 ECOS StatisticSearch의 인증 성공 응답을 사용자 키 조건에서 별도 검증
2. 공공데이터포털 12,061개 API 상세 계약 수집기를 반복 전수 실행해 coverage index·portable export·수렴 verdict 생성
3. 같은 manifest/adapter 계약으로 다음 공식 소스를 하나씩 추가
4. 실제 배포 artifact와 digest가 생긴 뒤에만 카탈로그 설치 정보 추가
5. 반복 실호출·보안·추천 회귀 검증을 통과한 MCP만 `stable`로 승격
