import { AppApi } from './cloudflare-do.js';

export { AppApi };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/') {
      url.pathname = '/index.html';
      return env.ASSETS.fetch(new Request(url, request));
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const id = env.APP_API.idFromName('main');
    return env.APP_API.get(id).fetch(request);
  },
};
