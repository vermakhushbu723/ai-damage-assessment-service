// Claim Details OCR: reads the uploaded DMS documents (RC, policy copy, DL,
// claim form, FIR, permit, fitness) and suggests values for the Claim Details
// fields. PDFs: their text layer (unpdf). Images: Tesseract OCR (English data
// shipped with @tesseract.js-data/eng, so no download at run time).
import { createRequire } from 'node:module';
import { createWorker } from 'tesseract.js';
import { extractText, getDocumentProxy } from 'unpdf';

const require = createRequire(import.meta.url);
const ENG = require('@tesseract.js-data/eng');

let workerPromise = null;
/** One Tesseract worker for the service (created on first use). */
function worker() {
    if (!workerPromise) {
        workerPromise = createWorker('eng', 1, { langPath: ENG.langPath, gzip: ENG.gzip, cacheMethod: 'none' }).catch((err) => {
            workerPromise = null;
            throw err;
        });
    }
    return workerPromise;
}

/** Text of one file (PDF text layer, or OCR of an image). */
export async function textOf(buf, mime) {
    if (!buf?.length) return '';
    if (mime === 'application/pdf') {
        try {
            const pdf = await getDocumentProxy(new Uint8Array(buf));
            const { text } = await extractText(pdf, { mergePages: true });
            return String(text ?? '');
        } catch {
            return '';
        }
    }
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) return '';
    const w = await worker();
    const { data } = await w.recognize(buf);
    return String(data?.text ?? '');
}

// ---------------- field extraction ----------------
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DATE = String.raw`(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{1,2}[\s\-]?[A-Za-z]{3,9}[\s\-,]*\d{4}|\d{4}-\d{2}-\d{2})`;

/** "12/03/2021", "12-Mar-2021", "2021-03-12" -> ISO date (noon UTC, so the day never shifts). */
export function toIsoDate(s) {
    if (!s) return null;
    const t = String(s).trim();
    let y; let m; let d;
    let k;
    if ((k = t.match(/^(\d{4})-(\d{2})-(\d{2})$/))) [, y, m, d] = k.map(Number);
    else if ((k = t.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/))) { d = +k[1]; m = +k[2]; y = +k[3]; }
    else if ((k = t.match(/^(\d{1,2})[\s-]?([A-Za-z]{3,9})[\s\-,]*(\d{4})$/))) { d = +k[1]; m = MONTHS[k[2].slice(0, 3).toLowerCase()]; y = +k[3]; }
    if (!y || !m || !d) return null;
    if (y < 100) y += y > 50 ? 1900 : 2000;
    if (m > 12 || d > 31 || y < 1950 || y > 2100) return null;
    return new Date(Date.UTC(y, m - 1, d, 12)).toISOString();
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').replace(/^[\s:.\-#|]+|[\s:.,\-|]+$/g, '').trim();
/** First capture of the first matching pattern. */
const grab = (text, patterns) => {
    for (const re of patterns) {
        const m = text.match(re);
        if (m?.[1] && clean(m[1])) return clean(m[1]);
    }
    return null;
};
const LABEL_END = String.raw`(?=\s{2,}|\n|$|\s+(?:S\/W\/D|Father|Address|Date|Regn|Reg|Chassis|Engine|Policy|Model|Maker|Fuel|Colou?r|Class|Body|Seating|Valid|Issue|Mobile|Phone))`;
const name = (label) => new RegExp(`${label}[\\s:.\\-]*([A-Z][A-Za-z.' ]{2,45}?)${LABEL_END}`, 'i');
const after = (label, value, flags = 'i') => new RegExp(`${label}[^A-Za-z0-9\\n]{0,12}${value}`, flags);
const dateAfter = (label) => new RegExp(`${label}[^0-9A-Za-z\\n]{0,15}${DATE}`, 'i');

