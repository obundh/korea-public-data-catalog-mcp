# Claude 연결 안내

> 공개 원격 서버: `v0.4.0-beta.1` · 로컬 Desktop Extension: `v0.3.0-beta.2` · 기본 모드: `catalog`

가장 쉬운 방법은 이미 배포된 공개 HTTPS 서버를 Claude Custom Connector로 추가하는
것입니다. 설치가 필요 없으며 Claude 웹·Desktop에서 같은 원격 MCP를 사용할 수
있습니다. 개발자나 로컬 실행을 원하는 사용자를 위해 stdio 방식도 유지합니다.

## 1. 추천: 공개 원격 Custom Connector

### 사전입력 링크로 추가

Claude에 로그인한 브라우저에서 다음 링크를 엽니다.

[Claude에 Korea Public Data Catalog 추가](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Korea+Public+Data+Catalog&connectorUrl=https%3A%2F%2Fkorea-public-data-catalog-mcp-production.up.railway.app%2Fmcp)

1. 이름이 **Korea Public Data Catalog**인지 확인합니다.
2. URL이 아래 공개 HTTPS 주소와 정확히 같은지 확인합니다.
3. **Add**, **추가** 또는 이에 해당하는 확인 버튼을 누릅니다.
4. 새 채팅에서 Connectors 메뉴를 열어 이 Connector를 켭니다.
5. [연결 확인 프롬프트](#7-연결-확인-프롬프트)를 실행합니다.

```text
https://korea-public-data-catalog-mcp-production.up.railway.app/mcp
```

화면 이름은 Claude 버전에 따라 `Settings → Connectors` 또는
`Customize → Connectors → Add custom connector`처럼 조금 다를 수 있습니다. 이
서버는 인증 없이 사용하는 읽기 전용 공개 베타입니다. 주민등록번호, 상세주소,
개인 연락처, API 키, 비밀번호와 기관 내부자료는 프롬프트에 넣지 마세요.

### 주소를 직접 입력

사전입력 링크가 열리지 않으면 Custom Connector 추가 화면에서 다음 값을 넣습니다.

```text
Name: Korea Public Data Catalog
Remote MCP URL: https://korea-public-data-catalog-mcp-production.up.railway.app/mcp
```

`/mcp`까지 포함해야 합니다. GitHub 저장소 주소, 서버 루트, `/health`, `localhost`,
로컬 파일 경로와 `node dist/index.js` 명령은 Connector URL이 아닙니다.

저장소 관리자가 같은 사전입력 링크를 재생성하려면 다음 명령을 사용합니다. 이 npm
명령은 `scripts/print-claude-install-link.mjs`를 실행합니다.

```powershell
npm run claude:install-link -- https://korea-public-data-catalog-mcp-production.up.railway.app/mcp
```

## 2. 로컬 대안: Claude Desktop `.mcpb` 설치

공개 서버를 통하지 않고 자신의 PC에서 실행하려는 사용자에게 가장 간단한 로컬
방법입니다.

1. [v0.3.0-beta.2 릴리스](https://github.com/obundh/korea-public-data-catalog-mcp/releases/tag/v0.3.0-beta.2)을
   열고 `korea-public-data-catalog-mcp-v0.3.0-beta.2.mcpb`를 내려받습니다.
2. `.mcpb`를 더블클릭하거나 Claude Desktop 창으로 드래그합니다.
3. 위 방법이 동작하지 않으면
   `Settings → Extensions → Advanced settings → Install Extension…`을 열어 파일을
   선택합니다.
4. 설치를 승인한 뒤 새 채팅을 열고 `+ → Connectors`에서
   **Korea Public Data Catalog**를 선택합니다.
5. 아래의 범위 확인 프롬프트로 동작을 확인합니다.

이 Extension은 Windows와 macOS용으로 포장한 서명되지 않은 직접 배포 베타입니다.
설치 승인 경고가 나올 수 있으며, 릴리스에 함께 첨부된 `.sha256` 파일과 다운로드한
`.mcpb`의 SHA-256을 비교한 뒤 설치할 수 있습니다.

```powershell
Get-FileHash .\korea-public-data-catalog-mcp-v0.3.0-beta.2.mcpb -Algorithm SHA256
Get-Content .\korea-public-data-catalog-mcp-v0.3.0-beta.2.mcpb.sha256
```

Release에 `.mcpb`가 첨부되지 않은 버전은 아래 소스 설치 방법을 사용하세요. GitHub
Release 파일로 직접 배포하는 확장은 자동 업데이트되지 않습니다. 새 버전이 나오면
새 `.mcpb`를 내려받아 수동으로 다시 설치해야 합니다.

`.mcpb` 설치 후 채팅의 `+ → Connectors`에 나타나는 항목은 **로컬 Desktop
Extension**입니다. Claude.ai 웹 설정의 Custom Connector와는 이름만 비슷할 뿐 다른
기능입니다.

## 3. 로컬 대안: Claude Code 저장소 설정으로 연결

저장소 루트의 `.mcp.json`에 프로젝트 범위 stdio 서버가 이미 정의되어 있습니다.
따라서 별도 `claude mcp add` 명령과 절대경로 입력 없이 다음 순서로 시작할 수
있습니다. Node.js 22.16 이상, Git과 로그인된 Claude Code CLI가 필요합니다.

```powershell
git clone https://github.com/obundh/korea-public-data-catalog-mcp.git
cd korea-public-data-catalog-mcp
npm ci
npm run build
npm test
claude
```

Claude Code가 처음 묻는 저장소(workspace) 신뢰를 확인하고, 이어서 프로젝트 MCP
사용을 승인합니다. 세션 안에서 다음 명령을 실행합니다.

```text
/mcp
```

`korea-public-data-catalog`와 7개 도구가 보이면 연결된 것입니다. `.mcp.json`은
`${CLAUDE_PROJECT_DIR:-.}/dist/index.js`를 사용하므로 저장소를 다른 위치에 복제해도
루트에서 `claude`를 실행하면 작동합니다. 이 프로젝트 설정은 이 저장소 안에서만
적용됩니다.

승인을 실수로 거부했다면 Claude Code를 종료한 뒤 저장소 루트에서 다음 명령으로
프로젝트 MCP 승인 선택을 초기화하고 다시 실행합니다.

```powershell
claude mcp reset-project-choices
claude
```

## 4. Claude Code: 모든 프로젝트에서 사용

어느 작업 폴더에서나 같은 MCP를 쓰고 싶을 때만 사용자 범위로 별도 등록합니다.
먼저 위와 같이 저장소를 빌드하고 예시 경로를 실제 절대경로로 바꾸세요.

```powershell
claude mcp add --transport stdio --scope user korea-public-data-catalog -- node "E:\absolute\path\korea-public-data-catalog-mcp\dist\index.js"
claude mcp list
claude mcp get korea-public-data-catalog
```

명령 형식은 `claude mcp add [options] <name> -- <command> [args...]`입니다. 모든
옵션은 서버 이름 앞에, Node 명령과 경로는 `--` 뒤에 둡니다.

macOS 예시:

```bash
claude mcp add --transport stdio --scope user korea-public-data-catalog -- node "/absolute/path/korea-public-data-catalog-mcp/dist/index.js"
claude mcp list
```

등록을 지우려면 다음 명령을 사용합니다.

```powershell
claude mcp remove korea-public-data-catalog
```

## 5. Claude Desktop: 소스에서 수동 연결

`.mcpb`를 사용하지 않고 개발 중인 소스를 직접 실행하려면 먼저 저장소를 빌드합니다.

```powershell
git clone https://github.com/obundh/korea-public-data-catalog-mcp.git
cd korea-public-data-catalog-mcp
npm ci
npm run build
npm test
```

Claude Desktop에서 `Settings → Developer → Edit Config`를 엽니다. 설정 파일의 일반적
위치는 다음과 같습니다.

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

기존 `mcpServers`가 있다면 파일을 통째로 덮어쓰지 말고 아래 항목만 병합합니다.

### Windows

```json
{
  "mcpServers": {
    "korea-public-data-catalog": {
      "command": "node",
      "args": [
        "E:\\absolute\\path\\korea-public-data-catalog-mcp\\dist\\index.js"
      ]
    }
  }
}
```

Windows JSON에서는 경로의 역슬래시를 `\\`로 두 번 적어야 합니다.

### macOS

```json
{
  "mcpServers": {
    "korea-public-data-catalog": {
      "command": "node",
      "args": [
        "/absolute/path/korea-public-data-catalog-mcp/dist/index.js"
      ]
    }
  }
}
```

저장한 뒤 Claude Desktop을 창만 닫지 말고 완전히 종료한 다음 다시 실행합니다.

## 6. 원격 방식과 로컬 방식의 차이

| 구분 | 공개 원격 Custom Connector | 로컬 `.mcpb`·stdio |
|---|---|---|
| 초보자 추천 | **예** | 개발·오프라인 실행용 |
| 설치 | 링크 확인 후 추가 | 파일 설치 또는 Node.js 빌드 |
| 실행 위치 | 공개 Railway 서버 | 사용자 PC |
| 업데이트 | 관리자가 서버에 배포 | 새 `.mcpb` 설치 또는 다시 빌드 |
| 카탈로그 | 2026-06-30 정적 96,056건 | 같은 정적 96,056건 |
| 외부 공공 API 호출 | 없음 | 없음 |
| 도구 권한 | 읽기 전용 7개 | 읽기 전용 7개 |

원격 방식도 질문할 때 공공데이터포털을 실시간으로 조회하지 않습니다. 배포 서버에
포함된 정적 스냅샷에서 데이터 **종류와 공식 확인 경로**를 찾습니다. 서버 점검이나
호스팅 장애 때는 잠시 연결되지 않을 수 있으며, 로컬 방식은 공개 서버에 의존하지
않는 대신 사용자가 설치와 업데이트를 관리해야 합니다.

두 방식 모두 실제 원자료 값, 최신 API 응답, 검증된 스키마나 결합 키를 제공하지
않습니다. 응답은 탐색·기획을 위한 참고자료이며, 실제 이용 전에 공식 URL에서 현재
게시 상태와 이용조건을 확인해야 합니다.

공식 안내:

- [Claude Code MCP 연결](https://code.claude.com/docs/en/mcp)
- [Claude Desktop 로컬 MCP 시작하기](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)
- [Desktop Extension MCPB 만들기](https://claude.com/docs/connectors/building/mcpb)
- [Claude 사용자 지정 원격 Connector 시작하기](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [MCP 로컬 서버 연결](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

## 7. 연결 확인 프롬프트

### 범위 확인

> Korea Public Data Catalog MCP의 coverage 도구를 사용해 현재 스냅샷 기준일과 검색
> 가능한 건수를 알려줘. CSV 파싱 건수, 출처 페이지 보고 건수, 차이를 구분하고 어느
> 것도 대한민국 전체 공공데이터 총량이라고 말하지 마.

정상 응답의 핵심 값은 다음과 같습니다.

- 스냅샷 기준일: `2026-06-30`
- 엄격 파싱 건수: `96,056`
- 출처 페이지 보고 건수: `87,581`
- 차이: `8,475`
- 국가 총량 여부: `false`
- 질의 중 네트워크 접근: `false`

### 검색 확인

> 전기차 충전소 관련 공공데이터 후보를 찾아 데이터명, 제공기관, 제공 형식, 공식
> URL을 보여줘. 실제 충전기 상태나 값을 조회하지는 마.

### 조합 추천 확인

> 고령자를 위한 무더위 쉼터 지도를 기획하고 싶어. 쉼터, 폭염·기상, 인구, 의료기관
> 관련 데이터 후보를 찾아 함께 검토할 순서와 원자료에서 확인할 결합 조건을 설명해
> 줘. 메타데이터만으로 검증하지 못한 것은 추측하지 마.

설치 확인 이후 바로 복사해 쓸 수 있는 8개 프롬프트와 실제 출력 기반 대표 답변은
[프롬프트와 응답 예시](PROMPT-EXAMPLES.md)를 참고하세요.

## 8. 문제 해결

### Claude Code에 서버가 보이지 않습니다

1. 저장소 루트에서 `claude`를 실행했는지와 `.mcp.json`이 있는지 확인합니다.
2. `npm run build`를 다시 실행하고 `dist/index.js`가 생겼는지 확인합니다.
3. Claude Code 세션 안에서 `/mcp`를 열어 프로젝트 서버 승인 상태를 확인합니다.
4. 승인을 거부했다면 `claude mcp reset-project-choices`를 실행하고 다시 승인합니다.
5. 사용자 범위로 등록했다면 `claude mcp list`와
   `claude mcp get korea-public-data-catalog`로 절대경로를 확인합니다.

### 설치한 Desktop Extension이 보이지 않습니다

1. `Settings → Extensions`에서 **Korea Public Data Catalog**가 설치·활성 상태인지
   확인합니다.
2. Claude Desktop을 완전히 종료한 뒤 다시 실행합니다.
3. 새 채팅의 `+ → Connectors`에서 도구를 선택합니다.
4. 파일이 손상됐거나 이전 버전이면 [GitHub Releases](https://github.com/obundh/korea-public-data-catalog-mcp/releases)에서
   새 `.mcpb`를 내려받아 다시 설치합니다.

GitHub Release로 직접 설치한 확장은 자동 갱신되지 않습니다. 새 릴리스의 bundle을
수동으로 다시 설치해야 합니다.

### Claude Desktop에서 `spawn node ENOENT`가 나옵니다

GUI 앱이 터미널의 `PATH`를 보지 못하는 경우입니다. PowerShell에서 다음 명령으로
Node 경로를 확인합니다.

```powershell
(Get-Command node).Source
```

그 결과를 설정의 `command`에 넣습니다. 예:

```text
"command": "C:\\Program Files\\nodejs\\node.exe"
```

### JSON 설정 오류가 납니다

- 마지막 속성 뒤의 불필요한 쉼표를 제거합니다.
- Windows 경로의 `\`를 `\\`로 작성했는지 확인합니다.
- 기존 JSON을 덮어쓰지 말고 하나의 `mcpServers` 객체 안에 서버 항목을 합칩니다.
- 저장 후 Claude Desktop을 완전히 종료하고 다시 실행합니다.

### 서버는 연결됐지만 검색 결과가 없습니다

- 너무 긴 문장 대신 핵심 검색어와 지역·기관 필터를 나눠 시도합니다.
- 특정 원자료가 포털에 존재하지 않는다는 뜻이 아니라 2026-06-30 스냅샷에서 해당
  검색 조건으로 찾지 못했다는 뜻입니다.
- 먼저 coverage 프롬프트로 전체 카탈로그가 로드됐는지 확인합니다.

### 최신 값이나 API 응답을 요청했는데 답이 나오지 않습니다

정상 동작입니다. 이 MCP는 데이터 종류와 공식 경로를 찾는 정적 라우터입니다. 현재
값이 필요하면 추천된 공식 페이지에서 원자료나 API 이용 방법을 별도로 확인해야
합니다.

### 웹 Connector 입력란에 무엇을 넣어야 하나요?

다음 주소를 그대로 넣습니다.

```text
https://korea-public-data-catalog-mcp-production.up.railway.app/mcp
```

`/mcp`가 빠지지 않았는지, 앞뒤에 공백이나 따옴표가 붙지 않았는지 확인하세요.
GitHub URL이나 `localhost`를 넣으면 연결되지 않습니다. 계속 실패하면 잠시 뒤 다시
시도하고, 로컬 대안이 필요하면 `.mcpb` 또는 Claude Code 설정을 사용하세요.

## 9. 릴리스 관리자: Desktop Extension 만들기

일반 사용자는 이 절차를 실행할 필요가 없습니다. 릴리스 관리자는 저장소의 전용
staging 스크립트를 사용합니다.

```powershell
npm ci
npm run build
npm run desktop:pack
```

`desktop-extension/manifest.json`을 template으로 사용해 버전이 포함된 `.mcpb`와
`.sha256` 파일을 `artifacts/`에 만듭니다. 생성된 bundle을 검증한 뒤 GitHub Release에
두 파일을 첨부합니다.

저장소 루트에서 `mcpb pack .`을 직접 실행하거나 저장소 전체를 `.mcpb`로 압축하지
마세요. 전용 `desktop:pack`은 공개 runtime JavaScript, 정적 catalog, 최소 문서와
production 의존성만 임시 staging 디렉터리에 복사합니다. 이 경계를 건너뛰면 내부
인벤토리·raw 자료·테스트·개발 파일이 bundle에 섞일 수 있습니다.
