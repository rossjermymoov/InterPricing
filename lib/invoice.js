// Commercial Invoice & Customs Export Declaration Generator
// Compliant with Swiss Customs (BAZG/FOCBS), UK HMRC (Returned Goods Relief CPC 61 23), and UPS International Paperless EDI.

const fs = require('fs');
const path = require('path');

function formatUkDate(val) {
  if (!val) return '';
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(trimmed)) return trimmed;
    const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
      const [, y, m, d] = isoMatch;
      return `${d}/${m}/${y}`;
    }
    const dmyMatch = trimmed.match(/^(\d{2})-(\d{2})-(\d{4})/);
    if (dmyMatch) {
      const [, d, m, y] = dmyMatch;
      return `${d}/${m}/${y}`;
    }
  }
  const d = new Date(val);
  if (isNaN(d.getTime())) return String(val);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

function generateCommercialInvoiceHtml(data = {}) {
  const trk = String(data.trackingNumber || data.tracking || '').replace(/\s+/g, '');
  const trkFormatted = trk.length === 18 ? `${trk.slice(0, 2)} ${trk.slice(2, 5)} ${trk.slice(5, 8)} ${trk.slice(8, 10)} ${trk.slice(10, 14)} ${trk.slice(14)}` : (trk || 'PENDING ASSIGNMENT');
  
  const invoiceNum = data.invoiceNumber || data.orderRef || (trk ? ('INV-' + trk.slice(-8)) : ('INV-' + Date.now().toString().slice(-6)));
  const rawDate = data.invoiceDate || data.exportDate || data.bookingDate || data.createdAt;
  const invoiceDate = rawDate ? formatUkDate(rawDate) : formatUkDate(new Date());
  const currency = data.currency || 'GBP';
  const currencySymbol = currency === 'GBP' ? '£' : (currency === 'EUR' ? '€' : (currency === 'CHF' ? 'CHF ' : '$'));
  const usePva = !!(data.usePva || data.pva || data.dutyPaymentType === 'pva' || data.dutyPaymentType === 'receiver_pva');
  const isImportMode = data.mode === 'import' || usePva;
  const termsOfSale = (usePva
    ? ((data.termsOfSale || data.incoterms || 'DAP').toUpperCase() === 'DDP' ? 'DAP' : (data.termsOfSale || data.incoterms || 'DAP'))
    : (data.termsOfSale || data.incoterms || 'DDP')
  ).toUpperCase();
  const reasonForExport = (data.reasonForExport || (isImportMode ? 'COMMERCIAL IMPORT SALE' : 'RETURN OF GOODS (CUSTOMER RETURN)')).toUpperCase();
  
  const sender = data.sender || {};
  const receiver = data.receiver || {};

  const senderCountryIso = (sender.countryCode || (sender.country && sender.country.length === 2 ? sender.country : 'GB')).toUpperCase();
  const receiverCountryIso = (receiver.countryCode || (receiver.country && receiver.country.length === 2 ? receiver.country : 'GB')).toUpperCase();
  const isUkDestination = receiverCountryIso === 'GB';
  const isReturn = !isImportMode && (reasonForExport.includes('RETURN') || data.isReturn);

  const rawFreight = data.freight != null ? Number(data.freight) : (data.freightFee != null ? Number(data.freightFee) : (data.shippingFee != null ? Number(data.shippingFee) : (isReturn ? 25.00 : 0.00)));
  const freight = Number.isFinite(rawFreight) ? rawFreight : 0;

  const normalize8DigitHs = (code) => {
    if (!code) return '6204.6200';
    const str = String(code).trim();
    const digits = str.replace(/[^0-9]/g, '');
    if (digits.length === 6) {
      return digits.slice(0, 4) + '.' + digits.slice(4) + '00';
    }
    if (digits.length >= 8) {
      return digits.slice(0, 4) + '.' + digits.slice(4, 8);
    }
    if (str.includes('.') && digits.length >= 4) {
      const parts = str.split('.');
      const right = (parts[1] || '').padEnd(4, '0');
      return parts[0] + '.' + right.slice(0, 4);
    }
    return str;
  };

  const rawItems = Array.isArray(data.items) && data.items.length ? data.items : (
    Array.isArray(data.lineItems) && data.lineItems.length ? data.lineItems : [
      {
        description: data.description || (isReturn ? 'Returned Retail Merchandise' : 'Commercial Merchandise'),
        qty: 1,
        unitValue: Number(data.goodsValue || data.totalValue || 50.00),
        hsCode: data.hsCode || (isReturn ? '6204.6200' : '9905.0000'),
        sku: isReturn ? 'RET-1' : 'ITEM-1',
        origin: senderCountryIso,
        weight: Number(data.weight || 1.5),
      }
    ]
  );

  let subtotal = 0;
  let totalWeight = 0;
  const itemsHtml = rawItems.map((it, idx) => {
    const qty = Math.max(1, parseInt(it.qty || it.quantity, 10) || 1);
    const unitVal = Number(it.unitValue || it.value || 0.00);
    const lineTotal = qty * unitVal;
    subtotal += lineTotal;
    const itemWeight = Number(it.weight || 1.0);
    totalWeight += (itemWeight * qty);
    const hs = normalize8DigitHs(it.hsCode || it.tariffCode || '6204.6200');
    const originCountry = (it.originCountry || it.origin || senderCountryIso).toUpperCase();

    return `
      <tr style="border-bottom: 1px solid #e2e8f0; font-size: 12.5px;">
        <td style="padding: 10px 12px; font-weight: 700; color: #1e293b;">${idx + 1}</td>
        <td style="padding: 10px 12px; color: #0f172a;">
          <div style="font-weight: 700;">${escapeHtml(it.description || 'Returned Merchandise')}</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">SKU: ${escapeHtml(it.sku || it.partNumber || ('RET-' + (idx + 1)))} · Weight: ${itemWeight.toFixed(2)} kg</div>
        </td>
        <td style="padding: 10px 12px; font-family: monospace; font-size: 12px; font-weight: 700; color: #334155;">${escapeHtml(hs)}</td>
        <td style="padding: 10px 12px; text-align: center; font-weight: 700; color: #1e293b;">${escapeHtml(originCountry)}</td>
        <td style="padding: 10px 12px; text-align: center; font-weight: 700; color: #1e293b;">${qty} PCS</td>
        <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-weight: 600; color: #1e293b;">${currencySymbol}${unitVal.toFixed(2)}</td>
        <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-weight: 800; color: #0f172a;">${currencySymbol}${lineTotal.toFixed(2)}</td>
      </tr>
    `;
  }).join('');

  const importerName = receiver.company || receiver.name || 'Importer';
  const importerEori = String(receiver.eoriNumber || receiver.eori || '').trim();
  const importerVat = String(receiver.vatNumber || receiver.vat || '').trim();

  const reliefCodeLabel = isReturn
    ? (isUkDestination ? 'RGR CPC 61 23 F01 (Returned Goods Relief)' : 'Customer Return (Relief Claimed)')
    : (usePva ? 'PVA — HMRC CDS Method of Payment Code G' : 'Standard Commercial Export');

  const declarationStatementText = isReturn
    ? (isUkDestination
        ? 'I declare that the information contained in this invoice is true and correct and that the contents of this shipment are as stated above. The articles in this consignment are commercial goods being repatriated/returned to the United Kingdom under <b>Returned Goods Relief (RGR - UK CDS Customs Procedure Code 61 23 F01 / Notice 236)</b> for customer refund or repair, without alteration. Full relief from UK import duty and import VAT is claimed.'
        : 'I declare that the information contained in this invoice is true and correct and that the contents of this shipment are as stated above. The articles in this consignment are commercial goods being returned to the vendor for customer refund or repair, unaltered. Full customs duty and tax relief is claimed under international return provisions.')
    : (usePva
        ? `<b>POSTPONED VAT ACCOUNTING (PVA) INSTRUCTION:</b> Please clear UK Import VAT via <b>HMRC CDS using Method of Payment Code 'G' (Postponed VAT Accounting)</b> against Importer of Record <b>${escapeHtml(importerName)}</b>`
          + (importerEori ? ` · UK EORI: <b>${escapeHtml(importerEori)}</b>` : '')
          + (importerVat ? ` · UK VAT: <b>${escapeHtml(importerVat)}</b>` : '')
          + `. <b>DO NOT PAY, DISBURSE, OR COLLECT IMPORT VAT UPFRONT AT THE BORDER.</b> I declare that the information contained in this invoice is true and correct.`
        : 'I declare that the information contained in this invoice is true and correct and that the contents of this shipment are commercial goods sold under standard international commercial trade terms.');

  const pvaBannerHtml = usePva ? `
  <div style="background:#ecfdf5;border:2px solid #059669;border-left:6px solid #047857;border-radius:6px;padding:12px 16px;margin-bottom:18px;color:#064e3b;font-size:12px;line-height:1.5">
    <div style="font-weight:900;font-size:13px;text-transform:uppercase;letter-spacing:0.03em;color:#065f46;margin-bottom:4px">
      UK Customs Broker Instruction — Postponed VAT Accounting (PVA / CDS Code G)
    </div>
    <div>
      <b>Clear Import VAT to Importer's PVA Statement (HMRC CDS Method of Payment Code 'G').</b> Do <u>not</u> pay or charge Import VAT upfront.<br/>
      <b>Importer of Record:</b> ${escapeHtml(importerName)}
      ${importerEori ? ` &nbsp;|&nbsp; <b>UK EORI:</b> <span style="font-family:monospace;font-weight:900">${escapeHtml(importerEori)}</span>` : ''}
      ${importerVat ? ` &nbsp;|&nbsp; <b>UK VAT No:</b> <span style="font-family:monospace;font-weight:900">${escapeHtml(importerVat)}</span>` : ''}
      &nbsp;|&nbsp; <b>Incoterms:</b> ${escapeHtml(termsOfSale)} (Freight Prepaid)
    </div>
  </div>` : '';

  const termsDescription = usePva
    ? `${escapeHtml(termsOfSale)} (Freight Prepaid · Import VAT to Importer PVA)`
    : `${escapeHtml(termsOfSale)} (${termsOfSale === 'DDP' ? 'Duties Prepaid' : 'Duties Unpaid'})`;

  const freightBadgeLabel = usePva
    ? 'FREIGHT PREPAID (DAP / PVA)'
    : (termsOfSale === 'DDP' ? 'DDP PREPAID' : `${escapeHtml(termsOfSale)} FREIGHT`);

  const totalCustomsLabel = usePva
    ? `Total Declared Customs Value (${escapeHtml(termsOfSale)} / PVA Code G):`
    : (termsOfSale === 'DDP' ? 'Total Declared Customs Value (CIF / DDP):' : `Total Declared Customs Value (${escapeHtml(termsOfSale)}):`);

  const signatureCityCountry = [sender.city, sender.country || senderCountryIso].filter(Boolean).join(', ') || 'Export Point of Origin';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Commercial Invoice — ${trkFormatted}</title>
<style>
  @page {
    size: A4 portrait;
    margin: 12mm 15mm;
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #0f172a;
    background: #ffffff;
    margin: 0;
    padding: 20px;
    font-size: 13px;
    line-height: 1.45;
  }
  .invoice-container {
    max-width: 800px;
    margin: 0 auto;
    border: 1px solid #cbd5e1;
    padding: 28px 32px;
    background: #ffffff;
  }
  .header-table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 20px;
    border-bottom: 2px solid #0f172a;
    padding-bottom: 14px;
  }
  .doc-title {
    font-size: 22px;
    font-weight: 900;
    letter-spacing: -0.02em;
    color: #0f172a;
    text-transform: uppercase;
    margin: 0;
  }
  .doc-subtitle {
    font-size: 11px;
    color: #64748b;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin-top: 3px;
  }
  .parties-grid {
    display: table;
    width: 100%;
    margin-bottom: 20px;
    border-collapse: separate;
    border-spacing: 12px 0;
  }
  .party-col {
    display: table-cell;
    width: 50%;
    vertical-align: top;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 12px 16px;
  }
  .party-title {
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: #475569;
    border-bottom: 1px solid #cbd5e1;
    padding-bottom: 4px;
    margin-bottom: 8px;
  }
  .meta-table {
    width: 100%;
    border-collapse: collapse;
    background: #f1f5f9;
    border-radius: 6px;
    margin-bottom: 20px;
  }
  .meta-table td {
    padding: 8px 12px;
    font-size: 11.5px;
    border: 1px solid #e2e8f0;
  }
  .meta-label {
    font-weight: 800;
    color: #475569;
    text-transform: uppercase;
    font-size: 9.5px;
    letter-spacing: 0.05em;
  }
  .meta-val {
    font-weight: 700;
    color: #0f172a;
  }
  .items-table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 20px;
  }
  .items-table th {
    background: #1e293b;
    color: #ffffff;
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    padding: 9px 12px;
    text-align: left;
  }
  .declaration-box {
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-left: 4px solid #f59e0b;
    padding: 12px 16px;
    font-size: 11.5px;
    line-height: 1.5;
    color: #78350f;
    margin-bottom: 20px;
  }
  .signature-table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 24px;
    border-top: 1px dashed #cbd5e1;
    padding-top: 16px;
  }
  @media print {
    body { padding: 0; background: #fff; }
    .invoice-container { border: 0; padding: 0; max-width: 100%; }
    .no-print { display: none !important; }
  }
</style>
</head>
<body>

<div class="no-print" style="max-width:800px;margin:0 auto 16px;display:flex;align-items:center;justify-content:space-between;background:#121624;color:#fff;padding:12px 20px;border-radius:8px">
  <div style="font-weight:800;font-size:14px;display:flex;align-items:center;gap:8px">
    <span>📄</span> Export Commercial Invoice &amp; Customs Declaration
  </div>
  <div style="display:flex;gap:10px">
    <button onclick="window.print()" style="background:#1DFB9D;color:#121624;border:0;font-weight:800;padding:8px 18px;border-radius:6px;cursor:pointer;font-size:13px">
      🖨️ Print / Save as PDF
    </button>
  </div>
</div>

<div class="invoice-container">
  <table class="header-table">
    <tr>
      <td>
        <h1 class="doc-title">Commercial Invoice</h1>
        <div class="doc-subtitle">Official Commercial Invoice for Customs Clearance · International Goods Export</div>
      </td>
      <td style="text-align: right; vertical-align: bottom;">
        <div style="font-weight: 900; font-size: 15px; color: #0f172a; text-transform: uppercase;">${escapeHtml(receiver.company || receiver.name || 'Consignee')}</div>
        <div style="font-size: 11px; color: #64748b;">${isReturn ? 'Cross-Border Customer Return' : (usePva ? 'UK Import · Postponed VAT Accounting (PVA)' : 'Cross-Border International Consignment')}</div>
      </td>
    </tr>
  </table>

  ${pvaBannerHtml}

  <!-- Shipment & Customs Metadata -->
  <table class="meta-table">
    <tr>
      <td>
        <div class="meta-label">Invoice / Order Ref</div>
        <div class="meta-val">${escapeHtml(invoiceNum)}</div>
      </td>
      <td>
        <div class="meta-label">Date of Export</div>
        <div class="meta-val">${escapeHtml(invoiceDate)}</div>
      </td>
      <td>
        <div class="meta-label">UPS Tracking / AWB No.</div>
        <div class="meta-val" style="font-family: monospace; font-size: 13px; color: #0284c7;">${escapeHtml(trkFormatted)}</div>
      </td>
    </tr>
    <tr>
      <td>
        <div class="meta-label">Terms of Sale (Incoterms)</div>
        <div class="meta-val">${termsDescription}</div>
      </td>
      <td>
        <div class="meta-label">Reason for Export</div>
        <div class="meta-val">${escapeHtml(reasonForExport)}</div>
      </td>
      <td>
        <div class="meta-label">${usePva ? 'VAT Accounting / CDS Code' : 'Customs Relief Code'}</div>
        <div class="meta-val" style="color: #166534; font-weight: 800;">${escapeHtml(reliefCodeLabel)}</div>
      </td>
    </tr>
  </table>

  <!-- Parties Grid: Sender & Consignee -->
  <div class="parties-grid">
    <div class="party-col">
      <div class="party-title">1. Exporter / Sender (${isReturn ? 'Returning From' : 'Origin'})</div>
      <div style="font-weight: 800; font-size: 13.5px; color: #0f172a;">${escapeHtml(sender.company || sender.name || 'Private Individual')}</div>
      <div style="font-weight: 600; color: #334155;">Attn: ${escapeHtml(sender.name || 'Customer')}</div>
      <div style="margin-top: 4px; color: #475569;">
        ${escapeHtml(sender.line1 || '')}<br/>
        ${sender.line2 ? escapeHtml(sender.line2) + '<br/>' : ''}
        ${escapeHtml(sender.city || '')}${sender.state ? ', ' + escapeHtml(sender.state) : ''} ${escapeHtml(sender.postcode || '')}<br/>
        <b>${escapeHtml(sender.country || senderCountryIso)} (${senderCountryIso})</b>
      </div>
      <div style="margin-top: 6px; font-size: 11.5px; color: #64748b;">
        ${sender.phone ? 'Tel: ' + escapeHtml(sender.phone) + '<br/>' : ''}
        ${sender.email ? 'Email: ' + escapeHtml(sender.email) : ''}
      </div>
    </div>

    <div class="party-col">
      <div class="party-title">2. Consignee / Importer of Record (${isReturn ? 'Delivering To' : 'Destination'})</div>
      <div style="font-weight: 800; font-size: 13.5px; color: #0f172a;">${escapeHtml(receiver.company || receiver.name || 'Importer')}</div>
      <div style="font-weight: 600; color: #334155;">Attn: ${escapeHtml(receiver.name || receiver.company || 'Returns Department')}</div>
      <div style="margin-top: 4px; color: #475569;">
        ${escapeHtml(receiver.line1 || '')}<br/>
        ${receiver.line2 ? escapeHtml(receiver.line2) + '<br/>' : ''}
        ${escapeHtml(receiver.city || '')}${receiver.state ? ', ' + escapeHtml(receiver.state) : ''} ${escapeHtml(receiver.postcode || '')}<br/>
        <b>${escapeHtml(receiver.country || receiverCountryIso)} (${receiverCountryIso})</b>
      </div>
      <div style="margin-top: 6px; font-size: 11.5px; color: #047857; font-weight: 700;">
        ${receiver.eoriNumber ? (isUkDestination ? 'UK EORI: ' : 'EORI: ') + escapeHtml(receiver.eoriNumber) + '<br/>' : ''}
        ${receiver.vatNumber ? (isUkDestination ? 'UK VAT: ' : 'VAT: ') + escapeHtml(receiver.vatNumber) : ''}
      </div>
    </div>
  </div>

  <!-- Line Items Table -->
  <table class="items-table">
    <thead>
      <tr>
        <th style="width: 35px;">#</th>
        <th>Description of Goods</th>
        <th style="width: 100px;">Harmonised Code</th>
        <th style="width: 70px; text-align: center;">Origin</th>
        <th style="width: 65px; text-align: center;">Qty</th>
        <th style="width: 85px; text-align: right;">Unit Value</th>
        <th style="width: 90px; text-align: right;">Total (${currency})</th>
      </tr>
    </thead>
    <tbody>
      ${itemsHtml}
    </tbody>
    <tfoot>
      <tr style="border-top: 1px solid #cbd5e1; font-size: 12px; background: #fafafa;">
        <td colspan="4" style="padding: 7px 12px; text-align: right; color: #475569; font-weight: 700; text-transform: uppercase;">Subtotal (Commodity Value):</td>
        <td style="padding: 7px 12px; text-align: center; color: #64748b; font-weight: 700;">${rawItems.length} line${rawItems.length > 1 ? 's' : ''}</td>
        <td style="padding: 7px 12px; text-align: right; color: #64748b; font-weight: 700;">${totalWeight.toFixed(2)} kg</td>
        <td style="padding: 7px 12px; text-align: right; font-family: monospace; font-size: 13.5px; font-weight: 700; color: #0f172a;">${currencySymbol}${subtotal.toFixed(2)}</td>
      </tr>
      <tr style="font-size: 12px; background: #fafafa;">
        <td colspan="4" style="padding: 7px 12px; text-align: right; color: #475569; font-weight: 700; text-transform: uppercase;">Freight / International Transport Fee:</td>
        <td style="padding: 7px 12px; text-align: center; color: #166534; font-weight: 700; font-size: 11px;">${freightBadgeLabel}</td>
        <td style="padding: 7px 12px; text-align: right; color: #64748b;">—</td>
        <td style="padding: 7px 12px; text-align: right; font-family: monospace; font-size: 13.5px; font-weight: 700; color: #0f172a;">${currencySymbol}${freight.toFixed(2)}</td>
      </tr>
      <tr style="background: #f1f5f9; font-size: 13.5px; font-weight: 800; border-top: 2px solid #0f172a;">
        <td colspan="4" style="padding: 10px 12px; text-align: right; text-transform: uppercase; color: #0f172a;">${totalCustomsLabel}</td>
        <td style="padding: 10px 12px; text-align: center; color: #0f172a;">${rawItems.length} line${rawItems.length > 1 ? 's' : ''}</td>
        <td style="padding: 10px 12px; text-align: right; color: #0f172a;">${totalWeight.toFixed(2)} kg</td>
        <td style="padding: 10px 12px; text-align: right; font-family: monospace; font-size: 16px; font-weight: 900; color: #0f172a;">${currencySymbol}${(subtotal + freight).toFixed(2)}</td>
      </tr>
    </tfoot>
  </table>

  <!-- Official Customs Declaration & Returned Goods Relief Notice -->
  <div class="declaration-box">
    <b>DECLARATION / CUSTOMS STATEMENT:</b><br/>
    ${declarationStatementText}
  </div>

  <!-- Signatures & Authority -->
  <table class="signature-table">
    <tr>
      <td style="width: 60%; vertical-align: bottom;">
        <div style="font-size: 11.5px; color: #475569; line-height: 1.6;">
          <b>Carrier:</b> UPS (United Parcel Service)<br/>
          <b>Service:</b> UPS International Standard / Express Saver<br/>
          <b>EDI Status:</b> Electronically Attested &amp; Submitted
        </div>
      </td>
      <td style="width: 40%; vertical-align: bottom; text-align: right;">
        <div style="display: inline-block; text-align: left; width: 220px;">
          <div style="font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; margin-bottom: 40px;">
            Authorized Shipper Signature:
          </div>
          <div style="border-top: 1px solid #0f172a; padding-top: 4px; font-size: 11px; color: #334155;">
            <b>Date:</b> ${escapeHtml(invoiceDate)}<br/>
            <b>Location:</b> ${escapeHtml(signatureCityCountry)}
          </div>
        </div>
      </td>
    </tr>
  </table>
</div>

</body>
</html>`;
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m]));
}

const VAGUE_CUSTOMS_DESCRIPTIONS = new Set([
  'commercial merchandise',
  'merchandise',
  'commercial goods',
  'goods',
  'general goods',
  'general merchandise',
  'general cargo',
  'cargo',
  'freight',
  'items',
  'item',
  'parcel',
  'parcels',
  'package',
  'packages',
  'box',
  'boxes',
  'misc',
  'miscellaneous',
  'samples',
  'sample',
  'parts',
  'gift',
  'gifts',
  'n/a',
  'na',
  'tbc',
]);

function normalizeHsDigits(rawCode) {
  const digits = String(rawCode || '').replace(/[^0-9]/g, '');
  if (digits.length === 6) return digits + '00';
  if (digits.length >= 8) return digits.slice(0, 10);
  return digits;
}

function formatHsDisplay(rawCode) {
  const clean = normalizeHsDigits(rawCode);
  if (clean.length >= 8) return clean.slice(0, 4) + '.' + clean.slice(4, 6) + '.' + clean.slice(6);
  if (clean.length === 6) return clean.slice(0, 4) + '.' + clean.slice(4);
  return clean;
}

/**
 * Validates and normalizes structured customs line items per UPS Paperless EDI,
 * UK HMRC CDS, and EU ICS2 Release 3 item-level rules.
 */
function validateCustomsLineItems(rawItems, opts = {}) {
  const defaultOrigin = String(opts.defaultOrigin || 'GB').trim().toUpperCase().slice(0, 2) || 'GB';
  const allowEmpty = !!opts.allowEmpty;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    if (allowEmpty) return { ok: true, items: [], totalValue: 0, totalQty: 0, totalWeight: 0 };
    return { ok: false, error: 'At least one customs line item (description, HS code, quantity, and unit value) is required.' };
  }

  const normalized = [];
  let totalValue = 0;
  let totalQty = 0;
  let totalWeight = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const rowLabel = `Line item #${i + 1}`;
    const desc = String(it.description || it.name || '').replace(/\s+/g, ' ').trim();
    if (!desc || desc.length < 3) {
      return { ok: false, error: `${rowLabel}: Specific goods description is required (e.g. "Leather Shoulder Handbags" or "100% Cotton T-Shirts").` };
    }
    if (!opts.isReturn && VAGUE_CUSTOMS_DESCRIPTIONS.has(desc.toLowerCase())) {
      return {
        ok: false,
        error: `${rowLabel}: "${desc}" is rejected by UPS Brokerage, HMRC CDS & EU ICS2 as too vague. Please enter a clear product description (e.g. "Women's Leather Handbags").`,
      };
    }

    const hsDigits = normalizeHsDigits(it.hsCode || it.tariffCode || it.commodityCode || '');
    if (!hsDigits || hsDigits.length < 6) {
      return {
        ok: false,
        error: `${rowLabel} ("${desc.slice(0, 28)}"): A valid 6 to 10-digit HS / Commodity Code is required (e.g. 42022100 or 62046200).`,
      };
    }
    if (!opts.isReturn && (/^9905/.test(hsDigits) || /^9999/.test(hsDigits) || /^000000/.test(hsDigits))) {
      return {
        ok: false,
        error: `${rowLabel} ("${desc.slice(0, 28)}"): Dummy code "${hsDigits}" causes customs holds on HMRC CDS & EU ICS2. Please enter the real product HS / Commodity Code.`,
      };
    }

    const qty = parseInt(it.qty != null ? it.qty : it.quantity, 10);
    if (!Number.isFinite(qty) || qty < 1) {
      return { ok: false, error: `${rowLabel} ("${desc.slice(0, 28)}"): Quantity must be at least 1.` };
    }

    const unitValue = Number(it.unitValue != null ? it.unitValue : it.value);
    if (!Number.isFinite(unitValue) || unitValue <= 0) {
      return { ok: false, error: `${rowLabel} ("${desc.slice(0, 28)}"): Unit price / value must be greater than 0.` };
    }

    const rawOrigin = String(it.originCountry || it.origin || defaultOrigin).trim().toUpperCase();
    const originCountry = /^[A-Z]{2}$/.test(rawOrigin) ? rawOrigin : defaultOrigin;
    const uom = String(it.uom || 'PCS').trim().toUpperCase().slice(0, 3) || 'PCS';
    const sku = String(it.sku || it.partNumber || `ITEM-${i + 1}`).trim().slice(0, 35);
    const weight = Math.max(0.01, Number(it.weight) > 0 ? Number(it.weight) : 0.5);
    const lineTotal = Math.round(qty * unitValue * 100) / 100;

    totalQty += qty;
    totalValue = Math.round((totalValue + lineTotal) * 100) / 100;
    totalWeight = Math.round((totalWeight + weight * qty) * 1000) / 1000;

    normalized.push({
      description: desc.slice(0, 105),
      hsCode: hsDigits,
      originCountry,
      qty,
      uom,
      unitValue: Math.round(unitValue * 100) / 100,
      lineTotal,
      weight: Math.round(weight * 1000) / 1000,
      sku,
    });
  }

  return {
    ok: true,
    items: normalized,
    totalValue,
    totalQty,
    totalWeight,
  };
}

