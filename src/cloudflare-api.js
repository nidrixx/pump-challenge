import { handleApiRequest } from './api.js';
import { initializeCloudflareDatabase } from './cloudflare-database.js';
import { config } from './config.js';

function createRequestAdapter(request) {
  const headers = Object.fromEntries(request.headers.entries());
  headers.host = new URL(request.url).host;
  return {
    method: request.method,
    url: request.url,
    headers,
    socket: { remoteAddress: request.headers.get('cf-connecting-ip') || 'cloudflare' },
    async *[Symbol.asyncIterator]() {
      if (!request.body) return;
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          yield Buffer.from(value);
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

class ResponseAdapter {
  constructor() {
    this.statusCode = 200;
    this.headers = new Headers();
    this.body = null;
    this.writableEnded = false;
  }

  setHeader(name, value) {
    this.headers.set(name, value);
  }

  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers)) this.headers.set(name, value);
  }

  end(body = null) {
    this.body = body;
    this.writableEnded = true;
  }

  toResponse() {
    return new Response(this.statusCode === 204 ? null : this.body, {
      status: this.statusCode,
      headers: this.headers,
    });
  }
}

export function createCloudflareApi(ctx) {
  const ready = ctx.blockConcurrencyWhile(async () => {
    initializeCloudflareDatabase(ctx.storage);
  });

  return {
    async fetch(request) {
      await ready;
      config.appUrl = new URL(request.url).origin;
      const req = createRequestAdapter(request);
      const res = new ResponseAdapter();
      await handleApiRequest(req, res, new URL(request.url));
      return res.toResponse();
    },
  };
}
