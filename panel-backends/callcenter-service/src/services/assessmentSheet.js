// Handler ILA / FLA "Generate Report": the survey report PDF.
// Page 1 (A4 portrait): "Private And Confidential Motor (INTERIM / FINAL)
// Survey Report" -- company header (logo, contact details, QR code that opens
// this report online), report id / date and the A-E summary tables.
// Then the Assessment Sheet (A4 landscape): surveyor, insured, vehicle, loss,
// driver, commercial vehicle details, parts & labour assessment, computations
// and the final liability. Built with pdfkit.
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LABOUR_GST, PAINT_MATERIAL_SHARE, PAINT_MATERIAL_DEPRECIATION } from '../constants.js';

const LOGO = fileURLToPath(new URL('../../assets/logo-ibima.png', import.meta.url));
const BLUE = '#1450d8';
const HEAD = '#dbe7ff';
const LINE = '#9aa8bf';
const INK = '#0f172a';
const M = 24; // page margin
const SOFT = '#e3edfb'; // light blue section rows of the cover page

/** The company on the report header (iBima Assist). PAN / CIN appear once set in the env. */
const COMPANY = {
    name: 'iBima Assist',
    legal: process.env.COMPANY_LEGAL_NAME || 'VroomSync Expertise Pvt Ltd',
    address: process.env.COMPANY_ADDRESS || 'Pati Basant Vihar Colony, Near Garden, Purena, Krishak Nagar, Raipur, Chhattisgarh - 492012',
    pan: process.env.COMPANY_PAN || '',
    mobile: process.env.COMPANY_MOBILE || '+91 92013 25367',
    email: process.env.COMPANY_EMAIL || 'info@ibimaassist.com',
    web: process.env.COMPANY_WEBSITE || 'www.ibimaassist.com',
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => r2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const txt = (v) => (v === undefined || v === null || v === '' ? '-' : String(v));
const date = (v) => {
    if (!v) return '-';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

/**
 * Build the PDF as a Buffer.
 * @param {object} p { title, reportType ('INTERIM' | 'FINAL'), reportId, reportDate, draft, qrUrl, paymentTo,
 *                    claim, intimation, details, surveyor, liability, generatedBy }
 */
export async function buildAssessmentSheet(p) {
    const qr = p.qrUrl ? await QRCode.toBuffer(p.qrUrl, { margin: 1, width: 240, errorCorrectionLevel: 'M' }) : null;
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: M, bufferPages: true, info: { Title: p.title, Author: COMPANY.name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
    let W = doc.page.width - M * 2;
    const bottom = () => doc.page.height - M - 18;
    const ensure = (h) => { if (doc.y + h > bottom()) doc.addPage(); };

    const i = p.intimation ?? {};
    const d = p.details ?? {};
    const c = p.claim ?? {};
    const pick = (...keys) => { for (const k of keys) { const v = d[k] ?? i[k]; if (v !== undefined && v !== null && v !== '') return v; } return null; };

    // ---------- generic table ----------
    /**
     * cols: [{ label, width (fraction), align }], rows: [[cell...]] ; cell = string | { text, bold, fill }
     */
    function table(cols, rows, { fontSize = 7.5, headSize = 7.5, pad = 3, headFill = HEAD, boldFirst = false } = {}) {
        const widths = cols.map((col) => col.width * W);
        const xs = widths.reduce((a, w, k) => [...a, a[k] + w], [M]);
        const cellH = (cells, size, bold) => Math.max(...cells.map((cell, k) => {
            const t = typeof cell === 'object' && cell !== null ? cell.text : cell;
            doc.font(bold || cell?.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
            return doc.heightOfString(txt(t), { width: widths[k] - pad * 2 });
        })) + pad * 2;
        const drawRow = (cells, { size, bold, fill }) => {
            const h = cellH(cells, size, bold);
            if (doc.y + h > bottom()) { doc.addPage(); if (!bold) drawRow(cols.map((col) => col.label), { size: headSize, bold: true, fill: headFill }); }
            const y = doc.y;
            cells.forEach((cell, k) => {
                const o = typeof cell === 'object' && cell !== null ? cell : { text: cell };
                const f = o.fill ?? fill;
                if (f) doc.rect(xs[k], y, widths[k], h).fill(f);
                doc.rect(xs[k], y, widths[k], h).lineWidth(0.5).strokeColor(LINE).stroke();
                doc.font(bold || o.bold || (boldFirst && k === 0) ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(INK)
                    .text(txt(o.text), xs[k] + pad, y + pad, { width: widths[k] - pad * 2, align: o.align ?? cols[k].align ?? 'left' });
            });
            doc.y = y + h;
        };
        if (cols.some((col) => col.label)) drawRow(cols.map((col) => col.label), { size: headSize, bold: true, fill: headFill });
        rows.forEach((cells) => drawRow(cells, { size: fontSize }));
        doc.x = M;
    }
    const section = (title) => {
        ensure(70);
        doc.y += 6;
        const y = doc.y;
        doc.rect(M, y, W, 15).fill(BLUE);
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff').text(title, M + 5, y + 3.5, { width: W - 10, lineBreak: false });
        doc.y = y + 15;
        doc.fillColor(INK);
    };
    /** Label/value grid: pairs in `per` pairs a row. */
    const grid = (pairs, per = 3) => {
        const cols = [];
        for (let k = 0; k < per; k++) cols.push({ label: '', width: 0.13 }, { label: '', width: 1 / per - 0.13 });
        const rows = [];
        for (let k = 0; k < pairs.length; k += per) {
            const row = [];
            for (let j = 0; j < per; j++) {
                const pr = pairs[k + j];
                row.push({ text: pr ? pr[0] : ' ', bold: true, fill: '#f1f5fb' }, pr ? txt(pr[1]) : ' ');
            }
            rows.push(row);
        }
        table(cols, rows);
    };

    // ---------- header: company branding + QR code (old format kept below) ----------
    const s = p.surveyor ?? {};
    {
        const top = M;
        const H = 72;
        doc.rect(M, top, W, H).lineWidth(0.8).strokeColor(LINE).stroke();
        // left: logo (the iBima Assist wordmark) + legal name + address
        const lw = W * 0.46;
        if (existsSync(LOGO)) doc.image(LOGO, M + 8, top + 8, { height: 26 });
        else doc.font('Helvetica-Bold').fontSize(15).fillColor(BLUE).text(COMPANY.name, M + 8, top + 10, { width: lw - 12, lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#475569').text(COMPANY.legal, M + 8, top + 36, { width: lw - 12, lineBreak: false });
        doc.font('Helvetica').fontSize(7.5).fillColor(INK).text(COMPANY.address, M + 8, top + 47, { width: lw - 12 });
        // middle: contact details
        const mx = M + lw + 6;
        const mw = W - lw - 92;
        doc.moveTo(mx - 4, top + 8).lineTo(mx - 4, top + H - 8).lineWidth(0.5).strokeColor(LINE).stroke();
        let my = top + 10;
        const line = (label, value) => {
            if (!value) return;
            doc.font('Helvetica-Bold').fontSize(8).fillColor(INK).text(`${label} : `, mx + 4, my, { continued: true }).font('Helvetica').text(value, { width: mw - 8 });
            my = doc.y + 3;
        };
        line('PAN', COMPANY.pan);
        line('Mobile', COMPANY.mobile);
        line('Email', COMPANY.email);
        line('Web', COMPANY.web);
        // right: QR code (opens this report online)
        if (qr) doc.image(qr, M + W - 76, top + 6, { width: 60, height: 60 });
    }
    doc.y = M + 72 + 6;
    // title line (old PRELIMINARY SURVEY REPORT format)
    doc.font('Helvetica-Bold').fontSize(14).fillColor(BLUE).text('PRELIMINARY SURVEY REPORT', M, doc.y, { width: W, align: 'center' });
    doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(p.title, M, doc.y + 1, { width: W, align: 'center' });
    const ty = M + 72 + 6;
    doc.fontSize(8).fillColor(INK).text(`Claim No: ${txt(c.claimNo)}`, M, ty, { width: W, align: 'right', lineBreak: false });
    doc.text(`iBima Assist ID: ${txt(c.id)}`, M, ty + 11, { width: W, align: 'right', lineBreak: false });
    doc.text(`Report Date: ${date(p.reportDate ?? new Date())}`, M, ty + 22, { width: W, align: 'right', lineBreak: false });
    doc.moveTo(M, doc.y + 4).lineTo(M + W, doc.y + 4).lineWidth(1.2).strokeColor(BLUE).stroke();
    doc.y += 10;

    // ---------- surveyor ----------
    section('SURVEYOR DETAILS');
    grid([
        ['Surveyor Name', s.name], ['Surveyor Address', s.address], ['License No.', s.license],
        ['Insurer', c.insurerName ?? i.insurerName], ['Contact', s.contact], ['Report Date', date(new Date())],
    ]);

    // ---------- insured ----------
    section('INSURED DETAILS');
    grid([
        ['Name of Insured', pick('insuredName') ?? c.insuredName], ['Contact No.', pick('insuredMobileNumber', 'insuredContact') ?? c.mobile], ['HPA', pick('financer', 'hypothecation')],
        ['Policy No.', pick('policyNumber') ?? c.policyNo], ['Policy Period', `${date(pick('policyStartDate'))} to ${date(pick('policyExpiryDate', 'policyEndDate'))}`], ['IDV', pick('idvOfVehicle')],
        ['Policy Type', pick('policyCoverage', 'policyType')], ['Sec 64 VB', pick('sec64vb') ?? 'Yes'], ['Close Proximity', pick('closeProximity') ?? 'No'],
    ]);

    // ---------- vehicle ----------
    section('VEHICLE DETAILS');
    const age = p.liability?.ageMonths;
    grid([
        ['Regn. No.', pick('registrationNumber') ?? c.vehicleNo], ['Seating Capacity', pick('sittingCapacity')], ['Date of Regn.', date(pick('registrationDate'))],
        ['Chassis No.', pick('chassisNumber')], ['Body Type', pick('bodyType')], ['Engine No.', pick('engineNumber', 'engineNo')],
        ['Year of Mfg.', pick('manufacturingYear')], ['Odometer', pick('odometerReadings')], ['Make', pick('make')],
        ['Model', [pick('model'), pick('variant')].filter(Boolean).join(' ') || null], ['Color', pick('vehicleColour', 'colour')], ['Paint Type', pick('vehiclePaintType')],
        ['Cubic Capacity', pick('cubicCapacity')], ['Age Bracket', age === null || age === undefined ? null : `${Math.floor(age / 12)} yr ${age % 12} mo`], ['% Depn on Metal', `${p.liability?.metalDepreciationPct ?? 0}%`],
        ['ADD ON', pick('addOnCoversOpted', 'depreciationWaiver')], ['Garage', pick('workshopName') ?? c.workshop], ['Fuel', pick('typeOfFuel')],
    ]);

    // ---------- loss ----------
    section('LOSS DETAILS');
    grid([
        ['Claim No.', pick('insurerClaimNumber', 'claimNumber') ?? c.claimNo], ['Date of Loss', date(pick('dateOfIncident'))], ['Place of Loss', pick('placeOfIncident')],
        ['TP Injured', pick('anyInjury', 'thirdPartyInvolved')], ['Date of Survey Allotment', date(s.assignedAt)], ['Date of Survey', date(pick('surveyCompletionDate'))],
    ]);
    table([{ label: '', width: 0.13 }, { label: '', width: 0.87 }], [[{ text: 'Description', bold: true, fill: '#f1f5fb' }, txt(pick('descriptionOfCause', 'natureOfLoss'))]]);

    // ---------- driver ----------
    section('DRIVER DETAILS');
    grid([
        ['Driver Name', pick('driverName')], ['Class of Vehicle', pick('policyVehicleClass', 'vehicleClass')], ['License No.', pick('licenseNumber', 'drivingLicenseNumber', 'dlNumber')],
        ['Issuing Authority', pick('issuingAuthority', 'rtoName')], ['Date of Issue', date(pick('licenseIssueDate'))], ['Valid Till', date(pick('validUpto'))],
        ['Badge No.', pick('badgeNumber')],
    ]);

    // ---------- commercial vehicle ----------
    section('COMMERCIAL VEHICLE DETAILS');
    grid([
        ['GVW', pick('registeredGvw')], ['Unladen Weight', pick('unladenWeight')], ['Fitness', pick('fitnessCertNumber')],
        ['Permit No.', pick('permitNumber')], ['Permit Type', pick('permitType')], ['Route', pick('routeAreaOfOperation')],
        ['Tax Paid Upto', date(pick('taxPaidUpto'))], ['Load Challan', pick('lrNumber')],
    ]);

    // ---------- parts & labour ----------
    const L = p.liability ?? { parts: [], tables: {} };
    doc.addPage();
    section('ASSESSMENT OF PARTS & LABOUR');
    const pc = [
        ['S.No', 0.03, 'center'], ['Repair / Replace', 0.05], ['Material', 0.05], ['Qty', 0.025, 'center'], ['Part Category', 0.05], ['Parts', 0.1],
        ['Retail Price', 0.05, 'right'], ['Total Amount', 0.05, 'right'], ['GST', 0.045, 'right'], ['Depn Amt', 0.05, 'right'], ['Total Assessed Part', 0.055, 'right'],
        ['Labour Remove Refit', 0.05, 'right'], ['Labour Repair', 0.045, 'right'], ['Total Paint', 0.045, 'right'], ['Total Labour', 0.045, 'right'], ['GST', 0.04, 'right'],
        ['Depn on Paint Material', 0.05, 'right'], ['Total Assessed Labour', 0.055, 'right'], ['Add On', 0.035, 'center'], ['Remarks', 0.0], ];
    const used = pc.reduce((a, col) => a + col[1], 0);
    pc[pc.length - 1][1] = 1 - used;
    const T = {};
    const add = (k, v) => { T[k] = (T[k] ?? 0) + v; };
    const rows = (L.parts ?? []).map((x, k) => {
        const ok = x.allowed === 'Allowed';
        const price = x.partPrice || 0;
        const assessedPart = ok ? x.netAmount + x.gstAmount : 0;
        const labour = x.removeRefit + x.repairLabour + x.paintLabour;
        const labourGst = labour * LABOUR_GST;
        const paintDepn = x.paintLabour * PAINT_MATERIAL_SHARE * PAINT_MATERIAL_DEPRECIATION;
        const assessedLabour = ok ? labour + labourGst - paintDepn : 0;
        const v = { price, gst: ok ? x.gstAmount : 0, dep: ok ? x.depAmount : 0, assessedPart, rr: x.removeRefit, rep: x.repairLabour, paint: x.paintLabour, labour, labourGst, paintDepn, assessedLabour };
        Object.entries(v).forEach(([key, val]) => add(key, val));
        return [
            String(k + 1), x.action, x.material, '1', ok ? (x.imt23 ? 'Allowed (IMT 23)' : 'Allowed') : 'Disallowed', x.part,
            num(price), num(price), num(v.gst), num(v.dep), num(assessedPart),
            num(x.removeRefit), num(x.repairLabour), num(x.paintLabour), num(labour), num(labourGst),
            num(paintDepn), num(assessedLabour), x.imt23 ? 'IMT 23' : '-', x.remarks || '-',
        ];
    });
    rows.push([
        ' ', ' ', ' ', ' ', ' ', { text: 'Total', bold: true },
        ...['price', 'price', 'gst', 'dep', 'assessedPart', 'rr', 'rep', 'paint', 'labour', 'labourGst', 'paintDepn', 'assessedLabour'].map((key) => ({ text: num(T[key] ?? 0), bold: true })),
        ' ', ' ',
    ]);
    table(pc.map(([label, width, align]) => ({ label, width, align })), rows, { fontSize: 6.5, headSize: 6.3, pad: 2.5 });

    // ---------- computations ----------
    const comp = (t) => {
        if (!t) return;
        ensure(30 + t.rows.length * 14);
        doc.y += 6;
        doc.font('Helvetica-Bold').fontSize(9).fillColor(BLUE).text(t.title, M, doc.y);
        doc.y += 1;
        const n = t.columns.length - 1;
        table(
            t.columns.map((label, k) => ({ label, width: k === 0 ? 0.4 : 0.6 / n, align: k === 0 ? 'left' : 'right' })),
            t.rows.map((r) => [{ text: r.label, bold: !!r.bold }, ...(r.text !== undefined ? [r.text] : r.values.map((v) => ({ text: num(Math.abs(v)), bold: !!r.bold })))]),
        );
    };
    comp(L.tables?.parts && { ...L.tables.parts, title: 'PARTS COMPUTATION' });
    comp(L.tables?.labour && { ...L.tables.labour, title: 'LABOUR COMPUTATION' });

    // ---------- final computation ----------
    const ch = L.charges ?? {};
    const tot = L.totals ?? {};
    const totalAmount = (tot.partialDamage ?? 0);
    comp({
        title: 'FINAL COMPUTATION TABLE',
        columns: ['Particulars', 'Amount (Rs.)'],
        rows: [
            { label: 'Settlement Type', text: 'Partial Loss' },
            { label: 'Total Amount', values: [totalAmount] },
            { label: 'Depreciation Re-Imbursement', values: [ch.depreciationRefund ?? 0] },
            { label: 'Other Add On', values: [ch.additionalBenefits ?? 0] },
            { label: 'Benefit Add On', values: [ch.policyBenefits ?? 0] },
            { label: 'Towing', values: [ch.towing ?? 0] },
            { label: 'Spot Repairs', values: [ch.onSiteRepair ?? 0] },
            { label: 'Less: Compulsory Excess', values: [ch.compulsoryExcess ?? 0] },
            { label: 'Less: Additional Excess', values: [ch.extraDeduction ?? 0] },
            { label: 'Less: Voluntary Excess', values: [ch.voluntaryExcess ?? 0] },
            { label: 'Less: Salvage', values: [ch.salvage ?? 0] },
            { label: 'Less: Other Deduction', values: [ch.other ?? 0] },
            { label: 'Net Liability', values: [tot.netLiability ?? 0], bold: true },
        ],
    });
    if (L.remarks) {
        ensure(40);
        doc.y += 6;
        doc.font('Helvetica-Bold').fontSize(9).fillColor(BLUE).text('REMARKS', M, doc.y);
        doc.font('Helvetica').fontSize(8).fillColor(INK).text(L.remarks, M, doc.y + 2, { width: W });
    }

    // ---------- signature ----------
    ensure(60);
    doc.y += 24;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text('Surveyed & Loss Assessed By', M, doc.y, { width: W, align: 'right' });
    doc.font('Helvetica').fontSize(8.5).text(txt(s.name ?? p.generatedBy), M, doc.y + 2, { width: W, align: 'right' });
    if (s.license) doc.text(`License No. ${s.license}`, M, doc.y, { width: W, align: 'right' });

    // ---------- documents ----------
    const att = p.attachments ?? { photos: [], docs: [] };
    if ((att.docs ?? []).length) {
        doc.addPage();
        section('DOCUMENTS ON RECORD');
        table(
            [{ label: 'S.No', width: 0.06, align: 'center' }, { label: 'Document Type', width: 0.24 }, { label: 'File Name', width: 0.42 }, { label: 'Format', width: 0.12, align: 'center' }, { label: 'Uploaded On', width: 0.16 }],
            att.docs.map((d, k) => [
                String(k + 1), d.label, d.name,
                (d.mime || '').split('/').pop().toUpperCase(),
                date(d.uploadedAt),
            ]),
            { fontSize: 8, headSize: 8 },
        );
    }

    // ---------- photographs ----------
    const photos = att.photos ?? [];
    if (photos.length) {
        doc.addPage();
        section('PHOTOGRAPHS');
        const cols = 4;
        const gap = 8;
        const cellW = (W - gap * (cols - 1)) / cols;
        const cellH = cellW * 0.72;
        const capH = 11;
        let col = 0;
        let rowTop = doc.y + 2;
        for (const ph of photos) {
            if (col === cols) { col = 0; rowTop += cellH + capH + gap; }
            if (rowTop + cellH + capH > bottom()) { doc.addPage(); section('PHOTOGRAPHS (contd.)'); rowTop = doc.y + 2; col = 0; }
            const x = M + col * (cellW + gap);
            doc.rect(x, rowTop, cellW, cellH).lineWidth(0.5).strokeColor(LINE).stroke();
            try {
                doc.image(ph.buf, x + 1, rowTop + 1, { fit: [cellW - 2, cellH - 2], align: 'center', valign: 'center' });
            } catch {
                doc.font('Helvetica').fontSize(7).fillColor('#94a3b8').text('image', x, rowTop + cellH / 2 - 4, { width: cellW, align: 'center' });
            }
            doc.font('Helvetica').fontSize(6.5).fillColor('#475569').text(ph.label, x + 1, rowTop + cellH + 2, { width: cellW - 2, align: 'center', lineBreak: false });
            col += 1;
        }
    }

    // ---------- footer on every page ----------
    const range = doc.bufferedPageRange();
    for (let k = range.start; k < range.start + range.count; k++) {
        doc.switchToPage(k);
        doc.page.margins.bottom = 0; // writing in the bottom margin must not open a new page
        const y = doc.page.height - M - 8;
        W = doc.page.width - M * 2;
        doc.font('Helvetica').fontSize(7).fillColor('#64748b')
            .text(`${COMPANY.name}  ·  ${txt(c.claimNo)}  ·  Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`, M, y, { width: W, align: 'left', lineBreak: false })
            .text(`Page ${k - range.start + 1} of ${range.count}`, M, y, { width: W, align: 'right', lineBreak: false });
    }
    doc.end();
    return done;
}
