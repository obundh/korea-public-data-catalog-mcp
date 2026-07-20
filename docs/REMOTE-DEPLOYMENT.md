# 공개 HTTPS 원격 MCP 배포 안내

> 대상 소스 버전: `0.4.0-beta.1` · 전송: stateless Streamable HTTP

이 문서는 프로젝트 관리자가 Claude.ai·Claude Desktop·모바일의 Custom Connector에서
접근할 공개 HTTPS 서버를 운영할 때 사용하는 절차입니다. 일반 사용자는 배포할 필요
없이 README에 게시된 설치 링크를 사용합니다.

## 배포되는 것

- `POST /mcp`: 인증 없는 읽기 전용 Streamable HTTP MCP
- `GET /health`, `GET /healthz`: Railway readiness 확인
- `GET /`: 버전, 범위, 개인정보·안전·지원 문서 링크
- 컨테이너 안의 2026-06-30 정적 카탈로그 96,056건

서버는 공공 API나 외부 포털을 호출하지 않고 DB·볼륨·API 키도 사용하지 않습니다.
요청마다 가벼운 MCP 서버와 transport를 만들되, 약 200MB의 카탈로그 검색 인덱스는
프로세스당 한 번만 읽어 공유합니다.

## Railway 공개 베타

현재 프로젝트 운영자가 검증한 공개 베타 주소는 다음과 같습니다.

```text
서비스: https://korea-public-data-catalog-mcp-production.up.railway.app/
MCP:    https://korea-public-data-catalog-mcp-production.up.railway.app/mcp
상태:   https://korea-public-data-catalog-mcp-production.up.railway.app/health
```

2026-07-20에 공식 TypeScript MCP SDK로 initialize, 도구 7개 조회, 96,056건 coverage,
검색과 공식 URL 응답을 확인했습니다. 이는 향후 무중단이나 영구 제공을 보증하지
않으며, 현재 상태는 `/health`에서 다시 확인해야 합니다.

Node.js와 GitHub 로그인이 준비된 PowerShell에서 실행합니다. CLI는 프로젝트 의존성에
추가하지 않고 버전을 고정해 일회 실행합니다.

```powershell
npm ci
npm run check
npm test
npm run smoke:http:local
npx --yes @railway/cli@5.27.1 login
npx --yes @railway/cli@5.27.1 init --name korea-public-data-catalog-mcp
npx --yes @railway/cli@5.27.1 add --service korea-public-data-catalog-mcp
npx --yes @railway/cli@5.27.1 up --service korea-public-data-catalog-mcp
npx --yes @railway/cli@5.27.1 domain --service korea-public-data-catalog-mcp
```

`Dockerfile`과 `railway.json`이 빌드·실행·`/health` 검사·재시작 정책을 정의합니다.
Railway가 주입하는 `PORT`를 직접 설정하지 마세요. 무료 Railway 도메인이 생성된 뒤
한 번 재배포해 `RAILWAY_PUBLIC_DOMAIN` 기반 Host 허용 목록이 적용됐는지 확인합니다.

