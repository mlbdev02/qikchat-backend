export default function parseCorsOrigins(value = "") {
  const allowedOrigins = new Set();

  for (const entry of String(value).split(",")) {
    const configuredOrigin = entry.trim();
    if (!configuredOrigin) continue;

    if (/^\d+$/.test(configuredOrigin)) {
      const port = Number(configuredOrigin);
      if (port < 1 || port > 65535) {
        console.warn("[CORS] Ignoring invalid local development port in CORS_ORIGINS.");
        continue;
      }
      for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
        allowedOrigins.add(new URL(`http://${host}:${port}`).origin);
      }
      continue;
    }

    let url;
    try {
      url = new URL(configuredOrigin);
    } catch {
      console.warn("[CORS] Ignoring invalid CORS_ORIGINS entry; use a full HTTP(S) origin or a local development port.");
      continue;
    }

    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      console.warn("[CORS] Ignoring invalid CORS_ORIGINS entry; use a full HTTP(S) origin or a local development port.");
      continue;
    }
    allowedOrigins.add(url.origin);
  }

  return allowedOrigins;
}
