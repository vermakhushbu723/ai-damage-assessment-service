import { Router } from 'express';
import { settings } from '../config.js';
import { asyncHandler, badRequest, notFound, HttpError, checkPassword, conflict, normalizePhone, validate } from '../utils/http.js';
import { hasServiceKey } from '../middleware/authenticate.js';
import { PERMISSION_MODULES } from '../constants.js';
import {
    findUser, findUserRowByLogin, findUserRow, listUsersByRole, recordUserLoginSuccess, recordUserLoginFailure, setUserPassword,
    insertUser, setUserStatus, updateUser,
} from '../models/userModel.js';
import { findRole } from '../models/roleModel.js';
import { findRecord, listRecords, updateRecord } from '../models/recordModel.js';
import { getSetting, setSetting } from '../models/settingsModel.js';
import { SHAPES } from './settings.js';
import { RESOURCES, buildRouter } from './resources.js';
import { findClaim } from '../models/claimModel.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import { auditEvent } from '../services/audit.js';
import { insertAdmin, findAdminRowById, adminEmailTaken, setAdminStatus, setAdminPassword, findAdminRowByIdentifier } from '../models/adminModel.js';
import { nextSequentialId } from '../utils/ids.js';
import { db, transaction } from '../db/database.js';

// Server-to-server API for the other panel backends (today: callcenter-service,
// the backend of car-damage-insurance-callcenter). Users are created here in
// Admin > Create Users and sign in on those portals through this API, so a
// suspended account or a changed role takes effect everywhere at once.
//
// Every call needs X-Service-Key = CLAIMS_INGEST_KEY (the same key the claim
// systems use for /claims/ingest). The calling service forwards the browser's
// IP / User-Agent so Audit Logs show the real client.

const router = Router();

router.use((req, _res, next) => {
    if (!settings.claimsIngestKey) return next(new HttpError(503, 'Internal API is disabled: set CLAIMS_INGEST_KEY in admin-service .env.'));
    if (!hasServiceKey(req)) return next(new HttpError(401, 'Invalid service key.'));
    return next();
});

/** Roles that only use the mobile apps -- never a web portal. */
const MOBILE_ONLY_ROLES = ['preinspection-agent', 'preinspection-surveyor', 'internal-surveyor', 'external-surveyor'];
const PORTALS = { callcenter: 'Call Center Portal' };

/** Modules this role may at least view. */
const viewableModules = (role) => PERMISSION_MODULES.filter((m) => role?.permissions?.[m]?.view);

/** Why this role cannot be used on a web portal, or null. */
function roleBlock(roleKey, role) {
    if (!role) return 'This account has no role. Contact your admin.';
    if (MOBILE_ONLY_ROLES.includes(roleKey)) return `${role.name} accounts use the mobile app, not this portal.`;
    if (!viewableModules(role).length) return 'Your role has no access to this portal. Contact your admin.';
    return null;
}

/** Why this user cannot use a web portal at all, or null. */
function accountBlock(user) {
    if (user.status !== 'Active') return `This account is ${user.status}. Contact your admin.`;
    if (user.platform === 'mobile') return 'This account has mobile access only. Ask your admin to enable web access.';
    return null;
}

/**
 * What a portal needs to know about its signed-in user. A user may hold
 * several roles: `roles` lists those usable on a web portal (the portal lets
 * the user switch between them); roleKey / permissions are the active one --
 * `activeRoleKey` when it is one of them, else the primary role, else the
 * first usable role.
 */
function portalUser(user, activeRoleKey) {
    const all = user.roleKeys.map((key) => ({ key, role: findRole(key) }));
    const usable = all.filter(({ key, role }) => !roleBlock(key, role));
    const active = usable.find((r) => r.key === activeRoleKey) ?? usable.find((r) => r.key === user.roleKey) ?? usable[0] ?? all[0];
    const role = active?.role;
    const branch = user.extra?.branchId ? findRecord('branches', user.extra.branchId) : null;
    return {
        id: user.id,
        userId: user.userId,
        name: user.name,
        email: user.email,
        contact: user.contact,
        employeeId: user.employeeId,
        roleKey: active?.key ?? user.roleKey,
        roleName: role?.name ?? user.roleKey,
        roleShort: role?.short ?? null,
        roles: usable.map(({ key, role: r }) => ({ roleKey: key, roleName: r.name, roleShort: r.short ?? null, level: r.level ?? null, permissions: r.permissions ?? {} })),
        organization: user.organization,
        department: user.department ?? null,
        city: user.city ?? null,
        state: user.state ?? null,
        branchId: branch?.id ?? null,
        branch: branch?.name ?? null,
        agentCode: user.extra?.agentCode ?? null,
        workshopName: user.extra?.workshopName ?? null,
        status: user.status,
        platform: user.platform,
        mustChangePassword: user.mustChangePassword,
        permissions: role?.permissions ?? {},
        blocked: accountBlock(user) ?? (usable.length ? null : roleBlock(active?.key, role)),
    };
}

