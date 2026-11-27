// After the customer submits the survey link: every photo they took goes to
// Gemini, and a highlighted copy of each photo is saved in the Documents DMS
// ("AI Damage Highlights"). Runs in the background so the customer's submit
// is not kept waiting; the DMS shows the progress (link.survey.ai).
import sharp from 'sharp';
import { db, nowIso, parseJson } from '../db/database.js';
import { settings } from '../config.js';
import { setClaimFields, audit } from '../models/claimModel.js';
import { readFile } from './fileStore.js';
import { storeDocument } from '../routes/documents.js';
import { AI_ACTOR, detectDamage, highlight } from './geminiDamage.js';

const CUSTOMER_ID = 'survey-link';
const running = new Set();

/** Writes link.survey.ai without touching the rest of the link (re-reads the row). */
function saveAi(claimId, patch) {
    const row = db.prepare('SELECT link FROM claims WHERE id = ?').get(claimId);
    const link = parseJson(row?.link, {});
    link.survey = { ...(link.survey ?? {}), ai: { ...(link.survey?.ai ?? {}), ...patch } };
    setClaimFields(claimId, { link: JSON.stringify(link) });
    return link.survey.ai;
}

/** The customer's photos of this claim (vehicle angles + damage photos). */
const customerPhotos = (claimId) =>
    db.prepare("SELECT * FROM documents WHERE claim_id = ? AND uploaded_by = ? AND doc_type = 'vehicle-photos' AND replaced_at IS NULL AND mime LIKE 'image/%' ORDER BY uploaded_at, id").all(claimId, CUSTOMER_ID);

/**
 * Sends every customer photo of the claim to Gemini and stores the highlighted
 * copies. Safe to call again (e.g. after GEMINI_API_KEY is added): it redoes all.
 */
export async function runSurveyAi(claimId) {
    if (running.has(claimId)) return null;
    const photos = customerPhotos(claimId);
    if (!settings.geminiApiKey) {
        return saveAi(claimId, { status: 'not-configured', photos: photos.length, done: 0, updatedAt: nowIso(), error: 'GEMINI_API_KEY is not set on the server' });
    }
    if (!photos.length) return saveAi(claimId, { status: 'done', photos: 0, done: 0, results: [], finishedAt: nowIso() });
    running.add(claimId);
    saveAi(claimId, { status: 'running', model: settings.geminiModel, photos: photos.length, done: 0, failed: 0, results: [], startedAt: nowIso(), finishedAt: null, error: null });
    const results = [];
    let failed = 0;
    try {
        // 3 photos at a time (each Gemini call takes ~10-30 s).
        const one = async (d) => {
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
                results.push({ sourceId: d.id, sourceName: d.file_name, error: String(err?.message ?? err).slice(0, 200) });
            }
            saveAi(claimId, { done: results.length, failed, results });
        };
        const queue = [...photos];
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
            while (queue.length) await one(queue.shift());
        }));
        // Same order as the photos.
        const order = new Map(photos.map((d, i) => [d.id, i]));
        results.sort((a, b) => order.get(a.sourceId) - order.get(b.sourceId));
        saveAi(claimId, { results });
        const found = results.reduce((n, r) => n + (r.damages?.length ?? 0), 0);
        const status = failed === photos.length ? 'failed' : 'done';
        audit(claimId, 'AI damage highlighting', `Gemini: ${found} damaged area(s) on ${photos.length - failed} photo(s)${failed ? `, ${failed} failed` : ''}`, AI_ACTOR);
        return saveAi(claimId, { status, finishedAt: nowIso(), damagesFound: found, error: status === 'failed' ? results[0]?.error : null });
    } catch (err) {
        return saveAi(claimId, { status: 'failed', finishedAt: nowIso(), error: String(err?.message ?? err).slice(0, 200) });
    } finally {
        running.delete(claimId);
    }
}
