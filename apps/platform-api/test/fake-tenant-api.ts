import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type TenantLimits,
  type TenantLimitsRequest,
  tenantLimitsRequestSchema,
} from "@esim-platform/contracts";
import type { TenantRef } from "../src/modules/secrets/tenant-ref.js";

export interface TenantCall {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: TenantLimitsRequest;
}

type Behaviour = (res: ServerResponse) => void;

/** One made-up tenant: what it stored, what it was sent, and how it answers. */
export class FakeTenant {
  readonly calls: TenantCall[] = [];
  /** The stored values; an older or equal rule as in esim-tenant's internal.service.ts. */
  stored: (TenantLimits & { suspendedAt: string | null }) | null = null;
  /** Replaces the normal answer. The call then changes nothing. */
  behaviour: Behaviour | null = null;
  /** The normal answer waits for this. */
  gate: Promise<void> | null = null;
  running = 0;
  mostAtOnce = 0;

  fail(status: number): void {
    this.behaviour = (res) => {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { code: "internal_error", message: "made up" } }));
    };
  }

  async answer(call: TenantCall, res: ServerResponse): Promise<void> {
    this.calls.push(call);
    this.running += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      if (this.behaviour) return this.behaviour(res);
      const { suspended, ...limits } = tenantLimitsRequestSchema.parse(call.body);
      await this.gate;
      const old = this.stored;
      if (!old || limits.platformUpdatedAt >= old.platformUpdatedAt) {
        const suspendedAt = suspended ? (old?.suspendedAt ?? "2027-01-04T09:00:00.000Z") : null;
        this.stored = { ...limits, suspendedAt };
      }
      res.end(JSON.stringify({ ...this.stored, limitsSyncedAt: "2027-01-04T09:00:00.000Z" }));
    } finally {
      this.running -= 1;
    }
  }
}

/** A server on this machine that plays the API of every tenant, told apart by their slug. */
export async function startFakeTenantApi() {
  const tenants = new Map<string, FakeTenant>();
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += String(chunk)));
    req.on("end", () => {
      const [, slug = "", ...rest] = (req.url ?? "").split("/");
      const call = {
        method: req.method ?? "",
        path: `/${rest.join("/")}`,
        headers: req.headers,
        body: (text ? JSON.parse(text) : null) as TenantLimitsRequest,
      };
      void tenants.get(slug)?.answer(call, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    add(slug: string): FakeTenant {
      const tenant = new FakeTenant();
      tenants.set(slug, tenant);
      return tenant;
    },
    addressOf: (tenant: TenantRef) => `http://127.0.0.1:${port}/${tenant.slug}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export type FakeTenantApi = Awaited<ReturnType<typeof startFakeTenantApi>>;