const actorOf = (row) => (row ? { id: row.id, name: row.name, role: 'Portal user' } : null);

/**
 * POST /api/v1/internal/portal-login { identifier, password, portal }
 * identifier = User ID or email. Same lockout as every other sign-in
 * (5 wrong passwords -> 15 minutes). -> { user }
 */
router.post('/portal-login', asyncHandler(async (req, res) => {
    const identifier = String(req.body?.identifier ?? '').trim();
    const password = String(req.body?.password ?? '');
    const portal = PORTALS[req.body?.portal] ? req.body.portal : null;
    if (!portal) throw badRequest(`portal must be one of: ${Object.keys(PORTALS).join(', ')}.`);
    if (!identifier || !password) throw badRequest('User ID and password are required.');

    const row = findUserRowByLogin(identifier);
    const module = PORTALS[portal];
    const fail = (detail, status = 401) => {
        auditEvent(req, { update: 'Portal login attempt', reference: 'Failed Login', module, status: 'Failed', detail: `${identifier}: ${detail}`, actor: actorOf(row) ?? { name: identifier } });
        throw new HttpError(status, detail);
    };
    if (!row) fail('Invalid user ID or password.');
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
        const minutes = Math.ceil((new Date(row.locked_until) - Date.now()) / 60_000);
        fail(`Too many failed attempts. Try again in ${minutes} minute${minutes > 1 ? 's' : ''}.`, 423);
    }
    if (!verifyPassword(password, row.password_hash)) {
        const { lockedUntil, failed } = recordUserLoginFailure(row.id, settings.maxFailedLogins, settings.lockMinutes);
        fail(lockedUntil
            ? `Too many failed attempts. Account locked for ${settings.lockMinutes} minutes.`
            : `Invalid user ID or password. ${settings.maxFailedLogins - failed} attempt(s) left.`);
    }
    const user = portalUser(findUser(row.id));
    if (user.blocked) fail(user.blocked, 403);

    recordUserLoginSuccess(row.id);
    auditEvent(req, { update: 'Portal login', reference: 'Login', module, actor: actorOf(row) });
    res.json({ user });
}));

/** POST /api/v1/internal/portal-logout { userId, portal } -- recorded in Audit Logs. */
router.post('/portal-logout', (req, res) => {
    const row = findUserRow(String(req.body?.userId ?? ''));
    if (row) auditEvent(req, { update: 'Portal logout', reference: 'Logout', module: PORTALS[req.body?.portal] ?? 'Portal', actor: actorOf(row) });
    res.json({ ok: true });
});

/**
 * GET /api/v1/internal/users/:id?role=claim-handler -- re-checked by the
 * portals on every request (they cache it briefly); `role` = the role the
 * user picked on the portal.
 */
router.get('/users/:id', (req, res) => {
    const user = findUser(req.params.id);
    if (!user) throw notFound('User');
    res.json(portalUser(user, req.query.role ? String(req.query.role) : undefined));
});

/** POST /api/v1/internal/users/:id/change-password { currentPassword, newPassword } */
router.post('/users/:id/change-password', asyncHandler(async (req, res) => {
    const row = findUserRow(req.params.id);
    if (!row) throw notFound('User');
    const { currentPassword, newPassword } = req.body ?? {};
    if (!verifyPassword(String(currentPassword ?? ''), row.password_hash)) throw badRequest('Current password is incorrect.');
    checkPassword(newPassword, 'New password');
    if (newPassword === currentPassword) throw badRequest('New password must be different from the current one.');
    setUserPassword(row.id, hashPassword(newPassword), { mustChange: false });
    auditEvent(req, { update: `Password changed · ${row.user_id}`, reference: 'Password Reset', module: 'Security', actor: actorOf(row) });
    res.json({ ok: true });
}));

