import { Router } from 'express';
import { db } from '../db/database.js';
import { asyncHandler, badRequest, HttpError } from '../utils/http.js';
import { authenticate } from '../middleware/authenticate.js';
import { audit } from '../models/claimModel.js';
import {
    fraudState, saveFraudRouting, createFraudRule, updateFraudRule, deleteFraudRule, publishFraudRules, updateTrigger,
} from '../services/adminClient.js';
import { csvCell, fmtDateTime } from '../utils/format.js';

// National Manager > Fraud Triggers: Fraud Routing (matrix + safeguards),
// Fraud Trigger Rules (draft -> publish, simulator) and Trigger History.
// The Admin portal owns this data (its claim pipeline raises the triggers),
// so every call here reads / writes it through admin-service.

const router = Router();
router.use(authenticate);

export const TRIGGER_STATUSES = ['Open', 'Under review', 'Escalated', 'Cleared'];
const DOCUMENTS = ['Original', 'Duplicate', 'Mismatch'];

function nationalOnly(req, _res, next) {
    if (req.user?.roleKey === 'national-manager') return next();
    return next(new HttpError(403, `Your role (${req.user?.roleName ?? 'unknown'}) cannot open Fraud Triggers.`));
}
router.use('/nm/fraud', nationalOnly);

/** Routing matrix row for a score ("50" = 50 and above, "30-49" = a band). */
export function routeFor(matrix, score) {
    return (matrix ?? []).filter((r) => r.active).find((r) => {
        const [lo, hi] = String(r.score).split('-').map(Number);
        return Number.isFinite(hi) ? score >= lo && score <= hi : score >= lo;
    }) ?? null;
}

/** Does `rule` fire for the simulated claim? (same checks as the Admin portal's simulator) */
function fires(rule, sim) {
    switch (rule.key) {
        case 'priorClaims': return sim.priorClaims >= (rule.threshold ?? 3);
        case 'mismatch': return sim.documents === 'Mismatch';
        case 'amount': return sim.amount > (rule.threshold ?? 50000);
        case 'duplicate': return sim.documents === 'Duplicate';
        default: return rule.threshold ? sim.amount > rule.threshold : false;
    }
}

/** Claim number -> this portal's claim id (for links), for the claims we have. */
function claimIds(nos) {
    const list = [...new Set(nos.filter(Boolean))];
    if (!list.length) return new Map();
    const rows = db.prepare(`SELECT id, claim_no FROM claims WHERE claim_no IN (${list.map(() => '?').join(',')})`).all(...list);
    return new Map(rows.map((r) => [r.claim_no, r.id]));
}

