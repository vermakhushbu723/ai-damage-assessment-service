// Damage pipeline of a claim's photos:
//
//   1. DMS      -- the photos are already in the claim's Documents DMS
//                  (customer survey link, or uploaded by staff).
//   2. Gemini   -- every photo goes to Gemini; the damaged parts come back with
//                  boxes; a highlighted copy is saved in the DMS
//                  ("AI Damage Highlights").
//   3. AI ILA   -- Gemini's findings become the AI ILA rows (part, damage,
//                  severity, repair/replace, estimated cost, box on the photo)
//                  for the CSM to review.
//   4. Assessment (Handler ILA) -- seeded from the AI ILA rows (assessment.js
//                  liabilityDoc) until the handler saves their own.
//
// Runs in the background (a claim's photos take a minute or two); progress is
// kept in link.survey.ai (DMS) and in the aiReview doc (AI ILA screen).
import sharp from 'sharp';
import { db, nowIso, parseJson, transaction } from '../db/database.js';
import { settings } from '../config.js';
import { DAMAGE_TYPES } from '../constants.js';
import { setClaimFields, audit, getDoc, putDoc, completedStages } from '../models/claimModel.js';
import { readFile } from './fileStore.js';
import { storeDocument } from '../routes/documents.js';
import { damageItems, aiEstimate } from './assessment.js';
import { syncClaim } from './sync.js';
import { nextSequentialId } from '../utils/ids.js';
import { inr } from '../utils/format.js';
import { AI_ACTOR, detectDamage, highlight, isQuotaError } from './geminiDamage.js';

const CUSTOMER_ID = 'survey-link';
const running = new Set();

export const geminiConfigured = () => !!settings.geminiApiKey;
export const isRunning = (claimId) => running.has(claimId);

/** Writes link.survey.ai without touching the rest of the link (re-reads the row). */
function saveAi(claimId, patch) {
    const row = db.prepare('SELECT link FROM claims WHERE id = ?').get(claimId);
    const link = parseJson(row?.link, {});
    link.survey = { ...(link.survey ?? {}), ai: { ...(link.survey?.ai ?? {}), ...patch } };
    setClaimFields(claimId, { link: JSON.stringify(link) });
    return link.survey.ai;
}

/** The last AI run of the claim (link.survey.ai). */
const cachedAi = (claimId) => parseJson(db.prepare('SELECT link FROM claims WHERE id = ?').get(claimId)?.link, {}).survey?.ai ?? null;

/** AI ILA progress (aiReview doc) -- merged into what is already there. */
function saveReview(claimId, patch) {
    const review = getDoc(claimId, 'aiReview', { status: 'not-run' });
    putDoc(claimId, 'aiReview', { ...review, ...patch }, AI_ACTOR);
}

/** AI ILA can still take new AI rows (not approved, step not completed). */
const ilaOpen = (claimId) => getDoc(claimId, 'aiReview', {})?.decision !== 'Approved' && !completedStages(claimId)['ai-ila'];

const photosOf = (claimId, all) =>
    db.prepare(`SELECT * FROM documents WHERE claim_id = ? AND doc_type = 'vehicle-photos' AND replaced_at IS NULL AND mime LIKE 'image/%'${all ? '' : ' AND uploaded_by = ?'} ORDER BY uploaded_at, id`)
        .all(...(all ? [claimId] : [claimId, CUSTOMER_ID]));

const DAMAGE_TO_ILA = { Dent: 'Dent', Scratch: 'Scratch', Crack: 'Crack', Broken: 'Broken Part', 'Paint Damage': 'Paint Damage', 'Glass Damage': 'Crack', Deformation: 'Dent' };

/** Step 3: Gemini's findings -> AI ILA rows (replaces the earlier AI rows). */
function fillAiIla(claimId, results, startedMs) {
    const now = nowIso();
    const rows = results.flatMap((r) => (r.damages ?? []).map((d) => ({ r, d })));
    transaction(() => {
        // A new AI run replaces the AI rows; replaced rows are not reviewer corrections, so they go.
        db.prepare("DELETE FROM damage_items WHERE claim_id = ? AND source = 'ai' AND deleted_at IS NULL").run(claimId);
        for (const { r, d } of rows) {
            const values = {
                part: d.part,
                damageType: DAMAGE_TO_ILA[d.damage] ?? (DAMAGE_TYPES.includes(d.damage) ? d.damage : 'Dent'),
                severity: d.severity,
                action: d.action,
                cost: d.cost,
                status: 'Pending',
            };
            const [y0, x0, y1, x1] = d.box; // Gemini: 0-1000 -> AI ILA overlay: % of the photo
            const box = { x: x0 / 10, y: y0 / 10, w: (x1 - x0) / 10, h: (y1 - y0) / 10 };
            db.prepare(`INSERT INTO damage_items (id, claim_id, part, damage_type, severity, action, cost, confidence, status, source, ai, document_id, box, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?, ?, ?, ?, ?)`)
                .run(nextSequentialId('damage_items', 'DMG'), claimId, values.part, values.damageType, values.severity, values.action, values.cost,
                    Math.round(d.confidence * 100), values.status,
                    JSON.stringify({ ...values, engine: 'gemini', highlightDocId: r.docId, detection: d }), r.sourceId, JSON.stringify(box), now, now);
        }
        const total = aiEstimate(damageItems(claimId));
        setClaimFields(claimId, { amount: total });
        saveReview(claimId, { status: 'done', error: null, model: 'AI', placeholderModel: false, runAt: now, processingMs: Date.now() - startedMs, progress: null, unchecked: results.filter((r) => r.error).length });
        audit(claimId, 'AI ILA filled by Gemini', `${rows.length} damage(s) · ₹${inr(total)} -- assessment (Handler ILA) drafted from these rows`, AI_ACTOR);
    });
    syncClaim(claimId).catch(() => {});
    return rows.length;
}

