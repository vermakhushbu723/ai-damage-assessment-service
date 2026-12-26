import { Router } from 'express';
import { db, nowIso, parseJson } from '../db/database.js';
import { settings } from '../config.js';
import { setClaimFields, audit } from '../models/claimModel.js';

// Public (no sign-in) routes. GET /s/:token is the survey link customers
// receive: it records that the link was opened (dashboard "Survey Link Sent
// Summary": Successfully Accessed / Access Rate) and forwards to the survey
// page (SURVEY_LINK_BASE?token=...).

const router = Router();

// Link-preview crawlers (WhatsApp, Facebook, Telegram, ...) fetch the link to build the chat preview.
const PREVIEW_BOT = /whatsapp|facebookexternalhit|facebot|telegrambot|twitterbot|slackbot|linkedinbot|discordbot|skypeuripreview|googlebot|bingbot|applebot|embedly|pinterest|vkshare|redditbot|preview/i;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Preview page: title / description name the insurance company chosen for this claim in the panel. */
function previewHtml(target, insurer, claimNo) {
    const title = insurer ? `iBima Assist - ${insurer}` : 'iBima Assist - Motor Claim Survey';
    const desc = `${insurer ? `${insurer} motor claim survey` : 'Motor claim survey'}${claimNo ? ` (Claim ${claimNo})` : ''}. Tap to upload your vehicle photos and documents.`;
    const image = 'https://ibimaassist.com/logo-ibima.png';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="iBima Assist">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${image}"><meta property="og:url" content="${esc(target)}">
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${image}">
<meta http-equiv="refresh" content="0;url=${esc(target)}"></head><body><a href="${esc(target)}">${esc(title)}</a></body></html>`;
}

router.get('/s/:token', (req, res) => {
    const token = String(req.params.token ?? '');
    const target = `${settings.surveyLinkBase}?token=${encodeURIComponent(token)}`;
    if (!/^[A-Za-z0-9_-]{10,60}$/.test(token)) return res.redirect(302, target);
    const row = db.prepare("SELECT id, claim_no, link, intimation FROM claims WHERE json_extract(link, '$.token') = ? OR EXISTS (SELECT 1 FROM json_each(claims.link, '$.oldTokens') WHERE value = ?)").get(token, token);
    // A chat app building the link preview: not the customer opening it.
    if (PREVIEW_BOT.test(String(req.get('user-agent') ?? ''))) {
        const i = row ? parseJson(row.intimation, {}) : {};
        res.set('Cache-Control', 'no-store');
        return res.type('html').send(previewHtml(target, i.insurerName, row?.claim_no));
    }
    if (row) {
        const link = parseJson(row.link, {});
        const first = !link.accessedAt;
        setClaimFields(row.id, { link: JSON.stringify({ ...link, accessedAt: link.accessedAt ?? nowIso(), lastAccessedAt: nowIso(), accessCount: (link.accessCount ?? 0) + 1 }) });
        if (first) audit(row.id, 'Survey link opened', 'Customer opened the survey link', { name: 'Customer' });
    }
    return res.redirect(302, target);
});

export default router;
