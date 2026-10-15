import test from "node:test";
import assert from "node:assert/strict";
import { rateLimitPeriodLabel } from "./codex-rate-limit-format.js";

test("额度周期区分每周、短周期和未知周期", () => {
  for (const [minutes, expected] of [[10080, "每周"], [300, "5 小时"], [15, "15 分钟"], [null, "额度窗口"], [0, "额度窗口"], [NaN, "额度窗口"]] as const) {
    assert.equal(rateLimitPeriodLabel({ windowDurationMins: minutes }), expected);
  }
});
