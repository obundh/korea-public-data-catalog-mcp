# 법적 안전성 설계 및 출시 정책

기준일은 2026-07-19(KST)입니다. 이 문서는 제품의 보수적인 엔지니어링 정책이며
개별 데이터셋에 대한 법률의견이나 법적 무위험 보증이 아닙니다. 실제 원자료를
처리하는 호스팅·상업 서비스나 고위험 의사결정 제품을 출시하기 전에는 운영 주체,
배포 방식과 사용 데이터에 맞춘 국내 전문가 검토가 필요할 수 있습니다.

## 현재 배포 상태

- GitHub에는 `v0.2.0-beta.1` 로컬 stdio 코드 베타를 공개합니다. 코드는 MIT이며
  npm 게시와 공용 호스팅 서비스는 `private`·`prepublishOnly`로 계속 차단합니다.
- 기본 `beta` 모드는 공공데이터포털 공식 landing page로 연결하는 최소 사실
  메타데이터 예시 14건만 사용합니다. 원문 설명·원자료·스키마·결합 키·인증정보는
  포함하지 않으며 `legal_gate_passed: false`, `REFERENCE_CANDIDATES_ONLY`로 표시합니다.
- 출처에 표시됐던 라이선스 문구는 후보 확인을 돕는 정보일 뿐 권리 승인이나 법률
  판정이 아닙니다. 모든 항목은 현행 조건·게시 상태·제3자 권리를 다시 확인해야 합니다.
- 내부 `canonical-metadata-snapshot-v1`과 1,287,833개 projection은 개발·마이그레이션
  자료이며 GitHub 베타, 공개 build 또는 npm payload에 포함하지 않습니다.
- `production` 모드는 아래의 권리·개인정보·서명 게이트를 통과한 외부 릴리스만
  허용합니다. 검증 실패 시 beta 또는 내부 DB로 자동 우회하지 않고 fail-closed 합니다.
- `approveDrift`는 데이터 변경률만 승인할 수 있으며 production 법적 게이트를
  우회할 수 없습니다.

## 제품 경계

공개 MCP는 데이터의 존재와 공식 취득 경로를 안내하는 정적 메타데이터 도구입니다.

- 요청 시 공공 API 또는 실제 데이터 행을 조회하지 않습니다.
- 공개 메인 MCP는 정적 도구 7개만 노출합니다. 레거시 `call_api` 실행 파일과
  소스별 원문 카탈로그는 공개 build와 npm payload에서 제외합니다.
- 중앙 API 키를 보유·공유하지 않습니다. 향후 호출 기능이 생겨도 이용자별 키만
  프로세스 환경에 주입하며 DB·로그·응답에 저장하지 않습니다.
- 원본 PDF, 이미지, 포털 UI, 매뉴얼 전체, 샘플 데이터 행을 재배포하지 않습니다.
- 공식 기관이 운영하거나 후원하는 서비스로 표시하지 않습니다.
- 생성형 AI가 MCP 결과를 재서술해 서비스하면 AI 기반 서비스임을 사전에 고지하고
  결과에도 표시해야 합니다.

## 권리 판정

`.go.kr` 도메인, 공공기관 명칭, `공공데이터`, 자유형식 라이선스 문자열만으로
자유이용을 추정하지 않습니다. 판정은 정확한 observation payload hash와 공식 약관
근거의 URL·수집시각·artifact hash·선택 영역 hash에 결합합니다. payload 또는 약관
근거가 바뀌거나 검토기한이 지나면 자동으로 `UNKNOWN`으로 돌아갑니다.

snapshot 전체의 단일 `PASS` 값이나 DB 안에 함께 저장된 자기 선언은 권리 근거로
인정하지 않습니다. 공개 gate는 `PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1` 평가 방식,
`RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1` 투영 방식, 전체 공개 레코드와 평가
레코드의 정확한 수 일치, snapshot content hash, legal attestation hash와 공용
`legal_contact_uri`가 모두 있어야 합니다. 각 레코드는 다시 observation payload hash,
표준 license code hash, 안전하게 재구성한 record hash, 공식 약관 URL·artifact 실제
파일 hash·선택 byte 범위와 선택문 hash, 검토·만료시각과 일치해야 합니다.

출처 단위의 포괄 승인은 공개 투영에 사용하지 않습니다. 공개 후보는 현재 payload에
대한 개별 판정이어야 하며, 그 canonical decision hash에 결박된 서로 다른 검토자와
서로 다른 Ed25519 키의 승인 2개가 필요합니다. 승인 키가 미등록·만료·폐기되었거나,
서명·역할·검토시각·정책 버전 중 하나라도 맞지 않으면 해당 레코드는 0건으로
투영됩니다.

