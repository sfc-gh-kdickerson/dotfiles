import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DeliveryRejected } from "./delivery.ts";
import { HttpError, send, sendJson } from "./http.ts";
import { createReviewSession, type SessionBinding, type SessionDelivery } from "./session-routes.ts";
import { visualizationPreviewPath } from "./visualizations.ts";

export type { AppearanceDefaults, ContextRoutes } from "./session-routes.ts";

export type ReviewServer = {
  url: string;
  attach: (...binding: SessionBinding) => void;
  detach: () => void;
  close: () => Promise<void>;
  readonly delivery: SessionDelivery | undefined;
};

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/review.js": ["review.js", "text/javascript; charset=utf-8"],
  "/dom.js": ["dom.js", "text/javascript; charset=utf-8"],
  "/render.js": ["render.js", "text/javascript; charset=utf-8"],
  "/annotate.js": ["annotate.js", "text/javascript; charset=utf-8"],
  "/snapshot.js": ["snapshot.js", "text/javascript; charset=utf-8"],
  "/symbols.js": ["symbols.js", "text/javascript; charset=utf-8"],
  "/context": ["context.html", "text/html; charset=utf-8"],
  "/context.js": ["context.js", "text/javascript; charset=utf-8"],
  "/visualizations": ["visualizations.html", "text/html; charset=utf-8"],
  "/visualizations.js": ["visualizations.js", "text/javascript; charset=utf-8"],
  "/visualizations.css": ["visualizations.css", "text/css; charset=utf-8"],
  "/appearance.js": ["appearance.js", "text/javascript; charset=utf-8"],
  "/session.js": ["session.js", "text/javascript; charset=utf-8"],
  "/context.css": ["context.css", "text/css; charset=utf-8"],
  "/navigation.js": ["navigation.js", "text/javascript; charset=utf-8"],
  "/review.css": ["review.css", "text/css; charset=utf-8"],
  "/themes.css": ["themes.css", "text/css; charset=utf-8"],
} as const;
const loopbackAuthority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/;

