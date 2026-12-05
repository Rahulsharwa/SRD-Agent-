import { z } from "zod";

const codes = "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(" ");
const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
export const normalizeTerm = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const countries = new Map(codes.flatMap((code) => [[code.toLowerCase(), code], [normalizeTerm(names.of(code) ?? code), code]]));
for (const [name, code] of Object.entries({ uk: "GB", usa: "US", "united states of america": "US", "south korea": "KR", "czech republic": "CZ", turkey: "TR", uae: "AE", "viet nam": "VN" })) countries.set(name, code);
export const countryCodeFor = (value: string) => countries.get(normalizeTerm(value)) ?? null;
export const countryName = (code: string) => names.of(code) ?? code;
const term = z.string().trim().max(160);
export const materialFilters = z.strictObject({
  location: term.optional(), department: term.optional(), seniority: term.optional(), companySize: term.optional(),
});
export const keywordSpec = z.strictObject({
  industry: term, position: term, countryCode: z.string().trim().max(100).transform((value, ctx) => {
    if (!value) return "";
    const code = countryCodeFor(value);
    if (code) return code;
    ctx.addIssue({ code: "custom", message: "Use a recognized country name or ISO country code." });
    return z.NEVER;
  }),
  filters: materialFilters.optional(),
  policy: z.enum(["new", "continue", "refresh"]).optional(),
});
export type KeywordSpec = z.infer<typeof keywordSpec>;

export function keywordKey(keyword: KeywordSpec) {
  const filters = keyword.filters ?? {};
  return JSON.stringify([
    normalizeTerm(keyword.industry), normalizeTerm(keyword.position), countryCodeFor(keyword.countryCode),
    Object.entries(filters).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
      .map(([key, value]) => [key, normalizeTerm(value)]).filter(([, value]) => value),
  ]);
}
