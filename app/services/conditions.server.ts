export type ConditionCode = "NM" | "LP" | "MP" | "HP" | "DMG";

export const CONDITION_CODES: ConditionCode[] = ["NM", "LP", "MP", "HP", "DMG"];

/** SQL/GraphQL option value names used by the import worker. */
export const CONDITION_VALUE_NAMES: Record<ConditionCode, string> = {
  NM: "Near Mint",
  LP: "Lightly Played",
  MP: "Moderately Played",
  HP: "Heavily Played",
  DMG: "Damaged",
};

const SKU_SUFFIX = /-(nm|lp|mp|hp|dmg)\s*$/i;

/**
 * Reads the condition from the SKU suffix (`-NM`, `-LP`, `-MP`, `-HP`, `-DMG`).
 * A SKU without a suffix is treated as Near Mint (legacy products).
 */
export function conditionFromSku(sku: string | null | undefined): ConditionCode {
  if (!sku) {
    return "NM";
  }
  const match = SKU_SUFFIX.exec(sku.trim());
  if (!match) {
    return "NM";
  }
  return match[1].toUpperCase() as ConditionCode;
}

export function isConditionSuffixSku(sku: string | null | undefined): boolean {
  return typeof sku === "string" && SKU_SUFFIX.test(sku.trim());
}

export function normalizeCondition(value: string | null | undefined): ConditionCode | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  switch (normalized) {
    case "nm":
    case "near mint":
      return "NM";
    case "lp":
    case "lightly played":
      return "LP";
    case "mp":
    case "moderately played":
      return "MP";
    case "hp":
    case "heavily played":
      return "HP";
    case "dmg":
    case "damaged":
      return "DMG";
    default:
      return null;
  }
}

export type ConditionPercents = {
  conditionPercentLp: number;
  conditionPercentMp: number;
  conditionPercentHp: number;
  conditionPercentDmg: number;
};

/** Percentage of the Near Mint price that applies to a condition. */
export function conditionPercent(
  condition: ConditionCode,
  prefs: ConditionPercents,
): number {
  switch (condition) {
    case "LP":
      return prefs.conditionPercentLp;
    case "MP":
      return prefs.conditionPercentMp;
    case "HP":
      return prefs.conditionPercentHp;
    case "DMG":
      return prefs.conditionPercentDmg;
    case "NM":
    default:
      return 100;
  }
}
