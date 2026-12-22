import express, { Router } from 'express';
import { db, parseJson, nowIso, transaction } from '../db/database.js';
import { settings } from '../config.js';
import { authenticate, actorOf } from '../middleware/authenticate.js';
import { asyncHandler, badRequest, notFound } from '../utils/http.js';
import { DOC_TYPES, UPLOAD_MIME, VIDEO_MIME } from '../constants.js';
import { findClaimRow, toClaim, toListItem, getDoc, putDoc, setClaimFields, audit, addEvent } from '../models/claimModel.js';
import { storeDocument, uploadName, documentsState } from './documents.js';
import { insertCommunication } from '../models/communicationModel.js';
import { surveyPdf } from './survey.js';
import { runSurveyAi, geminiConfigured, isRunning } from '../services/surveyAi.js';

/**
 * Workshop app API (`/api/v1/workshop`). The workshop / garage that the call
 * center selected on the intimation signs in here (role `workshop`) and works
 * only on the claims assigned to it: it fills the owner & vehicle details,
 * uploads documents and photos into the claim's Documents DMS, and submits —
 * the same data a customer survey link produces, so the Claim Handler reviews
 * it the same way.
 *
 * A claim belongs to a workshop when its intimation's Workshop Name matches the
 * signed-in user's workshop (the account's organization).
 */
const router = Router();
router.use(authenticate);

// Every route here is for the workshop role only, and the account must carry a
// workshop name (organization) so its claims can be found.
router.use((req, res, next) => {
    if (req.user?.roleKey !== 'workshop') return res.status(403).json({ detail: 'Workshop access only.' });
    if (!String(req.user.workshopName ?? '').trim()) {
        return res.status(403).json({ detail: 'This workshop account has no Workshop Name set. Ask the admin to set it.' });
    }
    next();
});

const myWorkshop = (req) => String(req.user.workshopName ?? '').trim().toLowerCase();
const claimWorkshop = (row) => String(parseJson(row.intimation, {}).workshopName ?? '').trim().toLowerCase();

/** The claim by :id, only if it belongs to this workshop (else 404 — don't leak others'). */
function ownClaim(req) {
    const row = findClaimRow(req.params.id);
    if (!row || row.status === 'Draft' || claimWorkshop(row) !== myWorkshop(req)) throw notFound('Claim');
    return row;
}

/** GET /api/v1/workshop/me -- the signed-in workshop profile (used by the app's Profile tab). */
router.get('/workshop/me', (req, res) => {
    const u = req.user;
    res.json({
        id: u.id,
        name: u.name,
        workshop: u.workshopName,
        roleKey: u.roleKey,
        roleName: u.roleName ?? 'Workshop',
        email: u.email ?? null,
        contact: u.contact ?? u.mobile ?? null,
        employeeId: u.employeeId ?? null,
        userId: u.userId ?? null,
    });
});

/**
 * GET /api/v1/workshop/notifications -- the recent Communication History rows
 * across all of this workshop's claims (used by the app's Notifications tab).
 */
router.get('/workshop/notifications', (req, res) => {
    const rows = db
        .prepare(`SELECT co.id, co.claim_id, co.type, co.tag, co.description, co.direction, co.channel, co.at, c.claim_no
                  FROM communications co JOIN claims c ON c.id = co.claim_id
                  WHERE c.status <> 'Draft' AND lower(trim(json_extract(c.intimation, '$.workshopName'))) = ?
                  ORDER BY co.at DESC, co.id DESC LIMIT 60`)
        .all(myWorkshop(req));
    const notifications = rows.map((r) => ({
        id: r.id,
        claimId: r.claim_id,
        claimNo: r.claim_no,
        title: r.type,
        tag: r.tag,
        body: r.description,
        direction: r.direction,
        channel: r.channel,
        at: r.at,
    }));
    res.json({ total: notifications.length, notifications });
});

/**
 * POST /api/v1/workshop/claims/:id/ai-damage -- run the AI (Gemini) damage
 * detection on this claim's vehicle photos (background). Returns the current
 * status; the app polls GET to read the findings.
 */
