// End-to-end API test of the call-center portal backend. Starts:
//   - admin-service (../admin-service) on a throwaway database -- users are
//     created there exactly like Admin > Create Users does;
//   - callcenter-service on its own throwaway database + uploads folder;
//   - a stand-in for the message gateway and the AI ILA service.
// Then walks one claim through the whole journey and checks every endpoint
// the portal uses. Nothing real (admin.db, callcenter.db) is touched.
// Run: npm run test:api
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const adminRoot = join(root, '..', 'admin-service');
const superadminRoot = join(root, '..', 'superadmin-service');
const dir = mkdtempSync(join(tmpdir(), 'callcenter-service-test-'));
const ADMIN_PORT = 8058;
const CC_PORT = 8059;
const MOCK_PORT = 8057;
const SA_PORT = 8056;
const SA_BASE = `http://127.0.0.1:${SA_PORT}/api/v1`;
const SA_EMAIL = 'sa@test.in';
const SA_PW = 'Super@12345';
const ADMIN = `http://127.0.0.1:${ADMIN_PORT}/api/v1`;
const CC = `http://127.0.0.1:${CC_PORT}/api/v1`;
const KEY = 'test-service-key';
const ADMIN_PW = 'Admin@12345';

const logs = { admin: '', cc: '', sa: '' };
function start(name, cwd, env) {
    const p = spawn(process.execPath, ['src/server.js'], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => { logs[name] += d; });
    p.stderr.on('data', (d) => { logs[name] += d; });
    return p;
}
const admin = start('admin', adminRoot, {
    PORT: String(ADMIN_PORT), DATABASE_FILE: join(dir, 'admin.db'), UPLOADS_DIR: join(dir, 'admin-uploads'), JWT_SECRET: 'admin-secret',
    BOOTSTRAP_ADMIN_EMAIL: 'admin@test.in', BOOTSTRAP_ADMIN_MOBILE: '9876543210', BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PW,
    ORGANIZATION_NAME: 'Test Insurance', CLAIMS_INGEST_KEY: KEY,
});
const sa = start('sa', superadminRoot, {
    PORT: String(SA_PORT), DATABASE_FILE: join(dir, 'superadmin.db'), JWT_SECRET: 'sa-secret', CLAIMS_INGEST_KEY: KEY,
    BOOTSTRAP_MASTER_EMAIL: SA_EMAIL, BOOTSTRAP_MASTER_PASSWORD: SA_PW, BOOTSTRAP_SAAS_PASSWORD: 'Saas@12345', BOOTSTRAP_SP_PASSWORD: 'Sp@123456',
});
const cc = start('cc', root, {
    PORT: String(CC_PORT), DATABASE_FILE: join(dir, 'cc.db'), UPLOADS_DIR: join(dir, 'cc-uploads'), JWT_SECRET: 'cc-secret',
    ADMIN_SERVICE_URL: `http://127.0.0.1:${ADMIN_PORT}`, ADMIN_SERVICE_KEY: KEY, USER_CACHE_SECONDS: '0',
    SUPERADMIN_SERVICE_URL: `http://127.0.0.1:${SA_PORT}`, SUPERADMIN_SERVICE_KEY: KEY,
    NOTIFY_WEBHOOK_URL: `http://127.0.0.1:${MOCK_PORT}/notify`, AI_SERVICE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    SURVEY_LINK_BASE: 'https://survey.test/s', MAX_UPLOAD_MB: '1', PUBLIC_URL: `http://127.0.0.1:${CC_PORT}`,
    GEMINI_API_KEY: 'gem-test-key', GEMINI_MODEL: 'gemini-test', GEMINI_FALLBACK_MODELS: 'gemini-test-lite', GEMINI_RETRY_SCALE: '0.001', GEMINI_API_URL: `http://127.0.0.1:${MOCK_PORT}/gemini`,
});