/**
 * GET /api/v1/internal/directory?roles=claim-handler,internal-surveyor
 * People the portals assign work to (handlers, surveyors, approvers),
 * with their current claim load. Inactive users are included (status) so a
 * portal can show who is on leave; it decides who can be picked.
 */
router.get('/directory', (req, res) => {
    const roles = String(req.query.roles ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!roles.length) throw badRequest('roles is required.');
    const branches = Object.fromEntries(listRecords('branches').map((b) => [b.id, b]));
    const rows = roles.flatMap((key) => {
        const role = findRole(key);
        if (!role) return [];
        return listUsersByRole(key).map((u) => {
            const branch = branches[u.extra?.branchId];
            return {
                id: u.id,
                userId: u.userId,
                name: u.name,
                employeeId: u.employeeId,
                email: u.email,
                contact: u.contact,
                roleKey: key,
                roleName: role.name,
                primaryRoleKey: u.roleKey,
                accountType: u.accountType ?? null,
                status: u.status,
                department: u.department ?? null,
                city: u.city ?? u.geoCity ?? branch?.city ?? null,
                state: u.state ?? u.geoState ?? branch?.state ?? null,
                pinCode: u.pinCode ?? null,
                zones: u.zones ?? [],
                organization: u.organization,
                branchId: branch?.id ?? null,
                branch: branch?.name ?? null,
                dateOfJoining: u.dateOfJoining ?? null,
                reportingManagerId: u.reportingManagerId ?? null,
                extra: u.extra ?? {},
                handlerStats: u.handlerStats,
            };
        });
    });
    res.json(rows);
});

/**
 * POST /api/v1/internal/org-members { adminIds: [...], organization? } -> { admins, users }
 * One organization's Admin portal accounts (Super Admin > Organizations > view):
 * its admin logins (adminIds), the users those admins created in Create Users,
 * and the users the Super Admin console issued for it (created_by 'superadmin',
 * same organization name). adminsOnly: true -> just the admins (Super Admin > Admin Users).
 */
router.post('/org-members', (req, res) => {
    const adminIds = (Array.isArray(req.body?.adminIds) ? req.body.adminIds : []).map(String).filter(Boolean).slice(0, 1000);
    const organization = String(req.body?.organization ?? '').trim();
    if (!adminIds.length && !organization) throw badRequest('adminIds or organization is required.');
    const adminsOnly = req.body?.adminsOnly === true;
    const admins = adminIds.map(findAdminRowById).filter(Boolean).map((a) => ({
        id: a.id, name: a.name, email: a.email, mobile: a.mobile, status: a.status, lastLoginAt: a.last_login_at, createdAt: a.created_at,
    }));
    if (adminsOnly) return res.json({ admins, users: [] });
    const marks = adminIds.map(() => '?').join(', ');
    const conds = [];
    const args = [];
    if (adminIds.length) { conds.push(`created_by IN (${marks})`); args.push(...adminIds); }
    if (organization) { conds.push("(created_by = 'superadmin' AND lower(organization) = lower(?))"); args.push(organization); }
    const rows = db.prepare(`SELECT * FROM users WHERE ${conds.join(' OR ')} ORDER BY created_at DESC, id DESC`).all(...args);
    const users = rows.map((u) => {
        const data = (() => { try { return JSON.parse(u.data || '{}'); } catch { return {}; } })();
        return {
            id: u.id,
            userId: u.user_id,
            employeeId: u.employee_id,
            name: u.name,
            email: u.email,
            contact: u.contact,
            roleKey: u.role_key,
            roleName: findRole(u.role_key)?.name ?? u.role_key,
            status: u.status,
            organization: u.organization,
            branch: (data.extra?.branchId && findRecord('branches', data.extra.branchId)?.name) || data.branch || null,
            createdBy: u.created_by,
            lastLoginAt: u.last_login_at ?? null,
            createdAt: u.created_at,
        };
    });
    res.json({ admins, users });
});

/**
 * POST /api/v1/internal/identify { identifier }
 *   -> { kind: 'admin' | 'user' | null, loginId, names: [{ kind, loginId }] }
 * Which account a sign-in name belongs to (website common login): by login ID
 * (kind + loginId), and the accounts whose full name is exactly this (names).
 */
