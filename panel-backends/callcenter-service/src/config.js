import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// The service folder (one level up from src/). .env and every relative path
// below resolve from here, so the service behaves the same whichever
// directory it is started from (pm2, npm start, node src/server.js, ...).
const SERVICE_ROOT = fileURLToPath(new URL('..', import.meta.url));
dotenv.config({ path: resolve(SERVICE_ROOT, '.env') });
const fromRoot = (path) => resolve(SERVICE_ROOT, path);

const toList = (csv) => csv.split(',').map((s) => s.trim()).filter(Boolean);

const DEV_SECRET = 'dev-only-change-me-before-deploying';
const jwtSecret = process.env.JWT_SECRET || DEV_SECRET;
if (jwtSecret === DEV_SECRET) {
    console.warn('[callcenter-service] WARNING: JWT_SECRET is the default dev value. Set a real secret in .env before deploying.');
}

export const settings = {
    port: Number(process.env.PORT || 8050),
    jwtSecret,
    jwtExpiresInSeconds: Number(process.env.JWT_EXPIRES_IN_SECONDS || 28800),
    databaseFile: fromRoot(process.env.DATABASE_FILE || './callcenterServiceProvider.db'),
    corsOrigins: process.env.CORS_ORIGINS === '*'
        ? true
        : toList(process.env.CORS_ORIGINS || 'http://localhost:5190,http://127.0.0.1:5190,http://localhost:4190'),

    // admin-service: users sign in with their Admin > Create Users account,
    // and every claim is pushed to the Admin portal through /claims/ingest.
    adminServiceUrl: (process.env.ADMIN_SERVICE_URL || 'http://127.0.0.1:8040').replace(/\/$/, ''),
    // Must equal CLAIMS_INGEST_KEY in admin-service/.env.
    adminServiceKey: process.env.ADMIN_SERVICE_KEY || '',
    // superadmin-service, for the website's common login (POST /auth/sign-in). Empty = super admins sign in only on their own console.
    superadminServiceUrl: (process.env.SUPERADMIN_SERVICE_URL || '').replace(/\/$/, ''),
    // Must equal CLAIMS_INGEST_KEY in superadmin-service/.env.
    superadminServiceKey: process.env.SUPERADMIN_SERVICE_KEY || '',
    // How long a signed-in user's admin record (status, role, permissions) is reused before re-checking.
    userCacheSeconds: Number(process.env.USER_CACHE_SECONDS || 30),

    // Documents DMS uploads (one folder per claim).
    uploadsDir: fromRoot(process.env.UPLOADS_DIR || './uploads'),
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 10),
    fileLinkTtlSeconds: Number(process.env.FILE_LINK_TTL_SECONDS || 3600),

    // Survey link sent from the Intimation screen (?token= is appended).
    surveyLinkBase: process.env.SURVEY_LINK_BASE || 'https://ibimaassist.online/claim-weblink/claim-start',
    // Public address of this portal. When set, survey links go through
    // PUBLIC_URL/api/v1/s/<token> so the dashboard can count opened links.
    publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
    // SMS / Email / WhatsApp go out through this webhook (POST JSON). Empty =
    // nothing is delivered: messages are logged with status Pending.
    notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || '',
    notifyWebhookToken: process.env.NOTIFY_WEBHOOK_TOKEN || '',

    // AI ILA backend (ai-training-backend/server, /api/v1/detect + /assess + /corrections). Empty = AI not connected.
    aiServiceUrl: (process.env.AI_SERVICE_URL || '').replace(/\/$/, ''),

    // Gemini (Google AI Studio) damage highlighting of the survey-link photos.
    // Empty key = photos go to the DMS without AI highlights.
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
    // Tried in turn when the main model is busy ("high demand" / 503) or not found.
    geminiFallbackModels: (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-latest').split(',').map((m) => m.trim()).filter(Boolean),
    // Waits on the key's rate limit are multiplied by this (tests use a tiny value).
    geminiRetryScale: Number(process.env.GEMINI_RETRY_SCALE || 1),
    geminiApiUrl: (process.env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''),

    // Claim TAT shown in the claim header (SLA Risk after this many hours open).
    slaHours: Number(process.env.SLA_HOURS || 48),
    // Approver dashboard: "SLA Risk" = open claims with at most this many hours left; "High Value" = amount at or above this.
    slaRiskHours: Number(process.env.SLA_RISK_HOURS || 4),
    highValueAmount: Number(process.env.HIGH_VALUE_AMOUNT || 200000),
};
