export const attachmentUsages = ["伙伴学习", "仅内部", "可发客户"];
const legacyUsage = "内部学习";
export const usageList = value => Array.isArray(value) ? value : value ? [value] : [];
export function validUsage(value) {
  const list = usageList(value);
  return list.length === 1 ? [...attachmentUsages, legacyUsage].includes(list[0]) :
    list.length === 2 && list.includes("伙伴学习") && list.includes("可发客户");
}
export const hasUsage = (value, usage) => validUsage(value) && usageList(value).includes(usage);
export function storageUsage(list) {
  return list.length === 1 ? list[0] : attachmentUsages.filter(usage => list.includes(usage));
}
