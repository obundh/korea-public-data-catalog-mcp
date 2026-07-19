# 생성형 이미지 자산 안내

## 현재 사용하는 흐름도

`assets/korea-public-data-mcp-flow-v2.png`는 이 프로젝트를 위해 2026-07-19에
생성형 이미지 도구로 만든 1672×941 설명용 그림입니다. README와 초보자 안내서에서
다음 흐름을 시각적으로 보여줍니다.

1. 사용자가 만들고 싶은 서비스를 설명합니다.
2. 로컬의 96,056건 정적 메타데이터 목록에서 관련 종류를 찾습니다.
3. MCP가 함께 검토할 후보를 고릅니다.
4. 후보명·제공기관·공식 링크와 제품 설계 순서를 제안합니다.

하단의 시계, 방패와 연결되지 않은 클라우드 아이콘은 각각 정적 스냅샷, 보수적인
참고용 경계, 질의 중 실시간 API를 호출하지 않음을 뜻합니다. 그림 안의 카드와 지도는
개념을 설명하기 위한 예시이며 실제 데이터 조회 결과가 아닙니다.

접근성용 대체 텍스트는 다음 문장을 권장합니다.

> 아이디어를 96,056건 정적 카탈로그에서 공공데이터 후보와 공식 링크로 연결하는 과정

## 생성에 사용한 프롬프트

아래는 최종 이미지에 사용한 프롬프트입니다. 이미지 안의 가짜 한글과 숫자 오류를
피하려고 텍스트·문자·숫자를 넣지 않도록 요청하고, 정확한 수치와 설명은 Markdown
본문에 별도로 작성했습니다.

```text
Use case: infographic-diagram
Asset type: GitHub README explainer hero for a Korean public-data MCP, 16:9 wide landscape
Primary request: Create a polished, beginner-friendly visual that explains this left-to-right workflow without any written text: a person with a product idea at a laptop; a large organized library of tens of thousands of Korean public-data metadata cards; an AI routing layer selecting a small complementary set of cards; and a final product blueprint showing official-link symbols and a combination plan.
Scene/backdrop: clean modern civic technology workspace with a subtle abstract silhouette of the Korean peninsula and neutral public-institution architecture, but no real government seal or logo.
Subject details: show distinct dataset-card pictograms for childcare, school, park, hospital, air quality, housing price, electric-vehicle charging, and flood safety. Use arrows to communicate idea → catalog search → selected dataset types → design plan. Add small visual boundary cues at the bottom: a snapshot clock, a shield marked only by a check shape, and an unplugged API/cloud symbol to convey static/reference-only/no live API.
Style/medium: premium flat 2.5D editorial illustration, crisp vector-like geometry, subtle depth, professional open-source documentation aesthetic.
Composition/framing: four clearly separated stages across one wide image; strong visual hierarchy; generous margins; readable when displayed at 900px wide.
Lighting/mood: bright, trustworthy, approachable, calm.
Color palette: deep navy, government-data blue, teal, white, and restrained warm orange accents; accessible contrast.
Constraints: absolutely no words, letters, numbers, logos, flags, seals, badges, interface copy, or watermarks. Do not imply live data retrieval, official certification, legal approval, or guaranteed accuracy. No photorealistic people. No brand identity copied from any real portal.
Avoid: clutter, tiny illegible UI, fake text, sci-fi holograms, surveillance imagery, legal scales, money imagery, nationalistic styling.
```

## 이전 표지

`assets/korea-public-data-mcp-hero.png`도 2026-07-19에 생성형 이미지 도구로 만든
초기 표지입니다. 저장소 기록과 이전 릴리스 호환을 위해 남겨 두지만 현재 README의
대표 이미지는 `korea-public-data-mcp-flow-v2.png`입니다.

## 사용 시 주의점

- 두 이미지 모두 실제 정부 시스템 화면, 공공기관 로고, 정부 인장, 공식 인증 마크,
  공공데이터포털의 UI 캡처 또는 실시간 데이터 조회 결과가 아닙니다.
- 아이콘에 대응하는 목록이 현재 카탈로그에 존재하거나 실제로 결합 가능하다는 보증이
  아닙니다.
- 정부·공공기관의 공식 서비스, 추천, 인증, 제휴를 나타내는 용도로 사용하지 마세요.
- 생성형 이미지 특성상 다른 이미지와 우연히 유사한 요소가 생길 수 있습니다. 별도
  상표·브랜드·광고물로 재사용할 때는 추가 검토가 필요합니다.
- 이 프로젝트가 부여하는 코드·문서 라이선스가 제3자의 상표권, 초상권 또는 기타
  권리를 대신 정리해 주는 것은 아닙니다.

정확한 제품 범위와 법적 경계는 [법적 안전성 설계](../LEGAL-SAFETY.md)와
[고지사항](../NOTICE.md)을 함께 확인하세요.