/**
 * Generates an official A4 Commercial Invoice & Line-Item Customs Declaration PDF Buffer
 * ready for immediate transmission to UPS Paperless Document API (FormType 002 / PushToImageRepository).
 */
function generateCommercialInvoicePdfBuffer(data = {}) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 36 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const trk = String(data.trackingNumber || data.tracking || '').trim();
      const allTrks = Array.isArray(data.trackingNumbers) && data.trackingNumbers.length
        ? [...new Set(data.trackingNumbers.filter(Boolean).map(String))]
        : (trk ? [trk] : []);
      const invoiceNum = String(data.invoiceNumber || data.orderRef || (trk ? ('INV-' + trk.slice(-8)) : ('INV-' + Date.now().toString().slice(-6)))).trim();
      const invoiceDate = formatUkDate(data.invoiceDate || data.createdAt || new Date());
      const currency = String(data.currency || 'GBP').toUpperCase();
      const sym = currency === 'GBP' ? '£' : (currency === 'EUR' ? '€' : (currency === 'USD' ? '$' : (currency + ' ')));
      const usePva = !!(data.usePva || data.pva || data.dutyPaymentType === 'pva' || data.dutyPaymentType === 'receiver_pva');
      const termsOfSale = String(usePva
        ? ((data.termsOfSale || data.incoterms || 'DAP').toUpperCase() === 'DDP' ? 'DAP' : (data.termsOfSale || data.incoterms || 'DAP'))
        : (data.termsOfSale || data.incoterms || 'DAP')
      ).toUpperCase();
      const reasonForExport = String(data.reasonForExport || 'COMMERCIAL SALE').toUpperCase();

      const sender = data.sender || {};
      const receiver = data.receiver || {};
      const senderIso = String(sender.countryCode || sender.country || 'GB').trim().toUpperCase().slice(0, 2) || 'GB';
      const importerName = String(data.importerLegalName || receiver.company || receiver.name || 'Importer').trim();
      const importerEori = String(data.ukEori || receiver.eoriNumber || receiver.eori || '').trim().toUpperCase();
      const importerVat = String(data.ukVat || receiver.vatNumber || receiver.vat || '').trim().toUpperCase();
      const senderTax = String(data.senderTaxId || sender.taxId || sender.vatNumber || '').trim();

      const rawItems = Array.isArray(data.lineItems) && data.lineItems.length
        ? data.lineItems
        : (Array.isArray(data.items) && data.items.length ? data.items : []);
      const items = rawItems.length ? rawItems : [{
        description: data.description || 'Commercial Goods',
        hsCode: data.hsCode || '62046200',
        originCountry: senderIso,
        qty: 1,
        uom: 'PCS',
        unitValue: Number(data.goodsValue || 0),
        weight: Number(data.weight || 1),
        sku: 'ITEM-1',
      }];

      const freight = Number.isFinite(Number(data.freight != null ? data.freight : data.freightFee))
        ? Number(data.freight != null ? data.freight : data.freightFee)
        : 0;
      const totalPackages = Math.max(1, parseInt(data.totalPackages || allTrks.length || 1, 10) || 1);
      const grossWeight = Number(data.grossWeight || data.weight || 0);

      const pageW = doc.page.width - 72; // 523.28pt
      const leftX = 36;

      // Top Header Bar
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(17)
        .text('COMMERCIAL INVOICE', leftX, 34, { width: 310 });
      doc.fillColor('#475569').font('Helvetica-Bold').fontSize(8.5)
        .text('INTERNATIONAL CUSTOMS & COMMODITY LINE-ITEM SCHEDULE', leftX, 54, { width: 320 });

      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9.5)
        .text(`Invoice No: ${invoiceNum}`, leftX + 310, 34, { width: pageW - 310, align: 'right' });
      doc.fillColor('#334155').font('Helvetica').fontSize(8.5)
        .text(`Invoice Date: ${invoiceDate}`, leftX + 310, 47, { width: pageW - 310, align: 'right' })
        .text(`UPS Master Waybill: ${trk || 'PENDING'}`, leftX + 310, 59, { width: pageW - 310, align: 'right' });

      doc.moveTo(leftX, 76).lineTo(leftX + pageW, 76).lineWidth(1.5).strokeColor('#0F172A').stroke();
      let curY = 84;

      // Optional PVA Broker Instruction Box
      if (usePva) {
        doc.save();
        doc.roundedRect(leftX, curY, pageW, 44, 4).fillAndStroke('#ECFDF5', '#059669');
        doc.fillColor('#065F46').font('Helvetica-Bold').fontSize(8.5)
          .text('UK CUSTOMS BROKER INSTRUCTION — POSTPONED VAT ACCOUNTING (PVA / HMRC CDS CODE G)', leftX + 10, curY + 7, { width: pageW - 20 });
        doc.fillColor('#064E3B').font('Helvetica').fontSize(8)
          .text(
            `Clear UK Import VAT to Importer's PVA Statement (CDS Method of Payment Code G). DO NOT collect or disburse Import VAT upfront.\nImporter of Record: ${importerName}` +
            (importerEori ? `   |   UK EORI: ${importerEori}` : '') +
            (importerVat ? `   |   UK VAT: ${importerVat}` : '') +
            `   |   Incoterms: ${termsOfSale}`,
            leftX + 10,
            curY + 19,
            { width: pageW - 20, lineGap: 1.5 }
          );
        doc.restore();
        curY += 52;
      }

      // Exporter & Importer Party Boxes
      const colW = (pageW - 12) / 2;
      const boxH = 92;
      doc.roundedRect(leftX, curY, colW, boxH, 4).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.roundedRect(leftX + colW + 12, curY, colW, boxH, 4).fillAndStroke('#F8FAFC', '#CBD5E1');

      // Left: Exporter / ShipFrom
      doc.fillColor('#475569').font('Helvetica-Bold').fontSize(7.5)
        .text('EXPORTER / SHIPPER (ORIGIN)', leftX + 10, curY + 8, { width: colW - 20 });
      const senderLines = [
        sender.company || sender.name || 'Exporter',
        (sender.company && sender.name && sender.name !== sender.company) ? `Attn: ${sender.name}` : '',
        [sender.line1, sender.line2].filter(Boolean).join(', '),
        [sender.city, sender.postcode, sender.country || senderIso].filter(Boolean).join(', '),
        [sender.phone ? `Tel: ${sender.phone}` : '', sender.email || ''].filter(Boolean).join(' · '),
        senderTax ? `Tax / EORI: ${senderTax}` : '',
      ].filter(Boolean);
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9)
        .text(senderLines[0] || 'Exporter', leftX + 10, curY + 20, { width: colW - 20 });
      doc.fillColor('#334155').font('Helvetica').fontSize(8)
        .text(senderLines.slice(1).join('\n'), leftX + 10, curY + 32, { width: colW - 20, lineGap: 1.5 });

      // Right: Importer of Record / Consignee / Sold To
      const rightX = leftX + colW + 12;
      doc.fillColor('#475569').font('Helvetica-Bold').fontSize(7.5)
        .text('IMPORTER OF RECORD / CONSIGNEE & SOLD TO', rightX + 10, curY + 8, { width: colW - 20 });
      const recvLines = [
        (receiver.name && receiver.name !== importerName) ? `Attn: ${receiver.name}` : '',
        [receiver.line1, receiver.line2].filter(Boolean).join(', '),
        [receiver.city, receiver.postcode, receiver.country || 'GB'].filter(Boolean).join(', '),
        [receiver.phone ? `Tel: ${receiver.phone}` : '', receiver.email || ''].filter(Boolean).join(' · '),
        [importerEori ? `EORI: ${importerEori}` : '', importerVat ? `VAT: ${importerVat}` : ''].filter(Boolean).join('   |   '),
      ].filter(Boolean);
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9)
        .text(importerName, rightX + 10, curY + 20, { width: colW - 20 });
      doc.fillColor('#334155').font('Helvetica').fontSize(8)
        .text(recvLines.join('\n'), rightX + 10, curY + 32, { width: colW - 20, lineGap: 1.5 });

      curY += boxH + 10;

      // Shipment Metadata Strip
      const customNoteText = String(data.customsNotes || '').trim();
      const metaBoxH = 26 + (allTrks.length > 1 ? 12 : 0) + (customNoteText ? 22 : 0);
      doc.roundedRect(leftX, curY, pageW, metaBoxH, 4).fillAndStroke('#F1F5F9', '#CBD5E1');
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8)
        .text(
          `Terms / Incoterms: ${termsOfSale}     |     Currency: ${currency}     |     Reason: ${reasonForExport}     |     Packages: ${totalPackages}` +
          (grossWeight > 0 ? `     |     Gross Wt: ${grossWeight.toFixed(2)} kg` : ''),
          leftX + 10,
          curY + 8,
          { width: pageW - 20 }
        );
      let metaInnerY = curY + 21;
      if (allTrks.length > 1) {
        doc.fillColor('#475569').font('Helvetica').fontSize(7.5)
          .text(`Consignment Piece Tracking #s: ${allTrks.join(', ')}`, leftX + 10, metaInnerY, { width: pageW - 20 });
        metaInnerY += 12;
      }
      if (customNoteText) {
        doc.fillColor('#334155').font('Helvetica').fontSize(7.3)
          .text(customNoteText, leftX + 10, metaInnerY, { width: pageW - 20 });
      }
      curY += metaBoxH + 8;

      // Line-Item Table Columns
      const cols = [
        { label: '#', w: 22, align: 'left' },
        { label: 'Description of Goods & SKU', w: 185, align: 'left' },
        { label: 'HS / Tariff Code', w: 78, align: 'left' },
        { label: 'Origin', w: 38, align: 'center' },
        { label: 'Net kg', w: 42, align: 'right' },
        { label: 'Qty', w: 44, align: 'right' },
        { label: `Unit (${currency})`, w: 54, align: 'right' },
        { label: `Total (${currency})`, w: 60, align: 'right' },
      ];

      const drawTableHeader = (y) => {
        doc.rect(leftX, y, pageW, 20).fill('#0F172A');
        let x = leftX;
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.5);
        cols.forEach((c) => {
          doc.text(c.label, x + 4, y + 6, { width: c.w - 8, align: c.align });
          x += c.w;
        });
        return y + 20;
      };

      curY = drawTableHeader(curY);

      let subtotal = 0;
      let totalNetWeight = 0;
      let totalUnits = 0;

      items.forEach((it, idx) => {
        const desc = String(it.description || it.name || 'Merchandise').trim();
        const sku = String(it.sku || it.partNumber || `ITEM-${idx + 1}`).trim();
        const hs = normalizeHsDigits(it.hsCode || it.tariffCode || '');
        const orig = String(it.originCountry || it.origin || senderIso).toUpperCase().slice(0, 2);
        const qty = Math.max(1, parseInt(it.qty != null ? it.qty : it.quantity, 10) || 1);
        const uom = String(it.uom || 'PCS').toUpperCase().slice(0, 3);
        const unitVal = Number(it.unitValue != null ? it.unitValue : it.value) || 0;
        const lineTotal = Math.round(qty * unitVal * 100) / 100;
        const unitWt = Math.max(0.01, Number(it.weight) > 0 ? Number(it.weight) : 0.5);
        const lineWt = unitWt * qty;

        subtotal += lineTotal;
        totalNetWeight += lineWt;
        totalUnits += qty;

        const descHeight = doc.font('Helvetica-Bold').fontSize(8.2).heightOfString(desc, { width: cols[1].w - 8 });
        const rowH = Math.max(26, descHeight + 16);

        if (curY + rowH > doc.page.height - 130) {
          doc.addPage();
          curY = drawTableHeader(36);
        }

        if (idx % 2 === 1) {
          doc.rect(leftX, curY, pageW, rowH).fill('#F8FAFC');
        }
        doc.moveTo(leftX, curY + rowH).lineTo(leftX + pageW, curY + rowH).lineWidth(0.5).strokeColor('#E2E8F0').stroke();

        let x = leftX;
        doc.fillColor('#334155').font('Helvetica-Bold').fontSize(8)
          .text(String(idx + 1), x + 4, curY + 6, { width: cols[0].w - 8, align: 'left' });
        x += cols[0].w;

        doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8.2)
          .text(desc, x + 4, curY + 5, { width: cols[1].w - 8, align: 'left' });
        doc.fillColor('#64748B').font('Helvetica').fontSize(7)
          .text(`SKU: ${sku}`, x + 4, curY + 6 + descHeight, { width: cols[1].w - 8, align: 'left' });
        x += cols[1].w;

        doc.fillColor('#0F172A').font('Courier-Bold').fontSize(8.2)
          .text(hs || '—', x + 4, curY + 6, { width: cols[2].w - 8, align: 'left' });
        x += cols[2].w;

        doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8)
          .text(orig, x + 4, curY + 6, { width: cols[3].w - 8, align: 'center' });
        x += cols[3].w;

        doc.fillColor('#334155').font('Helvetica').fontSize(8)
          .text(lineWt.toFixed(2), x + 4, curY + 6, { width: cols[4].w - 8, align: 'right' });
        x += cols[4].w;

        doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8)
          .text(`${qty} ${uom}`, x + 4, curY + 6, { width: cols[5].w - 8, align: 'right' });
        x += cols[5].w;

        doc.fillColor('#334155').font('Courier').fontSize(8)
          .text(`${sym}${unitVal.toFixed(2)}`, x + 4, curY + 6, { width: cols[6].w - 8, align: 'right' });
        x += cols[6].w;

        doc.fillColor('#0F172A').font('Courier-Bold').fontSize(8.2)
          .text(`${sym}${lineTotal.toFixed(2)}`, x + 4, curY + 6, { width: cols[7].w - 8, align: 'right' });

        curY += rowH;
      });

      if (curY + 135 > doc.page.height - 36) {
        doc.addPage();
        curY = 36;
      }

      // Totals Summary Block
      curY += 8;
      const totBoxX = leftX + pageW - 235;
      doc.roundedRect(totBoxX, curY, 235, 62, 4).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.fillColor('#475569').font('Helvetica').fontSize(8)
        .text(`Goods Subtotal (${totalUnits} units · ${totalNetWeight.toFixed(2)} kg net):`, totBoxX + 8, curY + 8, { width: 150 })
        .text('Freight / Transport Charges:', totBoxX + 8, curY + 22, { width: 150 });
      doc.fillColor('#0F172A').font('Courier-Bold').fontSize(8.5)
        .text(`${sym}${subtotal.toFixed(2)}`, totBoxX + 155, curY + 8, { width: 72, align: 'right' })
        .text(`${sym}${freight.toFixed(2)}`, totBoxX + 155, curY + 22, { width: 72, align: 'right' });
      doc.moveTo(totBoxX + 8, curY + 37).lineTo(totBoxX + 227, curY + 37).lineWidth(0.8).strokeColor('#0F172A').stroke();
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8.8)
        .text(`TOTAL (${termsOfSale} ${currency}):`, totBoxX + 8, curY + 43, { width: 140 });
      doc.fillColor('#0F172A').font('Courier-Bold').fontSize(10)
        .text(`${sym}${(subtotal + freight).toFixed(2)}`, totBoxX + 145, curY + 42, { width: 82, align: 'right' });

      curY += 74;

      // Signed Declaration Box
      const declText = usePva
        ? `POSTPONED VAT ACCOUNTING (PVA) DECLARATION: Clear UK Import VAT via HMRC CDS Method of Payment Code G against Importer of Record ${importerName} (${[importerEori ? 'EORI ' + importerEori : '', importerVat ? 'VAT ' + importerVat : ''].filter(Boolean).join(', ')}). Do not disburse or charge Import VAT upfront. I hereby declare that the information in this invoice and line-item commodity schedule is true and correct, and that all goods originate as stated.`
        : 'I hereby declare that the information contained in this commercial invoice and line-item commodity schedule is true and correct, and that the contents, HS commodity codes, quantities, values, and countries of origin of this consignment are accurately stated.';

      doc.roundedRect(leftX, curY, pageW, 56, 4).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(7.8)
        .text('DECLARATION & AUTHORIZED ATTESTATION', leftX + 10, curY + 7, { width: pageW - 20 });
      doc.fillColor('#334155').font('Helvetica').fontSize(7.5)
        .text(declText, leftX + 10, curY + 18, { width: pageW - 20, lineGap: 1.3 });

      curY += 66;
      doc.fillColor('#475569').font('Helvetica').fontSize(8)
        .text(`Authorized Signatory: ${sender.name || sender.company || importerName}`, leftX, curY)
        .text(`Date: ${invoiceDate}   |   Submitted Electronically via UPS Paperless Trade`, leftX + 240, curY, { width: pageW - 240, align: 'right' });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  generateCommercialInvoiceHtml,
  generateCommercialInvoicePdfBuffer,
  validateCustomsLineItems,
  normalizeHsDigits,
  formatHsDisplay,
  formatUkDate,
};
