# Korea Public Data Catalog MCP

![공공데이터 메타데이터 카드를 조합해 앱 설계도를 만드는 과정](docs/assets/korea-public-data-mcp-hero.png)

> GitHub 베타 `v0.2.0-beta.1` — “무엇을 만들고 싶은지” 말하면 대한민국
> 공공데이터의 이름·기관·공식 링크 후보를 찾아 조합 아이디어와 확인 순서를 제안합니다.

이 MCP는 데이터를 대신 내려받는 프로그램이 아닙니다. 질의할 때 인터넷이나 공공
API를 호출하지 않고, 실제 데이터 행·파일·실시간 값·API 키를 다루지 않습니다.
기본 베타에는 초보자가 흐름을 시험할 수 있는 **정적 메타데이터 예시 14건**만
들어 있습니다.

## 먼저 알아둘 범위

| 항목 | 베타의 의미 |
|---|---|
| 검색 가능한 14건 | 선별한 예시 수이며 대한민국 전체 공공데이터 총량이 아님 |
| 데이터명·기관·공식 URL | 후보를 찾아가기 위한 정적 참고정보 |
| 라이선스 문구 | 출처 페이지에 표시됐던 문구이며 법률 검토나 이용 승인 아님 |
| 조합 추천 | 제품 기획 초안이며 실제 결합 성공·정확성·적법성 보증 아님 |
| `network_access: false` | MCP 실행 중 외부 API와 포털을 호출하지 않음 |
| `legal_gate_passed: false` | 베타 예시는 서명된 운영용 법적 승인 릴리스가 아님 |

공식 정부 서비스가 아니며 정부·공공데이터포털·제공기관의 추천, 인증, 제휴 또는
후원을 뜻하지 않습니다. 실제 원자료를 취득·상업 이용·변경·결합·재배포하거나
개인정보를 처리하기 전에는 각 공식 페이지의 **현재** 이용조건과 필요한 법률 검토를
별도로 확인하세요.

## 3분 시작하기

요구사항은 Node.js 22.16 이상과 Git입니다.

```powershell
git clone https://github.com/obundh/korea-public-data-catalog-mcp.git
cd korea-public-data-catalog-mcp
npm ci
npm run build
npm test
```

빌드가 끝나면 MCP 실행 파일은 `dist/index.js`입니다. 터미널에서 도구를 눈으로
확인하려면 다음 명령을 사용할 수 있습니다.

```powershell
npm run inspect
```

### Claude Desktop 설정 예시

`E:\path\to\...`를 실제 절대경로로 바꾸세요.

```json
{
  "mcpServers": {
    "korea-public-data-catalog": {
      "command": "node",
      "args": [
        "E:\\path\\to\\korea-public-data-catalog-mcp\\dist\\index.js"
      ],
      "env": {
        "KOREA_PUBLIC_DATA_MODE": "beta"
      }
    }
  }
}
```

### Codex 설정 예시

`~/.codex/config.toml` 또는 신뢰한 프로젝트의 `.codex/config.toml`에 추가합니다.

```toml
[mcp_servers.korea_public_data_catalog]
enabled = true
command = "node"
args = ["E:/path/to/korea-public-data-catalog-mcp/dist/index.js"]
cwd = "E:/path/to/korea-public-data-catalog-mcp"
env = { KOREA_PUBLIC_DATA_MODE = "beta" }
startup_timeout_sec = 10.0
tool_timeout_sec = 60.0
```

설정을 저장한 뒤 MCP 클라이언트를 완전히 다시 시작하세요. 다른 stdio MCP
클라이언트도 `command=node`, `arguments=[절대경로/dist/index.js]`로 연결하면 됩니다.

더 자세한 화면별 설명은 [초보자 안내서](docs/BEGINNER-GUIDE.md)에 있습니다.

## 바로 써 볼 프롬프트

가장 먼저 범위를 확인하세요.

> 현재 검색 가능한 데이터는 몇 건이고, 그 숫자가 대한민국 전체 공공데이터
> 총량인지 구분해서 설명해 줘. 외부 API는 호출하지 마.

그다음 만들고 싶은 것을 말하면 됩니다.

> 서울에서 아이 키우기 좋은 동네를 비교하는 서비스를 만들고 싶어. 어린이집,
> 학교, 공원, 병원, 대기질, 주택가격 데이터 후보를 찾아서 조합 순서, 빠진 항목,
> 공식 확인 링크와 주의점을 초보자도 알게 설명해 줘. 실제 값을 조회했다고 말하지 마.

또는 재난 대시보드를 설계할 수 있습니다.

> 침수 대응 대시보드를 만들고 싶어. 침수 기록, 강수량, 배수시설, 대피소, 인구
> 후보를 조합해 화면과 데이터 흐름을 설계해 줘. 후보 지역이 다르면 억지로
> 추천하지 말고, 결합 키를 모르면 모른다고 표시해 줘.

### 예상되는 답의 형태

베타는 다음처럼 답하도록 설계되어 있습니다.

- `서울특별시_공원(공원율) 통계` 같은 후보명, 제공기관, 공식 `data.go.kr` 링크
- 어떤 요구와 제목·분류가 연결됐는지에 대한 추천 이유
- 현재 예시에 없는 요구를 `unmet_needs`로 분리
- 스키마와 공통 키를 확인하지 못했으면 `NO_VERIFIED_KEY`와 `PARTIAL` 표시
- 공식 페이지에서 현재 게시 상태·라이선스·인증·스키마를 확인하는 다음 단계
- `DOWNSTREAM_DATA_CLEARANCE_REQUIRED`와
  `NO_DOWNSTREAM_DATA_USE_AUTHORIZATION` 경고
