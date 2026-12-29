import {
  type DynamicModule,
  Injectable,
  type OnApplicationBootstrap,
  RequestMethod,
  type Type,
} from "@nestjs/common";
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from "@nestjs/common/constants.js";
import { DiscoveryService } from "@nestjs/core";
import { type RouteAccess, routeAccessOf } from "./access.decorators.js";

/** One HTTP route and what it declares. */
export interface ListedRoute {
  readonly method: string;
  /** The route pattern, e.g. /auth/setup/:token. */
  readonly path: string;
  /** Controller.method, to find it in the code. */
  readonly handler: string;
  readonly access: RouteAccess | undefined;
}

function joinPath(...parts: (string | undefined)[]): string {
  const segments = parts.flatMap((part) => (part ?? "").split("/")).filter((s) => s !== "");
  return `/${segments.join("/")}`;
}

function firstPath(value: unknown): string | undefined {
  return Array.isArray(value) ? (value[0] as string | undefined) : (value as string | undefined);
}

/** The route pattern of a handler, e.g. /audit/export. Used in audit rows instead of the URL. */
export function routePathOf(controller: Type, handler: object): string {
  return joinPath(
    firstPath(Reflect.getMetadata(PATH_METADATA, controller)),
    firstPath(Reflect.getMetadata(PATH_METADATA, handler)),
  );
}

/** Every route of these controllers, including methods they inherit. */
export function routesOf(controllers: Iterable<Type>): ListedRoute[] {
  const routes: ListedRoute[] = [];
  for (const controller of controllers) {
    const seen = new Set<string>();
    for (
      let proto: object | null = controller.prototype as object;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === "constructor" || seen.has(name)) continue;
        seen.add(name);
        const handler = Object.getOwnPropertyDescriptor(proto, name)?.value as unknown;
        if (typeof handler !== "function") continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (method === undefined) continue;
        routes.push({
          method: RequestMethod[method],
          path: routePathOf(controller, handler),
          handler: `${controller.name}.${name}`,
          access: routeAccessOf(handler),
        });
      }
    }
  }
  return routes;
}

/** Every controller of a module and of the modules it imports. */
export function controllersOf(root: Type | DynamicModule): Type[] {
  const found = new Set<Type>();
  const visited = new Set<unknown>();
  const visit = (entry: unknown): void => {
    if (!entry || visited.has(entry)) return;
    visited.add(entry);
    const dynamic =
      typeof entry === "object" && "module" in entry ? (entry as DynamicModule) : null;
    const moduleClass = dynamic ? dynamic.module : (entry as Type);
    const read = (key: string) =>
      (Reflect.getMetadata(key, moduleClass) as unknown[] | undefined) ?? [];
    for (const c of [...read(MODULE_METADATA.CONTROLLERS), ...(dynamic?.controllers ?? [])]) {
      found.add(c as Type);
    }
    for (const m of [...read(MODULE_METADATA.IMPORTS), ...(dynamic?.imports ?? [])]) visit(m);
  };
  visit(root);
  return [...found];
}

/** The routes that declare no access, as readable lines. Empty when every route is declared. */
export function undeclaredRoutes(routes: readonly ListedRoute[]): string[] {
  return routes
    .filter((route) => route.access === undefined)
    .map((route) => `${route.method} ${route.path} (${route.handler})`);
}

/**
 * Stops the API from starting while any route declares no access, so a forgotten
 * declaration is found at once instead of the route being refused at random later.
 */
@Injectable()
export class RouteDeclarationCheck implements OnApplicationBootstrap {
  constructor(private readonly discovery: DiscoveryService) {}

  onApplicationBootstrap(): void {
    const controllers = this.discovery
      .getControllers()
      .map((wrapper) => wrapper.metatype as Type | null)
      .filter((metatype): metatype is Type => metatype !== null);
    const problems = undeclaredRoutes(routesOf(controllers));
    if (problems.length > 0) {
      throw new Error(
        `These routes declare no access (add @Public(), @SignedIn() or @RequirePermission()): ${problems.join(", ")}`,
      );
    }
  }
}
