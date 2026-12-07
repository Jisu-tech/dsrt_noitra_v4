import assert from "node:assert/strict";
import test from "node:test";
import { checkLocalLiveAuthPages } from "./local-live-readiness.mjs";

test("local live readiness requires both sign-in and account creation pages", async () => {
  const result = await checkLocalLiveAuthPages(3118, async (_port, path) => path === "/sign-in" ? 200 : 200);
  assert.deepEqual(result, { ready: true, routes: [
    { path: "/sign-in", status: 200 }, { path: "/create-account", status: 200 },
  ] });
});

test("a server error or redirect on either auth page keeps readiness closed", async () => {
  const failingCreate = await checkLocalLiveAuthPages(3118,
    async (_port, path) => path === "/sign-in" ? 200 : 500);
  const redirectingSignIn = await checkLocalLiveAuthPages(3118,
    async (_port, path) => path === "/sign-in" ? 302 : 200);
  assert.equal(failingCreate.ready, false);
  assert.equal(redirectingSignIn.ready, false);
});

test("invalid ports and unavailable pages fail closed", async () => {
  assert.equal((await checkLocalLiveAuthPages(0)).ready, false);
  const unavailable = await checkLocalLiveAuthPages(3118, async () => 0);
  assert.equal(unavailable.ready, false);
});
