# 대한민국 공공데이터 전수조사 원장

이 디렉터리는 추천용 샘플 카탈로그가 아니라, 대한민국 공공데이터를 전수 발견하고 각 접근 단위를 MCP에 연결하기 위한 **시점별 census ledger**입니다.

완료의 의미는 다음과 같습니다.

> 기준시각에 등록된 모든 공식 카탈로그와 확인된 공공기관 자체 포털에서 공개적으로 발견 가능한 데이터를 수집·정규화·재검토하고, 각 데이터의 배포 또는 API 오퍼레이션이 검증된 MCP binding이나 증거가 있는 종료 상태를 갖는다.

기관이 공개하지 않은 데이터까지 존재하지 않음을 증명할 수는 없으므로, 완료 결과는 영구 선언이 아니라 epoch별 인증서가 됩니다.

## 현재 epoch

- ID: `kr-public-data-2026-07-18`
- 상태: `OPEN`
- 원장: `inventory/census.sqlite3`
- 스키마: `inventory/schema.sql`
- 원천 레지스트리: `inventory/source-registry.json`

## 순서

1. 공식 포털과 전체 목록 열거 경로를 찾는다.
2. 각 원천을 처음부터 끝까지 반복 수집한다.
3. 서로 다른 열거 방법의 ID 집합을 대조하고 신규·누락이 0이 될 때까지 반복한다.
4. Dataset → Distribution → API Service → Operation 단위로 정규화한다.
5. 각 활성 접근 단위에 MCP binding을 만들고 체크리스트를 갱신한다.
6. 미해결 원천·중복·검토·MCP 항목이 모두 0일 때만 epoch를 봉인한다.

## 최초 기준 목록

공공데이터포털의 월간 `목록개방현황` 파일을 첫 기준점으로 사용합니다. 이 목록만으로 전체 조사가 끝나는 것은 아닙니다. 공공데이터포털의 `LINK` 한 건이 KOSIS·법령·서울 열린데이터광장 같은 별도 포털의 수천 개 하위 데이터를 대표할 수 있으므로, `source-registry.json`의 각 자체 포털도 별도로 끝까지 순회해야 합니다.

초기화와 월간 목록 적재:

```powershell
npm run inventory:init
npm run inventory:import:data-go-kr
```

비밀 API 키 값은 원장이나 raw artifact에 저장하지 않습니다. 필요한 경우 환경변수 **이름**만 source registry와 MCP binding에 기록합니다.

## 독립 source-universe 루프

`source-registry.json`을 길게 만드는 것만으로는 누락이 없음을 검증할 수 없습니다. 원장은 발견 방법 자체가 다른 pass를 별도로 저장하고, 다음 조건을 모두 만족해야만 source-universe 감사를 통과시킵니다.

- 최신 전수 pass가 서로 다른 `method_family`에서 최소 3개 존재
- 각 pass에 원문 증거가 존재
- `UNRESOLVED` finding이 0개
- 세 pass의 모든 쌍에 대해 canonical `source_id` 대칭차가 0개

현재 registry 전수 기준선은 다음처럼 내보내고 기록합니다. 이 pass의 `COMPLETE`는 registry 파일 53개를 빠짐없이 읽었다는 뜻일 뿐, 대한민국 전체 출처를 다 찾았다는 선언이 아닙니다.

```powershell
$env:SOURCE_DISCOVERY_PASS_ID='registry-baseline-YYYYMMDD-passN'
npm run inventory:discovery:baseline
npm run inventory:discovery:record -- inventory/discovery/passes/registry-baseline-YYYYMMDD-passN.json
```

공식 기관·포털 전수표, 국가 카탈로그 외부 링크/제공기관 역추적, 독립 분야·지역 포털 재탐색처럼 서로 다른 방법의 pass도 같은 `source-discovery-pass-v1` 형식으로 기록합니다. 두 pass 비교는 다음과 같습니다.

```powershell
npm run inventory:discovery:compare -- <pass-a> <pass-b>
npm run inventory:test:source-universe
```

비교 결과는 `source_universe_comparison`과 `inventory/reports/source-universe-comparison-*.json`에 영속 저장됩니다. 같은 발견법을 이름만 바꾸어 반복한 pass, PARTIAL pass, 증거가 없는 pass는 완료 조건에 포함되지 않습니다.

## 공공데이터포털 표준데이터 구성원 수집

표준데이터 정의 300개 아래의 개별 제공기관 파일은 정의 목록과 별개의 접근 단위입니다. 다음 수집기는 공식 정의 목록, 정의별 보고 건수, `stdFileList.do`의 모든 페이지를 순회하고 세 건수를 대조합니다.

```powershell
npm run inventory:crawl:data-go-kr-standard-members
```

제한 실행은 항상 `PARTIAL`로 기록되며 완료 판정에 쓰이지 않습니다. 파서 스모크 테스트용 환경변수는 다음과 같습니다.

