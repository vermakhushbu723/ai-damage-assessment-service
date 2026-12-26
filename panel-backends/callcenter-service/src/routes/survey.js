import express, { Router } from 'express';
import { db, nowIso, parseJson, transaction } from '../db/database.js';
import { settings } from '../config.js';
import { badRequest, conflict, notFound } from '../utils/http.js';
import { DOC_TYPES, UPLOAD_MIME, VIDEO_MIME } from '../constants.js';
import { setClaimFields, audit, addEvent } from '../models/claimModel.js';
import { insertCommunication } from '../models/communicationModel.js';
import { storeDocument, uploadName } from './documents.js';
import { fmtDate, fmtDateTime } from '../utils/format.js';
import { buildPdf } from '../utils/pdf.js';
import { runSurveyAi } from '../services/surveyAi.js';
import { signedFileUrl } from '../services/fileStore.js';

// The customer's survey web link (ibimaassist.online/claim-weblink/...).
// No sign-in: the link token is the key. The page reads the intimation
// details entered by the call center, uploads every document / photo /
// video straight into the claim's Documents DMS, then submits the survey.

const router = Router();

/** The survey uploads -- shown under "Uploaded By" in the DMS. */
const CUSTOMER = { id: 'survey-link', name: 'Customer (Survey Link)' };
const MAX_VIDEO_MB = 100;

function claimForToken(token) {
    const t = String(token ?? '');
    if (!/^[A-Za-z0-9_-]{10,60}$/.test(t)) throw notFound('Survey link');
    const row = db.prepare("SELECT * FROM claims WHERE json_extract(link, '$.token') = ? OR EXISTS (SELECT 1 FROM json_each(claims.link, '$.oldTokens') WHERE value = ?)").get(t, t);
    if (!row) throw notFound('Survey link');
    return row;
}

/** After the survey: the customer can still send the repair / reinspection photos and the repair bill. */
const REPAIR_TYPES = ['repair-photos', 'repair-bill'];

function assertOpen(row, { repair = false } = {}) {
    if (row.status === 'Closed') throw conflict('This claim is closed; the survey link no longer accepts uploads.');
    if (!repair && parseJson(row.link, {}).survey?.submittedAt) throw conflict('This survey is already submitted.');
}

const join = (...parts) => parts.filter(Boolean).join(', ') || null;
// The intimation form stores dates as ISO timestamps; the survey page shows them.
const isIso = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v);
const day = (v) => (isIso(v) ? fmtDate(v) : v ?? null);
const time = (v) => (isIso(v) ? fmtDateTime(v).split(', ')[1] : v ?? null);
const year = (v) => (isIso(v) ? fmtDate(v).slice(-4) : v ?? null);

/** GET /api/v1/survey/:token -- the intimation details the survey page shows. */
router.get('/survey/:token', (req, res) => {
    const row = claimForToken(req.params.token);
    const i = parseJson(row.intimation, {});
    const link = parseJson(row.link, {});
    const files = db.prepare('SELECT doc_type AS type, COUNT(*) AS n FROM documents WHERE claim_id = ? AND replaced_at IS NULL GROUP BY doc_type').all(row.id);
    res.json({
        assistClaimId: row.id,
        claimNo: row.claim_no,
        status: row.status,
        submittedAt: link.survey?.submittedAt ?? null,
        repairSubmittedAt: link.survey?.repair?.submittedAt ?? null,
        // The repair bill page (last page of the link) is done: the link shows "Form Already Submitted".
        repairCompletedAt: link.survey?.repair?.completedAt ?? null,
        insurer: { name: i.insurerName ?? null, claimNumber: i.insurerClaimNumber ?? null, policyNumber: i.policyNumber ?? null, policyType: i.policyType ?? null, product: i.product ?? null },
        insured: { name: i.insuredName ?? null, mobile: i.insuredContact ?? null, email: i.insuredEmail ?? null, address: i.insuredAddress ?? null },
        vehicle: {
            registrationNumber: i.registrationNumber ?? row.vehicle_no ?? null,
            registrationDate: day(i.registrationDate),
            make: i.make ?? null,
            model: i.model ?? null,
            variant: i.variant ?? null,
            fuelType: i.fuelType ?? null,
            engineNo: i.engineNo ?? null,
            chassisNumber: i.chassisNumber ?? null,
            colour: i.colour ?? null,
            manufacturingYear: year(i.manufacturingYear),
            state: i.incidentState ?? null,
        },
        incident: {
            date: day(i.dateOfIncident),
            time: time(i.timeOfIncident),
            place: join(i.incidentArea, i.incidentLandmark, i.incidentCity, i.incidentState, i.incidentPincode),
            natureOfLoss: i.natureOfLoss ?? null,
            description: i.briefDescription ?? null,
        },
        driver: { name: i.driverName ?? null, licenseNumber: i.drivingLicenseNumber ?? null },
        workshop: { name: i.workshopName ?? null, contact: i.workshopContactNumber ?? null, address: join(i.workshopAddress, i.workshopCity) },
        uploaded: Object.fromEntries(files.map((f) => [f.type, f.n])),
        // After the survey: the customer's vehicle photos (the repair / reinspection page shows them).
        photos: link.survey?.submittedAt
            ? db.prepare("SELECT id, file_name FROM documents WHERE claim_id = ? AND doc_type = 'vehicle-photos' AND uploaded_by = ? AND replaced_at IS NULL AND mime LIKE 'image/%' ORDER BY uploaded_at, id LIMIT 30")
                .all(row.id, CUSTOMER.id).map((d) => ({ name: d.file_name, url: signedFileUrl(d.id) }))
            : [],
    });
});

