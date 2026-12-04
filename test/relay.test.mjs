// Unit tests for the desktop relay discovery (pure parsers, no processes).
import test from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"

const TASKLIST = '"dumate-main-server.exe","24188","Console","1","65,184 K"'
const NETSTAT = [
  "  TCP    127.0.0.1:80           0.0.0.0:0              LISTENING       19888",
  "  TCP    127.0.0.1:52550        0.0.0.0:0              LISTENING       24188",
  "  TCP    127.0.0.1:52491        0.0.0.0:0              LISTENING       20580",
  "  TCP    127.0.0.1:52551        0.0.0.0:0              ESTABLISHED     24188",
].join("\r\n")

test("relayPidFromTasklist reads the pid, and gives up on no match", () => {
  assert.equal(_internal.relayPidFromTasklist(TASKLIST), "24188")
  assert.equal(_internal.relayPidFromTasklist("INFO: No tasks are running which match the specified criteria."), "")
  assert.equal(_internal.relayPidFromTasklist(""), "")
})

test("relayUrlFromNetstat finds that pid's listening loopback port", () => {
  assert.equal(_internal.relayUrlFromNetstat(NETSTAT, "24188"), "http://127.0.0.1:52550/api/qianfanproxy/v1")
  assert.equal(_internal.relayUrlFromNetstat(NETSTAT, "20580"), "http://127.0.0.1:52491/api/qianfanproxy/v1")
  // no such pid, no listening line, empty input
  assert.equal(_internal.relayUrlFromNetstat(NETSTAT, "99999"), "")
  assert.equal(_internal.relayUrlFromNetstat("", "24188"), "")
  // an established socket of that pid is not the listener
  assert.equal(_internal.relayUrlFromNetstat(NETSTAT.split("\r\n").slice(3).join("\r\n"), "24188"), "")
})

test("only a loopback listener is used", () => {
  const external = "  TCP    0.0.0.0:52550          0.0.0.0:0              LISTENING       24188"
  assert.equal(_internal.relayUrlFromNetstat(external, "24188"), "")
})
