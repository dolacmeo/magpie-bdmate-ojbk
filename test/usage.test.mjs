// 用量口径回归：只看「搭子自己的池」，不含 comate。
import test from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"

const overview = {
  isSubscribed: true,
  totalPoints: "41600.00",
  usedPoints: "38070.89",
  modelThrottleInfo: { throttled: false },
  subscription: [
    { product: "dumate", packageType: "plan_pro", status: "active", totalPoints: "25000.00", usedPoints: "25000.00", pointsExpireDate: 1797157823 },
  ],
  incremental: [
    { product: "dumate", packageType: "grant_point", status: "active", totalPoints: "300.00", usedPoints: "0.00", pointsExpireDate: 1798991999 },
    { product: "dumate", packageType: "grant_point", status: "active", totalPoints: "100.00", usedPoints: "0.03", pointsExpireDate: 1796400000 },
    { product: "dumate", packageType: "grant_point", status: "active", totalPoints: "200.00", usedPoints: "0.00", pointsExpireDate: 1798991999 },
    { product: "dumate", packageType: "grant_point", status: "active", totalPoints: "500.00", usedPoints: "0.00", pointsExpireDate: 1798905599 },
    { product: "dumate", packageType: "grant_point", status: "used", totalPoints: "500.00", usedPoints: "500.00", pointsExpireDate: 1798819199 },
    { product: "comate", packageType: "event_bonus", status: "active", totalPoints: "5000.00", usedPoints: "2570.85", pointsExpireDate: 4102415940 },
  ],
}

test("balance counts only the dumate pools, never comate", () => {
  const u = _internal.computePersonalUsage(overview, { name: "jack369y" })
  assert.equal(u.balance, "1099.97 积分")
  assert.equal(u.windows[0].amount.toFixed(2), "1099.97")
  assert.equal(u.windows[0].limit, 26100)
  assert.equal(u.windows[0].used, 95.79)
  assert.match(u.windows[0].display, /剩余 1099\.97 \/ 共 26100\.00 积分/)
  assert.equal(u.plan, "Pro")
})

test("breakdown windows follow the official categories", () => {
  const u = _internal.computePersonalUsage(overview, {})
  const names = u.windows.map((w) => w.name)
  assert.deepEqual(names, ["积分余额", "赠送积分"])
  const grant = u.windows.find((w) => w.name === "赠送积分")
  assert.equal(grant.display, "1099.97 积分")
})

test("an exhausted account reports zero, not a negative balance", () => {
  const u = _internal.computePersonalUsage({ totalPoints: "100", usedPoints: "150" }, {})
  assert.equal(u.balance, "0.00 积分")
})

test("comate-only payload reports zero for the dumate provider", () => {
  const u = _internal.computePersonalUsage({ totalPoints: "5000", usedPoints: "2570", incremental: [{ product: "comate", packageType: "event_bonus", status: "active", totalPoints: "5000", usedPoints: "2570" }] }, {})
  assert.equal(u.balance, "0.00 积分")
  assert.equal(u.windows.length, 1)
})
