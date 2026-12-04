// 企业版设备身份：vmid 稳定、可复现。
import test from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"

const auth = { tenantId: "t-1", userId: "u-1", accountId: "a-1" }

test("deviceKeyOf combines tenant, user and account", () => {
  assert.equal(_internal.deviceKeyOf(auth), "t-1|u-1|a-1")
  assert.equal(_internal.deviceKeyOf({}), "||")
  assert.equal(_internal.deviceKeyOf(null), "||")
})

test("vmidFromKey is deterministic and shaped windows.<64 hex>", () => {
  const key = _internal.deviceKeyOf(auth)
  const a = _internal.vmidFromKey(key)
  const b = _internal.vmidFromKey(key)
  assert.equal(a, b)
  assert.match(a, /^windows\.[0-9a-f]{64}$/)
  assert.notEqual(a, _internal.vmidFromKey("t-1|u-2|a-1"))
})