| 상태 | 공개 검색 | 자동 추천·결합 | 설명·스키마 공개 |
|---|---|---|---|
| `VERIFIED_OPEN` | 가능 | 개인정보 게이트 통과 시 가능 | 허용 범위만 가능 |
| `VERIFIED_CONDITIONAL` | 조건·출처와 함께 가능 | 기본 `PARTIAL` 또는 제외 | 조건 범위만 가능 |
| `UNKNOWN` | 최소 tombstone과 공식 링크만 | 금지 | 금지 |
| `RESTRICTED` / `WITHDRAWN` | 최소 tombstone만 | 금지 | 금지 |
| 제3자 권리 포함 | 공식 링크와 경고만 | 별도 허락 전 금지 | 금지 |

위 표의 “자동 추천·결합”은 메타데이터 후보 탐색과 설계만 뜻합니다. 결과에는 항상
`DOWNSTREAM_DATA_CLEARANCE_REQUIRED`와 `NO_DOWNSTREAM_DATA_USE_AUTHORIZATION`가
붙으며, 실제 API·파일 취득, 상업 이용, 가공, 데이터 결합, 개인정보 처리의 적법성을
허가하지 않습니다. 실제 구현 전에는 당시 제공기관 조건과 별도 법률 검토가 필요합니다.

상업 서비스 기본값은 가장 보수적인 조건입니다. 공공누리 2·4유형은 비상업 조건,
3·4유형은 변경금지 조건 때문에 설명문 자동 요약·번역·재작성에 사용하지 않습니다.
AI유형은 AI 학습 목적의 별도 허락일 수 있으므로 RAG/MCP 재배포 허락으로 자동
해석하지 않습니다. 모든 공개 응답에는 프로젝트 정책상 기관명과 공식 URL을
출처로 표시합니다.

## 개인정보·비밀정보

- 실제 데이터 행과 샘플값은 수집하지 않습니다.
- 메타데이터의 이메일, 직통전화, 주민등록번호, 담당자명 표기, 인증정보 패턴은
  공개 전 제거합니다. 사용자 입력의 주민등록번호, 이메일, 전화번호, API 키·토큰·
  비밀번호·private key 형태도 도구 경계에서 원문 반사 없이 거부합니다.
- 외국인등록번호, 여권번호, IP·MAC·UUID, JWT·세션·쿠키 식별자와 위치·건강·생체·
  유전·정치·종교·성생활 등 민감 범주를 나타내는 schema도 차단 대상으로 봅니다.
- 개인정보 가능성이 있는 필드명은 값으로 취급하지 않고 위험 신호로 기록하며,
  검토 전 자동 추천에서 제외합니다.
- 자연어 질의 로그는 기본적으로 저장하지 않습니다. 운영자가 로그를 켜려면 저장
  전 비밀·개인정보 제거, 목적·보유기간·파기, 접근통제, 처리방침을 먼저 갖춰야 합니다.
- raw artifact는 신규 저장 즉시 `QUARANTINED/PENDING` 상태가 되며 PII·secret 검사와
  보존 판정 전에는 공개 artifact 또는 약관 근거로 사용할 수 없습니다.

## 수집 정책

- 공식 전체 메타데이터 다운로드·문서화 API·공식 목록을 우선합니다.
- 로그인, CAPTCHA, 접근통제, 기술적 보호조치를 우회하지 않습니다.
- 포털별 정확한 allowlist, 낮은 동시성, 재시도 상한, 요청 간격을 적용합니다.
- 서비스키·세션·계정을 공유하지 않고 제공기관별 승인·트래픽 제한을 준수합니다.
- robots 정책은 법적 허락의 대체물이 아니지만 운영자 의사와 서버 안정성 신호로
  함께 확인합니다.
- 웹 페이지 수집은 정확한 `/robots.txt` 근거와 `ALLOWED` 판정을 요구합니다. 공식
  문서화 API 또는 공식 대량다운로드처럼 robots 적용 대상이 아닌 접근은 URL 형태나
  `.go.kr` 도메인으로 추론하지 않습니다. 사람이 `OFFICIAL_API` 또는
  `OFFICIAL_BULK_DOWNLOAD`로 명시하고, 실제 보관 파일의 해시·공식 URL·수집시각에
  결박된 자동 접근 정책 근거와 2인의 Ed25519 승인을 갖춘 경우에만
  `NOT_APPLICABLE_EVIDENCED`로 처리합니다. 이 상태도 법적 이용허락을 뜻하지 않습니다.
- 공개 페이지라는 사실만으로 자동 수집을 허용하지 않습니다. 각 출처에는 수집 목적,
  허용 범위, 자동 접근 허용 여부, 당시 약관·robots 근거, 검토기한을 결박한 별도
  `source_collection_authorization` 판정이 필요합니다. 미확인·조건 불충족 출처의
  신규 수집과 공개 투영은 중단합니다.

## 비우회 출시 게이트

새 snapshot은 다음 조건을 모두 만족해야 게시할 수 있습니다.

