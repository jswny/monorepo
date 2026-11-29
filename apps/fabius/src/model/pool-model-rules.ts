export type PoolModelRules = {
  entry_fee: number;
  buyback_cost: number;
  last_rebuy_loss_week: number;
};

export const defaultPoolModelRules: PoolModelRules = {
  entry_fee: 5,
  buyback_cost: 10,
  last_rebuy_loss_week: 5,
};

export function resolvePoolModelRules(overrides: Partial<PoolModelRules> = {}): PoolModelRules {
  const rules = { ...defaultPoolModelRules, ...overrides };
  if (
    !Number.isFinite(rules.entry_fee) ||
    rules.entry_fee < 0 ||
    !Number.isFinite(rules.buyback_cost) ||
    rules.buyback_cost <= 0 ||
    !Number.isInteger(rules.last_rebuy_loss_week) ||
    rules.last_rebuy_loss_week < 0
  ) {
    throw new Error("Invalid pool model rules");
  }
  return rules;
}
