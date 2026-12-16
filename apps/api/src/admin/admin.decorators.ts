import type { AdminPermission, StaffSummary } from '@lern/contracts';
import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import { isSelfAction, type StaffActor } from './domain/attribute-rules';

export const IS_ADMIN = 'admin:route';
export const IS_STAFF_PUBLIC = 'admin:public';
export const IS_STAFF_SELF = 'admin:self';
export const REQUIRED_PERMISSIONS = 'admin:permissions';
export const REQUIRED_ANY_PERMISSIONS = 'admin:any-permissions';
export const ADMIN_RULES = 'admin:rules';

// Loaded fresh from the database on every request, so a revoked role or permission counts from the next one
export type StaffSessionContext = StaffActor & { sessionId: string; staff: StaffSummary; csrfToken: string };

// An attribute rule run by StaffAuthGuard after the permission check: false means 403
export type AdminRuleFn = (session: StaffSessionContext, req: { params?: Record<string, unknown> }) => boolean;

// Staff routes: StaffAuthGuard (session cookie + CSRF) replaces the app's bearer check, and they 404 while admin is off.
// Deny by default: each one also needs @RequirePermission, @StaffSelfRoute or @StaffPublic.
export const AdminRoute = () => SetMetadata(IS_ADMIN, true);

// A staff route reachable without a staff session (login)
export const StaffPublic = () => SetMetadata(IS_STAFF_PUBLIC, true);

// Any signed-in staff member, about their own session (me, logout)
export const StaffSelfRoute = () => SetMetadata(IS_STAFF_SELF, true);

// The caller must hold every one listed
export const RequirePermission = (first: AdminPermission, ...rest: AdminPermission[]) => SetMetadata(REQUIRED_PERMISSIONS, [first, ...rest]);

// The caller must hold at least one listed; next to @RequirePermission, both must pass
export const RequireAnyPermission = (first: AdminPermission, ...rest: AdminPermission[]) => SetMetadata(REQUIRED_ANY_PERMISSIONS, [first, ...rest]);

// Appends rather than replaces, so stacked @AdminRule decorators all run; the guard merges class and handler rules too
export const AdminRule =
  (...rules: AdminRuleFn[]): ClassDecorator & MethodDecorator =>
  (target: object, _key?: string | symbol, descriptor?: PropertyDescriptor) => {
    const on = (descriptor?.value as object | undefined) ?? target;
    const existing = (Reflect.getMetadata(ADMIN_RULES, on) as AdminRuleFn[] | undefined) ?? [];
    Reflect.defineMetadata(ADMIN_RULES, [...existing, ...rules], on);
  };

// The route param names a staff account or an app user; isSelfAction checks it against both of the caller's ids.
// A missing, non-string or blank param fails closed.
const noSelf =
  (param = 'id'): AdminRuleFn =>
  (session, req) => {
    const target = req.params?.[param];
    return typeof target === 'string' && target.trim() !== '' && !isSelfAction(session, target);
  };
export const noSelfStaff = noSelf;
export const noSelfUser = noSelf;

export const CurrentStaff = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<{ staff: StaffSessionContext }>().staff,
);