router.post('/workshop/claims/:id/ai-damage', (req, res) => {
    const row = ownClaim(req);
    if (!geminiConfigured()) return res.status(200).json({ status: 'not-configured', message: 'AI damage detection is not configured on the server.' });
    if (!isRunning(row.id)) runSurveyAi(row.id, { all: true }).catch(() => {});
    res.status(202).json({ status: 'running' });
});

/** GET /api/v1/workshop/claims/:id/ai-damage -- AI damage findings for this claim. */
router.get('/workshop/claims/:id/ai-damage', (req, res) => {
    const row = ownClaim(req);
    const ai = parseJson(row.link, {}).survey?.ai ?? null;
    const items = db
        .prepare("SELECT part, damage_type, severity, action, cost, confidence, box FROM damage_items WHERE claim_id = ? AND source = 'ai' AND deleted_at IS NULL ORDER BY id")
        .all(row.id)
        .map((d) => ({
            part: d.part,
            damageType: d.damage_type,
            severity: d.severity,
            action: d.action,
            cost: d.cost,
            confidence: d.confidence,
            box: parseJson(d.box, null),
        }));
    const total = items.reduce((n, d) => n + (Number(d.cost) || 0), 0);
    res.json({
        configured: geminiConfigured(),
        running: isRunning(row.id),
        status: ai?.status ?? 'not-run',
        photos: ai?.photos ?? 0,
        done: ai?.done ?? 0,
        damagesFound: ai?.damagesFound ?? items.length,
        estimatedTotal: total,
        damages: items,
        updatedAt: ai?.finishedAt ?? ai?.updatedAt ?? null,
    });
});

/** GET /api/v1/workshop/claims -- the open claims assigned to this workshop (dashboard). */
router.get('/workshop/claims', (req, res) => {
    const rows = db
        .prepare("SELECT * FROM claims WHERE status <> 'Draft' AND lower(trim(json_extract(intimation, '$.workshopName'))) = ? ORDER BY submitted_at DESC, created_at DESC")
        .all(myWorkshop(req));
    const claims = rows.map((row) => {
        const item = toListItem(row);
        const submitted = parseJson(row.link, {}).survey?.submittedAt ?? null;
        return { ...item, workshopSubmittedAt: submitted, status: submitted ? 'Completed' : 'Pending' };
    });
    res.json({ workshop: req.user.workshopName, total: claims.length, claims });
});

/** GET /api/v1/workshop/claims/:id -- one claim: header + intimation + documents + saved details. */
router.get('/workshop/claims/:id', (req, res) => {
    const row = ownClaim(req);
    const claim = toClaim(row);
    const details = getDoc(row.id, 'details')?.values ?? {};
    const survey = parseJson(row.link, {}).survey ?? null;
    res.json({ claim, details, documents: documentsState(row.id), submitted: survey ? { at: survey.submittedAt, recommendation: survey.recommendation ?? null, fileCount: survey.fileCount ?? 0 } : null });
});

/**
 * PUT /api/v1/workshop/claims/:id/details { values } -- save the Owner & Vehicle
 * details the workshop entered (kept as the claim's `details` doc, same as the
 * handler's Claim Details screen).
 */
router.put('/workshop/claims/:id/details', (req, res) => {
    const row = ownClaim(req);
    const input = req.body?.values ?? req.body ?? {};
    if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('values must be an object.');
    const values = {};
    for (const [k, v] of Object.entries(input)) {
        if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k)) continue;
        if (v === null || v === undefined) continue;
        if (typeof v === 'string') values[k] = v.trim().slice(0, 2000);
        else if (typeof v === 'number' || typeof v === 'boolean') values[k] = v;
    }
    const actor = actorOf(req);
    const prev = getDoc(row.id, 'details')?.values ?? {};
    putDoc(row.id, 'details', { values: { ...prev, ...values } }, actor);
    audit(row.id, 'Workshop saved details', `${Object.keys(values).length} field(s)`, actor);
    res.json({ ok: true, details: getDoc(row.id, 'details')?.values ?? {} });
});

