// Gemini damage highlighting of the survey-link photos.
//
// Flow: the customer submits the survey link -> every vehicle / damage photo
// they took is sent to Gemini (Google AI Studio API) -> Gemini returns the
// damaged parts with boxes -> the boxes are drawn on a copy of the photo ->
// the highlighted copy is saved in the claim's Documents DMS as
// "AI Damage Highlights" (the original photo stays as it is).
//
// Needs GEMINI_API_KEY (.env). Without it nothing is sent and the DMS shows
// "AI highlighting is not configured".
import sharp from 'sharp';
import { settings } from '../config.js';

export const AI_ACTOR = { id: 'gemini-ai', name: 'AI (Gemini)' };

const PROMPT = `You are an experienced Indian motor insurance surveyor.
Look at this photo of a vehicle and find every VISIBLE damage (dent, scratch, crack, broken part, paint damage, glass damage, deformation).
Return ONLY a JSON array. One item per damaged area:
{"part": "<vehicle part, e.g. Front Bumper, Left Front Door, Bonnet, Headlamp RH>",
 "damage": "<Dent | Scratch | Crack | Broken | Paint Damage | Glass Damage | Deformation>",
 "severity": "<Minor | Moderate | Severe>",
 "action": "<Repair | Replace>",
 "confidence": <0..1>,
 "estimated_cost_inr": <approximate repair or replacement cost in Indian Rupees for this part on this vehicle (parts + labour + paint), a whole number>,
 "box_2d": [ymin, xmin, ymax, xmax]}
box_2d is normalised to 0-1000 and must tightly enclose the damaged area.
Left / Right (LH / RH) are the vehicle's own sides as seen by a driver sitting in it, not the left/right of the photo.
If there is no vehicle or no visible damage return [].`;

const clamp = (v) => Math.max(0, Math.min(1000, Number(v) || 0));
const SEVERITY_COLOR = { Severe: '#EF4444', Moderate: '#F97316', Minor: '#EAB308' };

/** Gemini's answer -> clean damage list (bad items dropped). */
export function parseDamages(text) {
    let raw = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    let list;
    try {
        list = JSON.parse(raw);
    } catch {
        const m = raw.match(/\[[\s\S]*\]/);
        if (!m) return [];
        try { list = JSON.parse(m[0]); } catch { return []; }
    }
    if (!Array.isArray(list)) list = Array.isArray(list?.damages) ? list.damages : [];
    return list
        .filter((d) => Array.isArray(d?.box_2d) && d.box_2d.length === 4)
        .map((d) => {
            const [y0, x0, y1, x1] = d.box_2d.map(clamp);
            return {
                part: String(d.part ?? 'Damage').slice(0, 60),
                damage: String(d.damage ?? 'Damage').slice(0, 30),
                severity: ['Minor', 'Moderate', 'Severe'].includes(d.severity) ? d.severity : 'Moderate',
                action: d.action === 'Replace' ? 'Replace' : 'Repair',
                confidence: Math.max(0, Math.min(1, Number(d.confidence) || 0)),
                cost: Math.max(0, Math.min(10_000_000, Math.round(Number(d.estimated_cost_inr) || 0))),
                box: [Math.min(y0, y1), Math.min(x0, x1), Math.max(y0, y1), Math.max(x0, x1)],
            };
        })
        .filter((d) => d.box[2] - d.box[0] > 5 && d.box[3] - d.box[1] > 5)
        .slice(0, 20);
}

/** Rate / quota limit of the Gemini key (HTTP 429 / RESOURCE_EXHAUSTED). */
export class QuotaError extends Error {}
export const isQuotaError = (err) => err instanceof QuotaError;