/**
 * PUT /api/v1/survey/:token/files/:type -- raw file body (Content-Type = its
 * type, X-File-Name = its name). Lands in the claim's Documents DMS.
 */
router.put(
    '/survey/:token/files/:type',
    express.raw({ type: () => true, limit: `${Math.max(settings.maxUploadMb, MAX_VIDEO_MB)}mb` }),
    (req, res) => {
        const row = claimForToken(req.params.token);
        const type = req.params.type;
        assertOpen(row, { repair: REPAIR_TYPES.includes(type) });
        if (!DOC_TYPES[type]) throw badRequest('Unknown document type.');
        const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const video = type === 'survey-video';
        if (video ? !VIDEO_MIME[mime] : !UPLOAD_MIME[mime]) throw badRequest(video ? 'The walk-around video must be WEBM, MP4 or MOV.' : 'Only JPG, PNG, WEBP or PDF files can be uploaded.');
        if ((type === 'vehicle-photos' || type === 'repair-photos') && mime === 'application/pdf') throw badRequest('Photos must be images.');
        const buf = req.body;
        if (!Buffer.isBuffer(buf) || !buf.length) throw badRequest('The file is empty.');
        if (!video && buf.length > settings.maxUploadMb * 1024 * 1024) throw badRequest(`File is too large (max ${settings.maxUploadMb} MB).`);
        const document = storeDocument(row.id, type, { buf, mime, name: uploadName(req) }, CUSTOMER, { sameNameOnly: true });
        res.status(201).json({ document: { id: document.id, type: document.type, name: document.name, size: document.size } });
    },
);

const text = (v, max = 200) => (v == null ? null : String(v).trim().slice(0, max) || null);

/** Labels of the survey form fields (owner & vehicle details page of the web link). */
export const SURVEY_LABELS = {
    ownerName: 'Owner Name', mobile: 'Mobile Number', email: 'Email ID', odometer: 'Odometer Reading',
    registrationNumber: 'Registration Number', state: 'State', registrationDate: 'Registration Date', product: 'Product',
    make: 'Make', model: 'Model', variant: 'Variant', manufacturingYear: 'Manufacturing Year',
    location: 'Survey Location', latitude: 'Latitude', longitude: 'Longitude', gpsAccuracyM: 'GPS Accuracy (m)',
};
export const surveyLabel = (k) => SURVEY_LABELS[k] ?? String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (x) => x.toUpperCase());
const RECOMMENDATION = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' };

/** "Survey Details" PDF saved in the claim's DMS when the customer submits. */
export function surveyPdf(row, survey) {
    const pairs = (o) => Object.entries(o ?? {}).filter(([, v]) => v).map(([k, v]) => ({ cols: [surveyLabel(k), String(v)], size: 10 }));
    return buildPdf([
        { text: 'IBIMA ASSIST - CUSTOMER SURVEY DETAILS', size: 14, bold: true, align: 'center' },
        { text: `${row.claim_no} · Assist ID ${row.id}`, size: 9, align: 'center', gap: 2 },
        { rule: true, gap: 8 },
        { cols: ['Submitted On', fmtDateTime(survey.submittedAt)], size: 10 },
        { cols: ['Submitted Through', 'Survey link (customer)'], size: 10 },
        { cols: ['Files Uploaded', String(survey.fileCount)], size: 10 },
        { text: 'Owner & Vehicle Details', bold: true, size: 11, gap: 10 },
        ...(pairs(survey.owner).length ? pairs(survey.owner) : [{ text: 'Not filled', size: 10 }]),
        ...(pairs(survey.inspection).length ? [{ text: 'Inspection Details', bold: true, size: 11, gap: 10 }, ...pairs(survey.inspection)] : []),
        { text: 'Declarations', bold: true, size: 11, gap: 10 },
        { cols: ['Customer Declaration', survey.declarations?.customer ? 'Accepted' : 'Not accepted'], size: 10 },
        { cols: ['Inspector Declaration', survey.declarations?.inspector ? 'Accepted' : 'Not accepted'], size: 10 },
        { cols: ['Survey Recommendation', RECOMMENDATION[survey.recommendation] ?? survey.recommendation ?? '-'], size: 10 },
        { text: 'Photos, the walk-around video, documents and both signatures are in the Documents DMS of this claim.', size: 9, gap: 12 },
    ]);
}

/**
 * POST /api/v1/survey/:token/submit { owner, inspection, recommendation }
 * Closes the link: the call center sees "Survey Submitted" in Communication
 * History and every uploaded file in the DMS.
 */