Railway Hobby 가격과 포함 사용량은 변경될 수 있으므로 배포 직전에
[공식 가격표](https://docs.railway.com/pricing/plans)를 확인합니다. 공개 베타에서는
다음 운영 설정을 권장합니다.

- 한국 사용자와 가까운 싱가포르 리전, replica 1개
- 메모리 상한은 실제 약 220MB 사용량을 관찰한 뒤 여유 있게 설정
- Serverless 절전 비활성화: 첫 카탈로그 로드 지연 방지
- 월 사용량 알림과 감당 가능한 hard limit 설정
- 자동 수평 확장은 실제 호출량을 확인한 뒤 활성화
- request body나 프롬프트를 수집하는 별도 로그·분석 도구 비활성화

횟수 카운터는 프로세스 메모리에 있으므로 재시작하면 초기화되고 replica를 늘리면
합계 상한도 replica 수만큼 늘어납니다. 여러 replica를 하나의 공통 상한으로 묶어야
한다면 앞단 게이트웨이나 공유 저장소에서 별도로 관리합니다.

## 환경변수

| 이름 | 기본값 | 설명 |
|---|---:|---|
| `PORT` | `3000` | 로컬 기본값. Railway에서는 플랫폼 값을 사용 |
| `HOST` | `0.0.0.0` | 컨테이너 바인딩 주소 |
| `MCP_ALLOWED_HOSTS` | 비어 있음 | 쉼표로 구분한 추가 공개 도메인. 자체 도메인 사용 시 필수 |
| `MCP_ALLOWED_ORIGINS` | Claude 공식 웹 Origin | 쉼표로 구분한 허용 Origin. 실제 Claude 테스트 후에만 추가 |
| `MCP_BODY_LIMIT_BYTES` | `131072` | 요청 본문 상한, 최대 1MiB |
| `MCP_RATE_LIMIT_PER_MINUTE` | `120` | replica에서 관측된 네트워크 출구 IP별 유효 JSON POST 한도 |
| `MCP_GLOBAL_RATE_LIMIT_PER_MINUTE` | `10000` | replica 전체 유효 JSON POST 합계 상한 |
| `MCP_MAX_CONCURRENT_REQUESTS` | `4` | replica당 동시 MCP 요청 상한 |

Railway 배포에서는 플랫폼이 전달하는 유효한 `X-Real-IP`를 네트워크 출구 기준으로
사용합니다. IP 원문은 로그나 DB에 저장하지 않고 프로세스 난수 키로 만든 일회성
digest의 분당 횟수만 메모리에 두며, 다음 분에 모두 지웁니다. Anthropic의 서버 간
요청이나 같은 NAT·프록시를 쓰는 사용자는 하나의 출구 IP를 공유할 수 있으므로 이는
개별 Claude 계정별 한도가 아닙니다. 실제 이용량에 맞춰 값을 조정하고, 대규모 트래픽과
비용 관리는 Railway 또는 앞단 게이트웨이에서도 별도로 설정합니다.
`MCP_GLOBAL_RATE_LIMIT_PER_MINUTE`는 IP별 값보다 작게 설정할 수 없습니다. 한도에
도달해 HTTP `429`를 받으면 응답의 `Retry-After` 이후 다시 시도합니다. `/health`,
preflight, 지원하지 않는 method와 유효하지 않은 본문은 이 두 카운터를 소비하지
않습니다.

## 배포 직후 검증

`YOUR_DOMAIN`을 실제 Railway 도메인으로 바꿉니다.

```powershell
Invoke-RestMethod https://YOUR_DOMAIN/health
npm run smoke:http -- https://YOUR_DOMAIN/mcp
npm run claude:install-link -- https://YOUR_DOMAIN/mcp
```

스모크 테스트는 SDK로 initialize, 도구 7개 목록, coverage 96,056건, 검색과 공식
`data.go.kr` URL, read-only annotation을 확인합니다. 통과하기 전에는 설치 링크를
README에 게시하지 않습니다.

설치 링크를 게시한 뒤 Claude에서 다음 프롬프트도 직접 확인합니다.

> 현재 카탈로그의 기준일, CSV 파싱 건수, 출처 페이지 보고 건수와 차이를 구분해
> 설명해 줘. 어느 숫자도 대한민국 전체 공공데이터 총량이라고 단정하지 말고 외부
> API를 호출하지 마.

## 로그와 개인정보

애플리케이션 로그에는 생성한 request ID, 시각, HTTP method·path·status·소요시간과
오류 클래스 이름만 기록합니다. request body, 도구 인자, 검색어, 전체 헤더와 IP를
애플리케이션 코드가 의도적으로 기록하지 않습니다. 횟수 제한용 IP 원문과 일회성
digest도 로그나 파일에 기록하지 않고 현재 분의 프로세스 메모리에서만 처리합니다.
다만 Railway와 Anthropic은
각자의 인프라 정책에 따라 네트워크·계정·대화 정보를 처리할 수 있습니다. 공개 전
[개인정보 안내](../PRIVACY.md)와 각 사업자의 현재 약관을 확인합니다.

## 카탈로그 갱신과 롤백

원격 서버도 질문마다 공공데이터포털을 호출하지 않습니다. 새 월간 스냅샷을 검증하고
버전을 올린 뒤 새 immutable image를 배포해야 갱신됩니다. 배포 실패 시 health check가
이전 정상 revision으로의 트래픽 전환을 막습니다. 의미상 오류가 발견되면 Railway의
이전 성공 deployment로 rollback하고, 원인이 수정된 Git commit으로 다시 배포합니다.

공식 참고:

- [Railway CLI](https://docs.railway.com/cli)
- [Railway health checks](https://docs.railway.com/deployments/healthchecks)
- [Railway cost control](https://docs.railway.com/pricing/cost-control)
- [Claude 원격 Connector 시작하기](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [Custom Connector와 Directory 비교](https://claude.com/docs/connectors/building/directory-vs-custom)
