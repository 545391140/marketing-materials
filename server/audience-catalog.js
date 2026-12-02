// ISO 3166-1 alpha-2 codes; the portal may supply a narrower country list.
const countryCodes = "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(" ");
const countryNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
const chinaRegions = {HK:"中国香港", MO:"中国澳门", TW:"中国台湾"};
const countries = countryCodes.map((value) => ({value, label: chinaRegions[value] || countryNames.of(value)}));
export const demoIndustryNames = ["教育", "零售", "制造"];
const demoTypes = [
  {value: "经销", label: "经销商"}, {value: "集成", label: "系统集成商"},
  {value: "总代", label: "总代理"},
];

function dictionary(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((x) => x && typeof x.value === "string" && x.value && x.value !== "全部" &&
    typeof x.label === "string" && x.label);
}
const signingCache = new WeakMap();
const signingGroups = { EBG: 2, SBG: 1 };
const unavailable = { industries: [], countries: [], partnerTypesByBg: { EBG: [], SBG: [] }, signingStatus: "unavailable" };

// The configured gateway is a deployment setting, never a browser-supplied URL.
export async function signingCatalog(env) {
  if (!env.SIGNING_API_BASE_URL) return undefined;
  const key = env.BUCKET;
  const config = [env.SIGNING_API_BASE_URL, env.SIGNING_API_TOKEN, env.SIGNING_GATEWAY_TOKEN];
  const cached = signingCache.get(key);
  if (cached && cached.until > Date.now() && config.every((value,i)=>value===cached.config[i])) return cached.result;
  const load = async () => {
    try {
      const base = new URL(env.SIGNING_API_BASE_URL.replace(/\/+$/, "") + "/");
      if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error("Invalid signing gateway URL");
      const headers = { accept: "application/json" };
      if (env.SIGNING_API_TOKEN) headers.token = env.SIGNING_API_TOKEN;
      if (env.SIGNING_GATEWAY_TOKEN) headers.authorization = "Bearer " + env.SIGNING_GATEWAY_TOKEN;
      const get = async (path) => {
        const response = await fetch(new URL(path, base), {
          headers, redirect: "error", signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Signing gateway response failed");
        const body = await response.json();
        if (String(body.status) !== "200" || !Array.isArray(body.data)) throw new Error("Invalid signing dictionary response");
        return body.data;
      };
      const [industryRows, countryRows, ...groups] = await Promise.all([
        get("contract25/getChannelMainIndustry"), get("area/getAllCountries"),
        ...Object.values(signingGroups).map(id => get("contract/getPartnerType?partnerType=" + id)),
      ]);
      const unique = rows => [...new Map(dictionary(rows).map(row => [row.value, row])).values()];
      const codeOptions = (rows, country = false) => unique(rows.flatMap(row => {
        if (typeof row?.code !== "string" || typeof row.name !== "string") return [];
        const value = country ? row.code.trim().toUpperCase() : row.code.trim();
        if (country ? !/^[A-Z]{2}$/.test(value) : value.length > 60) return [];
        return [{ value, label: (country && chinaRegions[value]) || row.name.trim() }];
      }));
      const result = {
        industries: unique(industryRows.filter(x => typeof x === "string" && x.trim().length <= 240).map(x => ({value:x.trim(), label:x.trim()}))),
        countries: codeOptions(countryRows, true),
        partnerTypesByBg: Object.fromEntries(Object.keys(signingGroups).map((bg, i) => [bg, codeOptions(groups[i])])),
        signingStatus: "connected",
      };
      return result;
    } catch {
      return unavailable;
    }
  };
  // Cache completed data only: Worker fetches are scoped to the initiating request.
  const result = await load();
  signingCache.set(key, { config, result, until: Date.now() + (result === unavailable ? 15_000 : 300_000) });
  return result;
}

export function audienceCatalog(ctx) {
  if (ctx.signingCatalog) {
    const source = ctx.signingCatalog;
    return { ...source, partnerTypes: [...new Map(Object.values(source.partnerTypesByBg).flat().map(row => [row.value,row])).values()] };
  }
  const source = ctx.u.audienceCatalog || {};
  return {
    ...(ctx.demoIndustryNames ? {demoIndustries:true, industries:ctx.demoIndustryNames.map(value => ({value,label:value}))} : {}),
    countries: Array.isArray(source.countries)
      ? dictionary(source.countries).filter((x) => countryCodes.includes(x.value)) : countries,
    partnerTypes: ctx.demo ? demoTypes : dictionary(source.partnerTypes),
  };
}