function historyRows(state, { from, to, status } = {}) {
    const ids = claimIds(state.triggers.map((t) => t.claim));
    const fromT = from ? Date.parse(`${from}T00:00:00+05:30`) : null;
    const toT = to ? Date.parse(`${to}T23:59:59.999+05:30`) : null;
    return state.triggers
        .filter((t) => !status || status === 'All' || (t.status ?? 'Open') === status)
        .filter((t) => {
            const at = Date.parse(t.at);
            return (fromT === null || at >= fromT) && (toT === null || at <= toT);
        })
        .map((t) => {
            const band = routeFor(state.routing.matrix, Number(t.score) || 0);
            return {
                id: t.id,
                at: t.at,
                claim: t.claim,
                claimId: ids.get(t.claim) ?? null,
                trigger: t.trigger,
                score: Number(t.score) || 0,
                severity: band?.severity ?? null,
                route: t.route || band?.action || '',
                reviewer: t.reviewer || band?.recipient || '',
                hold: t.hold ?? band?.hold ?? 'No',
                status: t.status ?? 'Open',
                auto: !!t.auto,
            };
        })
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

function kpisOf(rows) {
    const open = rows.filter((r) => r.status !== 'Cleared');
    return {
        activeTriggers: open.length,
        autoRouted: rows.filter((r) => r.auto || r.route).length,
        criticalOpen: open.filter((r) => r.severity === 'Critical').length,
        auditQueue: open.filter((r) => /audit/i.test(`${r.route} ${r.reviewer}`)).length,
        autoCleared: rows.filter((r) => r.status === 'Cleared').length,
    };
}

/** GET /api/v1/nm/fraud -> { kpis, routing, rules, openQueue, statuses } */
router.get('/nm/fraud', asyncHandler(async (_req, res) => {
    const state = await fraudState();
    const rows = historyRows(state);
    res.json({
        kpis: kpisOf(rows),
        routing: state.routing,
        rules: state.rules,
        drafts: state.rules.filter((r) => r.pending).length,
        openQueue: rows.filter((r) => r.status !== 'Cleared').slice(0, 8),
        statuses: TRIGGER_STATUSES,
    });
}));

/** PUT /api/v1/nm/fraud/routing { matrix, safeguards } -- Edit / Save of Fraud Routing. */
router.put('/nm/fraud/routing', asyncHandler(async (req, res) => {
    const { matrix, safeguards } = req.body ?? {};
    if (!Array.isArray(matrix) || !Array.isArray(safeguards)) throw badRequest('Send the routing matrix and the safeguards.');
    res.json(await saveFraudRouting({ matrix, safeguards }, req));
}));

const RULE_FIELDS = ['rule', 'stage', 'severity', 'score', 'condition', 'action', 'threshold', 'active', 'key'];
const pick = (body) => Object.fromEntries(RULE_FIELDS.filter((k) => body?.[k] !== undefined).map((k) => [k, body[k]]));

/** POST /api/v1/nm/fraud/rules -- a new rule, saved as a draft until Publish Rules. */
router.post('/nm/fraud/rules', asyncHandler(async (req, res) => {
    res.status(201).json(await createFraudRule({ active: true, ...pick(req.body), pending: true }, req));
}));

/** PATCH /api/v1/nm/fraud/rules/:id -- edit or switch a rule (draft until published). */
router.patch('/nm/fraud/rules/:id', asyncHandler(async (req, res) => {
    const patch = pick(req.body);
    if (!Object.keys(patch).length) throw badRequest('Nothing to change.');
    res.json(await updateFraudRule(req.params.id, { ...patch, pending: true }, req));
}));

router.delete('/nm/fraud/rules/:id', asyncHandler(async (req, res) => {
    res.json(await deleteFraudRule(req.params.id, req));
}));

/** POST /api/v1/nm/fraud/rules/publish -- every draft goes live for new claims. */
router.post('/nm/fraud/rules/publish', asyncHandler(async (req, res) => {
    res.json(await publishFraudRules(req));
}));

/** POST /api/v1/nm/fraud/simulate { amount, priorClaims, documents } -> rules that fire + where it routes. */
router.post('/nm/fraud/simulate', asyncHandler(async (req, res) => {
    const amount = Number(req.body?.amount);
    const priorClaims = Number(req.body?.priorClaims);
    const documents = req.body?.documents ?? 'Original';
    if (!Number.isFinite(amount) || amount < 0) throw badRequest('Claim amount must be a number (0 or more).');
    if (!Number.isInteger(priorClaims) || priorClaims < 0) throw badRequest('Prior claims must be a whole number (0 or more).');
    if (!DOCUMENTS.includes(documents)) throw badRequest(`Documents must be one of: ${DOCUMENTS.join(', ')}.`);
    const state = await fraudState();
    const sim = { amount, priorClaims, documents };
    const hits = state.rules.filter((r) => r.active && fires(r, sim)).map((r) => ({ id: r.id, rule: r.rule, severity: r.severity, score: Number(r.score) || 0, action: r.action, draft: !!r.pending }));
    const score = hits.reduce((s, h) => s + h.score, 0);
    const route = score ? routeFor(state.routing.matrix, score) : null;
    res.json({
        hits,
        score,
        severity: route?.severity ?? null,
        action: route?.action ?? (score ? 'No active routing band' : 'No trigger'),
        recipient: route?.recipient ?? null,
        hold: route?.hold ?? 'No',
    });
}));

/** GET /api/v1/nm/fraud/history?from=YYYY-MM-DD&to=&status=&page=&pageSize= */
router.get('/nm/fraud/history', asyncHandler(async (req, res) => {
    const rows = historyRows(await fraudState(), req.query);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 10));
    const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Math.min(Math.max(1, Number(req.query.page) || 1), totalPages);
    res.json({ rows: rows.slice((page - 1) * pageSize, page * pageSize), page, totalPages, total: rows.length, statuses: TRIGGER_STATUSES });
}));

/** GET /api/v1/nm/fraud/history/export.csv?from=&to=&status= -- "Export". */
router.get('/nm/fraud/history/export.csv', asyncHandler(async (req, res) => {
    const rows = historyRows(await fraudState(), req.query);
    const lines = [
        ['Date/Time', 'Claim', 'Trigger', 'Score', 'Severity', 'Route', 'Reviewer', 'Hold', 'Status'].join(','),
        ...rows.map((r) => [fmtDateTime(r.at), r.claim, r.trigger, r.score, r.severity ?? '', r.route, r.reviewer, r.hold, r.status].map(csvCell).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="trigger-history.csv"');
    res.send(`﻿${lines.join('\r\n')}\r\n`);
}));

/** PATCH /api/v1/nm/fraud/triggers/:id { status?, reviewer? } -- the NM reviews a trigger. */
router.patch('/nm/fraud/triggers/:id', asyncHandler(async (req, res) => {
    const { status, reviewer } = req.body ?? {};
    if (status !== undefined && !TRIGGER_STATUSES.includes(status)) throw badRequest(`Status must be one of: ${TRIGGER_STATUSES.join(', ')}.`);
    if (status === undefined && reviewer === undefined) throw badRequest('Nothing to change.');
    const t = await updateTrigger(req.params.id, { ...(status !== undefined ? { status } : {}), ...(reviewer !== undefined ? { reviewer } : {}) }, req);
    const claimId = claimIds([t.claim]).get(t.claim);
    if (claimId && status) audit(claimId, 'Fraud trigger reviewed', `${t.trigger}: ${status}`, { id: req.user.id, name: req.user.name });
    res.json(t);
}));

export default router;
