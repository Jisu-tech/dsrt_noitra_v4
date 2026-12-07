function parsePort(value, name) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^[0-9]{1,5}$/.test(value)) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  return port;
}

function parseLoopbackOrigin(originText) {
  if (originText === undefined) return undefined;
  let origin;
  try {
    origin = new URL(originText);
  } catch {
    throw new Error("APP_ORIGIN must be a valid loopback HTTP origin for the local live launcher");
  }
  if (origin.protocol !== "http:" || origin.hostname !== "localhost" || origin.username || origin.password
    || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("APP_ORIGIN must be a valid loopback HTTP origin for the local live launcher");
  }
  return origin.port === "" ? 80 : Number(origin.port);
}

/** Keep the public auth origin distinct from Docker's internal listening port. */
export function resolveLocalLivePorts(input) {
  const appOriginPort = parseLoopbackOrigin(input.appOriginText);
  const requestedPort = parsePort(input.requestedPortText, "PORT");
  const publicPort = parsePort(input.publicPortText, "NOITRA_PUBLIC_PORT");
  const containerBindRequested = input.containerBindRequested === true;
  if (containerBindRequested && !input.insideContainer) {
    throw new Error("Refusing container bind: this launch option is valid only inside a Docker container");
  }
  if (containerBindRequested) {
    if (appOriginPort === undefined || publicPort === undefined || publicPort !== appOriginPort) {
      throw new Error("NOITRA_PUBLIC_PORT must match APP_ORIGIN's port in container mode");
    }
  }

  const port = requestedPort ?? appOriginPort ?? 3002;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be a valid TCP port");
  }
  if (!containerBindRequested && requestedPort !== undefined
    && appOriginPort !== undefined && port !== appOriginPort) {
    throw new Error("PORT must match APP_ORIGIN's port so authentication links return to this local app");
  }
  return { port, appOriginPort, publicPort: containerBindRequested ? publicPort : port,
    containerBindRequested };
}