```powershell
$env:DATA_GO_KR_STD_MAX_DEFINITIONS='1'
$env:DATA_GO_KR_STD_MAX_MEMBER_PAGES='2'
$env:DATA_GO_KR_STD_CONCURRENCY='2'
npm run inventory:crawl:data-go-kr-standard-members
```

전체 실행은 두 `MAX_...` 변수를 제거한 뒤 수행합니다. 원문 HTML은 실행별 gzip 파일로 보존하고, 관측 payload에는 페이지 번호나 수집 순서처럼 실행마다 달라지는 위치 정보를 넣지 않습니다.

## 공공데이터포털 검색 API 독립 열거

검색 서비스는 월간 CSV 및 포털 HTML과 독립된 대조 경로입니다. 이 API의 요청 필드 `page`는 페이지 번호가 아니라 **0-based offset**으로 동작합니다. 따라서 `size=10000`이면 `page=0,10000,20000,...`으로 호출해야 합니다.

```powershell
$env:DATA_GO_KR_SEARCH_KEY='발급받은 일반 인증키'
npm run inventory:crawl:data-go-kr-search-api
```

기본값은 FILE, API, STD를 각각 순회해 채널별 `sum`, 파싱 행 수, 고유 `detailPageUrl`, 고유 `dataType:목록ID`를 대조합니다. `DATA_GO_KR_SEARCH_GROUPING=ALL`이면 세 유형을 한 쿼리로 순회합니다. 일부 유형이나 요청만 점검할 때는 `DATA_GO_KR_SEARCH_TYPES=FILE,API`와 `DATA_GO_KR_SEARCH_MAX_REQUESTS=1`을 사용할 수 있으며, 이러한 제한 실행은 `PARTIAL`입니다.

`DATA_GO_KR_SEARCH_KEY`가 없으면 공식 `data-portal-test-key`로 응답 형식과 연결만 소규모 점검합니다. 공식 문서상 테스트키는 조건검색과 페이지네이션을 지원하지 않으므로 이 실행은 데이터 건수가 맞더라도 절대 `COMPLETE`가 되지 않습니다. 인증키는 URL, 보고서, SQLite, 원문 증거에 저장하지 않습니다.

## 공공데이터포털 API 상세 계약

`data-go-kr-api-contracts`는 하나의 coherent `data-go-kr-metadata-list` import
snapshot에 속한 API 12,061개만 부모로 받습니다. parser v4는 strict
JSON과 safe YAML 1.2 core schema를 사용하고, 잘못된 필드·미해결/순환/외부
`$ref`·자원 budget 초과를 blocker로 남기며 fail-closed 처리합니다.

각 실행은 occurrence raw gzip과 별도로 불변·정렬된
`normalized-contract-snapshot.json`을 남기고, 전체 semantic payload는
`inventory/exports/data-go-kr-api-contracts-<sha256>.jsonl`의 content-addressed
portable export로 내보냅니다. `inventory/exports/data-go-kr-api-contracts.json`은
계약 본문이 아닌 `data-go-kr-api-contract-coverage-index-v1` 상태 index이며
COMPLETE 실행에서만 stable pointer가 교체됩니다.

```powershell
npm run inventory:crawl:data-go-kr-api-contracts
npm run inventory:verify:data-go-kr-api-contract-convergence
```

수렴 검증기는 SQLite가 아닌 최신 전수·미제한 run 두 개의 보고서와
불변 snapshot을 다시 검증합니다. semantic 필드 변경과 재활성화는 모두
delta에 포함되며, 후행의 new/changed/reactivated/missing/deactivated가
모두 0일 때만 수렴합니다. 전용 HTTP 전송층은 redirect hop별로 공개 DNS
응답을 검증하고 검증된 IP 집합에만 socket lookup을 pin합니다. 이 전용
수집기는 공통 source MCP 런타임과 다르므로, 공통 런타임의 DNS
사전검사/`fetch` 경합 주의사항은 그대로 유효합니다. 세부 근거는
[`evidence/data-go-kr-api-contracts.md`](evidence/data-go-kr-api-contracts.md)에 있습니다.

## 지방행정 인허가·생활편의정보

구 `localdata.go.kr` 포털은 2026년 1월 14일 공공데이터포털로 전환되었고 2026년 4월 15일 폐쇄되었습니다. 따라서 현재 전수조사의 공식 기준은 공공데이터포털 최신 공지와 첨부 목록입니다.

```powershell
npm run inventory:crawl:localdata
```

수집기는 공식 첨부 XLSX의 지방행정 인허가 195종과 생활편의정보 14종을 읽어 각 데이터셋의 FILE/API 쌍, 총 418개 접근 단위를 만듭니다. COMPLETE 판정에는 다음 네 집합의 동시 일치가 필요합니다.

- 첨부 XLSX의 OpenAPI 209행과 FILE 209행
- 최신 공지 HTML의 OpenAPI 링크 209개
- 국가중점데이터 페이지의 인허가 195종 및 연결 FILE/API ID 390개
- 공식 월간 전체목록 CSV의 행정안전부 FILE/API exact ID 418개

파서와 PARTIAL 처리만 확인하는 제한 실행은 다음과 같습니다.

