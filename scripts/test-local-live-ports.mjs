import assert from "node:assert/strict";
import test from "node:test";
import { resolveLocalLivePorts } from "./local-live-ports.mjs";

test("host mode requires the listening port to match the auth origin", () => {
  assert.deepEqual(resolveLocalLivePorts({ appOriginText: "http://localhost:3001", requestedPortText: "3001" }), {
    port: 3001, appOriginPort: 3001, publicPort: 3001, containerBindRequested: false,
  });
  assert.throws(() => resolveLocalLivePorts({
    appOriginText: "http://localhost:3001", requestedPortText: "3000",
  }), /PORT must match APP_ORIGIN/);
});

test("container mode separates internal listen port from the mapped public auth port", () => {
  assert.deepEqual(resolveLocalLivePorts({
    appOriginText: "http://localhost:3001", requestedPortText: "3000", publicPortText: "3001",
    containerBindRequested: true, insideContainer: true,
  }), { port: 3000, appOriginPort: 3001, publicPort: 3001, containerBindRequested: true });
});

test("container mode fails closed when public-port evidence is absent or mismatched", () => {
  for (const publicPortText of [undefined, "3000", "3001junk", "0", "65536"]) {
    assert.throws(() => resolveLocalLivePorts({
      appOriginText: "http://localhost:3001", requestedPortText: "3000", publicPortText,
      containerBindRequested: true, insideContainer: true,
    }));
  }
});

test("container binding cannot be requested outside a container", () => {
  assert.throws(() => resolveLocalLivePorts({
    appOriginText: "http://localhost:3001", requestedPortText: "3000", publicPortText: "3001",
    containerBindRequested: true, insideContainer: false,
  }), /valid only inside a Docker container/);
});

test("local origin remains restricted to localhost HTTP without paths", () => {
  for (const appOriginText of ["https://localhost:3001", "http://127.0.0.1:3001", "http://localhost:3001/path"]) {
    assert.throws(() => resolveLocalLivePorts({ appOriginText, requestedPortText: "3001" }));
  }
});
