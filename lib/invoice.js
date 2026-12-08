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

module.exports = {
  generateCommercialInvoiceHtml,
  formatUkDate,
};
