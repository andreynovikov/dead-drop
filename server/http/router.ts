import type { IncomingMessage, ServerResponse } from 'node:http';

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: Readonly<Record<string, string>>;
  /** Client IP (see lib/ip.ts). For rate limiting only; never log it. */
  readonly ip: string;
}

export type RouteHandler = (ctx: RouteContext) => Promise<void> | void;

export type RouteMatch =
  | {
      readonly kind: 'found';
      readonly handler: RouteHandler;
      readonly params: Record<string, string>;
      /** The route as registered, e.g. `/api/v1/files/:fileId`: loggable, it holds no IDs. */
      readonly route: string;
    }
  | { readonly kind: 'method-not-allowed'; readonly allow: string }
  | { readonly kind: 'not-found' };

interface Route {
  readonly method: string;
  readonly path: string;
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  readonly handler: RouteHandler;
}

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Exact paths with `:name` segments, e.g. `/api/v1/files/:fileId/chunks/:index`. A segment may
 * end in a literal after its name: `:index.png`.
 */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: RouteHandler): this {
    const keys: string[] = [];
    const source = path
      .split('/')
      .map((segment) => {
        const param = /^:(\w+)(.*)$/.exec(segment);
        if (!param) return literal(segment);
        keys.push(param[1] as string);
        return `([^/]+?)${literal(param[2] ?? '')}`;
      })
      .join('/');
    this.routes.push({ method, path, pattern: new RegExp(`^${source}$`), keys, handler });
    return this;
  }

  match(method: string, pathname: string): RouteMatch {
    const allowed: string[] = [];
    for (const route of this.routes) {
      const m = route.pattern.exec(pathname);
      if (!m) continue;
      if (route.method !== method) {
        allowed.push(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      route.keys.forEach((key, i) => {
        params[key] = m[i + 1] ?? '';
      });
      return { kind: 'found', handler: route.handler, params, route: route.path };
    }
    return allowed.length > 0
      ? { kind: 'method-not-allowed', allow: [...new Set(allowed)].join(', ') }
      : { kind: 'not-found' };
  }
}
