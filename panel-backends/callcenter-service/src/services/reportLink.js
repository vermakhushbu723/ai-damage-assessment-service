// Signed public link printed as the QR code on the Handler ILA / FLA report:
// scanning it opens the current report PDF (no login). The link never expires
// but cannot be guessed or changed to another claim.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { settings } from '../config.js';

const base = () => settings.publicUrl || 'https://ibimaassist.com/apps/callcenter';
const signature = (claimId, kind) => createHmac('sha256', `${settings.jwtSecret}:report`).update(`${claimId}.${kind}`).digest('base64url').slice(0, 22);

export function reportLink(claimId, kind) {
    return `${base()}/api/v1/report/${encodeURIComponent(claimId)}/${kind}?sig=${signature(claimId, kind)}`;
}

export function verifyReportLink(claimId, kind, sig) {
    if (!sig) return false;
    const a = Buffer.from(String(sig));
    const b = Buffer.from(signature(claimId, kind));
    return a.length === b.length && timingSafeEqual(a, b);
}