- 정적 참고정보, 비보증, 비공식 서비스라는 `PUBLIC_BETA_ADVISORY_V1`
- AI 클라이언트가 결과를 재서술할 때 적용되는 AI 생성 고지·표시를 확인하라는 안내

버스 도착시간, 오늘 미세먼지, 현재 병상처럼 실제 값이 필요한 질문에는 이 MCP만으로
답할 수 없습니다.

## 포함한 베타 예시

2026-07-19에 공식 공공데이터포털 landing page를 다시 열어 본 14개 항목의 최소
메타데이터만 코드에 포함했습니다. 교통·공원·보육·의료·대기질·주택가격·침수·
배수시설·기상·대피시설·학교·약국·주차장·생활인구 분야를 다룹니다.

원문 설명, 데이터 파일, API 응답 샘플, 필드 스키마, 결합 키, 인증키는 포함하지
않았습니다. 지역 범위는 제목이나 제공기관으로 추정한 경우가 있어 결과에 불확실성으로
표시됩니다. 페이지가 바뀌거나 폐기되어도 자동 갱신되지 않으므로 공식 링크에서 다시
확인해야 합니다.

## 공개 도구 7개

| 도구 | 하는 일 |
|---|---|
| `get_inventory_coverage_status` | 현재 채널·기준일·예시 수·전체 총량 아님을 확인 |
| `list_public_data_sources` | 현재 로컬 카탈로그의 출처 범위를 확인 |
| `search_public_datasets` | 주제·지역·기관·형식으로 이름과 링크 후보 검색 |
| `get_public_dataset_details` | 후보 하나의 공개 메타데이터와 blocker 확인 |
| `recommend_data_combination` | 목표에 맞는 후보 조합과 미충족 요구 제안 |
| `design_public_data_product` | 구성요소·데이터 흐름·검증·갱신 절차 설계 |
| `check_combination_feasibility` | 선택한 후보의 메타데이터상 조합 가능성 점검 |

숨은 `call_api` 도구는 없습니다. 공개 build에는 레거시 수집기, 대형 내부 카탈로그,
원문 증거, SQLite DB, 비밀 키가 포함되지 않습니다.

## 안전장치

- 모든 성공 응답에 참고용·비보증·비법률자문·비공식·무실시간 조회 고지를 붙입니다.
- 대한민국 전체 총량 또는 완전성을 주장하지 않습니다.
- 주민등록번호, 이메일, 전화번호, API 키, 토큰, 비밀번호, private key 형태의 입력을
  MCP 도구 경계에서 거부합니다.
- 검색의 원문 `query`와 설계의 원문 `goal`을 응답에 그대로 되돌리지 않습니다.
- 베타의 모든 필드 스키마와 결합 키는 미검증으로 취급합니다.
- `production` 모드에서 서명 릴리스 검증이 실패하면 베타나 내부 DB로 몰래
  우회하지 않고 fail-closed 합니다.

정규식 차단은 완벽하지 않습니다. 애초에 프롬프트에 개인정보, 상세주소, 비밀값,
기관 내부 자료를 넣지 마세요. MCP 클라이언트나 LLM 운영자가 별도 로그를 남길 수
있으므로 그 서비스의 보관·학습 정책도 확인해야 합니다.

## 베타와 production 모드

기본값은 `KOREA_PUBLIC_DATA_MODE=beta`입니다. 저장소에 함께 들어 있는 14건만
네트워크 없이 사용합니다.

`KOREA_PUBLIC_DATA_MODE=production`은 별도 운영자가 권리·개인정보 판정, 독립 승인,
철회 목록, 만료시각과 Ed25519 서명을 갖춘 외부 릴리스를 준비했을 때만 사용합니다.
설정 하나라도 틀리면 검색과 건수를 차단합니다. 운영 릴리스 생성·검증 절차는
[법적 안전 설계](LEGAL-SAFETY.md)에 기록되어 있습니다.

## 배포와 라이선스

- 현재 배포 채널은 이 GitHub 베타입니다.
- npm 패키지는 아직 공개하지 않으며 `private: true`와 `prepublishOnly` 차단을
  유지합니다.
- 프로젝트 코드는 [MIT License](LICENSE)입니다.
- MIT는 링크된 공공데이터, 제공기관 문서·상표·로고·제3자 자료의 권리를 부여하지
  않습니다. 각 원자료의 현행 조건은 별도로 적용됩니다.
- 표지는 생성형 이미지이며 정부 화면이나 인증물이 아닙니다. 생성 과정은
  [이미지 안내](docs/IMAGE-ASSET.md)를 참고하세요.

## 개발 검증

```powershell
npm run check
npm test
npm run inventory:check
npm run inventory:test:legal-compliance
npm pack --dry-run --json --ignore-scripts
```

내부 대형 인벤토리는 공개 베타 레코드 수에 포함하지 않으며 Git에도 게시하지
않습니다. 공개 경계 검사는 DB·raw evidence·secret·legacy catalog가 추적되는 것을
차단합니다.

## 문서와 신고

- [처음 사용하는 사람을 위한 안내서](docs/BEGINNER-GUIDE.md)
- [법적 안전 설계](LEGAL-SAFETY.md)
- [개인정보 설계](PRIVACY.md)
- [권리·개인정보 정정 및 차단](TAKEDOWN.md)
- [보안·민감정보 신고](SECURITY.md)
- [고지사항](NOTICE.md)

일반 버그와 공개 메타데이터 정정은 GitHub Issues를 이용하세요. 비밀값·개인정보·
보안 취약점은 공개 이슈에 쓰지 말고 GitHub의 비공개 취약점 신고를 사용하세요.
