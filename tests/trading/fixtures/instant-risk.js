'use strict';

function instantAccountFields(riskDayKey, { originalAllocation = '1000', highWaterBalance = originalAllocation, dailyPausedRiskDayKey = null } = {}) {
  return {
    accountType: 'FUNDED',
    metadata: { commercialProduct: 'ACG_INSTANT' },
    riskDayKey,
    riskTimezone: 'UTC',
    instantRisk: { originalAllocation, highWaterBalance, dailyPausedRiskDayKey },
  };
}

module.exports = { instantAccountFields };
