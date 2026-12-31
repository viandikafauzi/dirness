import indexHtml from "../../web/index.html" with { type: "text" };
import appJs from "../../web/app.js" with { type: "text" };
import styleCss from "../../web/style.css" with { type: "text" };

export interface StaticAsset {
  content: string;
  contentType: string;
}

export const STATIC_ASSETS: Readonly<Record<string, StaticAsset>> = {
  "/": { content: indexHtml, contentType: "text/html; charset=utf-8" },
  "/index.html": { content: indexHtml, contentType: "text/html; charset=utf-8" },
  "/app.js": { content: appJs, contentType: "text/javascript; charset=utf-8" },
  "/style.css": { content: styleCss, contentType: "text/css; charset=utf-8" },
};

export interface HttpServerOptions {
  hostname: string;
  port: number;
  fetch: (request: Request) => Response | Promise<Response>;
}

export interface HttpServer {
  port: number;
  stop: () => void;
}

/** Thin Bun.serve wrapper; the only place HTTP serving touches Bun. */
export function startHttpServer(options: HttpServerOptions): HttpServer {
  const server = Bun.serve({
    hostname: options.hostname,
    port: options.port,
    fetch: options.fetch,
  });
  return {
    port: server.port ?? options.port,
    stop: () => {
      server.stop(true);
    },
  };
}