router.post('/identify', (req, res) => {
    const identifier = String(req.body?.identifier ?? '').trim();
    if (!identifier) throw badRequest('identifier is required.');
    const admin = findAdminRowByIdentifier(identifier);
    const user = admin ? null : findUserRowByLogin(identifier);
    const names = [
        ...db.prepare('SELECT id FROM admins WHERE lower(trim(name)) = lower(?)').all(identifier).map((r) => ({ kind: 'admin', loginId: r.id })),
        ...db.prepare('SELECT user_id FROM users WHERE lower(trim(name)) = lower(?)').all(identifier).map((r) => ({ kind: 'user', loginId: r.user_id })),
    ];
    res.json({ kind: admin ? 'admin' : user ? 'user' : null, loginId: admin?.id ?? user?.user_id ?? null, names });
});

/** GET /api/v1/internal/triggers?open=1 -- fraud triggers of every claim (call center approver dashboard). */
router.get('/triggers', (req, res) => {
    const all = listRecords('triggers');
    res.json(req.query.open === '1' ? all.filter((t) => t.status !== 'Cleared') : all);
});

// ---------- Fraud Triggers, edited by the National Manager in the call center portal ----------
// Same data as Admin > Fraud Routing / Fraud Trigger Rules / Trigger History,
// so a change made in either portal is what the claim pipeline uses.

/** GET /api/v1/internal/fraud -> { routing: { matrix, safeguards }, rules, triggers } */
router.get('/fraud', (_req, res) => {
    const routing = getSetting('routing');
    res.json({
        routing: { matrix: routing.matrix ?? [], safeguards: routing.safeguards ?? [] },
        rules: listRecords('fraudRules', { order: 'asc' }),
        triggers: listRecords('triggers'),
    });
});

/** PUT /api/v1/internal/fraud/routing { matrix, safeguards } */
router.put('/fraud/routing', (req, res) => {
    const body = req.body ?? {};
    const stored = setSetting('routing', { ...getSetting('routing'), ...SHAPES.routing(body) });
    res.json({ matrix: stored.matrix, safeguards: stored.safeguards });
});

/** POST /api/v1/internal/fraud-rules/publish -- every draft change goes live. */
router.post('/fraud-rules/publish', (_req, res) => {
    const drafts = listRecords('fraudRules', { order: 'asc' }).filter((r) => r.pending);
    transaction(() => drafts.forEach((r) => updateRecord('fraudRules', r.id, { pending: false })));
    res.json({ published: drafts.length, rules: listRecords('fraudRules', { order: 'asc' }) });
});

const resourceAt = (path) => RESOURCES.find((d) => d.path === path);
router.use('/fraud-rules', buildRouter(resourceAt('/fraud-rules'))); // GET / POST / PATCH / DELETE
router.use('/triggers', buildRouter(resourceAt('/triggers'))); // PATCH /:id { status, reviewer }

/** GET /api/v1/internal/claims/:id -- the claim as the Admin portal sees it, plus its fraud triggers. */
router.get('/claims/:id', (req, res) => {
    const claim = findClaim(req.params.id);
    if (!claim) throw notFound('Claim');
    const triggers = listRecords('triggers').filter((t) => t.claim === claim.id);
    res.json({ claim, triggers });
});

// ---------- accounts created by the Super Admin (superadmin-service) ----------

const ACCOUNT_STATUSES = ['Active', 'Inactive', 'Pending', 'Suspended', 'On Leave', 'Resigned'];

/**
 * POST /api/v1/internal/accounts -- a login ID issued in the Super Admin console.
 * { kind: "admin", id, name, email, mobile?, password }         -> Admin portal sign-in (login with id, email or mobile)
 * { kind: "user", id, name, email, mobile?, roleKey, roleKeys?, password, -> Create Users account (call center portal / apps,
 *   status?, organization?, branch?, platform? }                    login with id or email), first login changes the password
 */
/** Validated role keys (existing roles, no duplicates); `primary` goes first. */
function accountRoleKeys(list, primary) {
    if (list !== undefined && !Array.isArray(list)) throw badRequest('roleKeys must be a list.');
    const keys = [...new Set([primary, ...(list ?? [])].filter(Boolean).map(String))];
    if (!keys.length) throw badRequest('At least one role is required.');
    const missing = keys.find((k) => !findRole(k));
    if (missing) throw badRequest(`Role "${missing}" does not exist in the Admin portal.`);
    return keys;
}