/**
 * Runs the pipeline on the claim's photos: the customer's (after the survey
 * link) or, with all=true, every vehicle photo of the DMS (AI ILA "Run AI").
 */
export async function runSurveyAi(claimId, { all = false } = {}) {
    if (running.has(claimId)) return null;
    const photos = photosOf(claimId, all);
    if (!geminiConfigured()) {
        return saveAi(claimId, { status: 'not-configured', photos: photos.length, done: 0, updatedAt: nowIso(), error: 'GEMINI_API_KEY is not set on the server' });
    }
    if (!photos.length) return saveAi(claimId, { status: 'done', photos: 0, done: 0, results: [], finishedAt: nowIso() });
    running.add(claimId);
    const started = Date.now();
    const toIla = ilaOpen(claimId);
    // Re-run: photos already checked keep their result (no new AI call, the key's limit is spent only on the rest).
    const previous = new Map((cachedAi(claimId)?.results ?? []).filter((r) => !r.error && r.docId).map((r) => [r.sourceId, r]));
    saveAi(claimId, { status: 'running', model: settings.geminiModel, photos: photos.length, done: 0, failed: 0, results: [], startedAt: nowIso(), finishedAt: null, error: null, ilaRows: null });
    if (toIla) saveReview(claimId, { status: 'running', error: null, progress: { done: 0, photos: photos.length } });
    const results = [];
    let failed = 0;
    try {
        // One photo at a time, a little apart: the key's per-minute limit is small.
        let calls = 0;
        const one = async (d) => {
            const kept = previous.get(d.id);
            if (kept) {
                results.push(kept);
                saveAi(claimId, { done: results.length, failed, results });
                if (toIla) saveReview(claimId, { progress: { done: results.length, photos: photos.length } });
                return;
            }
            if (calls++) await new Promise((r) => setTimeout(r, settings.geminiRetryScale * 4000));
            try {
                const original = readFile(claimId, d.stored_name);
                if (!original) throw new Error('file missing');
                // One upright JPEG for Gemini and for the drawing, so the boxes line up.
                const upright = await sharp(original).rotate().jpeg({ quality: 90 }).toBuffer();
                const damages = await detectDamage(upright, 'image/jpeg');
                const marked = await highlight(upright, damages);
                const name = `AI-${d.file_name.replace(/\.[a-z0-9]+$/i, '')}.jpg`;
                const doc = storeDocument(claimId, 'ai-damage', { buf: marked, mime: 'image/jpeg', name }, AI_ACTOR, { sameNameOnly: true });
                results.push({ sourceId: d.id, sourceName: d.file_name, docId: doc.id, damages });
            } catch (err) {
                failed += 1;
                results.push({ sourceId: d.id, sourceName: d.file_name, error: isQuotaError(err) ? 'AI limit reached' : String(err?.message ?? err).slice(0, 200) });
            }
            saveAi(claimId, { done: results.length, failed, results });
            if (toIla) saveReview(claimId, { progress: { done: results.length, photos: photos.length } });
        };
        const queue = [...photos];
        while (queue.length) await one(queue.shift());
        // Same order as the photos.
        const order = new Map(photos.map((d, i) => [d.id, i]));
        results.sort((a, b) => order.get(a.sourceId) - order.get(b.sourceId));
        const found = results.reduce((n, r) => n + (r.damages?.length ?? 0), 0);
        const status = failed === photos.length ? 'failed' : 'done';
        audit(claimId, 'AI damage highlighting', `Gemini: ${found} damaged area(s) on ${photos.length - failed} photo(s)${failed ? `, ${failed} failed` : ''}`, AI_ACTOR);
        // Step 3 (+4): AI ILA rows -> assessment draft.
        let ilaRows = null;
        if (status === 'done' && toIla && ilaOpen(claimId)) ilaRows = fillAiIla(claimId, results, started);
        else if (toIla) saveReview(claimId, { status: status === 'failed' ? 'failed' : 'done', error: status === 'failed' ? results[0]?.error : null, progress: null, unchecked: failed });
        return saveAi(claimId, { results, status, finishedAt: nowIso(), damagesFound: found, ilaRows, error: status === 'failed' ? results[0]?.error : null });
    } catch (err) {
        if (toIla) saveReview(claimId, { status: 'failed', error: String(err?.message ?? err).slice(0, 200), progress: null });
        return saveAi(claimId, { status: 'failed', finishedAt: nowIso(), error: String(err?.message ?? err).slice(0, 200) });
    } finally {
        running.delete(claimId);
    }
}
