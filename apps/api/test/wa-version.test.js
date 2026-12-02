import test from "node:test";
import assert from "node:assert/strict";
import { currentWaVersion, forgetWaVersion } from "../src/whatsapp/baileys-adapter.js";

test("uses WhatsApp Web's current version first and caches it", async () => {
  forgetWaVersion();
  let webCalls = 0;
  const fetchWeb = async () => { webCalls++; return { version: [2, 3000, 1056665813], isLatest: true }; };
  const fetchBaileys = async () => ({ version: [2, 3000, 1043857760], isLatest: true });
  assert.deepEqual(await currentWaVersion({ fetchWeb, fetchBaileys, now: 1000 }), [2, 3000, 1056665813]);
  assert.deepEqual(await currentWaVersion({ fetchWeb, fetchBaileys, now: 2000 }), [2, 3000, 1056665813]);
  assert.equal(webCalls, 1);
  await currentWaVersion({ fetchWeb, fetchBaileys, fresh: true, now: 3000 });
  assert.equal(webCalls, 2);
});

test("falls back to the Baileys repo, then the library default", async () => {
  forgetWaVersion();
  const failed = async () => ({ version: [2, 3000, 1], isLatest: false });
  const boom = async () => { throw new Error("offline"); };
  assert.deepEqual(await currentWaVersion({ fetchWeb: failed, fetchBaileys: async () => ({ version: [2, 3000, 7], isLatest: true }) }), [2, 3000, 7]);
  forgetWaVersion();
  assert.equal(await currentWaVersion({ fetchWeb: boom, fetchBaileys: boom }), undefined);
});
