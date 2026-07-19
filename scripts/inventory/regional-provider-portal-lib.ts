import { load } from "cheerio";

export const currentTopLevelRegions = [
  "서울특별시",
  "부산광역시",
  "대구광역시",
  "인천광역시",
  "대전광역시",
  "울산광역시",
  "세종특별자치시",
  "경기도",
  "강원특별자치도",
  "충청북도",
  "충청남도",
  "전북특별자치도",
  "전남광주통합특별시",
  "경상북도",
  "경상남도",
  "제주특별자치도",
] as const;

export type TopLevelRegion = (typeof currentTopLevelRegions)[number];

export const regionalProviderKinds = [
  "METROPOLITAN_GOVERNMENT",
  "BASIC_LOCAL_GOVERNMENT",
  "LOCAL_EDUCATION_AUTHORITY",
  "LOCAL_PUBLIC_BODY_CANDIDATE",
  "OUTSIDE_REGIONAL_FIRST_PASS",
] as const;

export type RegionalProviderKind = (typeof regionalProviderKinds)[number];

export interface ProviderIdentity {
  provider_code: string;
  provider_name: string;
  dataset_count: number;
}

export interface AdministrativeLexicon {
  municipalityRegions: ReadonlyMap<string, readonly TopLevelRegion[]>;
}

export interface RegionalProviderClassification {
  kind: RegionalProviderKind;
  regions: TopLevelRegion[];
  rationale: string;
}

export interface Gov24SiteEntry {
  title: string;
  owner: string;
  description: string;
  url: string;
}

const regionAliases: Readonly<Record<TopLevelRegion, readonly string[]>> = {
  서울특별시: ["서울특별시", "서울시", "서울"],
  부산광역시: ["부산광역시", "부산시", "부산"],
  대구광역시: ["대구광역시", "대구시", "대구"],
  인천광역시: ["인천광역시", "인천시", "인천"],
  대전광역시: ["대전광역시", "대전시", "대전"],
  울산광역시: ["울산광역시", "울산시", "울산"],
  세종특별자치시: ["세종특별자치시", "세종시", "세종"],
  경기도: ["경기도", "경기"],
  강원특별자치도: ["강원특별자치도", "강원도", "강원"],
  충청북도: ["충청북도", "충북"],
  충청남도: ["충청남도", "충남"],
  전북특별자치도: ["전북특별자치도", "전라북도", "전북"],
  전남광주통합특별시: [
    "전남광주통합특별시",
    "광주특별시",
    "광주광역시",
    "전라남도",
    "전남",
    "광주",
  ],
  경상북도: ["경상북도", "경북"],
  경상남도: ["경상남도", "경남"],
  제주특별자치도: ["제주특별자치도", "제주도", "제주"],
};

const publicBodySuffix =
  /(?:공사|공단|테크노파크|신용보증재단|문화재단|복지재단|장학재단|인재평생교육진흥원|평생교육진흥원|경제진흥원|산업진흥원|정보산업진흥원|디지털산업진흥원|문화관광재단|콘텐츠진흥원|여성가족재단|사회서비스원|연구원|의료원|체육회|자원봉사센터)$/;

function basicGovernmentRegion(
  providerName: string,
): TopLevelRegion | null {
  for (const region of currentTopLevelRegions) {
    const prefix = `${region} `;
    if (!providerName.startsWith(prefix)) continue;
    const remainder = providerName.slice(prefix.length).trim();
    if (/\S+(?:시|군|구)(?:\s+\S+구)?$/.test(remainder)) return region;
  }
  return null;
}

function educationAuthorityRegion(
  providerName: string,
): TopLevelRegion | null {
  for (const region of currentTopLevelRegions) {
    if (providerName === `${region}교육청`) return region;
    if (providerName.startsWith(`${region} `) && providerName.endsWith("교육지원청")) {
      return region;
    }
  }
  return null;
}

export function buildAdministrativeLexicon(
  providerNames: readonly string[],
): AdministrativeLexicon {
  const municipalityRegions = new Map<string, Set<TopLevelRegion>>();
  for (const providerName of providerNames) {
    const region = basicGovernmentRegion(providerName);
    if (!region) continue;
    const remainder = providerName.slice(region.length).trim();
    for (const token of remainder.split(/\s+/)) {
      if (!/(?:시|군|구)$/.test(token)) continue;
      const names = [token];
      const stem = token.slice(0, -1);
      if (stem.length >= 2) names.push(stem);
      for (const name of names) {
        const regions = municipalityRegions.get(name) ?? new Set<TopLevelRegion>();
        regions.add(region);
        municipalityRegions.set(name, regions);
      }
    }
  }
  return {
    municipalityRegions: new Map(
      [...municipalityRegions].map(([name, regions]) => [
        name,
        [...regions].sort(),
      ]),
    ),
  };
}

function inferPublicBodyRegions(
  providerName: string,
  lexicon: AdministrativeLexicon,
): TopLevelRegion[] {
  const regions = new Set<TopLevelRegion>();
  for (const region of currentTopLevelRegions) {
    if (regionAliases[region].some((alias) => providerName.includes(alias))) {
      regions.add(region);
    }
  }
  for (const [municipality, municipalityRegions] of lexicon.municipalityRegions) {
    if (!providerName.includes(municipality)) continue;
    for (const region of municipalityRegions) regions.add(region);
  }
  return [...regions].sort();
}