const tagOf = (data: Buffer) => createHash("sha256").update(data).digest("base64url").slice(0, 16);
// Rewrite asset references to carry their content hash. Leaf modules come first so an importer's hash covers its imports.
async function versionedAssets() {
  const files: string[] = Object.values(assets).map(([file]) => file);
  const raw = new Map<string, string>(
    await Promise.all(files.map(async file => [file, (await readFile(new URL(file, import.meta.url))).toString("utf8")] as const)),
  );
  const done = new Map<string, Buffer>();
  const version = (file: string): Buffer => {
    const cached = done.get(file);
    if (cached) return cached;
    const text = raw
      .get(file)!
      .replace(/(from ["']\.\/|(?:href|src)="\/)([\w-]+\.(?:js|css))(?=['"])/g, (match, lead: string, name: string) =>
        raw.has(name) && name !== file ? `${lead}${name}?v=${tagOf(version(name))}` : match,
      );
    const data = Buffer.from(text);
    done.set(file, data);
    return data;
  };
  return files.map(version);
}

// A directory keeps the same port across restarts, so a port forward to it only needs setting up once. The
// range sits below the OS's ephemeral ports, so it doesn't collide with other programs' random ports; a
// taken port moves to the next, and the last resort is any free port.
const portBase = 30000,
  portSpan = 2700,
  portTries = 8;
export function preferredPorts(root: string): number[] {
  const start = createHash("sha256").update(root).digest().readUInt32BE(0) % portSpan;
  return [...Array.from({ length: portTries }, (_, i) => portBase + ((start + i) % portSpan)), 0];
}
const listen = (server: Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, () => {
      server.off("error", reject);
      resolve();
    });
  });

const reconnecting = "Pi is starting a fresh session. Reconnecting…";

export async function startReviewServer(...binding: SessionBinding): Promise<ReviewServer> {
  const capability = randomBytes(24).toString("base64url");
  const auth = Buffer.from(`Bearer ${capability}`);
  const assetData = await versionedAssets();
  const assetTags = assetData.map(data => `"${tagOf(data)}"`);
  let session: ReturnType<typeof createReviewSession> | undefined = createReviewSession(...binding);
  function detach() {
    session?.dispose();
    session = undefined;
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    // Page URLs carry the working directory name as a query so tabs are distinguishable.
    const [page, query] = req.url?.split("?", 2) ?? [];
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" +
        (page === "/visualizations" ? "; frame-src 'self'" : ""),
    );
    const { host, origin } = req.headers;
    // Port forwarders can present a different loopback address to the browser.
    const authority = host?.match(loopbackAuthority);
    if (
      !authority ||
      Number(authority[1] ?? 80) > 65535 ||
      (origin !== undefined && origin !== `http://${host}`) ||
      (req.headers["sec-fetch-site"] === "cross-site" && page !== "/" && page !== "/context" && page !== "/visualizations")
    ) {
      throw new HttpError(403, "Open the local URL shown in Pi.");
    }
    if (req.method === "GET" && page && Object.hasOwn(assets, page)) {
      const index = Object.keys(assets).indexOf(page);
      const [, type] = assets[page as keyof typeof assets];
      const html = type.startsWith("text/html");
      // Pages carry the session epoch, so the browser skips a round trip to ask for it.
      const epoch = html ? session?.epoch : undefined;
      const body = epoch
        ? Buffer.from(
            assetData[index]!.toString("utf8").replace(
              '<meta charset="utf-8">',
              `<meta charset="utf-8">\n  <meta name="pi-session" content="${epoch}">`,
            ),
          )
        : assetData[index]!;
      const etag = epoch ? `"${tagOf(body)}"` : assetTags[index]!;
      // Pages link assets by content hash, so a versioned asset never changes; pages themselves revalidate.
      const versioned = !html && new URLSearchParams(query).get("v") === assetTags[index]!.slice(1, -1);
      res.setHeader("Cache-Control", versioned ? "private, max-age=31536000, immutable" : "no-cache");
      res.setHeader("ETag", etag);
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304).end();
        return;
      }
      send(res, 200, { "Content-Type": type }, body).catch(() => res.destroy());
      return;
    }
    // Iframe navigation cannot send an Authorization header. The authenticated API issues a
    // short-lived grant that serves only the selected file, not the session or its APIs.
    if (req.method === "GET" && page === visualizationPreviewPath) {
      if (!session) throw new HttpError(503, reconnecting);
      return session.preview(new URLSearchParams(query).get("grant") ?? "", res);
    }
    const header = Buffer.from(req.headers.authorization ?? "");
    if (header.length !== auth.length || !timingSafeEqual(header, auth))
      throw new HttpError(401, "Open the dashboard URL from Pi to connect.");
    if (!session) throw new HttpError(503, reconnecting);
    await session.handle(req, res);
  }
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 20_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent && !res.destroyed) {
        const status = error instanceof HttpError ? error.status : error instanceof DeliveryRejected && error.reason === "busy" ? 409 : 422;
        sendJson(res, status, { error: error instanceof Error ? error.message : "Unable to load review." });
      }
    });
  });
  // Port forwarders (such as Rex) pool upstream sockets and don't notice when an idle one is closed, so a
  // request sent on it hangs. Never time out idle connections; opening one through a tunnel costs far more
  // than a request on an open one.
  server.keepAliveTimeout = 0;
  server.maxConnections = 64;
  for (const port of preferredPorts(binding[0])) {
    try {
      await listen(server, port);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not determine the review server address.");
  return {
    url: `http://127.0.0.1:${address.port}/#${capability}`,
    attach: (...next) => {
      detach();
      session = createReviewSession(...next);
    },
    detach,
    get delivery() {
      return session?.delivery;
    },
    close: async () => {
      detach();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