1. 모든 공개 레코드에 payload hash와 결합된 권리·개인정보 판정이 있다.
2. `UNKNOWN`, 제한·철회, 제3자 권리, stale·상충 근거는 공개 설명·FTS·`record_json`에 없다.
3. 공개 문자열에 개인정보·인증정보가 없고 실제 데이터 값 미수집 불변식이 확인된다.
4. 출처 기관, 공식 landing URL, 이용조건, 확인일, 의무사항을 응답할 수 있다.
5. raw artifact는 공개 release와 npm package에 포함되지 않는다.
6. legal suppression/takedown denylist와 policy hash가 snapshot pointer에 결합된다.
7. 데이터 변경이 0건이어도 약관·권리·삭제요청 상태가 변하면 재검토한다.
8. 운영자명, 공용 법무·개인정보 연락 URI, 처리방침, 이용약관을 배포 환경에 설정한다.
9. 각 권리 결정에 독립된 2인의 유효한 Ed25519 승인이 있다.
10. 안전 JSONL·attestation·검색 DB·denylist가 하나의 외부 서명 release manifest에
    결박되고 `current-legal.json`의 단조 증가 sequence와 최소 허용 sequence를 통과한다.
11. 공개 저장소·Docker·npm 경계 감사가 raw DB, 증거, 비밀, 레거시 카탈로그의 포함을
    거부한다.
12. 서명 배포기는 `KOREA_PUBLIC_DATA_RIGHTS_APPROVAL_KEYRING`을 다시 읽고 권리 승인과
    출처 수집 승인에 기록된 정책 버전, keyring SHA-256, 독립 승인 임계값을 그 외부
    신뢰 설정과 각각 대조한다. 누락·불일치 후보에는 배포 서명을 만들지 않는다.
13. 방출된 권리 판정과 출처 수집 승인의 가장 이른 재검토 시각을
    `legal_valid_until`로 snapshot·검색 DB·서명 release에 결박한다. 해당 시각에
    도달하면 이미 실행 중인 런타임도 검색·상세·추천·건수를 모두 fail-closed한다.

현재 운영 원장의 raw artifact 37,042건은 모두 `INTERNAL`이며 PII·secret 검사가
`PENDING`인 격리 상태입니다. 이는 안전 판정 완료가 아니라 공개 금지 상태입니다.
검사와 보존·삭제 결정을 통과하기 전에는 약관 근거나 공개 artifact로 승격하지 않습니다.

현재 1,287,833개 projection의 license 문자열 분포와 수동 검토 순서는 저장소 내부
`inventory/legal-rights-baseline-2026-07-19.md`에 기록하며 공개 package에는
원장 자료와 함께 포함하지 않습니다.

## 삭제·이의제기

GitHub 베타의 공개 메타데이터 정정은 저장소의 이슈 양식으로, 개인정보·비밀값·
취약점이 포함된 신고는 GitHub 비공개 취약점 신고로 받습니다. 공개 이슈에는 민감한
증거를 올리지 않습니다. 자세한 절차는 [TAKEDOWN.md](TAKEDOWN.md)를 따릅니다.

별도 production 서비스를 운영할 때는 개인 담당자 주소가 아닌 배포 환경의 공용
`legal_contact_uri`가 필요합니다. 요청이 접수되면 대형 index를 다시 만들기 전에도
작은 서명·해시 결합 denylist로 검색·추천·상세 노출을 먼저 중단하고, 근거를 검토한
뒤 유지·정정·삭제·법적 보존을 결정합니다. 연락 URI가 설정되지 않은 production
배포는 출시 조건을 충족하지 않습니다.

## 공식 근거

- [공공데이터의 제공 및 이용 활성화에 관한 법률](https://law.go.kr/LSW/lsInfoP.do?ancYnChk=0&lsId=011895)
- [공공데이터법 제17조](https://www.law.go.kr/lsLawLinkInfo.do?chrClsCd=010202&lsJoLnkSeq=900121082)
- [공공데이터법 제28조](https://www.law.go.kr/LSW/lsLawLinkInfo.do?chrClsCd=010202&lsJoLnkSeq=900120745)
- [저작권법](https://www.law.go.kr/LSW/lsInfoP.do?ancYnChk=0&lsId=000798)
- [저작권법 제93조(데이터베이스제작자의 권리)](https://www.law.go.kr/lsLinkCommonInfo.do?chrClsCd=010202&lsJoLnkSeq=1029423451)
- [공공누리 유형 및 이용조건](https://www.kogl.or.kr/info/license.do)
- [개인정보 보호법 제15조](https://law.go.kr/LSW/lsLinkCommonInfo.do?chrClsCd=010202&lsJoLnkSeq=1020398929)
- [개인정보 보호법 제16조](https://www.law.go.kr/LSW/lsLawLinkInfo.do?chrClsCd=010202&lsJoLnkSeq=900079387)
- [개인정보보호위원회 공개된 개인정보 처리 안내](https://www.pipc.go.kr/np/cop/bbs/selectBoardArticle.do?bbsId=BS074&mCode=C020010000&nttId=10362)
- [공공데이터포털 이용정책·약관](https://www.data.go.kr/ugs/selectPortalPolicyView.do)
- [인공지능기본법 제31조](https://www.law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1031810721)