router.post('/accounts', asyncHandler(async (req, res) => {
    const body = validate(req.body, {
        kind: { required: true, oneOf: ['admin', 'user'], label: 'kind' },
        id: { required: true, max: 40, label: 'Login ID' },
        name: { required: true, min: 2, max: 100, label: 'Name' },
        email: { required: true, email: true, label: 'Email' },
        mobile: { phone: true, label: 'Mobile number' },
        password: { required: true, label: 'Password' },
        roleKey: { label: 'Role' },
        status: { oneOf: ACCOUNT_STATUSES, label: 'Status' },
        organization: { max: 150, label: 'Organization' },
        branch: { max: 80, label: 'Branch' },
        platform: { oneOf: ['Web', 'Mobile', 'Both'], label: 'Platform' },
    });
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/.test(body.id)) throw badRequest('Login ID is invalid.');
    checkPassword(body.password, 'Password');
    const email = body.email.toLowerCase();
    const mobile = body.mobile ? normalizePhone(body.mobile) : null;
    const loginTaken = db.prepare('SELECT 1 FROM admins WHERE lower(id) = lower(?) UNION SELECT 1 FROM users WHERE lower(user_id) = lower(?) OR lower(employee_id) = lower(?)')
        .get(body.id, body.id, body.id);
    if (loginTaken) throw conflict(`Login ID ${body.id} already exists in the Admin portal.`);

    if (body.kind === 'admin') {
        if (adminEmailTaken(email)) throw conflict(`An Admin portal login with ${email} already exists.`);
        const admin = insertAdmin({ id: body.id, name: body.name, email, mobile, passwordHash: hashPassword(body.password) });
        auditEvent(req, { update: `Admin login ${admin.id} created from the Super Admin console`, reference: 'Created', module: 'Users', actor: { name: 'Super Admin' } });
        return res.status(201).json({ kind: 'admin', id: admin.id, portal: 'Admin Portal' });
    }

    const role = findRole(body.roleKey ?? req.body?.roleKeys?.[0]);
    if (!role) throw badRequest(`Role "${body.roleKey}" does not exist in the Admin portal.`);
    const roleKeys = accountRoleKeys(req.body?.roleKeys, role.key);
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(email)) throw conflict(`A user with ${email} already exists in the Admin portal.`);
    const user = transaction(() => insertUser({
        id: nextSequentialId('users', 'USR', 1000),
        userId: body.id,
        employeeId: body.id,
        name: body.name,
        email,
        contact: mobile,
        roleKey: role.key,
        roleKeys,
        status: body.status ?? 'Active',
        organization: body.organization ?? null,
        accountType: 'External',
        platform: body.platform ?? 'Both',
        branch: body.branch ?? null,
        createdFrom: 'Super Admin',
        extra: {},
        zones: [],
    }, { passwordHash: hashPassword(body.password), createdBy: 'superadmin' }));
    auditEvent(req, { update: `User ${body.id} (${role.name}) created from the Super Admin console`, reference: 'Created', module: 'Users', actor: { name: 'Super Admin' } });
    res.status(201).json({ kind: 'user', id: body.id, userId: user.id, role: role.name });
}));

/**
 * PATCH /api/v1/internal/accounts/:id { status?, password?, roleKeys? } -- User Activation / suspend,
 * password resets and role changes done in the Super Admin console (roleKeys: users only, first = primary).
 */
router.patch('/accounts/:id', (req, res) => {
    const { status, password } = validate(req.body, {
        status: { oneOf: ACCOUNT_STATUSES, label: 'Status' },
        password: { label: 'Password' },
    });
    const roleKeys = req.body?.roleKeys === undefined ? null : accountRoleKeys(req.body.roleKeys);
    if (!status && !password && !roleKeys) throw badRequest('Send status, password and/or roleKeys.');
    if (password) checkPassword(password, 'Password');
    if (findAdminRowById(req.params.id)) {
        if (status) setAdminStatus(req.params.id, status === 'Active' ? 'Active' : 'Suspended');
        if (password) setAdminPassword(req.params.id, hashPassword(password));
        return res.json({ kind: 'admin', id: req.params.id });
    }
    const row = db.prepare('SELECT id FROM users WHERE lower(user_id) = lower(?)').get(req.params.id);
    if (!row) throw notFound('Account');
    if (status) setUserStatus([row.id], status);
    if (password) setUserPassword(row.id, hashPassword(password), { mustChange: true });
    if (roleKeys) updateUser(row.id, { roleKey: roleKeys[0], roleKeys });
    res.json({ kind: 'user', id: req.params.id, ...(roleKeys ? { roleKeys } : {}) });
});

export default router;
