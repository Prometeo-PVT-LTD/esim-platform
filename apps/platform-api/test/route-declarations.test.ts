import "reflect-metadata";
import { Controller, Get, Post, type Type } from "@nestjs/common";
import type { DiscoveryService } from "@nestjs/core";
import { describe, expect, it } from "vitest";
import { ApiModule } from "../src/api.module.js";
import type { PlatformConfig } from "../src/core/config/config.js";
import type { SecretStore } from "../src/core/secrets/secret-store.js";
import {
  Public,
  RequirePermission,
  SignedIn,
} from "../src/modules/permissions/access.decorators.js";
import {
  controllersOf,
  RouteDeclarationCheck,
  routesOf,
  undeclaredRoutes,
} from "../src/modules/permissions/route-declarations.js";

/** Only builds the module tree; nothing is started, so the settings are never read. */
const apiModule = ApiModule.forRoot({
  config: {} as PlatformConfig,
  secrets: {} as SecretStore,
  workerCalls: null,
});

function describeAccess(route: ReturnType<typeof routesOf>[number]): string {
  if (!route.access) return "NONE";
  return route.access.kind === "permission" ? route.access.code : route.access.kind;
}

describe("every route of the API declares its access", () => {
  const routes = routesOf(controllersOf(apiModule));

  it("finds the routes", () => {
    expect(routes.length).toBeGreaterThan(0);
  });

  it("no route is left without @Public(), @SignedIn() or @RequirePermission()", () => {
    expect(undeclaredRoutes(routes)).toEqual([]);
  });

  it("lists exactly these routes and declarations (update it when a route is added)", () => {
    const table = routes.map((r) => `${r.method} ${r.path} ${describeAccess(r)}`).sort();
    expect(table).toEqual(
      [
        "GET /health public",
        "POST /auth/sign-in public",
        "POST /auth/sign-in/code public",
        "POST /auth/sign-in/passkey/options public",
        "POST /auth/sign-in/passkey public",
        "POST /auth/refresh public",
        "POST /auth/sign-out public",
        "GET /auth/me signed_in",
        "POST /auth/mfa signed_in",
        "POST /auth/mfa/passkey/options signed_in",
        "POST /auth/mfa/passkey signed_in",
        "POST /auth/password platform_account.password.change",
        "POST /auth/2fa/reset platform_account.2fa.update",
        "POST /auth/2fa/reset/confirm platform_account.2fa.update",
        "GET /auth/sessions signed_in",
        "DELETE /auth/sessions/:id signed_in",
        "DELETE /auth/sessions signed_in",
        "GET /auth/passkeys signed_in",
        "POST /auth/passkeys/options platform_account.passkey.add",
        "POST /auth/passkeys platform_account.passkey.add",
        "DELETE /auth/passkeys/:id platform_account.passkey.remove",
        "GET /auth/setup/:token public",
        "POST /auth/setup/:token/password public",
        "POST /auth/setup/:token/totp public",
        "GET /audit platform_audit.view",
        "GET /audit/export platform_audit.export",
        "POST /audit/verify platform_audit.verify",
        "GET /staff platform_user.view",
        "GET /staff/:id platform_user.view",
        "POST /staff/invites platform_user.create",
        "POST /staff/:id/invite platform_user.create",
        "PATCH /staff/:id platform_user.update",
        "PUT /staff/:id/role platform_user.role.change",
        "POST /staff/:id/disable platform_user.disable",
        "POST /staff/:id/enable platform_user.enable",
        "POST /staff/:id/unlock platform_user.unlock",
        "GET /plans plan.view",
        "GET /plans/:id plan.view",
        "POST /plans plan.create",
        "PATCH /plans/:id plan.update",
        "POST /plans/:id/retire plan.retire",
        "GET /provisioning-jobs/:id provisioning.view",
        "POST /provisioning-jobs/:id/resume provisioning.resume",
        "POST /provisioning-jobs/:id/cancel provisioning.cancel",
        "GET /tenants/:id/provisioning-jobs provisioning.view",
        "PUT /tenants/:id/yesim-token yesim_connection.token.rotate",
        "PUT /tenants/:id/sftp-login yesim_connection.cdr_access.update",
        "GET /tenants tenant.view",
        "POST /tenants tenant.create",
        "GET /tenants/:id tenant.view",
        "PATCH /tenants/:id tenant.update",
        "PATCH /tenants/:id/limits tenant_limit.update",
        "POST /tenants/:id/suspend tenant.suspend",
        "POST /tenants/:id/resume tenant.resume",
      ].sort(),
    );
  });
});

describe("the route listing", () => {
  @Controller("things")
  class Base {
    @Get()
    @RequirePermission("tenant.view")
    list() {}
  }

  @Controller("things")
  class Things extends Base {
    @Post(":id/hide")
    @SignedIn()
    hide() {}

    @Get("forgotten")
    forgotten() {}

    /** Not a route: no HTTP method. */
    helper() {}
  }

  it("finds inherited routes, skips plain methods, and names what is undeclared", () => {
    const routes = routesOf([Things]);
    expect(routes.map((r) => `${r.method} ${r.path} ${r.handler}`).sort()).toEqual([
      "GET /things Things.list",
      "GET /things/forgotten Things.forgotten",
      "POST /things/:id/hide Things.hide",
    ]);
    expect(undeclaredRoutes(routes)).toEqual(["GET /things/forgotten (Things.forgotten)"]);
  });

  it("a second declaration on the same route is an error when the code loads", () => {
    expect(() => {
      class Twice {
        @Public()
        @SignedIn()
        handler() {}
      }
      return Twice;
    }).toThrow("a route declares its access only once");
  });
});

describe("RouteDeclarationCheck", () => {
  const checkWith = (controllers: Type[]) =>
    new RouteDeclarationCheck({
      getControllers: () => controllers.map((metatype) => ({ metatype })),
    } as unknown as DiscoveryService);

  @Controller("ok")
  class Declared {
    @Get()
    @Public()
    get() {}
  }

  @Controller("open")
  class Undeclared {
    @Get()
    get() {}
  }

  it("lets the API start when every route is declared", () => {
    expect(() => checkWith([Declared]).onApplicationBootstrap()).not.toThrow();
  });

  it("stops the API from starting and names the undeclared route", () => {
    expect(() => checkWith([Declared, Undeclared]).onApplicationBootstrap()).toThrow(
      "GET /open (Undeclared.get)",
    );
  });
});
