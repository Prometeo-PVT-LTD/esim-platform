import { Controller, Delete, Get, HttpCode, Module, Patch, Post } from "@nestjs/common";
import { CurrentStaff, type StaffPrincipal } from "../../src/modules/auth/current-staff.js";
import { RequirePermission } from "../../src/modules/permissions/access.decorators.js";

/**
 * Routes for the authorization tests only: most permissions have no real endpoint yet.
 * Each one answers { ok: true, role } when it lets the caller through.
 */
@Controller("sample")
export class SampleController {
  @Get("tenants")
  @RequirePermission("tenant.view")
  listTenants(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Post("tenants")
  @HttpCode(200)
  @RequirePermission("tenant.create")
  createTenant(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Delete("tenants/:id")
  @RequirePermission("tenant.delete")
  deleteTenant(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Post("invoices/:id/void")
  @HttpCode(200)
  @RequirePermission("invoice.void")
  voidInvoice(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Get("staff")
  @RequirePermission("platform_user.view")
  listStaff(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Patch("plans/:id")
  @RequirePermission("plan.update")
  updatePlan(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }

  @Get("break-glass")
  @RequirePermission("break_glass.view_all")
  listBreakGlass(@CurrentStaff() staff: StaffPrincipal) {
    return { ok: true, role: staff.role };
  }
}

@Module({ controllers: [SampleController] })
export class SampleRoutesModule {}