export function classifyRegionalProvider(
  providerName: string,
  lexicon: AdministrativeLexicon,
): RegionalProviderClassification {
  if (currentTopLevelRegions.includes(providerName as TopLevelRegion)) {
    return {
      kind: "METROPOLITAN_GOVERNMENT",
      regions: [providerName as TopLevelRegion],
      rationale: `제공기관명이 원장에 나타난 현행 ${currentTopLevelRegions.length}개 시·도 명칭과 정확히 일치`,
    };
  }
  const basicRegion = basicGovernmentRegion(providerName);
  if (basicRegion) {
    return {
      kind: "BASIC_LOCAL_GOVERNMENT",
      regions: [basicRegion],
      rationale: "현행 시·도 명칭 접두어 뒤의 기관명이 시·군·구 행정기관 형식",
    };
  }
  const educationRegion = educationAuthorityRegion(providerName);
  if (educationRegion) {
    return {
      kind: "LOCAL_EDUCATION_AUTHORITY",
      regions: [educationRegion],
      rationale: "현행 시·도 교육청 또는 지역 교육지원청 명칭 형식",
    };
  }
  if (publicBodySuffix.test(providerName)) {
    const regions = inferPublicBodyRegions(providerName, lexicon);
    if (regions.length > 0) {
      return {
        kind: "LOCAL_PUBLIC_BODY_CANDIDATE",
        regions,
        rationale:
          regions.length === 1
            ? "지역명과 지방공사·공단·출연기관 계열 명칭을 함께 만족(소유관계 수동 검토 필요)"
            : "지방공사·공단·출연기관 계열 명칭이나 동일 시·군·구명이 여러 시·도에 존재(모호 후보)",
      };
    }
  }
  return {
    kind: "OUTSIDE_REGIONAL_FIRST_PASS",
    regions: [],
    rationale: "광역·기초행정기관/교육행정기관의 결정 규칙 또는 지방기관 후보 규칙에 해당하지 않음",
  };
}

export function isRegionalDataPortalText(value: string): boolean {
  const compact = value.replaceAll(/\s+/g, " ").trim();
  return /(?:공공|열린|빅|통합|관광|교통)?\s*데이터\s*(?:포털|광장|허브|플랫폼)|공공빅데이터|오픈\s*API|Open\s*API/i.test(
    compact,
  );
}

export function normalizeOfficialHomepageRoot(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.protocol = "https:";
  url.hash = "";
  url.search = "";
  const hostname = url.hostname.toLowerCase().replace(/^www\d*\./, "");
  url.hostname = hostname;
  url.pathname = "/";
  return url.toString();
}

export function buildOfficialPortalProbeUrls(rawHomepageUrl: string): string[] {
  const root = new URL(normalizeOfficialHomepageRoot(rawHomepageUrl));
  const hostname = root.hostname;
  const candidates = new Set<string>();
  for (const prefix of ["data", "bigdata", "opendata", "openapi", "insight"]) {
    candidates.add(`https://${prefix}.${hostname}/`);
  }
  for (const path of [
    "data",
    "dataportal",
    "bigdata",
    "opendata",
    "openapi",
  ]) {
    candidates.add(new URL(`/${path}/`, root).toString());
  }
  return [...candidates].sort();
}

export function parseGov24DirectoryTotal(html: string): number {
  const match = html.match(
    /<span class="dt"[^>]*>\s*누리집\s*<\/span>[\s\S]{0,200}?<strong class="sum">\s*([0-9,]+)\s*<\/strong>/,
  );
  if (!match) throw new Error("정부24 누리집 전체 건수를 찾지 못했습니다.");
  const totalText = match[1];
  if (!totalText) throw new Error("Gov24 directory total count is empty.");
  const total = Number(totalText.replaceAll(",", ""));
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`정부24 누리집 전체 건수가 올바르지 않습니다: ${totalText}`);
  }
  return total;
}

export function parseGov24DirectoryPage(html: string): Gov24SiteEntry[] {
  const $ = load(html);
  return $("ul.gov-web > li")
    .toArray()
    .flatMap((element) => {
      const item = $(element);
      const title = item.find("dt b").first().text().replaceAll(/\s+/g, " ").trim();
      const owner = item
        .find("dt + span")
        .first()
        .text()
        .replaceAll(/[()]/g, "")
        .replaceAll(/\s+/g, " ")
        .trim();
      const descriptions = item.find("dd").toArray();
      const description = descriptions[0]
        ? $(descriptions[0]).text().replaceAll(/\s+/g, " ").trim()
        : "";
      const urlText = descriptions[1]
        ? $(descriptions[1]).text().replaceAll(/\s+/g, " ").trim()
        : "";
      const onclick = item.find("a[onclick*='fncGoSite']").first().attr("onclick") ?? "";
      const onclickUrl = onclick.match(/fncGoSite\('([^']+)'/)?.[1] ?? "";
      const url = urlText.match(/https?:\/\/\S+/)?.[0] ?? onclickUrl;
      if (!title || !url) return [];
      return [{ title, owner, description, url }];
    });
}