router.post('/survey/:token/submit', (req, res) => {
    const row = claimForToken(req.params.token);
    assertOpen(row);
    const body = req.body ?? {};
    const owner = Object.fromEntries(Object.entries(body.owner ?? {}).slice(0, 30).map(([k, v]) => [k.slice(0, 40), text(v)]));
    const inspection = Object.fromEntries(Object.entries(body.inspection ?? {}).slice(0, 30).map(([k, v]) => [k.slice(0, 40), text(v)]));
    const fileCount = db.prepare("SELECT COUNT(*) AS n FROM documents WHERE claim_id = ? AND uploaded_by = ? AND replaced_at IS NULL").get(row.id, CUSTOMER.id).n;
    if (!fileCount) throw badRequest('Upload at least one photo or document before submitting the survey.');
    const at = nowIso();
    const link = parseJson(row.link, {});
    const declarations = { customer: body.declarations?.customer === true, inspector: body.declarations?.inspector === true };
    link.survey = { submittedAt: at, owner, inspection, declarations, recommendation: text(body.recommendation, 40), fileCount };
    // The details the customer filled, as a PDF in the DMS (also in the ZIP / PDF downloads).
    const report = storeDocument(row.id, 'surveyor-report', { buf: surveyPdf(row, link.survey), mime: 'application/pdf', name: `Survey-Details-${row.claim_no}.pdf` }, CUSTOMER, { sameNameOnly: true });
    link.survey.reportDocId = report.id;
    transaction(() => {
        setClaimFields(row.id, { link: JSON.stringify(link) });
        insertCommunication(row.id, {
            direction: 'received',
            type: 'Survey Submitted',
            tag: 'Survey Link',
            reference: `Files: ${fileCount}`,
            description: `Vehicle survey submitted through the survey link (${fileCount} file${fileCount === 1 ? '' : 's'} added to Documents DMS).`,
            person: owner.ownerName || 'Customer',
            personMeta: '(Survey Link)',
            channel: 'Portal',
            recipient: null,
            status: 'Received',
            at,
        });
        addEvent(row.id, { kind: 'survey', action: 'Survey Submitted', detail: `${fileCount} file(s) uploaded`, data: link.survey, actor: CUSTOMER });
        audit(row.id, 'Survey submitted', `Survey link · ${fileCount} file(s)`, CUSTOMER);
    });
    res.json({ ok: true, claimNo: row.claim_no, fileCount, submittedAt: at });
    // Then, in the background: the photos go to Gemini, highlighted copies to the DMS.
    setImmediate(() => runSurveyAi(row.id).catch((err) => console.error('[survey-ai]', err)));
});

/**
 * POST /api/v1/survey/:token/repair -- after the survey: the under repair /
 * reinspection photos and the repair bill (uploaded as repair-photos /
 * repair-bill) are handed in. Can be sent again (more photos, the final bill).
 * { final: true } from the repair bill page (the last page) completes the link.
 */
router.post('/survey/:token/repair', (req, res) => {
    const row = claimForToken(req.params.token);
    assertOpen(row, { repair: true });
    const link = parseJson(row.link, {});
    if (!link.survey?.submittedAt) throw badRequest('Submit the survey first.');
    const count = (type) => db.prepare('SELECT COUNT(*) AS n FROM documents WHERE claim_id = ? AND doc_type = ? AND uploaded_by = ? AND replaced_at IS NULL').get(row.id, type, CUSTOMER.id).n;
    const photos = count('repair-photos');
    const bills = count('repair-bill');
    if (!photos) throw badRequest('Upload the under repair / reinspection photo first.');
    const at = nowIso();
    const final = req.body?.final === true;
    link.survey.repair = { submittedAt: at, completedAt: final ? at : link.survey.repair?.completedAt ?? null, photos, bills, times: (link.survey.repair?.times ?? 0) + 1 };
    const what = `${photos} repair photo${photos === 1 ? '' : 's'}${bills ? `, ${bills} repair bill${bills === 1 ? '' : 's'}` : ''}`;
    transaction(() => {
        setClaimFields(row.id, { link: JSON.stringify(link) });
        insertCommunication(row.id, {
            direction: 'received',
            type: 'Repair Photos Submitted',
            tag: 'Survey Link',
            reference: `Files: ${photos + bills}`,
            description: `Under repair / reinspection photos and repair bill submitted through the survey link (${what} in Documents DMS).`,
            person: link.survey.owner?.ownerName || 'Customer',
            personMeta: '(Survey Link)',
            channel: 'Portal',
            recipient: null,
            status: 'Received',
            at,
        });
        addEvent(row.id, { kind: 'survey', action: 'Repair Photos Submitted', detail: what, data: link.survey.repair, actor: CUSTOMER });
        audit(row.id, 'Repair photos submitted', `Survey link · ${what}`, CUSTOMER);
    });
    res.json({ ok: true, claimNo: row.claim_no, photos, bills, submittedAt: at, completedAt: link.survey.repair.completedAt });
});

export default router;
