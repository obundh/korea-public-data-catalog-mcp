# INTERNAL / QUARANTINED — 공개·배포 금지

이 디렉터리는 수집 증거와 중간 산출물을 보관하는 내부 작업영역입니다.

- npm, 공개 snapshot, 문서 첨부, 모델 입력 또는 외부 저장소에 포함하지 않습니다.
- `raw_artifact_governance`에 행이 없다고 공개 가능한 파일이라는 뜻이 아닙니다.
  이 디렉터리의 모든 파일은 기본적으로 `QUARANTINED/PENDING_REVIEW`입니다.
- PII·secret 검사, 권리·보존기간 판정과 redaction이 끝난 파일만 별도의 승인된
  파생 artifact로 만들 수 있으며 원본을 그대로 공개하지 않습니다.
- takedown·legal hold·purge 요청은 [TAKEDOWN.md](../../TAKEDOWN.md)의 절차를
  따릅니다.
- 운영 원장과 파일시스템 수가 다르면 더 제한적인 상태를 적용하고 누락 파일을
  먼저 내부 격리 대상으로 등록합니다.

공개 build 및 package 회귀 테스트는 이 디렉터리와 모든 JSONL/raw artifact의
포함을 거부합니다.