/**
 * PUT /api/v1/workshop/claims/:id/documents/:type -- raw file body (JPG / PNG /
 * WEBP / PDF, or a video for `survey-video`); X-File-Name = its name. Goes
 * straight into the claim's Documents DMS.
 */
router.put(
    '/workshop/claims/:id/documents/:type',
    express.raw({ type: () => true, limit: `${settings.maxUploadMb}mb` }),
    (req, res) => {
        const row = ownClaim(req);
        const type = req.params.type;
        if (!DOC_TYPES[type]) throw badRequest('Unknown document type.');
        const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const ext = UPLOAD_MIME[mime] ?? (type === 'survey-video' ? VIDEO_MIME[mime] : undefined);
        if (!ext) throw badRequest('Only JPG, PNG, WEBP, PDF (or video for the walk-around) can be uploaded.');
        if (type === 'vehicle-photos' && mime === 'application/pdf') throw badRequest('Vehicle photos must be images.');
        const buf = req.body;
        if (!Buffer.isBuffer(buf) || !buf.length) throw badRequest('The file is empty.');
        const document = storeDocument(row.id, type, { buf, mime, name: uploadName(req) }, actorOf(req));
        res.status(201).json({ document, ...documentsState(row.id) });
    },
);

/**
 * POST /api/v1/workshop/claims/:id/submit { owner?, inspection?, declarations?, recommendation? }
 * Finishes the workshop's survey: needs at least one uploaded file, records the
 * submission on the claim (survey block + a Communication History row + audit),
 * and writes the details as a PDF into the DMS — identical to a customer survey
 * link submission, so the Claim Handler reviews it the same way.
 */
router.post('/workshop/claims/:id/submit', asyncHandler(async (req, res) => {
    const row = ownClaim(req);
    const body = req.body ?? {};
    const text = (v, n = 2000) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const owner = Object.fromEntries(Object.entries(body.owner ?? {}).slice(0, 40).map(([k, v]) => [k.slice(0, 40), text(v)]));
    const inspection = Object.fromEntries(Object.entries(body.inspection ?? {}).slice(0, 40).map(([k, v]) => [k.slice(0, 40), text(v)]));
    const actor = actorOf(req);
    const fileCount = db.prepare("SELECT COUNT(*) AS n FROM documents WHERE claim_id = ? AND replaced_at IS NULL").get(row.id).n;
    if (!fileCount) throw badRequest('Upload at least one photo or document before submitting.');

    const at = nowIso();
    const link = parseJson(row.link, {});
    const declarations = { customer: body.declarations?.customer === true, inspector: body.declarations?.inspector === true };
    link.survey = {
        submittedAt: at,
        submittedBy: actor.name,
        source: 'Workshop App',
        workshop: req.user.workshopName,
        owner,
        inspection,
        declarations,
        recommendation: text(body.recommendation, 40),
        fileCount,
    };
    const report = storeDocument(row.id, 'surveyor-report', { buf: surveyPdf(row, link.survey), mime: 'application/pdf', name: `Workshop-Survey-${row.claim_no}.pdf` }, actor, { sameNameOnly: true });
    link.survey.reportDocId = report.id;
    transaction(() => {
        setClaimFields(row.id, { link: JSON.stringify(link) });
        insertCommunication(row.id, {
            direction: 'received',
            type: 'Survey Submitted',
            tag: 'Survey Link',
            reference: `Files: ${fileCount}`,
            description: `Vehicle survey submitted by workshop ${req.user.workshopName} through the Workshop app (${fileCount} file${fileCount === 1 ? '' : 's'} in Documents DMS).`,
            person: req.user.name,
            personMeta: '(Workshop App)',
            channel: 'Portal',
            recipient: null,
            status: 'Received',
            at,
        });
        addEvent(row.id, { kind: 'survey', action: 'Workshop survey submitted', detail: `${fileCount} file(s) uploaded`, data: link.survey, actor });
        audit(row.id, 'Workshop survey submitted', `Workshop app · ${fileCount} file(s)`, actor);
    });
    res.json({ ok: true, claimNo: row.claim_no, fileCount, submittedAt: at });
}));

export default router;
