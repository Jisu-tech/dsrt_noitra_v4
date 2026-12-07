import http from "node:http";

const AUTH_ROUTES = ["/sign-in", "/create-account"];

function requestStatus(port, path, timeoutMs) {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path, timeout: timeoutMs }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("timeout", () => { request.destroy(); resolve(0); });
    request.once("error", () => resolve(0));
  });
}

/** Treat local auth as ready only when both public entry pages return HTTP 200. */
export async function checkLocalLiveAuthPages(port, getStatus = requestStatus) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ready: false, routes: AUTH_ROUTES.map((path) => ({ path, status: 0 })) };
  }
  const routes = await Promise.all(AUTH_ROUTES.map(async (path) => ({
    path,
    status: await getStatus(port, path, 10_000),
  })));
  return { ready: routes.every((route) => route.status === 200), routes };
}