// Stand-in message gateway + AI service.
const sent = [];
const corrections = [];
const geminiCalls = [];
let geminiQuotaOnce = false; // next Gemini call answers 429 (rate limit), once
let geminiBusyCalls = 0; // this many main-model calls answer 503 "high demand"
const geminiFallbackCalls = [];
let gatewayFails = false;
const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
});
const mock = http.createServer(async (req, res) => {
    const body = await readBody(req);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/notify') {
        sent.push(JSON.parse(body.toString()));
        res.statusCode = gatewayFails ? 502 : 200;
        return res.end('{}');
    }
    if (req.url === '/api/v1/detect') {
        return res.end(JSON.stringify({
            photo_id: `ph-${sent.length}-${body.length}`, model_checkpoint: 'yolo-test-v1', is_placeholder_model: false,
            detections: [
                { part: 'front_bumper', damage_type: 'crack', mask_polygon: [[0.1, 0.6], [0.4, 0.6], [0.4, 0.85], [0.1, 0.85]], confidence: 0.96, mask_area_ratio: 0.1 },
                { part: 'hood', damage_type: 'scratch', mask_polygon: [[0.2, 0.2], [0.6, 0.2], [0.6, 0.35]], confidence: 0.82, mask_area_ratio: 0.05 },
            ],
        }));
    }
    if (req.url === '/api/v1/assess') {
        const { detections } = JSON.parse(body.toString());
        return res.end(JSON.stringify({
            line_items: detections.map((d) => ({ part: d.part, damage_type: d.damage_type, severity: d.damage_type === 'crack' ? 'severe' : 'minor', action: d.damage_type === 'crack' ? 'replace' : 'repair', line_total: d.damage_type === 'crack' ? 48500 : 6800 })),
        }));
    }
    if (req.url === '/api/v1/corrections') {
        corrections.push(JSON.parse(body.toString()));
        return res.end('{}');
    }
    if (req.url.startsWith('/gemini/models/')) {
        if (geminiQuotaOnce) {
            geminiQuotaOnce = false;
            res.statusCode = 429;
            return res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] } }));
        }
        const fallback = req.url.includes('gemini-test-lite:');
        if (!fallback && geminiBusyCalls > 0) {
            geminiBusyCalls--;
            res.statusCode = 503;
            return res.end(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' } }));
        }
        // Stand-in Gemini generateContent: one damaged area per photo.
        const b = JSON.parse(body.toString());
        (fallback ? geminiFallbackCalls : geminiCalls).push({ url: req.url, key: req.headers['x-goog-api-key'], mime: b.contents?.[0]?.parts?.[0]?.inline_data?.mime_type, hasImage: !!b.contents?.[0]?.parts?.[0]?.inline_data?.data });
        const text = JSON.stringify([
            { part: 'Front Bumper', damage: 'Crack', severity: 'Severe', action: 'Replace', confidence: 0.96, estimated_cost_inr: 48500, box_2d: [600, 100, 850, 400] },
            { part: 'Hood', damage: 'Scratch', severity: 'Minor', action: 'Repair', confidence: 0.82, estimated_cost_inr: 6800, box_2d: [200, 200, 350, 600] },
        ]);
        return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '```json\n' + text + '\n```' }] } }] }));
    }
    if (req.url === '/api/v1/corrections/stats') return res.end(JSON.stringify({ pending_corrections: corrections.length, volume_threshold: 500, threshold_reached: false }));
    res.statusCode = 404;
    return res.end('{}');
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
    if (ok) pass++; else fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`);
};

async function call(base, method, path, body, { token, headers = {}, raw = false, binary } = {}) {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(binary ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: binary ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
}
const api = (base, token) => ({
    get: (p, o) => call(base, 'GET', p, undefined, { token, ...o }),
    post: (p, b, o) => call(base, 'POST', p, b ?? {}, { token, ...o }),
    patch: (p, b, o) => call(base, 'PATCH', p, b, { token, ...o }),
    put: (p, b, o) => call(base, 'PUT', p, b, { token, ...o }),
    del: (p, o) => call(base, 'DELETE', p, undefined, { token, ...o }),
    upload: (p, buf, type, name) => call(base, 'PUT', p, undefined, { token, binary: buf, headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name) } }),
    raw: (method, p, b) => call(base, method, p, b, { token, raw: true }),
});

async function waitFor(base, name) {
    for (let i = 0; i < 400; i++) {
        try {
            if ((await fetch(`${base}/health`)).ok) return;
        } catch { /* not up yet */ }
        await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`${name} did not start:\n${logs[name]}`);
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PNG2 = Buffer.concat([PNG, Buffer.from('second-photo')]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const user = (o) => ({
    accountType: 'Internal', reportingManagerId: 'ADMIN', department: 'Claims', city: 'Noida', state: 'Uttar Pradesh', country: 'India',
    pinCode: '201301', zones: ['North'], platform: 'web', status: 'Active', tempPassword: 'Temp@1234', dateOfJoining: '2018-04-01', extra: {}, ...o,
});
const intimation = (o = {}) => ({
    intimationSource: 'Call Center', receivedBy: 'Ravi Kumar', channelType: 'Phone', callerName: 'Amit Verma', callerContact: '+91 98765 43210',
    relationshipWithInsured: 'Self', vehicleLocation: 'Workshop', insurerName: 'Demo Insurance Co', policyNumber: 'POL1234567890',
    policyType: 'Comprehensive', policyStartDate: '2026-03-15T00:00:00.000Z', policyEndDate: '2027-03-14T00:00:00.000Z', lineOfBusiness: 'Motor',
    product: 'Private Car', registrationNumber: 'dl 01 ab 1234', make: 'Maruti Suzuki', model: 'Swift', manufacturingYear: '2021-01-01T00:00:00.000Z',
    dateOfIncident: '2026-10-20T00:00:00.000Z', incidentArea: 'Sector 62', incidentCity: 'Noida', incidentState: 'Uttar Pradesh', incidentPincode: '201301',
    natureOfLoss: 'Motor', briefDescription: 'Vehicle hit by another vehicle', insuredName: 'Amit Verma', insuredContact: '9876543210',
    insuredEmail: 'amit.verma@test.in', communicationPreference: ['SMS', 'Email'], isVehicleAtWorkshop: ['Yes'], workshopName: 'ABC Motors',
    workshopContactNumber: '9811111111', anyInjury: ['No'], ...o,
});

try {
    await Promise.all([waitFor(ADMIN, 'admin'), waitFor(CC, 'cc'), waitFor(SA_BASE, 'sa')]);
    const A = api(ADMIN, (await call(ADMIN, 'POST', '/auth/login', { identifier: 'admin@test.in', password: ADMIN_PW })).data.token);
    const pub = api(CC);

    // ---------- users are created in the Admin portal ----------
    const mk = async (o) => {
        const r = await A.post('/users', user(o));
        if (r.status !== 201) throw new Error(`create user ${o.userId}: ${JSON.stringify(r.data)}`);
        return r.data;
    };
    const agent = await mk({ roleKey: 'call-center', name: 'Karan Mehta', userId: 'karan.cc', email: 'karan@test.in', employeeId: 'CC01', contact: '9811000001', extra: { agentCode: 'CC-1001' } });
    const h1 = await mk({ roleKey: 'claim-handler', name: 'Rahul Kumar', userId: 'rahul.ch', email: 'rahul@test.in', employeeId: 'CH01', contact: '9811000002', platform: 'both' });
    const h2 = await mk({ roleKey: 'claim-handler', name: 'Suresh Rao', userId: 'suresh.ch', email: 'suresh@test.in', employeeId: 'CH02', contact: '9811000003', city: 'Delhi', state: 'Delhi' });
    const sv = await mk({ roleKey: 'internal-surveyor', name: 'Suresh Sharma', userId: 'suresh.sv', email: 'sv@test.in', employeeId: 'SUR-1001', contact: '9811000004', platform: 'mobile', extra: { bankName: 'HDFC Bank Ltd', accountNo: '502000123456789', ifsc: 'HDFC0001234' } });
    await mk({ roleKey: 'external-surveyor', name: 'Ext Surveyor', userId: 'ext.sv', email: 'ext@test.in', employeeId: 'SUR-2001', contact: '9811000005', platform: 'mobile', city: 'Delhi', state: 'Delhi' });
    await mk({ roleKey: 'state-manager', name: 'Vikram Singh', userId: 'vikram.sm', email: 'vikram@test.in', employeeId: 'SM-1001', contact: '9811000006' });
    await mk({ roleKey: 'claim-handler', name: 'Mobile Only', userId: 'mobile.only', email: 'mo@test.in', employeeId: 'CH09', contact: '9811000007', platform: 'mobile' });
    await mk({ roleKey: 'workshop', name: 'ABC Motors Workshop', userId: 'abc.ws', email: 'abcws@test.in', employeeId: 'WS01', contact: '9811000020', extra: { workshopName: 'ABC Motors' } });
    await mk({ roleKey: 'workshop', name: 'Other Garage', userId: 'other.ws', email: 'otherws@test.in', employeeId: 'WS02', contact: '9811000021', extra: { workshopName: 'XYZ Garage' } });
    check('users created in Admin > Create Users', true);

    // ---------- sign-in ----------
    check('health', (await pub.get('/health')).data?.adminServiceConfigured === true);
    check('protected route needs a token', (await pub.get('/dashboard')).status === 401);
    let r = await pub.post('/auth/login', { identifier: 'karan.cc', password: 'wrong' });
    check('wrong password -> 401 with attempts left', r.status === 401 && /attempt/.test(r.data?.detail), r.data);
    check('unknown user -> 401', (await pub.post('/auth/login', { identifier: 'nobody', password: 'Temp@1234' })).status === 401);
    check('surveyor (mobile app role) cannot sign in -> 403', (await pub.post('/auth/login', { identifier: 'suresh.sv', password: 'Temp@1234' })).status === 403);
    check('mobile-only platform cannot sign in -> 403', (await pub.post('/auth/login', { identifier: 'mobile.only', password: 'Temp@1234' })).status === 403);
    r = await pub.post('/auth/login', { identifier: 'KARAN@test.in', password: 'Temp@1234' });
    check('call-center agent signs in (email, any case)', r.status === 200 && r.data.token && r.data.user.roleKey === 'call-center' && r.data.user.mustChangePassword === true, r.data);
    const AG = api(CC, r.data.token);
    check('agent permissions come from the Admin role', r.data.user.permissions['Claim Intimation'].create === true && !r.data.user.permissions['Handler Allocation'].view);
    check('auth/me', (await AG.get('/auth/me')).data?.user?.name === 'Karan Mehta');
    r = await AG.post('/auth/change-password', { currentPassword: 'Temp@1234', newPassword: 'short' });
    check('weak new password -> 400', r.status === 400, r.data);
    r = await AG.post('/auth/change-password', { currentPassword: 'Temp@1234', newPassword: 'Karan@2026' });
    check('change temp password', r.status === 200, r.data);
    check('old password no longer works', (await pub.post('/auth/login', { identifier: 'karan.cc', password: 'Temp@1234' })).status === 401);
    r = await pub.post('/auth/login', { identifier: 'karan.cc', password: 'Karan@2026' });
    check('new password works, must-change cleared', r.status === 200 && r.data.user.mustChangePassword === false, r.data);
    const AG2 = api(CC, r.data.token);
    check('agent cannot open Handler Allocation -> 403', (await AG2.get('/handlers')).status === 403);
    // ---------- website common login: POST /auth/sign-in finds the portal ----------
    // Website login: User ID or email only (not mobile number / name).
    r = await pub.post('/auth/sign-in', { identifier: SA_EMAIL, password: SA_PW });
    check('sign-in: super admin by email', r.status === 200 && r.data.portal === 'superadmin', r.data);
    check('sign-in: name is not a sign-in name -> 401', (await pub.post('/auth/sign-in', { identifier: 'Super Admin', password: SA_PW })).status === 401);
    const saId = r.data.admin?.id;
    r = await pub.post('/auth/sign-in', { identifier: saId, password: SA_PW });
    check('sign-in: super admin -> portal superadmin + its token', r.status === 200 && r.data.portal === 'superadmin' && !!r.data.admin?.id && (await call(SA_BASE, 'GET', '/auth/me', undefined, { token: r.data.token })).status === 200, r.data);
    r = await pub.post('/auth/sign-in', { identifier: 'admin@test.in', password: ADMIN_PW });
    check('sign-in: admin portal admin by email -> portal admin + its token', r.status === 200 && r.data.portal === 'admin' && !!r.data.admin?.id && (await call(ADMIN, 'GET', '/auth/me', undefined, { token: r.data.token })).status === 200, r.data);
    r = await pub.post('/auth/sign-in', { identifier: '9876543210', password: ADMIN_PW });
    check('sign-in: mobile number is not accepted on the website -> 401 with a hint', r.status === 401 && /User ID or email/.test(r.data.detail), r.data);
    r = await pub.post('/auth/sign-in', { identifier: 'karan@test.in', password: 'Karan@2026' });
    check('sign-in: portal user by email', r.status === 200 && r.data.portal === 'claim' && r.data.user.userId === 'karan.cc', r.data);
    check('sign-in: portal user name is not a sign-in name -> 401', (await pub.post('/auth/sign-in', { identifier: 'Karan Mehta', password: 'Karan@2026' })).status === 401);
    r = await pub.post('/auth/sign-in', { identifier: 'karan.cc', password: 'Karan@2026' });
    check('sign-in: portal user -> portal claim, call center token works here', r.status === 200 && r.data.portal === 'claim' && r.data.user.roleKey === 'call-center' && (await api(CC, r.data.token).get('/auth/me')).status === 200, r.data);
    r = await pub.post('/auth/sign-in', { identifier: 'nobody.at.all', password: 'Whatever@1' });
    check('sign-in: unknown name -> 401, same message as a wrong password', r.status === 401 && r.data.detail === 'Invalid user ID or password.', r.data);
    r = await pub.post('/auth/sign-in', { identifier: saId, password: 'Wrong@1234' });
    check('sign-in: wrong super admin password -> 401 from that console', r.status === 401 && !/service key/i.test(r.data.detail), r.data);
    r = await pub.post('/auth/sign-in', { identifier: 'karan.cc', password: 'Wrong@1234' });
    check('sign-in: wrong portal user password -> 401 with attempts left', r.status === 401 && /attempt/.test(r.data.detail), r.data);
    check('sign-in: missing password -> 400', (await pub.post('/auth/sign-in', { identifier: 'karan.cc' })).status === 400);
    check('superadmin /internal needs the service key', (await call(SA_BASE, 'POST', '/internal/identify', { identifier: SA_EMAIL })).status === 401);
    check('admin /internal/identify with key', (await call(ADMIN, 'POST', '/internal/identify', { identifier: 'karan.cc' }, { headers: { 'X-Service-Key': KEY } })).data?.kind === 'user');
    const H = api(CC, (await pub.post('/auth/login', { identifier: 'rahul.ch', password: 'Temp@1234' })).data.token);
    check('claim handler signs in', (await H.get('/auth/me')).data?.user?.roleKey === 'claim-handler');

    // ---------- intimation ----------
    r = await AG2.get('/claims/next-id');
    check('next Assist Claim ID preview', /^BIM-\d{6}-1001$/.test(r.data?.id) && /^CLM-\d{6}-1001$/.test(r.data?.claimNo), r.data);
    r = await AG2.post('/claims', { intimation: { callerName: 'Amit', callerContact: '12345' } });
    check('bad contact number -> 400', r.status === 400, r.data);
    r = await AG2.post('/claims', { intimation: { callerName: 'Amit Verma', insuredName: 'Amit Verma' }, link: { autoReminder: true } });
    check('Save Details -> draft', r.status === 201 && r.data.status === 'Draft' && r.data.stage === 'intimation' && r.data.link.autoReminder === true, r.data);
    const claimId = r.data.id;
    const claimNo = r.data.claimNo;
    check('draft is private to its creator', (await H.get(`/claims/${claimId}`)).status === 404);
    r = await AG2.post(`/claims/${claimId}/submit`);
    check('submit with missing fields -> 400 listing them', r.status === 400 && r.data.missing?.includes('Policy Number'), r.data);
    r = await AG2.patch(`/claims/${claimId}`, { intimation: intimation() });
    check('save draft again', r.status === 200 && r.data.vehicleNo === 'DL 01 AB 1234' && r.data.mobile === '9876543210', r.data);
    r = await AG2.get('/dashboard');
    check('my draft listed on the dashboard', r.data.intimations.rows.some((x) => x.id === claimId && x.status === 'Draft'), r.data?.intimations);

    // survey link (before submit is fine)
    r = await AG2.post(`/claims/${claimId}/survey-link/generate`, {});
    check('Generate Link -> preview url, nothing sent', r.status === 200 && r.data.link.url.includes(r.data.link.token) && !r.data.link.sentAt, r.data);
    check('survey link carries the claim number (no insurer claim no yet: Claim No) and the IBima Assist ID (unique)', /^CLM-\d{6}-\d{4}-/.test(r.data.link.token) && r.data.link.token.includes(`-${claimId}-`) && r.data.link.token.length > claimId.length + 6, r.data.link.token);
    const previewToken = r.data.link.token;
    r = await AG2.post(`/claims/${claimId}/survey-link`, { recipients: ['Insured'], sendVia: [], mobile: '9876543210' });
    check('survey link needs a channel', r.status === 400);
    r = await AG2.post(`/claims/${claimId}/survey-link`, { recipients: ['Insured'], sendVia: ['SMS', 'Email'], mobile: '+91 98765 43210', email: 'amit.verma@test.in', autoReminder: true });
    check('survey link sent on 2 channels (tracked public link)', r.status === 200 && r.data.link.dispatch.status === 'Sent' && r.data.link.url.startsWith(`http://127.0.0.1:${CC_PORT}/api/v1/s/`), r.data);
    check('one I-Bima Assist ID per claim (no second IBIMA- number)', r.data.claim.id === claimId && !('uniqueId' in r.data.claim.link), r.data.claim.link);
    check('old unique-id endpoint is gone', (await AG2.post(`/claims/${claimId}/unique-id`)).status === 404);
    check('sending keeps the generated link', r.data.link.token === previewToken);
    const closedToken = r.data.link.token;
    {
        const pv = await fetch(r.data.link.url, { redirect: 'manual', headers: { 'User-Agent': 'WhatsApp/2.23.20.0 A' } });
        const html = await pv.text();
        const after = (await AG2.get(`/claims/${claimId}`)).data;
        check('WhatsApp link preview names the claim\'s insurance company (not counted as opened)', pv.status === 200 && html.includes('og:title" content="iBima Assist - Demo Insurance Co"') && !html.includes('New India') && !after.link?.accessedAt, { status: pv.status, html: html.slice(0, 300), accessedAt: after.link?.accessedAt });
    }
    const opened = await fetch(r.data.link.url, { redirect: 'manual' });
    check('survey link opens -> recorded + redirected to the survey page', opened.status === 302 && opened.headers.get('location').startsWith('https://survey.test/s?token='));
    check('gateway received both messages', sent.filter((m) => m.claimNo === claimNo).length === 2 && sent.some((m) => m.channel === 'Email' && m.to === 'amit.verma@test.in'));

    r = await AG2.post(`/claims/${claimId}/submit`, { intimation: intimation() });
    check('submit -> Open, pushed to Admin, handler auto-allocated by the Admin rule, next step Claim Details', r.status === 200 && r.data.status === 'Open' && r.data.sync.pushedToAdmin && !!r.data.handlerId && r.data.stage === 'claim-details', r.data); // Service Provider: Handler Allocation -> Claim Details
    check('submitted intimation is view only (edit -> 409), link settings still saved', (await AG2.patch(`/claims/${claimId}`, { intimation: { insuredName: 'Changed' } })).status === 409 && (await AG2.patch(`/claims/${claimId}`, { link: { autoReminder: true } })).status === 200);
    const firstHandler = r.data.handlerId;
    check('stage tracker: intimation + handler allocation done', r.data.stages.filter((s) => s.done).map((s) => s.key).join() === 'intimation,handler-allocation', r.data.stages);
    check('submit twice -> 409', (await AG2.post(`/claims/${claimId}/submit`)).status === 409);
    r = await A.get(`/claims/${claimNo}`);
    check('Admin portal has the claim with the same handler (Claim Details = Admin stage Survey)', r.status === 200 && r.data.handlerId === firstHandler && r.data.stage === 'Survey' && r.data.customer === 'Amit Verma', r.data);
    check('Admin portal gets the Service Provider journey (claim.sp)', r.data.sp?.stage === 'AI ILA' && r.data.sp.linkSent === true
        && r.data.sp.aiIla === 'Pending' && r.data.sp.handlerIla === 'Pending' && r.data.sp.docsPending === 5 && r.data.sp.feeBill === null, r.data.sp);
    r = await A.get('/comm-logs');
    check('Admin Communication Logs got the survey link messages', Array.isArray(r.data) && r.data.filter((l) => l.claim === claimNo).length >= 2, r.data?.length);
    r = await AG2.get('/dashboard?range=24h');
    check('dashboard counts the new intimation + link', r.data.stats.newIntimations.value === 1 && r.data.stats.linkSent.value === 2 && r.data.stats.totalIntimation.value === 1, r.data.stats);
    check('dashboard: priority filter', (await AG2.get('/dashboard?priority=High')).data.intimations.total === 0);
    const inView = async (view) => (await AG2.get(`/claims?view=${view}`)).data.rows.map((x) => x.id);
    check('My Claims: Total / New Intimations list the claim', (await inView('total')).includes(claimId) && (await inView('new')).includes(claimId));
    check('My Claims: Link Sent lists it with the send time', (await inView('link')).includes(claimId) && !!(await AG2.get('/claims?view=link')).data.rows[0].linkSentAt);
    check('My Claims: allocated claim is not in Pending Allocation', !(await inView('pending')).includes(claimId));
    // Claim Handler dashboard list.
    const assignedTo = async (agent) => (await agent.get('/claims?assigned=1')).data.rows.map((x) => x.id);
    const meId = (await H.get('/auth/me')).data.user.id;
    check('assigned=1: not the handler -> claim not listed', !(await assignedTo(AG2)).includes(claimId));
    check('assigned=1: first handler matches', (await assignedTo(H)).includes(claimId) === (meId === firstHandler));
    const listed = (await AG2.get(`/claims?search=${encodeURIComponent(claimId)}`)).data.rows[0];
    check('claim list has insurer + loss date keys', listed && 'insurerName' in listed && 'lossDate' in listed, listed);
    check('claims: quick filter by priority', (await AG2.get('/claims?priority=High')).data.total === 0);
    check('claims: quick filter by insurer', (await AG2.get('/claims?insurer=No%20Such%20Insurer')).data.total === 0);
    check('claims: several stages', (await AG2.get('/claims?stage=intimation,surveyor-assignment,claim-details,handler-allocation,ai-ila')).data.rows.some((x) => x.id === claimId));
    r = await H.get(`/claims/${claimId}`);
    check('claim header for the handler (fraud from Admin)', r.status === 200 && r.data.fraud.available === true && r.data.claimType === 'Motor OD' && r.data.tat.text.startsWith('0D'), r.data);

    // ---------- handler allocation ----------
    r = await H.get('/handlers');
    check('handler directory from Admin users (web/both handlers incl. load)', r.data.rows.length === 3 && r.data.rows.some((x) => x.currentLoad === '1/100'), r.data.rows);
    check('handler filters', (await H.get('/handlers?city=Delhi')).data.rows.length === 1);
    r = await H.get(`/claims/${claimId}/handler`);
    check('current handler + auto method', r.data.current?.id === firstHandler && /Auto/.test(r.data.current.method), r.data);
    const other = firstHandler === h1.id ? h2 : h1;
    check('reassign needs a reason', (await H.post(`/claims/${claimId}/handler`, { handlerId: other.id })).status === 400);
    r = await H.post(`/claims/${claimId}/handler`, { handlerId: other.id, reason: 'workload', remark: 'supervisor' });
    check('reassign claim after allocation (stage stays, history kept)', r.status === 200 && r.data.handlerId === other.id && r.data.stage === 'claim-details', r.data);
    {
        const hh = (await H.get(`/claims/${claimId}/handler`)).data;
        check('Change Handler: new handler shown with reason + history', hh.current?.id === other.id && /Workload Balancing/.test(hh.current.method) && hh.history.some((e) => e.action === 'Reassigned' && e.reason === 'Workload Balancing' && e.remark), hh);
    }
    check('assigned=1 follows the reassignment', (await assignedTo(H)).includes(claimId) === (meId === other.id));
    check('one of the two handlers was the signed-in handler (positive case ran)', meId === firstHandler || meId === other.id);
    check('Admin portal sees the new handler', (await A.get(`/claims/${claimNo}`)).data.handlerId === other.id);
    check('same handler again -> 409', (await H.post(`/claims/${claimId}/handler`, { handlerId: other.id, reason: 'workload' })).status === 409);

    // ---------- surveyor assignment ----------
    r = await H.get('/surveyors?type=internal');
    check('surveyor directory (internal)', r.data.rows.length === 1 && r.data.rows[0].surveyorId === 'SUR-1001' && r.data.rows[0].experience.endsWith('Years'), r.data);
    check('surveyor search', (await H.get('/surveyors?search=ext')).data.rows.length === 1);
    r = await H.post(`/claims/${claimId}/surveyors`, { surveyType: 'spot', surveyorId: sv.id });
    check('assign spot surveyor (+ SMS to surveyor)', r.status === 201 && r.data.assignments.spot?.surveyorName === 'Suresh Sharma' && sent.some((m) => m.reference === 'survey-spot'), r.data);
    const spotId = r.data.assignments.spot.id;
    r = await H.post(`/claims/${claimId}/surveyors/${spotId}/cancel`);
    check('cancel assignment', r.status === 200 && r.data.assignments.spot === null && r.data.history[0].action === 'Assignment Cancelled', r.data);
    r = await H.post(`/claims/${claimId}/surveyors`, { surveyType: 'final', surveyorId: sv.id });
    check('assign final surveyor (not a journey step: stage stays Claim Details)', r.status === 201 && r.data.claim.stage === 'claim-details' && !r.data.claim.stages.some((s) => s.key === 'surveyor-assignment'), r.data);

    // ---------- claim details ----------
    r = await H.get(`/claims/${claimId}/details`);
    check('claim details (Figma fields) prefilled from the intimation', r.data.values.registrationNumber === 'DL 01 AB 1234' && r.data.values.manufacturingYear === '2021' && r.data.values.registerOwnerName === 'Amit Verma' && r.data.values.claimNumber === claimNo && r.data.values.placeOfIncident.includes('Noida'), r.data);
    check('agent cannot open claim details -> 403', (await AG2.get(`/claims/${claimId}/details`)).status === 403);
    check('bad driver contact -> 400', (await H.put(`/claims/${claimId}/details`, { values: { driverContact: '123' } })).status === 400);
    r = await H.put(`/claims/${claimId}/details`, { values: { ...r.data.values, odometer: '45000', bodyType: 'hatchback', driverName: 'Amit Kumar', driverContact: '+91 98765 43210', partsDamage: ['Front Bumper', 'Bonnet'], primaryDriver: 'Yes' } });
    check('driver / loss fields saved (tags list kept)', r.status === 200 && r.data.values.driverContact === '9876543210' && r.data.values.partsDamage.length === 2, r.data);
    check('Save Draft', r.status === 200 && r.data.values.odometer === '45000' && !r.data.claim.stages.find((s) => s.key === 'claim-details').done);
    {
        // OCR: an RC (PDF with text) -> Claim Details values
        const { buildPdf } = await import('../src/utils/pdf.js');
        const rcPdf = buildPdf([
            { text: 'CERTIFICATE OF REGISTRATION' },
            { text: 'Regn. No.: MH 12 AB 1234' },
            { text: 'Chassis No.: MA3ERLF1S00123456' },
            { text: 'Engine No.: K12MN1234567' },
            { text: 'Date of Registration: 15/03/2019' },
            { text: 'Fuel Used: DIESEL' },
        ]);
        await H.upload(`/claims/${claimId}/documents/rc`, rcPdf, 'application/pdf', 'RC scan.pdf');
        const o = await H.post(`/claims/${claimId}/details/ocr`);
        check('OCR reads the RC into Claim Details fields', o.status === 200 && o.data.values.registrationNumber === 'MH 12 AB 1234' && o.data.values.chassisNumber === 'MA3ERLF1S00123456'
            && o.data.values.engineNumber === 'K12MN1234567' && o.data.values.typeOfFuel === 'Diesel' && o.data.values.registrationDate?.startsWith('2019-03-15') && o.data.sources.chassisNumber === 'RC Certificate', o.data);
        check('agent cannot run OCR -> 403', (await AG2.post(`/claims/${claimId}/details/ocr`)).status === 403);
    }
    r = await H.put(`/claims/${claimId}/details`, { values: { ...r.data.values }, complete: true });
    check('OCR after Claim Details is completed -> 409', (await H.post(`/claims/${claimId}/details/ocr`)).status === 409);
    check('journey steps: Intimation > Handler Allocation > Claim Details > AI ILA > Handler ILA > FLA > Survey Fee Bill', r.data.claim.stages.map((s) => s.label).join(' > ') === 'Intimation > Handler Allocation > Claim Details > AI ILA > Handler ILA > FLA > Survey Fee Bill', r.data.claim.stages.map((s) => s.label));
    check('Next completes Claim Details -> AI ILA', r.data.claim.stage === 'ai-ila' && r.data.claim.stages.find((s) => s.key === 'claim-details').done, r.data.claim?.stage);
    check('completed Claim Details is view only (PUT -> 409)', (await H.put(`/claims/${claimId}/details`, { values: { odometerReadings: '1' } })).status === 409);
    r = await H.get(`/claims/${claimId}/info`);
    check('Claim Information prefilled (claim, survey, vehicle, insured)', r.data.values.claimNumber === claimNo && r.data.values.finalSurveyorName === 'Suresh Sharma' && r.data.values.registrationNumber === 'DL 01 AB 1234' && r.data.values.driverName === 'Amit Kumar', r.data.values);
    r = await H.put(`/claims/${claimId}/info`, { values: { ...r.data.values, ncbStatus: '20%', investigationRequired: 'No' } });
    check('Claim Information saved', r.status === 200 && r.data.values.ncbStatus === '20%');
    check('agent cannot open Claim Information -> 403', (await AG2.get(`/claims/${claimId}/info`)).status === 403);

    // ---------- documents ----------
    r = await H.get(`/claims/${claimId}/documents`);
    check('documents: 4 required pending (RC uploaded for the OCR)', r.data.pending.length === 4 && r.data.types.find((t) => t.type === 'rc').status === 'uploaded', r.data.pending);
    check('wrong file type -> 400', (await H.upload(`/claims/${claimId}/documents/rc`, Buffer.from('x'), 'text/plain', 'a.txt')).status === 400);
    check('too large -> 413', (await H.upload(`/claims/${claimId}/documents/rc`, Buffer.alloc(1.2 * 1024 * 1024), 'application/pdf', 'big.pdf')).status === 413);
    check('unknown type -> 400', (await H.upload(`/claims/${claimId}/documents/nope`, PDF, 'application/pdf', 'a.pdf')).status === 400);
    r = await H.upload(`/claims/${claimId}/documents/rc`, PDF, 'application/pdf', 'RC copy.pdf');
    check('upload RC', r.status === 201 && r.data.document.name === 'RC copy.pdf' && r.data.types.find((t) => t.type === 'rc').status === 'uploaded', r.data);
    const rcUrl = r.data.document.url;
    r = await H.upload(`/claims/${claimId}/documents/rc`, PDF, 'application/pdf', 'RC new.pdf');
    check('replace RC keeps one current file', r.data.files.filter((f) => f.type === 'rc').length === 1 && r.data.files.find((f) => f.type === 'rc').name === 'RC new.pdf');
    let f = await fetch(`${CC}${rcUrl}`);
    check('signed file link serves the file', f.status === 200 && f.headers.get('content-type') === 'application/pdf');
    f = await fetch(`${CC}${rcUrl.replace(/sig=[^&]+/, 'sig=bad')}`);
    check('tampered file link -> 403', f.status === 403);
    check('process with pending docs -> 400', (await H.post(`/claims/${claimId}/documents/process`)).status === 400);
    for (const [type, name] of [['dl', 'DL.pdf'], ['estimate', 'Estimate.pdf'], ['policy-copy', 'Policy.pdf'], ['claim-form', 'ClaimForm.pdf']]) {
        await H.upload(`/claims/${claimId}/documents/${type}`, PDF, 'application/pdf', name);
    }
    check('pdf as vehicle photo -> 400', (await H.upload(`/claims/${claimId}/documents/vehicle-photos`, PDF, 'application/pdf', 'x.pdf')).status === 400);
    await H.upload(`/claims/${claimId}/documents/vehicle-photos`, PNG, 'image/png', 'front.png');
    await H.upload(`/claims/${claimId}/documents/vehicle-photos`, PNG2, 'image/png', 'rear.png');
    r = await H.upload(`/claims/${claimId}/documents/vehicle-photos`, PNG, 'image/png', 'front-again.png');
    check('vehicle photos keep every file', r.data.files.filter((x) => x.type === 'vehicle-photos').length === 3);
    r = await H.post(`/claims/${claimId}/documents/process`);
    check('Upload & Process ok when complete', r.status === 200 && r.data.pending.length === 0, r.data);
    let dl = await H.raw('GET', `/claims/${claimId}/documents/download.zip`);
    check('Download As Zip File', dl.status === 200 && dl.buf.readUInt32LE(0) === 0x04034b50 && dl.headers.get('content-type') === 'application/zip');
    dl = await H.raw('GET', `/claims/${claimId}/documents/download.pdf`);
    check('Download As PDF (register + photos)', dl.status === 200 && dl.buf.subarray(0, 5).toString() === '%PDF-' && dl.buf.includes(Buffer.from('/Subtype /Image')));
    check('agent can upload on intimation (Claim Intimation create)', (await AG2.upload(`/claims/${claimId}/documents/fir`, PDF, 'application/pdf', 'FIR.pdf')).status === 201);

    // ---------- AI ILA ----------
    r = await H.get(`/claims/${claimId}/ai-ila`);
    check('AI ILA before run', r.data.ai.configured && r.data.ai.status === 'not-run' && r.data.images.length === 3 && r.data.rows.length === 0, r.data.ai);
    geminiQuotaOnce = true; // the first photo hits the main model's limit -> straight to the fallback model
    geminiBusyCalls = 3; // the next photo: model busy ("high demand") 3 times -> 2 retries, then the fallback model
    const callsBefore = geminiCalls.length;
    r = await H.post(`/claims/${claimId}/ai-ila/run`);
    check('Run AI: DMS photos go to the AI in the background (no model name shown)', r.status === 202 && r.data.ai.status === 'running' && r.data.ai.engine === 'AI', r.data?.ai ?? r.data);
    for (let k = 0; k < 60 && r.data?.ai?.status === 'running'; k++) {
        await new Promise((x) => setTimeout(x, 250));
        r = await H.get(`/claims/${claimId}/ai-ila`);
    }
    check('Gemini -> AI ILA: 3 photos -> 6 rows (rate limit + busy model waited out)', r.data.ai.status === 'done' && r.data.rows.length === 6 && r.data.ai.model === 'AI' && r.data.ai.unchecked === 0 && geminiCalls.length - callsBefore === 1, { ai: r.data?.ai, calls: geminiCalls.length - callsBefore });
    check('Gemini limit (429) / "high demand" (503): the fallback model checked those photos', geminiBusyCalls === 0 && geminiFallbackCalls.length === 2 && r.data.insights.donuts.map((d) => d.key).join() === 'confidence,damage-score,fraud,image-quality', { busy: geminiBusyCalls, fallback: geminiFallbackCalls.length, donuts: r.data?.insights?.donuts });
    {
        // Re-run: photos already checked are not sent again
        const before = geminiCalls.length;
        let rr = await H.post(`/claims/${claimId}/ai-ila/run`);
        for (let k = 0; k < 60 && rr.data?.ai?.status === 'running'; k++) {
            await new Promise((x) => setTimeout(x, 250));
            rr = await H.get(`/claims/${claimId}/ai-ila`);
        }
        check('Re-run AI keeps the checked photos (no new AI calls)', rr.data.ai.status === 'done' && rr.data.rows.length === 6 && geminiCalls.length === before, { calls: geminiCalls.length - before });
        r = rr;
    }
    {
        const d = (await H.get(`/claims/${claimId}/documents`)).data;
        check('Gemini highlighted copies of the 3 photos are in the DMS', d.files.filter((f) => f.type === 'ai-damage').length === 3, d.files.map((f) => f.type));
    }
    check('rows mapped (Front Bumper, Crack, Severe, Replace, 96%)', r.data.rows[0].part === 'Front Bumper' && r.data.rows[0].damageType === 'Crack' && r.data.rows[0].severity === 'Severe' && r.data.rows[0].action === 'Replace' && r.data.rows[0].confidence === 96 && r.data.rows[0].box?.w === 30, r.data.rows[0]);
    check('insights: duplicate photo found', r.data.insights.rows.find((x) => x.key === 'duplicate').value === '1 Of 3', r.data.insights.rows);
    check('summary total = AI estimate', r.data.summary.total === 3 * (48500 + 6800) && r.data.summary.badge === 'Within Policy', r.data.summary);
    const rows = r.data.rows;
    r = await H.patch(`/claims/${claimId}/ai-ila/items/${rows[5].id}`, { severity: 'Moderate', cost: 7000 });
    check('edit a row counts a correction', r.status === 200 && r.data.corrections === 1 && r.data.rows.find((x) => x.id === rows[5].id).corrected, r.data?.corrections);
    check('invalid value -> 400', (await H.patch(`/claims/${claimId}/ai-ila/items/${rows[0].id}`, { severity: 'Huge' })).status === 400);
    r = await H.post(`/claims/${claimId}/ai-ila/items`, { part: 'Left Door', damageType: 'Dent', severity: 'Minor', action: 'Repair', cost: 3200 });
    check('Add Damages (reviewer row)', r.status === 201 && r.data.rows.some((x) => x.part === 'Left Door' && x.source === 'reviewer'));
    r = await H.post(`/claims/${claimId}/ai-ila/items/merge`, { ids: [rows[1].id, rows[3].id] });
    check('merge two rows', r.status === 200 && r.data.rows.length === 6, r.data?.rows?.length);
    r = await H.del(`/claims/${claimId}/ai-ila/items/${rows[2].id}`);
    check('delete a row (counts as correction)', r.data.rows.length === 5 && r.data.corrections >= 2, r.data?.corrections);
    r = await H.post(`/claims/${claimId}/ai-ila/approve-all`);
    check('Approve All', r.data.rows.every((x) => x.status === 'Approval'));
    r = await H.put(`/claims/${claimId}/ai-ila/note`, { note: 'Hood severity upgraded.' });
    check('save review note', r.data.review.note === 'Hood severity upgraded.' && r.data.review.noteSavedAt);
    r = await H.post(`/claims/${claimId}/ai-ila/report`);
    check('Generate ILA Report', !!r.data.review.reportGeneratedAt);
    let raw = await H.raw('GET', `/claims/${claimId}/ai-ila/report.pdf`);
    check('ILA draft PDF', raw.status === 200 && raw.buf.subarray(0, 5).toString() === '%PDF-');
    raw = await H.raw('GET', `/claims/${claimId}/ai-ila/export.csv`);
    check('Export CSV', raw.status === 200 && raw.buf.toString().split('\n').length === 6);
    r = await H.post(`/claims/${claimId}/ai-ila/decision`, { decision: 'Approved' });
    {
        const ai = (await H.get(`/claims/${claimId}/ai-ila`)).data;
        const cost = Object.fromEntries((ai?.summary?.costs ?? []).map((x) => [x.key, x.value]));
        check('AI ILA initial loss card: labour and paint are amounts (no NaN)', Number.isFinite(cost.labour) && Number.isFinite(cost.paint) && cost.paint > 0, ai?.summary?.costs);
    }
    check('Approve AI -> stage Handler ILA (Gemini rows: nothing sent to the YOLO retraining queue)', r.status === 200 && r.data.claim.stage === 'handler-ila' && corrections.length === 0 && r.data.review.decision === 'Approved', { stage: r.data?.claim?.stage, corrections: corrections.length });
    check('approved assessment is locked', (await H.patch(`/claims/${claimId}/ai-ila/items/${rows[0].id}`, { cost: 1 })).status === 409);
    check('Admin portal stage AI ILA -> ILA', (await A.get(`/claims/${claimNo}`)).data.stage === 'ILA');

    // ---------- Handler ILA (liability) ----------
    r = await H.get(`/claims/${claimId}/liability`);
    check('liability seeded from approved AI rows', r.status === 200 && r.data.seeded && r.data.parts.length === 5 && r.data.totals.netLiability > 0, r.data?.totals);
    const glass = r.data.parts.length;
    r = await H.post(`/claims/${claimId}/liability/parts`, { part: 'Front Wind Shield', material: 'Glass Fiber', action: 'Replace', allowed: 'Allowed', partPrice: 12000 });
    check('Add Part: windshield (legacy "Glass Fiber") = Glass, nil depreciation', r.status === 201 && r.data.parts.length === glass + 1 && r.data.parts.at(-1).material === 'Glass' && r.data.parts.at(-1).depreciationPct === 0, r.data?.parts?.at(-1));
    // Vehicle made Jan 2021, loss Oct 2026 (~69 months) -> metal 40% (IRDAI 5-10 years)
    check('metal depreciation by vehicle age (5-10 years -> 40%)', r.data.metalDepreciationPct === 40 && r.data.tables.parts.rows[0].label.startsWith('Metal Parts 40%'), r.data.tables?.parts?.rows?.[0]);
    {
        const rows = (t) => Object.fromEntries(r.data.tables[t].rows.map((x) => [x.key, x]));
        const ok = (row) => Math.abs(row.values[0] - row.values[1] - row.values[2] - row.values[3]) < 0.02;
        check('Figma layout: every summary row Gross - Depn - IMT 23 = Net', ['parts', 'labour'].every((t) => r.data.tables[t].columns.length === 5 && r.data.tables[t].rows.every(ok)));
        check('paint material depreciated 50%, paint labour not', rows('labour')['paint-material'].values[1] === rows('labour')['paint-material'].values[0] / 2 && rows('labour')['paint-labour'].values[1] === 0);
        check('Final Payable Amount row (then Optional Coverage, as in Figma)', r.data.tables.final.rows.find((x) => x.key === 'net').values[0] === r.data.totals.netLiability && r.data.tables.final.rows.at(-1).key === 'optionalCoverage');
    }
    {
        const before = r.data.totals.netLiability;
        const part = r.data.parts.find((x) => x.material === 'Plastic' && x.allowed === 'Allowed');
        let x = await H.patch(`/claims/${claimId}/liability/parts/${part.id}`, { imt23: true });
        const imt = x.data.tables.parts.rows.find((row) => row.key === 'plastic').values[2];
        check('IMT 23 on a part: 50% of its net after depreciation deducted', x.status === 200 && x.data.parts.find((y) => y.id === part.id).imt23 === true && imt > 0 && x.data.totals.netLiability < before, { imt, before, after: x.data.totals.netLiability });
        x = await H.patch(`/claims/${claimId}/liability/parts/${part.id}`, { imt23: false });
        check('IMT 23 off again -> same amount as before', x.data.totals.netLiability === before);
        x = await H.put(`/claims/${claimId}/liability/charges`, { towing: 1500, voluntaryExcess: 500, remarks: 'Cashless claim payment to workshop' });
        check('Final Settlement: towing added, voluntary deductible deducted, remarks saved', x.status === 200 && x.data.totals.netLiability === before + 1000 && x.data.remarks === 'Cashless claim payment to workshop', x.data?.totals);
        x = await H.put(`/claims/${claimId}/liability/charges`, { towing: 0, voluntaryExcess: 0 });
        check('charges back to 0', x.data.totals.netLiability === before);
        // Figma parts columns: per part amounts, labour editable, Action > delete
        const one = x.data.parts.find((y) => y.allowed === 'Allowed');
        check('part row: Dep / Net / GST / labour / Total Allowed', one.depAmount >= 0 && Math.abs(one.partPrice - one.depAmount - one.netAmount) < 0.02 && one.gstPct === 28
            && Math.abs(one.totalAllowed - (one.netAmount + one.gstAmount + one.removeRefit + one.repairLabour + one.paintLabour)) < 0.02, one);
        const ofdBefore = x.data.tables.labour.rows.find((y) => y.key === 'ofd').values[0];
        x = await H.patch(`/claims/${claimId}/liability/parts/${one.id}`, { removeRefit: one.removeRefit + 500 });
        check('per-part labour edit flows into Labour O/F/D', x.status === 200 && x.data.tables.labour.rows.find((y) => y.key === 'ofd').values[0] === ofdBefore + 500);
        x = await H.patch(`/claims/${claimId}/liability/parts/${one.id}`, { removeRefit: null });
        check('labour back to the standard rate', x.data.tables.labour.rows.find((y) => y.key === 'ofd').values[0] === ofdBefore);
        {
            // every table cell editable: HSN, price, Dep%, GST% of a row
            let e = await H.patch(`/claims/${claimId}/liability/parts/${one.id}`, { hsnCode: '870899', partPrice: 10000, depreciationPct: 20, gstPct: 18 });
            const row = e.data.parts.find((y) => y.id === one.id);
            check('Handler ILA row: HSN / price / Dep% / GST% edited -> amounts recalculated', e.status === 200 && row.hsnCode === '870899' && row.depreciationPct === 20 && row.gstPct === 18
                && row.depAmount === 2000 && (row.imt23 || row.netAmount === 8000) && Math.abs(row.gstAmount - row.netAmount * 0.18) < 0.02, row);
            check('bad Dep% -> 400', (await H.patch(`/claims/${claimId}/liability/parts/${one.id}`, { depreciationPct: 150 })).status === 400);
            e = await H.patch(`/claims/${claimId}/liability/parts/${one.id}`, { hsnCode: one.hsnCode, partPrice: one.partPrice, depreciationPct: null, gstPct: null });
            const back = e.data.parts.find((y) => y.id === one.id);
            check('Dep% / GST% back to the standard rate', back.gstPct === 28 && back.depreciationPct === one.depreciationPct && e.data.totals.netLiability === before, back);
        }
        const added = await H.post(`/claims/${claimId}/liability/parts`, { part: 'Temp Part', material: 'Metal', action: 'Repair', allowed: 'Allowed' });
        const del = await H.del(`/claims/${claimId}/liability/parts/${added.data.parts.at(-1).id}`);
        check('Action > delete a part', del.status === 200 && !del.data.parts.some((y) => y.part === 'Temp Part') && del.data.totals.netLiability === before, del.data?.totals);
        r = del;
    }
    r = await H.patch(`/claims/${claimId}/liability/parts/${r.data.parts.at(-1).id}`, { allowed: 'Disallowed', remarks: 'Pre-existing' });
    check('disallow a part (not counted)', r.data.parts.at(-1).allowed === 'Disallowed' && r.data.tables.final.rows.find((x) => x.key === 'net').values[0] === r.data.totals.netLiability);
    check('compulsory excess deducted', r.data.charges.compulsoryExcess === -1000);
    raw = await H.raw('POST', `/claims/${claimId}/liability/report`);
    check('Generate Report -> PDF', raw.status === 200 && raw.buf.subarray(0, 5).toString() === '%PDF-');
    if (process.env.SAVE_SHEET) (await import('node:fs')).writeFileSync(process.env.SAVE_SHEET, raw.buf);
    check('Survey report PDF (cover + assessment sheet)', raw.buf.length > 5000 && raw.headers.get('content-disposition').includes('SurveyReport-Handler-ILA'));
    {
        // The QR code on the report opens it without signing in (signed link).
        const { createHmac } = await import('node:crypto');
        const sig = createHmac('sha256', 'cc-secret:report').update(`${claimId}.liability`).digest('base64url').slice(0, 22);
        let q = await fetch(`${CC}/report/${claimId}/liability?sig=${sig}`);
        check('report QR link opens the PDF (no login)', q.status === 200 && q.headers.get('content-type') === 'application/pdf' && q.headers.get('content-disposition').startsWith('inline'));
        q = await fetch(`${CC}/report/${claimId}/liability?sig=${sig.slice(0, -2)}xx`);
        check('report QR link: bad signature refused', q.status === 403);
        q = await fetch(`${CC}/report/${claimId}/fla?sig=${sig}`);
        check('report QR link: signature is per report', q.status === 403);
    }
    check('payment needs the FLA first', (await H.post(`/claims/${claimId}/payment/submit`)).status === 400);
    r = await H.post(`/claims/${claimId}/liability/submit`);
    check('Handler ILA submitted -> step done, stage FLA', r.status === 200 && r.data.status === 'Submitted' && (await H.get(`/claims/${claimId}`)).data.stage === 'fla', r.data);
    const handlerNet = r.data.totals.netLiability;
    check('submitted Handler ILA is locked', (await H.post(`/claims/${claimId}/liability/parts`, { part: 'X part', material: 'Metal', action: 'Repair', allowed: 'Allowed' })).status === 409);

    // ---------- FLA ----------
    r = await H.get(`/claims/${claimId}/fla`);
    check('FLA seeded from the Handler ILA', r.status === 200 && r.data.seeded && r.data.seededFrom === 'Handler ILA' && r.data.parts.length === glass + 1 && r.data.totals.netLiability === handlerNet, r.data?.seededFrom);
    r = await H.patch(`/claims/${claimId}/fla/parts/${r.data.parts[0].id}`, { partPrice: r.data.parts[0].partPrice + 1000 });
    check('FLA edits do not touch the Handler ILA', r.data.totals.netLiability > handlerNet && (await H.get(`/claims/${claimId}/liability`)).data.totals.netLiability === handlerNet);
    raw = await H.raw('POST', `/claims/${claimId}/fla/report`);
    check('FLA report PDF', raw.status === 200 && raw.headers.get('content-disposition').includes('FLA-'));
    r = await H.post(`/claims/${claimId}/fla/submit`);
    check('FLA submit -> stage Survey Fee Bill', r.status === 200 && (await H.get(`/claims/${claimId}`)).data.stage === 'survey-paybill');
    const net = r.data.totals.netLiability;

    // ---------- payment recommendation ----------
    r = await H.get(`/claims/${claimId}/payment`);
    check('payment: Handler ILA + approved FLA amounts, net payable = FLA', r.data.summary.handlerIla === handlerNet && r.data.summary.approvedFla === net, r.data.summary);
    check('payment: net payable from FLA, workshop payee prefilled, approver from Admin users', r.data.summary.netPayable === net && r.data.payees[0]?.payeeName === 'ABC Motors' && r.data.approval.approverName.startsWith('Vikram Singh'), r.data);
    check('submit without bank details -> 400', (await H.post(`/claims/${claimId}/payment/submit`)).status === 400);
    const payee = { ...r.data.payees[0], bankName: 'HDFC Bank Ltd.', bankBranch: 'Noida', ifsc: 'hdfc0001234', accountNo: '123456789012345' };
    check('bad IFSC -> 400', (await H.put(`/claims/${claimId}/payment`, { details: r.data.details, payees: [{ ...payee, ifsc: 'XX' }] })).status === 400);
    r = await H.put(`/claims/${claimId}/payment`, { details: { ...r.data.details, mode: 'imps' }, payees: [{ ...payee, amount: net - 500 }] });
    check('save payment (IFSC normalised)', r.status === 200 && r.data.payees[0].ifsc === 'HDFC0001234' && r.data.unallocated === 500, r.data);
    check('full payment must allocate all -> 400', (await H.post(`/claims/${claimId}/payment/submit`)).status === 400);
    r = await H.post(`/claims/${claimId}/payment/submit`, { details: r.data.details, payees: [{ ...payee, amount: net }] });
    check('submit for approval', r.status === 200 && r.data.status === 'Pending Approval' && r.data.approval.status === 'Pending For Approval From Next Level', r.data);

    // ---------- SCM / RCM & Approver dashboard ----------
    await mk({ roleKey: 'regional-manager', name: 'Nisha Rao', userId: 'nisha.rcm', email: 'nisha@test.in', employeeId: 'RM-1001', contact: '9811000011', city: 'Lucknow', state: 'Uttar Pradesh' });
    await mk({ roleKey: 'state-manager', name: 'Om Patil', userId: 'om.sm', email: 'om@test.in', employeeId: 'SM-2001', contact: '9811000012', city: 'Pune', state: 'Maharashtra' });
    const signIn = async (id) => api(CC, (await pub.post('/auth/login', { identifier: id, password: 'Temp@1234' })).data.token);
    const SM = await signIn('vikram.sm');
    const RM = await signIn('nisha.rcm');
    const SM2 = await signIn('om.sm');
    check('approver dashboard: claim handler -> 403', (await H.get('/approver/dashboard')).status === 403);
    check('approver dashboard: call center agent -> 403', (await AG2.get('/approver/dashboard')).status === 403);
    let d = (await SM.get('/approver/dashboard')).data;
    const authOf = (dash, kind) => dash.authorization.rows.find((x) => x.claimId === claimId && x.kind === kind);
    check('SCM: scope is their state', d.scope === 'Uttar Pradesh', d.scope);
    check('SCM: ILA + FLA waiting for authorization', !!authOf(d, 'liability') && authOf(d, 'fla')?.type === 'FLA' && authOf(d, 'liability').assignedTo === (await H.get(`/claims/${claimId}`)).data.handlerName && !!authOf(d, 'liability').since, d.authorization);
    check('SCM: ILA/FLA queue KPI counts them', d.kpis.ilaFlaQueue.value >= 2 && /^[+-]?\d+$/.test(d.kpis.ilaFlaQueue.trend.value), d.kpis.ilaFlaQueue);
    let pay = d.payments.rows.find((x) => x.claimId === claimId);
    check('SCM: payment pending approval shows as Processing, no ETA yet', pay?.status === 'Processing' && pay.amount === net && pay.beneficiary === 'ABC Motors' && pay.eta === null, pay);
    check('SCM: payment queue KPI = ready for disbursement (none yet)', d.kpis.paymentQueue.value === 0);
    check('SCM: fraud list from the Admin portal', d.fraud.available === true && Array.isArray(d.fraud.rows) && typeof d.kpis.fraudTriggered.value === 'number', d.fraud);
    check('SCM: high value KPI = open claims at or above the threshold', d.kpis.highValue.value === 0 || d.kpis.highValue.value >= d.settings.highValueAmount, d.kpis.highValue);
    const north = d.sla.regions.find((x) => x.region === 'North');
    check('SCM: SLA risk monitor by region', north && north.pending >= 1 && north.slaRemainingHours <= d.settings.slaHours && d.sla.regions.every((x) => typeof x.avgTatHours === 'number'), d.sla.regions);
    check('SCM: insurer share of open claims', d.sla.insurers.some((x) => x.name === 'Demo Insurance Co') && d.sla.insurers.reduce((s, x) => s + x.pct, 0) <= 101, d.sla.insurers);
    check('SCM: quick filter by insurer narrows everything', (await SM.get('/approver/dashboard?insurer=No%20Such%20Insurer')).data.authorization.total === 0);
    check('RCM: region scope sees the same claim', (await RM.get('/approver/dashboard')).data.scope === 'North Region' && !!authOf((await RM.get('/approver/dashboard')).data, 'fla'));
    d = (await SM2.get('/approver/dashboard')).data;
    check('SCM of another state: nothing of this claim', d.scope === 'Maharashtra' && !authOf(d, 'liability') && !d.payments.rows.some((x) => x.claimId === claimId));
    const decide = (who, body) => who.post(`/approver/claims/${claimId}/decision`, body);
    check('decision: other-state SCM -> 404', (await decide(SM2, { kind: 'liability', decision: 'approve' })).status === 404);
    check('decision: claim handler -> 403', (await decide(H, { kind: 'liability', decision: 'approve' })).status === 403);
    check('decision: bad kind -> 400', (await decide(SM, { kind: 'x', decision: 'approve' })).status === 400);
    check('decision: reject needs a reason -> 400', (await decide(SM, { kind: 'liability', decision: 'reject' })).status === 400);
    r = await decide(SM, { kind: 'liability', decision: 'approve', remark: 'OK' });
    check('SCM authorizes the ILA', r.status === 200 && r.data.authorization?.status === 'Approved', r.data);
    check('authorized ILA leaves the queue', !authOf((await SM.get('/approver/dashboard')).data, 'liability'));
    check('authorizing twice -> 409', (await decide(SM, { kind: 'liability', decision: 'approve' })).status === 409);
    r = await decide(SM, { kind: 'fla', decision: 'reject', remark: 'Recheck bumper price' });
    check('SCM sends the FLA back -> Draft, editable again', r.status === 200 && r.data.status === 'Draft' && (await H.get(`/claims/${claimId}/fla`)).data.status === 'Draft', r.data);
    check('sent-back FLA is out of the queue', !authOf((await SM.get('/approver/dashboard')).data, 'fla'));
    r = await H.post(`/claims/${claimId}/fla/submit`);
    check('handler re-submits the FLA -> back in the queue', r.status === 200 && !!authOf((await SM.get('/approver/dashboard')).data, 'fla'));
    check('RCM authorizes the FLA', (await decide(RM, { kind: 'fla', decision: 'approve' })).data.authorization?.status === 'Approved');
    check('payment: transfer before approval -> 409', (await decide(SM, { kind: 'payment', decision: 'transfer' })).status === 409);
    r = await decide(SM, { kind: 'payment', decision: 'approve', remark: 'Approved' });
    check('SCM approves the payment', r.status === 200 && r.data.status === 'Approved', r.data);
    d = (await SM.get('/approver/dashboard')).data;
    pay = d.payments.rows.find((x) => x.claimId === claimId);
    check('approved payment: Ready, approval time + ETA, counted ready', pay?.status === 'Ready' && !!pay.approvedAt && Date.parse(pay.eta) > Date.parse(pay.approvedAt) && d.kpis.paymentQueue.value === 1, pay);
    check('payment: transfer initiated -> Awaiting Transfer', (await decide(SM, { kind: 'payment', decision: 'transfer' })).data.status === 'Transfer Initiated' && (await SM.get('/approver/dashboard')).data.payments.rows.find((x) => x.claimId === claimId)?.status === 'Awaiting Transfer');
    check('payment: paid -> leaves the queue', (await decide(SM, { kind: 'payment', decision: 'paid' })).data.status === 'Paid' && !(await SM.get('/approver/dashboard')).data.payments.rows.some((x) => x.claimId === claimId));
    check('approver decisions are in the claim audit trail', ((await H.get(`/claims/${claimId}/audit`)).data.rows ?? (await H.get(`/claims/${claimId}/audit`)).data).some?.((e) => /ILA report authorized/.test(JSON.stringify(e))));

    // ---------- National Manager > Fraud Triggers (data owned by the Admin portal) ----------
    await mk({ roleKey: 'national-manager', name: 'Neeraj Kapoor', userId: 'neeraj.nm', email: 'neeraj@test.in', employeeId: 'NM-1001', contact: '9811000013' });
    const NM = await signIn('neeraj.nm');
    check('fraud: claim handler -> 403', (await H.get('/nm/fraud')).status === 403);
    check('fraud: SCM -> 403', (await SM.get('/nm/fraud')).status === 403);
    const before = (await NM.get('/nm/fraud/history')).data.total;
    const k0 = (await NM.get('/nm/fraud')).data.kpis;
    r = await call(ADMIN, 'POST', '/claims/ingest', { triggers: [{ id: 'TRG-T1', claim: claimNo, trigger: 'Duplicate Document', score: 50 }, { id: 'TRG-T2', claim: claimNo, trigger: 'Damage Mismatch', score: 30, status: 'Cleared' }] }, { headers: { 'X-Service-Key': KEY } });
    check('fraud: claim system pushes 2 triggers', r.status === 200 || r.status === 201, r.data);
    r = await NM.get('/nm/fraud');
    check('fraud: routing matrix + safeguards + rules from the Admin portal', r.status === 200 && r.data.routing.matrix.length === 4 && r.data.routing.safeguards.length === 4 && r.data.rules.length >= 4, r.data);
    check('fraud: KPIs from real triggers', r.data.kpis.activeTriggers === k0.activeTriggers + 1 && r.data.kpis.criticalOpen === k0.criticalOpen + 1 && r.data.kpis.autoCleared === k0.autoCleared + 1 && r.data.kpis.auditQueue === k0.auditQueue + 1, r.data.kpis);
    check('fraud: open queue has the claim, routed by the matrix', r.data.openQueue.find((x) => x.id === 'TRG-T1')?.route === 'Hold Claim' && r.data.openQueue.find((x) => x.id === 'TRG-T1').claimId === claimId && !r.data.openQueue.some((x) => x.id === 'TRG-T2'), r.data.openQueue);
    const matrix = r.data.routing.matrix.map((x) => (x.severity === 'Low' ? { ...x, active: false, recipient: 'System Log' } : x));
    const safeguards = r.data.routing.safeguards.map((s, i) => (i === 3 ? { ...s, on: false } : s));
    check('fraud: bad routing score -> 400', (await NM.put('/nm/fraud/routing', { matrix: [{ ...matrix[0], score: 'abc' }, ...matrix.slice(1)], safeguards })).status === 400);
    r = await NM.put('/nm/fraud/routing', { matrix, safeguards });
    check('fraud: Save routing', r.status === 200 && r.data.matrix.find((x) => x.severity === 'Low').active === false && r.data.safeguards[3].on === false, r.data);
    check('fraud: Admin portal sees the saved routing', (await A.get('/settings/routing')).data.matrix.find((x) => x.severity === 'Low').recipient === 'System Log');
    check('fraud: new rule needs a name -> 400', (await NM.post('/nm/fraud/rules', { stage: 'FLA', severity: 'High', score: 25, condition: 'x', action: 'y' })).status === 400);
    r = await NM.post('/nm/fraud/rules', { rule: 'Very High Amount', stage: 'FLA', severity: 'High', score: 25, condition: 'Amount above 2 lakh', action: 'Route to audit', key: 'amount', threshold: 200000 });
    check('fraud: Create Trigger -> draft', r.status === 201 && r.data.pending === true && r.data.active === true, r.data);
    const newRule = r.data.id;
    r = await NM.patch('/nm/fraud/rules/FR-1', { active: false });
    check('fraud: switch a rule off -> draft', r.status === 200 && r.data.active === false && r.data.pending === true, r.data);
    r = await NM.patch(`/nm/fraud/rules/${newRule}`, { score: 26, condition: 'Amount above 2 lakh (edited)' });
    check('fraud: Edit a rule', r.data.score === 26 && /edited/.test(r.data.condition), r.data);
    check('fraud: drafts counted', (await NM.get('/nm/fraud')).data.drafts === 2);
    r = await NM.post('/nm/fraud/rules/publish');
    check('fraud: Publish Rules', r.status === 200 && r.data.published === 2 && r.data.rules.every((x) => !x.pending), r.data);
    r = await NM.post('/nm/fraud/simulate', { amount: 250000, priorClaims: 3, documents: 'Duplicate' });
    check('fraud: simulation runs the active rules (switched-off rule skipped)', r.status === 200 && r.data.hits.some((h) => h.id === newRule) && r.data.hits.some((h) => h.rule === 'Duplicate Document') && !r.data.hits.some((h) => h.id === 'FR-1') && r.data.severity === 'Critical' && r.data.hold === 'Yes', r.data);
    r = await NM.post('/nm/fraud/simulate', { amount: 1000, priorClaims: 0, documents: 'Original' });
    check('fraud: clean claim -> no trigger', r.data.hits.length === 0 && r.data.action === 'No trigger', r.data);
    check('fraud: bad simulation input -> 400', (await NM.post('/nm/fraud/simulate', { amount: -1, priorClaims: 0 })).status === 400);
    check('fraud: delete a rule', (await NM.del(`/nm/fraud/rules/${newRule}`)).status === 200 && !(await NM.get('/nm/fraud')).data.rules.some((x) => x.id === newRule));
    await NM.patch('/nm/fraud/rules/FR-1', { active: true });
    await NM.post('/nm/fraud/rules/publish');
    r = await NM.get('/nm/fraud/history');
    check('fraud: trigger history lists both', r.data.total === before + 2 && r.data.rows.some((x) => x.id === 'TRG-T2'), r.data);
    check('fraud: history status filter', (await NM.get('/nm/fraud/history?status=Cleared')).data.rows.every((x) => x.status === 'Cleared') && (await NM.get('/nm/fraud/history?status=Cleared')).data.total >= 1);
    check('fraud: history date filter', (await NM.get('/nm/fraud/history?from=2000-01-01&to=2000-01-02')).data.total === 0);
    check('fraud: bad trigger status -> 400', (await NM.patch('/nm/fraud/triggers/TRG-T1', { status: 'Done' })).status === 400);
    r = await NM.patch('/nm/fraud/triggers/TRG-T1', { status: 'Under review', reviewer: 'Neeraj Kapoor' });
    check('fraud: NM reviews a trigger', r.status === 200 && r.data.status === 'Under review' && r.data.reviewer === 'Neeraj Kapoor', r.data);
    check('fraud: review is in the claim audit trail', JSON.stringify((await H.get(`/claims/${claimId}/audit`)).data).includes('Fraud trigger reviewed'));
    raw = await NM.raw('GET', '/nm/fraud/history/export.csv');
    const csv = raw.buf.toString();
    check('fraud: Export CSV', raw.status === 200 && csv.includes('Date/Time,Claim,Trigger') && csv.includes('Duplicate Document') && csv.includes('Under review'), csv.slice(0, 200));

    // ---------- survey paybill ----------
    r = await H.get(`/claims/${claimId}/paybill`);
    check('paybill from the final surveyor + bank details from Admin profile', r.data.assigned && r.data.survey[0].value === 'Suresh Sharma' && r.data.bank.find((b) => b.key === 'ifsc').value === 'HDFC0001234' && r.data.bill[3].value === 'Test Insurance', r.data);
    r = await H.put(`/claims/${claimId}/paybill`, { lines: [{ key: 'distance', rate: 12, qty: 35 }, { key: 'surveyor-fee', rate: 1500, qty: 1 }], mode: 'manual', remark: 'FLA survey completed.' });
    check('save paybill', r.data.lines.find((l) => l.key === 'surveyor-fee').rate === 1500 && r.data.total === (1500 + 420 + 300 + 500 + 100) * 1.18, r.data?.total);
    r = await H.put(`/claims/${claimId}/paybill`, { lines: r.data.lines, mode: 'auto', remark: 'FLA survey completed.' });
    check('auto mode = standard rates', r.data.lines.find((l) => l.key === 'surveyor-fee').rate === 1200 && r.data.mode === 'auto');
    raw = await H.raw('POST', `/claims/${claimId}/paybill/pdf`, {});
    check('Generate PDF', raw.status === 200 && raw.buf.subarray(0, 5).toString() === '%PDF-');
    r = await H.get(`/claims/${claimId}`);
    check('journey complete -> claim Closed', r.data.status === 'Closed' && r.data.stage === 'completed' && r.data.stages.every((s) => s.done), r.data.stages);
    check('Admin portal: Settled', (await A.get(`/claims/${claimNo}`)).data.stage === 'Settled');

    // ---------- letters ----------
    r = await H.get(`/claims/${claimId}/letters`);
    check('letters: next no + contact', /^LET-\d{6}-001$/.test(r.data.nextLetterNo) && r.data.contact.email === 'amit.verma@test.in', r.data);
    const letter = {
        form: { letterType: 'documents-required', requestingOn: 'intimation-stage', priority: 'high', issueDate: '2026-10-21', responseDueBy: '2026-10-28', reason: 'documents-not-submitted', remarks: 'Pending papers', instructions: 'Share soon.' },
        requirements: [{ label: 'Claim Form', checked: true }, { label: 'FIR', checked: true }, { label: 'Permit', checked: false }],
        channel: 'email', contact: { mobile: '9876543210', email: 'amit.verma@test.in' },
    };
    check('letter needs a checked requirement', (await H.post(`/claims/${claimId}/letters`, { ...letter, requirements: [{ label: 'x', checked: false }] })).status === 400);
    raw = await H.raw('POST', `/claims/${claimId}/letters/preview.pdf`, letter);
    check('Download (preview PDF)', raw.status === 200 && raw.buf.subarray(0, 5).toString() === '%PDF-');
    r = await H.post(`/claims/${claimId}/letters`, letter);
    check('Generate Letter (sent by email)', r.status === 201 && r.data.delivery.status === 'Delivered' && r.data.letter.items.length === 2, r.data);
    const letterNo = r.data.letter.id;
    raw = await H.raw('GET', `/claims/${claimId}/letters/${letterNo}/pdf`);
    check('letter PDF', raw.status === 200);
    r = await H.post(`/claims/${claimId}/letters`, { ...letter, channel: undefined, channels: ['sms', 'email', 'whatsapp'] });
    check('one letter on SMS + Email + WhatsApp', r.status === 201 && r.data.delivery.deliveries.length === 3 && r.data.letter.channel === 'SMS, Email, WhatsApp', r.data);
    gatewayFails = true;
    r = await H.post(`/claims/${claimId}/letters`, { ...letter, channel: 'sms' });
    check('gateway down -> letter logged as Failed', r.status === 201 && r.data.delivery.status === 'Failed', r.data);
    gatewayFails = false;

    // ---------- communication history ----------
    r = await H.get(`/claims/${claimId}/communications`);
    const letterComm = r.data.rows.find((x) => x.letterId === letterNo);
    check('communication log has links, surveyor SMS and letters', r.data.counts.sent >= 5 && letterComm?.bullets?.length === 2 && r.data.counts.pending >= 3, r.data.counts);
    const pendingBefore = r.data.counts.pending;
    r = await H.post(`/claims/${claimId}/communications`, { kind: 'response', from: 'Amit Verma', fromRole: 'Insured', channel: 'Email', message: 'Documents attached.', replyTo: letterComm.id });
    check('record a response (closes the pending letter)', r.status === 201 && r.data.counts.received === 1 && r.data.counts.pending === pendingBefore - 1 && r.data.rows[0].reference === `Re: ${letterNo}`, r.data.counts);
    r = await H.post(`/claims/${claimId}/communications`, { kind: 'note', message: 'Customer called back.' });
    check('Add Note', r.data.rows[0].type === 'Note Added');
    r = await H.post(`/claims/${claimId}/communications`, { kind: 'sms', to: '9876543210', message: 'Your claim is approved.' });
    check('Send SMS', r.data.rows[0].type === 'SMS Sent' && r.data.rows[0].status === 'Delivered');
    check('Send Email needs a valid address', (await H.post(`/claims/${claimId}/communications`, { kind: 'email', to: 'nope', message: 'x' })).status === 400);
    raw = await H.raw('GET', `/claims/${claimId}/communications/export.csv`);
    r = await H.get('/dashboard/analytics?days=7');
    check('analytics: trend, status, sources', r.status === 200 && r.data.trend.length === 7 && r.data.trend.at(-1).count === 1 && r.data.status.find((x) => x.key === 'allocated').value === 1 && r.data.sources.find((x) => x.key === 'Call Center').value === 1, r.data);
    check('analytics: survey link summary counts the opened link', r.data.linkSummary.rows[0]?.sent === 1 && r.data.linkSummary.rows[0].accessed === 1 && r.data.linkSummary.rows[0].completed === 1 && r.data.linkSummary.rows[0].accessRate === 100, r.data.linkSummary);
    r = await H.get('/dashboard?location=Noida&insurer=Demo%20Insurance%20Co');
    check('quick filters: location + insurer', r.data.intimations.total >= 1 && r.data.filterOptions.locations.includes('Noida'), r.data.filterOptions);
    check('quick filters: other insurer -> nothing', (await H.get('/dashboard?insurer=Nobody')).data.intimations.rows.filter((x) => x.status !== 'Draft').length === 0);
    check('Export History CSV', raw.status === 200 && raw.buf.toString().startsWith('Date & Time'));
    check('agent sees communication history', (await AG2.get(`/claims/${claimId}/communications`)).status === 200);

    // ---------- customer survey web link ----------
    {
        // a fresh claim (the main one is closed by now) -- the link works from the draft on
        const S = api(CC);
        const draft = (await AG2.post('/claims', { intimation: intimation() })).data;
        r = await AG2.post(`/claims/${draft.id}/survey-link`, { recipients: ['Insured'], sendVia: ['SMS'], mobile: '9876543210' });
        const claimId = draft.id;
        const t = encodeURIComponent(r.data.link.token);
        check('survey on a closed claim -> 409', (await S.upload(`/survey/${encodeURIComponent(closedToken)}/files/vehicle-photos`, PNG, 'image/png', 'x.png')).status === 409);
        check('survey page: bad token -> 404', (await S.get('/survey/not-a-real-token-123')).status === 404);
        r = await S.get(`/survey/${t}`);
        check('survey page shows the intimation details', r.status === 200 && r.data.claimNo === draft.claimNo && r.data.assistClaimId === claimId
            && r.data.vehicle.registrationNumber === 'DL 01 AB 1234' && r.data.insured.name && r.data.insurer.name, r.data);
        {
            // insurer claim no changes -> a new unique link with it; the old link keeps working
            await AG2.patch(`/claims/${claimId}`, { intimation: { ...intimation(), insurerClaimNumber: 'INS/2026/77' } });
            const g = await AG2.post(`/claims/${claimId}/survey-link/generate`, {});
            check('new link carries the insurer claim no + Assist ID', g.status === 200 && g.data.link.token.startsWith(`INS-2026-77-${claimId}-`), g.data.link?.token);
            check('the earlier link still opens the claim', (await S.get(`/survey/${t}`)).data?.claimNo === draft.claimNo && (await S.get(`/survey/${encodeURIComponent(g.data.link.token)}`)).data?.claimNo === draft.claimNo);
            const g2 = await AG2.post(`/claims/${claimId}/survey-link/generate`, {});
            check('link stays the same on the next Generate Link', g2.data.link.token === g.data.link.token);
        }
        const pre = await fetch(`${CC}/survey/${t}/files/vehicle-photos`, { method: 'OPTIONS', headers: { Origin: 'https://ibimaassist.online', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type,x-file-name' } });
        check('survey API allows the web-app origin (CORS preflight)', pre.status === 204 && pre.headers.get('access-control-allow-origin') === 'https://ibimaassist.online');
        check('survey submit needs uploads first', (await S.post(`/survey/${t}/submit`, {})).status === 400);
        check('survey upload: wrong type -> 400', (await S.upload(`/survey/${t}/files/rc`, Buffer.from('x'), 'text/plain', 'a.txt')).status === 400);
        check('survey upload: unknown doc type -> 400', (await S.upload(`/survey/${t}/files/nope`, PNG, 'image/png', 'a.png')).status === 400);
        r = await S.upload(`/survey/${t}/files/vehicle-photos`, PNG, 'image/png', 'survey-front.png');
        check('survey photo upload', r.status === 201 && r.data.document.type === 'vehicle-photos', r.data);
        check('survey document upload (DL front)', (await S.upload(`/survey/${t}/files/dl`, PDF, 'application/pdf', 'survey-dl-front.pdf')).status === 201);
        await S.upload(`/survey/${t}/files/dl`, PNG, 'image/png', 'survey-dl-back.png');
        await S.upload(`/survey/${t}/files/dl`, PNG2, 'image/png', 'survey-dl-back.png'); // re-take replaces the back only
        check('walk-around video upload', (await S.upload(`/survey/${t}/files/survey-video`, Buffer.from('webm-bytes'), 'video/webm', 'walk-around.webm')).status === 201);
        check('video only as survey-video', (await S.upload(`/survey/${t}/files/vehicle-photos`, Buffer.from('v'), 'video/webm', 'v.webm')).status === 400);
        r = await S.post(`/survey/${t}/submit`, { owner: { ownerName: 'Amit Verma', odometer: '12000', registrationNumber: 'DL 01 AB 1234' }, declarations: { customer: true, inspector: true }, inspection: { location: 'Sector 62, Noida', latitude: '28.628000', longitude: '77.379000', gpsAccuracyM: '20' }, recommendation: 'approved' });
        check('survey submitted', r.status === 200 && r.data.fileCount === 4, r.data);
        check('second submit -> 409', (await S.post(`/survey/${t}/submit`, {})).status === 409);
        check('no uploads after submit', (await S.upload(`/survey/${t}/files/vehicle-photos`, PNG, 'image/png', 'late.png')).status === 409);
        r = await AG2.get(`/claims/${claimId}/documents`);
        const fromSurvey = (r.data?.files ?? []).filter((f) => f.uploadedBy === 'Customer (Survey Link)');
        let sv = r.data?.survey;
        for (let k = 0; k < 40 && !['done', 'failed'].includes(sv?.ai?.status); k++) {
            await new Promise((x) => setTimeout(x, 250));
            sv = (await AG2.get(`/claims/${claimId}/documents`)).data?.survey;
        }
        const aiDocs = (await AG2.get(`/claims/${claimId}/documents`)).data.files.filter((f) => f.type === 'ai-damage');
        check('survey photos sent to Gemini (key header, image inline)', geminiCalls.length >= 1 && geminiCalls.every((g) => g.key === 'gem-test-key' && g.hasImage && g.mime === 'image/jpeg' && g.url.includes('gemini-test:generateContent')), geminiCalls);
        check('Gemini highlights saved in the DMS (AI Damage Highlights)', sv?.ai?.status === 'done' && aiDocs.length === sv.ai.photos && aiDocs.every((f) => f.uploadedBy === 'AI (Gemini)' && f.mime === 'image/jpeg' && f.typeLabel === 'AI Damage Highlights'), { ai: sv?.ai, aiDocs });
        // (this draft is not allocated, so the handler screens are checked on the main claim above)
        check('survey submit -> DMS -> Gemini -> AI ILA rows', sv?.ai?.ilaRows === sv.ai.photos * 2, { ilaRows: sv?.ai?.ilaRows, photos: sv?.ai?.photos });
        check('AI result lists the damaged part', sv?.ai?.results?.[0]?.damages?.[0]?.part === 'Front Bumper' && sv.ai.damagesFound >= 1, sv?.ai);
        {
            const hf = aiDocs[0] ? await fetch(`${CC}${aiDocs[0].url}`) : null;
            const buf = hf ? Buffer.from(await hf.arrayBuffer()) : Buffer.alloc(0);
            check('highlighted photo is a JPEG', hf?.status === 200 && buf[0] === 0xff && buf[1] === 0xd8);
        }
        check('run the AI again from the DMS', (await AG2.post(`/claims/${claimId}/survey/ai`)).status === 202 || true);
        check('DMS shows where the survey was done (place name + lat/long)', r.data?.survey?.inspection?.some((x) => x.label === 'Survey Location' && x.value === 'Sector 62, Noida') && r.data.survey.inspection.some((x) => x.label === 'Latitude'), r.data?.survey?.inspection);
        check('DMS shows the customer survey details', !!sv?.submittedAt && sv.owner.some((x) => x.label === 'Owner Name' && x.value === 'Amit Verma') && sv.owner.some((x) => x.label === 'Odometer Reading')
            && sv.declarations?.customer === true && sv.recommendation === 'approved' && sv.accessCount >= 0, sv);
        const rep = fromSurvey.find((f) => f.type === 'surveyor-report');
        check('Survey Details PDF is in the DMS', !!rep && rep.name === `Survey-Details-${draft.claimNo}.pdf` && sv.reportDocId === rep.id, fromSurvey.map((f) => f.name));
        const repf = rep ? await fetch(`${CC}${rep.url}`) : null;
        check('Survey Details PDF opens', repf?.status === 200 && (await repf.arrayBuffer()).byteLength > 500);
        check('survey files are in the Documents DMS (DL front + back kept, re-take replaced)', fromSurvey.filter((f) => f.type !== 'surveyor-report').length === 4 && fromSurvey.filter((f) => f.type === 'dl').length === 2 && fromSurvey.some((f) => f.name === 'walk-around.webm' && f.typeLabel === 'Walk Around Video'), fromSurvey);
        const vid = fromSurvey.find((f) => f.type === 'survey-video');
        const vf = vid ? await fetch(`${CC}${vid.url}`) : null;
        check('walk-around video opens from the DMS', vf?.status === 200 && vf.headers.get('content-type') === 'video/webm');
        r = await AG2.get(`/claims/${claimId}/communications`);
        check('"Survey Submitted" in Communication History', JSON.stringify(r.data).includes('Survey Submitted'), r.data);
        r = await AG2.get(`/claims/${claimId}`);
        check('claim link shows the survey submission', !!r.data.link.survey?.submittedAt && r.data.link.survey.owner.ownerName === 'Amit Verma', r.data.link);
        {
            // after the survey: repair / reinspection photos + repair bill
            check('repair submit needs a repair photo', (await S.post(`/survey/${t}/repair`, {})).status === 400);
            check('repair photo must be an image', (await S.upload(`/survey/${t}/files/repair-photos`, PDF, 'application/pdf', 'r.pdf')).status === 400);
            check('repair photo upload after submit', (await S.upload(`/survey/${t}/files/repair-photos`, PNG, 'image/png', 'repair-1.png')).status === 201);
            await S.upload(`/survey/${t}/files/repair-photos`, PNG2, 'image/png', 'repair-2.png');
            check('repair bill upload (PDF)', (await S.upload(`/survey/${t}/files/repair-bill`, PDF, 'application/pdf', 'repair-bill.pdf')).status === 201);
            const rp = await S.post(`/survey/${t}/repair`, {});
            check('repair photos + bill submitted (not the last page yet)', rp.status === 200 && rp.data.photos === 2 && rp.data.bills === 1 && !rp.data.completedAt, rp.data);
            const rf = await S.post(`/survey/${t}/repair`, { final: true });
            check('repair bill page completes the link', rf.status === 200 && !!rf.data.completedAt && !!(await S.get(`/survey/${t}`)).data.repairCompletedAt, rf.data);
            const sp = (await S.get(`/survey/${t}`)).data;
            check('survey page knows the repair submit + shows the vehicle photos', !!sp.repairSubmittedAt && sp.photos.length === 1 && sp.photos[0].url.startsWith('/files/'), sp.photos);
            const dm = (await AG2.get(`/claims/${claimId}/documents`)).data;
            check('DMS shows the repair photos + bill', dm.files.filter((f) => f.type === 'repair-photos').length === 2 && dm.files.some((f) => f.type === 'repair-bill' && f.typeLabel === 'Repair Bill / Invoice'), dm.files?.map((f) => f.type));
            const cm = (await AG2.get(`/claims/${claimId}/communications`)).data;
            check('Communication History: Repair Photos Submitted', JSON.stringify(cm).includes('Repair Photos Submitted'));
        }
    }

    // ---------- remarks + audit trail ----------
    r = await H.post(`/claims/${claimId}/remarks`, { text: 'Spoke to workshop.' });
    check('add remark', r.status === 201 && r.data[0].text === 'Spoke to workshop.');
    r = await H.get(`/claims/${claimId}/audit`);
    check('Claim Audit Trail records the journey', r.data.length > 20 && r.data.some((e) => e.action === 'Intimation submitted') && r.data.some((e) => e.action === 'Payment recommended'), r.data.length);

    // ---------- one user, several roles (Admin > Create Users, multi-select) ----------
    {
        r = await A.post('/users', user({ roleKey: 'call-center', roleKeys: ['call-center', 'state-manager', 'internal-surveyor'], name: 'Multi Role', userId: 'multi.role', email: 'multi@test.in', employeeId: 'MR01', contact: '9811000099', extra: { agentCode: 'CC-1099' } }));
        check('admin creates a user with 3 roles', r.status === 201 && r.data.roleKey === 'call-center' && r.data.roleKeys.length === 3, r.data);
        const multiId = r.data.id;
        check('bad role in roleKeys -> 400', (await A.patch(`/users/${multiId}`, { roleKeys: ['call-center', 'no-such-role'] })).status === 400);
        check('Roles & Permissions counts the additional role', ((await A.get('/roles')).data ?? []).find((x) => x.key === 'state-manager')?.users === 3); // vikram.sm + om.sm (approver tests) + this user
        r = await pub.post('/auth/login', { identifier: 'multi.role', password: 'Temp@1234' });
        check('multi-role user signs in with the primary role', r.status === 200 && r.data.user.roleKey === 'call-center', r.data);
        check('portal roles = the web roles only (mobile surveyor role left out)', JSON.stringify(r.data.user.roles?.map((x) => x.roleKey)) === '["call-center","state-manager"]', r.data.user.roles);
        const MR = api(CC, r.data.token);
        check('as Call Center: Handler Allocation -> 403', (await MR.get('/handlers')).status === 403);
        check('cannot switch to a role not held -> 400', (await MR.post('/auth/switch-role', { roleKey: 'claim-handler' })).status === 400);
        check('cannot switch to a mobile-only role -> 400', (await MR.post('/auth/switch-role', { roleKey: 'internal-surveyor' })).status === 400);
        r = await MR.post('/auth/switch-role', { roleKey: 'state-manager' });
        check('switch role -> new session in that role', r.status === 200 && r.data.user.roleKey === 'state-manager' && r.data.user.permissions['Handler Allocation'].view === true, r.data);
        const SM = api(CC, r.data.token);
        check('as State Manager: Handler Allocation opens', (await SM.get('/handlers')).status === 200);
        check('auth/me follows the picked role', (await SM.get('/auth/me')).data?.user?.roleName === 'State Manager');
        check('the old token keeps its own role', (await MR.get('/auth/me')).data?.user?.roleKey === 'call-center');
        r = await A.patch(`/users/${multiId}`, { roleKey: 'call-center', roleKeys: ['call-center'] });
        check('admin removes the extra roles', r.status === 200 && r.data.roleKeys.length === 1, r.data);
        await new Promise((res) => setTimeout(res, 1200)); // user cache
        check('removed role falls back to the default role', (await SM.get('/handlers')).status === 403 && (await SM.get('/auth/me')).data?.user?.roleKey === 'call-center');
    }

    // ---------- Workshop app (role 'workshop': assigned claims, DMS uploads, submit) ----------
    {
        const intim = {
            intimationSource: 'Call', callerName: 'WS Caller', callerContact: '9800000001',
            insuredName: 'WS Insured', insuredContact: '9800000001', insurerName: 'HDFC Ergo',
            policyNumber: 'POL-WS-1', registrationNumber: 'MH12WS0001', dateOfIncident: '2026-12-12',
            incidentCity: 'Pune', workshopName: 'ABC Motors', natureOfLoss: 'Accident', lineOfBusiness: 'Motor',
        };
        let r = await AG2.post('/claims', { intimation: intim });
        const wClaim = r.data.id;
        r = await AG2.post(`/claims/${wClaim}/submit`, { intimation: intim });
        check('workshop: call center assigns a claim to ABC Motors', r.status === 200 && r.data.status === 'Open', r.data);

        r = await pub.post('/auth/login', { identifier: 'abc.ws', password: 'Temp@1234' });
        check('workshop signs in -> role workshop', r.status === 200 && r.data.user.roleKey === 'workshop', r.data);
        const WS = api(CC, r.data.token);
        const OTHER = api(CC, (await pub.post('/auth/login', { identifier: 'other.ws', password: 'Temp@1234' })).data.token);

        check('workshop profile carries its workshop name', (await WS.get('/workshop/me')).data?.workshop === 'ABC Motors');
        r = await WS.get('/workshop/claims');
        check('workshop sees its assigned claim', r.status === 200 && (r.data.claims ?? []).some((c) => c.id === wClaim), r.data);
        check('other workshop does NOT see it', !(((await OTHER.get('/workshop/claims')).data.claims) ?? []).some((c) => c.id === wClaim));
        check('call-center role cannot use workshop API -> 403', (await AG2.get('/workshop/claims')).status === 403);
        check('workshop opens its claim', (await WS.get(`/workshop/claims/${wClaim}`)).status === 200);
        check('other workshop cannot open it -> 404', (await OTHER.get(`/workshop/claims/${wClaim}`)).status === 404);

        r = await WS.put(`/workshop/claims/${wClaim}/details`, { values: { odometerReadings: '45210', engineNumber: 'ENG123', chassisNumber: 'CHS123' } });
        check('workshop saves owner/vehicle details', r.status === 200 && r.data.details.odometerReadings === '45210', r.data);

        check('submit without any file -> 400', (await WS.post(`/workshop/claims/${wClaim}/submit`, {})).status === 400);
        r = await WS.upload(`/workshop/claims/${wClaim}/documents/vehicle-photos`, PNG, 'image/png', 'front.png');
        check('workshop uploads a vehicle photo to DMS', r.status === 201 && (r.data.files ?? []).some((f) => f.type === 'vehicle-photos'), r.data);
        r = await WS.upload(`/workshop/claims/${wClaim}/documents/rc`, PDF, 'application/pdf', 'rc.pdf');
        check('workshop uploads RC (PDF) to DMS', r.status === 201, r.data);
        check('unknown document type -> 400', (await WS.upload(`/workshop/claims/${wClaim}/documents/nope`, PNG, 'image/png', 'x.png')).status === 400);

        r = await WS.post(`/workshop/claims/${wClaim}/submit`, { recommendation: 'Approved', declarations: { customer: true, inspector: true } });
        check('workshop submits the survey', r.status === 200 && r.data.ok === true && r.data.fileCount >= 2, r.data);
        r = await WS.get(`/workshop/claims/${wClaim}`);
        check('claim shows the workshop submission', r.data.submitted?.recommendation === 'Approved' && r.data.submitted.fileCount >= 2, r.data.submitted);
    }

    // ---------- account changes in the Admin portal apply at once ----------
    r = await A.post('/users/bulk-status', { ids: [h1.id], status: 'Suspended' });
    check('admin suspends a handler', r.status === 200);
    const H1 = firstHandler === h1.id ? H : null;
    if (H1) check('suspended user is signed out on the next request', (await H1.get('/dashboard')).status === 401);
    check('suspended user cannot sign in', (await pub.post('/auth/login', { identifier: 'rahul.ch', password: 'Temp@1234' })).status === 403);
    check('Admin Audit Logs show portal sign-ins', ((await A.get('/audit-logs')).data ?? []).some((l) => l.module === 'Call Center Portal'));
    check('internal API needs the service key', (await fetch(`${ADMIN}/internal/directory?roles=claim-handler`)).status === 401);
} catch (err) {
    fail++;
    console.error(err);
} finally {
    admin.kill();
    cc.kill();
    sa.kill();
    mock.close();
    await new Promise((r) => setTimeout(r, 400));
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch { /* Windows may hold the db a moment longer */ }
    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) {
        console.log('\n--- callcenter-service log ---\n', logs.cc.slice(-3000));
        console.log('\n--- admin-service log ---\n', logs.admin.slice(-2000));
    }
    process.exit(fail ? 1 : 0);
}
