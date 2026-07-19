import * as cheerio from "cheerio";

export interface LawRequestParameter {
  name: string;
  value: string;
  description: string;
  required: boolean;
}

export interface LawRequestParameterGroup {
  sectionIndex: number;
  targets: string[];
  requestUrl: string | null;
  parameters: LawRequestParameter[];
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function targetsFromRequestText(value: string): string[] {
  const targets: string[] = [];
  for (const match of value.matchAll(
    /(?:[?&]|\b)target=([A-Za-z0-9]+)(?:\(([^)]+)\))?/gi,
  )) {
    targets.push(match[1] as string);
    if (match[2] !== undefined) {
      targets.push(
        ...match[2]
          .split(/\bor\b|\//i)
          .map((target) => target.trim())
          .filter((target) => /^[A-Za-z0-9]+$/.test(target)),
      );
    }
  }
  return [...new Set(targets)].sort(compareStrings);
}

function targetsFromParameter(
  parameter: LawRequestParameter | undefined,
): string[] {
  if (parameter === undefined) {
    return [];
  }
  const targets: string[] = [];
  for (const value of [parameter.value, parameter.description]) {
    targets.push(...targetsFromRequestText(value));
    for (const match of value.matchAll(
      /:\s*([A-Za-z][A-Za-z0-9]*)\s*(?=\(|\)|\/|$)/g,
    )) {
      targets.push(match[1] as string);
    }
  }
  return [...new Set(targets)].sort(compareStrings);
}

function requestUrlFromText(value: string): string | null {
  const match = value.match(
    /https?:\/\/[^\s]+\/DRF\/law(?:Search|Service)\.do\?[^\s]*/i,
  );
  const candidate = match?.[0] ?? null;
  if (
    candidate === null ||
    (candidate.match(/\(/g)?.length ?? 0) !==
      (candidate.match(/\)/g)?.length ?? 0)
  ) {
    return null;
  }
  return candidate;
}

/**
 * Parses every request-parameter section independently. A few official guide
 * documents describe multiple, incompatible target contracts in one page;
 * flattening their tables loses which parameters belong to which target.
 */
export function parseLawRequestParameterGroups(
  rawHtml: string,
): LawRequestParameterGroup[] {
  const $ = cheerio.load(rawHtml);
  const groups: LawRequestParameterGroup[] = [];

  $(".guide_area dt").each((_, term) => {
    const termText = normalizeText($(term).text());
    if (!termText.toLowerCase().includes("request parameter")) {
      return;
    }

    const parameters: LawRequestParameter[] = [];
    const table = $(term).next("dd").find("table").first();
    table.find("tr").each((__, row) => {
      const cells = $(row).children("th,td").toArray();
      if (cells.length < 2 || cells.some((cell) => cell.tagName === "th")) {
        return;
      }
      const values = cells.map((cell) => normalizeText($(cell).text()));
      const name = values[0] ?? "";
      if (name === "") {
        return;
      }
      const value = values[1] ?? "";
      const description = values.slice(2).join(" ");
      parameters.push({
        name,
        value,
        description,
        required: `${value} ${description}`.includes("필수"),
      });
    });

    const precedingRequestTerm = $(term)
      .prevAll("dt")
      .toArray()
      .map((candidate) => normalizeText($(candidate).text()))
      .find((candidate) =>
        /\/DRF\/law(?:Search|Service)\.do\?/i.test(candidate),
      );
    const precedingRequestUrl =
      precedingRequestTerm === undefined
        ? null
        : requestUrlFromText(precedingRequestTerm);
    const parameterTargets = targetsFromParameter(
      parameters.find((parameter) => parameter.name.toLowerCase() === "target"),
    );
    const requestTargets =
      precedingRequestTerm === undefined
        ? []
        : targetsFromRequestText(precedingRequestTerm);
    const targets =
      parameterTargets.length > 0 ? parameterTargets : requestTargets;
    const requestUrlTargets =
      precedingRequestUrl === null
        ? []
        : targetsFromRequestText(precedingRequestUrl);
    const requestUrl =
      precedingRequestUrl !== null &&
      (targets.length === 0 ||
        requestUrlTargets.some((target) => targets.includes(target)))
        ? precedingRequestUrl
        : null;

    groups.push({
      sectionIndex: groups.length,
      targets,
      requestUrl,
      parameters,
    });
  });

  return groups;
}
