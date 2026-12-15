import { DurableObject } from 'cloudflare:workers';
import { createCloudflareApi } from './cloudflare-api.js';

export class AppApi extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.api = createCloudflareApi(ctx);
  }

  fetch(request) {
    return this.api.fetch(request);
  }
}