const REG_NO = /\b([A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{0,3}[\s-]?\d{4})\b/;
const FUELS = ['PETROL/CNG', 'PETROL/LPG', 'PETROL', 'DIESEL', 'CNG', 'LPG', 'ELECTRIC', 'HYBRID'];
const BODY = ['Hatchback', 'Sedan', 'SUV', 'MUV', 'Pickup', 'Truck', 'Bus', 'Van'];

/** Values found in one document's text, by Claim Details field name. */
export function fieldsFromText(type, raw) {
    const text = String(raw ?? '').replace(/\r/g, '');
    const one = text.replace(/\n+/g, '\n');
    const out = {};
    const set = (k, v) => { if (v !== null && v !== undefined && v !== '' && out[k] === undefined) out[k] = v; };

    // ---- vehicle (RC, policy, claim form, permit, fitness) ----
    const reg = grab(one, [after('(?:Regn?\\.?|Registration|Reg\\.?|Vehicle)\\s*(?:No\\.?|Number|Mark)', '([A-Z]{2}[\\s-]?\\d{1,2}[\\s-]?[A-Z]{0,3}[\\s-]?\\d{4})'), REG_NO]);
    if (reg) set('registrationNumber', reg.replace(/[\s-]+/g, ' ').toUpperCase());
    set('chassisNumber', grab(one, [after('(?:Chass?is|Ch\\.?|VIN|Frame)\\s*(?:No\\.?|Number)?', '([A-Z0-9]{10,17})'), /\b([A-HJ-NPR-Z0-9]{17})\b/]));
    set('engineNumber', grab(one, [after('(?:Engine|Eng\\.?|Motor)\\s*(?:No\\.?|Number)?', '([A-Z0-9]{6,17})')]));
    set('make', grab(one, [after("(?:Maker'?s?\\s*Name|Make|Manufacturer)", "([A-Za-z][A-Za-z &.]{1,30}?)(?=\\s{2,}|\\n|\\s+(?:Model|India|Ltd|Limited|Pvt))")]));
    set('model', grab(one, [after('(?:Model\\s*Name|Model|Vehicle\\s*Model)', '([A-Za-z0-9][A-Za-z0-9 .\\-/]{1,30}?)(?=\\s{2,}|\\n|$)')]));
    set('variant', grab(one, [after('Variant', '([A-Za-z0-9][A-Za-z0-9 .\\-/]{1,25}?)(?=\\s{2,}|\\n|$)')]));
    const mfg = grab(one, [after('(?:Mfg\\.?|Manufactur(?:ing|e)|Year\\s*of\\s*(?:Mfg|Manufacture))\\s*(?:Date|Year|Yr)?', '(?:\\d{1,2}[/\\-])?((?:19|20)\\d{2})')]);
    set('manufacturingYear', mfg);
    set('registrationDate', toIsoDate(grab(one, [dateAfter('(?:Date\\s*of\\s*Reg(?:istration|n)?\\.?|Reg(?:istration|n)?\\.?\\s*Date|Regd\\.?\\s*Date)')])));
    const fuel = grab(one, [after('Fuel\\s*(?:Type|Used)?', '([A-Za-z/]{3,12})')]);
    if (fuel) {
        const f = FUELS.find((x) => fuel.toUpperCase().includes(x));
        const FUEL_OPTION = { 'PETROL/CNG': 'CNG', 'PETROL/LPG': 'LPG', PETROL: 'Petrol', DIESEL: 'Diesel', CNG: 'CNG', LPG: 'LPG', ELECTRIC: 'Electric', HYBRID: 'Hybrid' };
        if (f) set('typeOfFuel', FUEL_OPTION[f]);
    }
    set('vehicleColour', grab(one, [after('Colou?r', '([A-Za-z][A-Za-z ]{2,20}?)(?=\\s{2,}|\\n|$)')]));
    set('sittingCapacity', grab(one, [after('(?:Seating|Sitting)\\s*Cap(?:acity|\\.)?(?:\\s*\\(.*?\\))?', '(\\d{1,2})')]));
    set('cubicCapacity', grab(one, [after('(?:Cubic\\s*Cap(?:acity)?|CC|Engine\\s*Capacity)', '(\\d{2,5}(?:\\.\\d+)?)')]));
    set('unladenWeight', grab(one, [after('Unladen\\s*(?:Weight|Wt\\.?)', '(\\d{2,6})')]));
    set('registeredGvw', grab(one, [after('(?:GVW|Gross\\s*Vehicle\\s*Weight|Laden\\s*Weight)', '(\\d{2,6})')]));
    const body = grab(one, [after('Body\\s*Type', '([A-Za-z ]{3,20}?)(?=\\s{2,}|\\n|$)')]);
    if (body) set('bodyType', BODY.find((b) => body.toLowerCase().includes(b.toLowerCase())) ?? body);
    set('rtoName', grab(one, [after('(?:Registering\\s*Authority|RTO)', '([A-Za-z][A-Za-z ,.]{2,40}?)(?=\\s{2,}|\\n|$)')]));
    set('financer', grab(one, [after('(?:Financier|Financer|Hypothecat(?:ed|ion)\\s*(?:to|with)?|HPA)', '([A-Za-z][A-Za-z &.]{2,40}?)(?=\\s{2,}|\\n|$)')]));
    if (out.financer) set('hypothecation', 'Yes');
    set('registerOwnerName', grab(one, [name("(?:Registered\\s*)?Owner'?s?\\s*Name")]));

    // ---- policy ----
    set('policyNumber', grab(one, [after('Policy\\s*(?:No\\.?|Number|#)', '([A-Z0-9][A-Z0-9/\\-]{5,30})')]));
    const period = one.match(new RegExp(`(?:Period\\s*of\\s*Insurance|Policy\\s*Period|Period)[^0-9A-Za-z\\n]{0,20}(?:From)?[^0-9A-Za-z\\n]{0,5}${DATE}[^0-9A-Za-z\\n]{0,20}(?:to|To|TO|-)[^0-9A-Za-z\\n]{0,10}${DATE}`, 'i'));
    if (period) { set('policyStartDate', toIsoDate(period[1])); set('policyExpiryDate', toIsoDate(period[2])); }
    set('policyStartDate', toIsoDate(grab(one, [dateAfter('(?:Policy\\s*)?(?:Start|Inception|Valid\\s*From|From)\\s*Date')])));
    set('policyExpiryDate', toIsoDate(grab(one, [dateAfter('(?:Policy\\s*)?(?:Expiry|End|Valid\\s*(?:Till|Upto|To))\\s*Date')])));
    const idv = grab(one, [after('(?:Total\\s*)?(?:IDV|Insured\\s*Declared\\s*Value)(?:\\s*\\(.*?\\))?', '(?:Rs\\.?|INR|₹)?\\s*([\\d,]{4,12})')]);
    if (idv) set('idvOfVehicle', idv.replace(/,/g, ''));
    set('insuredName', grab(one, [name("(?:Name\\s*of\\s*(?:the\\s*)?Insured|Insured'?s?\\s*Name|Insured)")]));
    set('insuredMobileNumber', grab(one, [after('(?:Mobile|Phone|Contact)\\s*(?:No\\.?|Number)?', '(?:\\+91[\\s-]?)?([6-9]\\d{9})')]));
    set('insuredEmailAddress', grab(one, [/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/]));
    set('insuredGstNumber', grab(one, [/\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/]));
    if (/stand\s*-?\s*alone\s*od/i.test(one)) set('policyCoverage', 'Stand Alone OD');
    else if (/comprehensive|package\s*policy/i.test(one)) set('policyCoverage', 'Comprehensive');
    else if (/liability\s*only|third\s*party\s*only/i.test(one)) set('policyCoverage', 'Third Party Only');
    if (/zero\s*dep|nil\s*dep|depreciation\s*(?:waiver|cover|reimbursement)/i.test(one)) { set('depreciationWaiver', 'Yes'); set('addOnCoversOpted', 'Yes'); }
    if (/engine\s*(?:protect|secure)/i.test(one)) set('engineProtector', 'Yes');
    if (/return\s*to\s*invoice|\bRTI\b/i.test(one)) set('returnToInvoice', 'Yes');
    const ncb = grab(one, [after('(?:NCB|No\\s*Claim\\s*Bonus)', '(\\d{1,2})\\s*%')]);
    if (ncb) set('isNcbApplicable', Number(ncb) > 0 ? 'Yes' : 'No');
    const imt = one.match(/\bIMT\s*-?\s*(22|23|24|25|28)\b/i);
    if (imt) { set('imtAttached', 'Yes'); set('imtAttachType', `IMT ${imt[1]}`); }

    // ---- driving licence / claim form ----
    if (type === 'dl' || type === 'claim-form') set('driverName', grab(one, [name("(?:Driver'?s?\\s*Name|Name\\s*of\\s*(?:the\\s*)?Driver)"), ...(type === 'dl' ? [name('Name')] : [])]));

    // ---- loss (claim form, FIR) ----
    set('dateOfIncident', toIsoDate(grab(one, [dateAfter('(?:Date\\s*of\\s*(?:Accident|Loss|Incident)|Accident\\s*Date|Loss\\s*Date)')])));
    set('placeOfIncident', grab(one, [after('(?:Place\\s*of\\s*(?:Accident|Loss|Incident)|Accident\\s*Place|Location\\s*of\\s*Accident)', '([A-Za-z0-9][A-Za-z0-9 ,.\\-/]{2,60}?)(?=\\s{2,}|\\n|$)')]));
    set('policeStationName', grab(one, [after('(?:Police\\s*Station|P\\.?S\\.?)', '([A-Za-z][A-Za-z ]{2,40}?)(?=\\s{2,}|\\n|$|,)')]));
    const fir = grab(one, [after('(?:FIR|F\\.I\\.R\\.?)\\s*(?:No\\.?|Number)?', '([A-Z0-9/\\-]{2,20})')]);
    if (fir && type === 'fir') { set('firNumber', fir); set('firLodged', 'Yes'); }
    if (type === 'fir') set('firDate', toIsoDate(grab(one, [dateAfter('(?:FIR\\s*Date|Date\\s*of\\s*FIR|Date)')])));
    set('odometerReadings', grab(one, [after('(?:Odometer|Kms?\\s*Run|Kilometers?)(?:\\s*Reading)?', '([\\d,]{2,7})')])?.replace(/,/g, '') ?? null);
    set('estimatedLossAmount', grab(one, [after('(?:Estimated\\s*(?:Loss|Amount|Cost)|Estimate\\s*Amount|Total\\s*Estimate)', '(?:Rs\\.?|INR|₹)?\\s*([\\d,]{3,10})')])?.replace(/,/g, '') ?? null);

    // ---- commercial ----
    set('permitNumber', grab(one, [after('Permit\\s*(?:No\\.?|Number)', '([A-Z0-9/\\-]{4,25})')]));
    if (type === 'permit') {
        set('permitValidUpto', toIsoDate(grab(one, [dateAfter('(?:Valid\\s*(?:Upto|Till|To)|Validity|Expiry)')])));
        set('permitValidFrom', toIsoDate(grab(one, [dateAfter('(?:Valid\\s*From|Issue\\s*Date|Date\\s*of\\s*Issue)')])));
        if (/national\s*permit/i.test(one)) set('permitType', 'National');
    }
    if (type === 'fitness') set('fitnessCertNumber', grab(one, [after('(?:Certificate|Fitness|Cert\\.?)\\s*(?:No\\.?|Number)', '([A-Z0-9/\\-]{4,25})')]));
    set('taxPaidUpto', toIsoDate(grab(one, [dateAfter('Tax\\s*(?:Paid\\s*)?(?:Up\\s*to|Upto|Valid\\s*(?:Till|Upto))')])));
    return out;
}

/** Order the documents are read in: the first document that has a value wins. */
export const OCR_DOC_ORDER = ['rc', 'policy-copy', 'claim-form', 'dl', 'fir', 'permit', 'fitness', 'estimate', 'kyc', 'other'];