```powershell
$env:LOCALDATA_MAX_DATASETS='2'
npm run inventory:crawl:localdata
```

제한 실행은 공식 manifest 전체를 증거로 저장하더라도 일부 접근 단위만 원장에 적재하므로 항상 `PARTIAL`입니다. 전체 418개 접근 단위가 대조되면 enumeration run은 `COMPLETE`가 되지만, 업체·주소·전화번호 같은 사업장 원문은 내려받거나 raw artifact로 보존하지 않으므로 보고서의 별도 범위 상태는 `content_capture.status=PARTIAL_NOT_DOWNLOADED`입니다. 공식 메타데이터 기준 209개 FILE 배포에는 총 14,979,674행이 보고되어 있으며, 이 원문들의 행 수·스키마·다운로드 무결성 검증은 최종 MCP 완료 판정의 별도 blocker입니다.

현재 `crawl_run.status` 하나만으로는 manifest 열거 완전성과 원문 content capture 완전성을 동시에 표현할 수 없습니다. 스키마 보강 시에는 실행별 `coverage_dimension`(`ENUMERATION`, `ACCESS`, `CONTENT`)과 각 차원의 상태·보고 건수·검증 증거를 저장하는 별도 테이블 또는 `content_capture_status` 컬럼을 추가하고, 최종 완료 predicate가 두 차원을 모두 검사하도록 해야 합니다.

## 서울 열린데이터광장

서울 수집기는 서로 독립적인 세 열거 경로를 함께 사용합니다.

- 공식 접근 단위 API: `SearchOpenDataServiceList`
- 인증 없는 공식 OA-2250 Sheet 전수 메타와 화면 데이터셋 826페이지
- 매월 게시되는 `전체 공공데이터 목록 및 이용현황` XLSX

2026-07-18 실측 기준 화면 데이터셋은 8,257개이고, 접근 단위는 SHEET 7,323개, OPEN API 5,622개, FILE 1,177개, LOD 91개, CHART 1,883개, MAP 124개, LINK 334개로 총 16,554개입니다. 수집기는 각 서울 원천 URL ID와 내부 카탈로그 ID를 함께 보존하고, 공공데이터포털에서 같은 서울 URL을 참조하는 레코드를 `data_go_kr_aliases`로 연결합니다.

```powershell
$env:SEOUL_OPEN_DATA_API_KEY='발급받은 실제 인증키'
npm run inventory:crawl:seoul
```

키가 없으면 공개 `sample` 키로 공식 API의 응답 형식과 보고 총건수만 확인합니다. OA-2250 Sheet와 화면에서 16,554개를 모두 수집했더라도 실제 API 키 전수 대조가 없으므로 실행은 `PARTIAL`이며, OPEN API 체크리스트 5,622개는 `BLOCKED_AUTH`로 유지됩니다. 키 값은 요청 메모리에서만 사용하고 URL·보고서·SQLite·raw artifact에는 저장하지 않습니다.

제한 스모크는 다음과 같습니다. 제한값이 하나라도 있거나 sample 키를 쓰면 `COMPLETE`가 될 수 없습니다.

```powershell
$env:SEOUL_MAX_PAGES='1'
$env:SEOUL_SHEET_MAX_REQUESTS='1'
$env:SEOUL_API_MAX_REQUESTS='1'
$env:SEOUL_CONCURRENCY='2'
npm run inventory:crawl:seoul
npm run inventory:test:seoul
```

OA-2250 Sheet는 서비스 ID만 정렬하면 같은 데이터셋의 여러 유형이 페이지 경계에서 교환될 수 있으므로 `INF_ID`, `SRV_TYPE`, `SHORT_URL` 순으로 안정 정렬합니다. 실제 키 API는 같은 위험을 줄이기 위해 페이지마다 20행을 중첩 수집한 뒤 고유 접근 ID와 화면·Sheet의 대칭 차집합을 검사합니다.

## 한국은행 ECOS 경제통계

ECOS 수집기는 공식 `StatisticTableList`의 부모 통계표 트리를 전 페이지 순회하고, 모든 검색 가능 통계표에 대해 `StatisticItemList`를 다시 끝까지 순회합니다. 원장에는 카탈로그 분류/통계표, 표·그룹·항목·주기별 시계열 차원 항목, 표·주기별 `StatisticSearch` 오퍼레이션을 서로 다른 record type으로 적재합니다.

```powershell
$env:ECOS_API_KEY='발급받은 실제 인증키'
npm run inventory:crawl:ecos
npm run inventory:test:ecos
```

키가 없으면 공식 `sample` 키로 통계표 1페이지와 항목 1개 분기만 확인합니다. 샘플은 페이지 이동이 가능해도 인증된 전수 실행이 아니므로 항상 `PARTIAL`이며, 키 값은 URL·오류·보고서·SQLite·raw artifact에 저장하지 않습니다. 전체 판정 기준과 확인한 공식 필드는 `inventory/evidence/ecos-openapi.md`에 기록했습니다.
