// active profile selection on a client that holds both editions.
import test from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"

const auth = {
  activeProfileId: "ent",
  accountProfiles: [
    { profileId: "personal", bceAccountId: "p-1", displayName: "jack369y" },
    { profileId: "ent", bceAccountId: "e-1", bceUserId: "e-user", displayName: "企业账号", enterpriseApiBaseUrl: "https://dazi.dumate.cn" },
  ],
}

test("activeDesktopProfile follows activeProfileId, not the first profile", () => {
  assert.equal(_internal.activeDesktopProfile(auth).bceAccountId, "e-1")
  assert.equal(_internal.activeDesktopProfile({ ...auth, activeProfileId: "personal" }).bceAccountId, "p-1")
})

test("activeDesktopProfile falls back to the first profile", () => {
  assert.equal(_internal.activeDesktopProfile({ ...auth, activeProfileId: "gone" }).bceAccountId, "p-1")
  assert.equal(_internal.activeDesktopProfile({ accountProfiles: auth.accountProfiles }).bceAccountId, "p-1")
  assert.equal(_internal.activeDesktopProfile({}), null)
  assert.equal(_internal.activeDesktopProfile(null), null)
})