/** Seconds Gemini asks us to wait (RetryInfo.retryDelay "23s"), else null. */
function retryDelayOf(body) {
    const info = (body?.error?.details ?? []).find((d) => String(d['@type'] ?? '').includes('RetryInfo'));
    const s = Number.parseFloat(String(info?.retryDelay ?? '').replace(/s$/, ''));
    return Number.isFinite(s) ? s : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Gemini is busy / overloaded ("high demand", 500 / 502 / 503 / 504) -- worth a retry. */
const isBusy = (status, body) =>
    [500, 502, 503, 504].includes(status) ||
    ['UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED'].includes(body?.error?.status) ||
    /high demand|overloaded|try again later/i.test(body?.error?.message ?? '');

async function callModel(model, buf, mime) {
    try {
        const res = await fetch(`${settings.geminiApiUrl}/models/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.geminiApiKey },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: buf.toString('base64') } }, { text: PROMPT }] }],
                generationConfig: { temperature: 0, responseMimeType: 'application/json' },
            }),
            signal: AbortSignal.timeout(60_000),
        });
        return { status: res.status, ok: res.ok, body: await res.json().catch(() => ({})) };
    } catch (err) {
        // network error / timeout: treat like a busy model
        return { status: 503, ok: false, body: { error: { status: 'UNAVAILABLE', message: String(err?.message ?? err) } } };
    }
}

/**
 * Calls Gemini for one photo; returns the damage list.
 * - Rate limit (429): moves on to the next model of GEMINI_FALLBACK_MODELS; on the last one waits as
 *   long as Gemini asks (or 20 s) and tries again, up to `retries` times; then QuotaError.
 * - Model busy ("high demand" / 503): tries again after 3 s and 8 s, then moves on to the next
 *   model of GEMINI_FALLBACK_MODELS (also when a model is not found), so the run still finishes.
 */
export async function detectDamage(buf, mime, { retries = 4 } = {}) {
    if (!settings.geminiApiKey) throw new Error('GEMINI_API_KEY is not set');
    const models = [...new Set([settings.geminiModel, ...(settings.geminiFallbackModels ?? [])])];
    let lastError = null;
    let quotaHit = false;
    for (const [n, model] of models.entries()) {
        const last = n === models.length - 1;
        let quota = 0;
        let busy = 0;
        for (;;) {
            const { ok, status, body } = await callModel(model, buf, mime);
            if (ok) {
                const text = (body?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
                return parseDamages(text);
            }
            if (status === 429 || body?.error?.status === 'RESOURCE_EXHAUSTED') {
                quotaHit = true;
                lastError = new QuotaError('AI limit reached');
                if (!last) break; // this model's limit is used up -> the next model at once
                if (quota >= retries) throw lastError;
                const wait = Math.min(65, Math.max(2, retryDelayOf(body) ?? 20 * (quota + 1)));
                quota++;
                await sleep(settings.geminiRetryScale * wait * 1000);
                continue;
            }
            lastError = new Error(body?.error?.message || `Gemini error ${status}`);
            if (isBusy(status, body) && busy < 2) {
                await sleep(settings.geminiRetryScale * [3, 8][busy] * 1000);
                busy++;
                continue;
            }
            if (isBusy(status, body) || status === 404 || body?.error?.status === 'NOT_FOUND') break; // next model
            throw lastError;
        }
    }
    if (quotaHit && lastError instanceof QuotaError) throw lastError;
    throw new Error(`AI is busy right now (${lastError?.message ?? 'no model answered'}). Please tap Re-run AI in a minute.`);
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/** Draws the damage boxes + labels on a copy of the photo (JPEG). */
export async function highlight(buf, damages) {
    // Upright copy first (EXIF orientation), so the boxes match what Gemini saw.
    const { data: upright, info } = await sharp(buf).rotate().toBuffer({ resolveWithObject: true });
    const img = sharp(upright);
    const w = info.width;
    const h = info.height;
    const stroke = Math.max(3, Math.round(Math.min(w, h) / 150));
    const font = Math.max(14, Math.round(Math.min(w, h) / 32));
    const lh = font * 1.5;
    const placed = []; // label rectangles already drawn (no overlaps)
    const hits = (a) => placed.some((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h);
    const boxes = [];
    const labels = [];
    damages.forEach((d, i) => {
        const [y0, x0, y1, x1] = d.box;
        const x = (x0 / 1000) * w, y = (y0 / 1000) * h, bw = ((x1 - x0) / 1000) * w, bh = ((y1 - y0) / 1000) * h;
        const color = SEVERITY_COLOR[d.severity] ?? '#EF4444';
        const label = `${i + 1}. ${d.part} - ${d.damage}`;
        const lw = Math.min(w, label.length * font * 0.58 + font);
        const lx = Math.max(0, Math.min(x, w - lw)); // keep the label inside the photo
        // above the box, else inside its top, else below; then step down until it is free
        let ly = y - lh >= 0 ? y - lh : y;
        for (let k = 0; k < 40 && hits({ x: lx, y: ly, w: lw, h: lh }); k++) ly = Math.min(h - lh, ly + lh + 2);
        placed.push({ x: lx, y: ly, w: lw, h: lh });
        boxes.push(`<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="${stroke}" rx="${stroke * 2}"/>`);
        labels.push(`<rect x="${lx}" y="${ly}" width="${lw}" height="${lh}" fill="${color}" rx="${stroke}"/>
<text x="${lx + font * 0.5}" y="${ly + font * 1.1}" font-family="Arial, Helvetica, sans-serif" font-size="${font}" font-weight="700" fill="#fff">${esc(label)}</text>`);
    });
    const shapes = [...boxes, ...labels]; // labels on top of every box
    const banner = `<rect x="0" y="${h - font * 1.9}" width="${w}" height="${font * 1.9}" fill="#0f172a" fill-opacity="0.75"/>
<text x="${font * 0.6}" y="${h - font * 0.6}" font-family="Arial, Helvetica, sans-serif" font-size="${font * 0.85}" fill="#fff">AI damage highlight (Gemini) - ${damages.length ? `${damages.length} damaged area${damages.length > 1 ? 's' : ''}` : 'no visible damage found'}</text>`;
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${shapes.join('')}${banner}</svg>`);
    return img.composite([{ input: svg, top: 0, left: 0 }]).jpeg({ quality: 85 }).toBuffer();
}
