/**
 * INFINIX — Integrated Inventory & Pricing Software
 * Protected: Dual authentication (Stock Keeper & Admin)
 */
import { useState, useRef, useEffect, useCallback, useMemo } from "react";

// Browser Local Storage bridge
if (typeof window !== "undefined" && !window.storage) {
  window.storage = {
    get: async (k) => ({ value: localStorage.getItem(k) }),
    set: async (k, v) => localStorage.setItem(k, v),
  };
}

// ─── UTILITIES ────────────────────────────────────────────────────────────────
const pN = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const safeN = v => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const fmt = (n, dec = 2) => { try { return safeN(n).toLocaleString("en-IN", { minimumFractionDigits: dec, maximumFractionDigits: dec }); } catch { return safeN(n).toFixed(dec); } };
const fmtInt = n => { try { return Math.round(safeN(n)).toLocaleString("en-IN"); } catch { return String(Math.round(safeN(n))); } };
const uid = () => typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

const tokenise = s => (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").trim().split(/\s+/).filter(w => w.length >= 3);
const fuzzyScore = (a, b) => {
  const ta = tokenise(a), tb = tokenise(b);
  if (!ta.length || !tb.length) return 0;
  let hits = 0;
  ta.forEach(w => { if (tb.some(w2 => w2.includes(w) || w.includes(w2))) hits++; });
  return hits / Math.max(ta.length, tb.length);
};
const FUZZY_THRESHOLD = 0.38;
const fuzzyMatch = (a, b) => fuzzyScore(a, b) >= FUZZY_THRESHOLD;

// ─── PDF.js TEXT EXTRACTION (no AI, fully offline) ───────────────────────────
async function loadPdfJs() {
  if (window.pdfjsLib) return window.pdfjsLib;
  await new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
    s.onload = res; s.onerror = () => rej(new Error("PDF.js load failed"));
    document.head.appendChild(s);
  });
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  return window.pdfjsLib;
}

async function extractPdfText(file) {
  const pdfjsLib = await loadPdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let fullText = "";
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();
    const items = content.items.slice().sort((a, b) =>
      (b.transform[5] - a.transform[5]) || (a.transform[4] - b.transform[4])
    );
    const lines = [];
    let currentLine = [], lastY = null;
    items.forEach(item => {
      const y = Math.round(item.transform[5]);
      if (lastY !== null && Math.abs(y - lastY) > 3) {
        if (currentLine.length) lines.push(currentLine.map(i => i.str).join(" "));
        currentLine = [];
      }
      currentLine.push(item);
      lastY = y;
    });
    if (currentLine.length) lines.push(currentLine.map(i => i.str).join(" "));
    fullText += lines.join("\n") + "\n\n";
  }
  return fullText;
}

function parseBillText(text) {
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  let supplier = "", date = "", invoice = "";

  // 1. Extract Invoice No. and Date (supports same-line and next-line Tally formats)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextLine = lines[i + 1] || "";

    if (!invoice) {
      const m = line.match(/Invoice\s+No\.?\s*[:\-]?\s*([A-Z0-9\/\-]{4,})/i);
      if (m && !/^dated$/i.test(m[1])) {
        invoice = m[1].trim();
      } else if (/Invoice\s+No/i.test(line)) {
        const mNext = (line + " " + nextLine).match(/\b([A-Z]{2,}[\/\-]\d{2,4}[\/\-][A-Z0-9\/\-]+|\d+[\/\-]\d{2,4}[\/\-]\d+)\b/i);
        if (mNext) invoice = mNext[1].trim();
      }
    }

    if (!date) {
      const dRe = /\b(\d{1,2}[-\/\s](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\/\s]\d{2,4}|\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})\b/i;
      const m = line.match(dRe);
      if (m && (/dated|date/i.test(line) || (i > 0 && /dated|date/i.test(lines[i - 1])))) {
        date = m[1].trim();
      }
    }
  }

  // 2. Extract Supplier Name (skip jurisdiction, tax invoice headers, addresses)
  const headerSkipRe = /subject\s+to|jurisdiction|tax\s+invoice|original|duplicate|triplicate|bill\s+of\s+supply|cash\s+memo|delivery\s+challan|gstin|state|code|email|pan|bank|ifsc|a\/c|branch|invoice\s+no|buyer|consignee|despatch|dispatch|destination|terms\s+of/i;
  for (const line of lines) {
    if (!supplier && line.length > 3 && line.length < 80) {
      if (/[A-Z]{2,}/.test(line) &&
          !/\d{6}/.test(line) &&
          !headerSkipRe.test(line) &&
          !/road|peth|nagar|street|plot|shop|near|opp|behind|colony|taluka|dist/i.test(line)) {
        supplier = line
          .replace(/\[\d{4}[-–]\d{2,4}\]|\(\d{4}[-–]\d{2,4}\)/g, "")
          .replace(/[^a-zA-Z0-9\s.&,'-]/g, "")
          .trim();
        if (supplier.length < 3) supplier = "";
      }
    }
    if (supplier) break;
  }

  // 3. Extract Material Line Items ONLY
  const items = [];
  // Require unit to be preceded by a number (e.g., "1 kg", "500 gm") so company initials like "G. U. TRADERS" or "Invoice No." are never mistaken for units
  const qtyUnitRe = /\b\d+(?:\.\d+)?\s*(kg|kgs|gm|gms|g|gram|grams|ltr|litre|litres|lts|l|ml|mls|nos|pcs|pkt|pkts|box|boxes|bag|bags|btl|bottle|bottles|quintal|qtl|mt|ton|tons)\b/i;
  const unitMap = { kgs:"kg", gm:"g", gms:"g", gram:"g", grams:"g", ltr:"L", litre:"L", litres:"L", lts:"L", mls:"mL", nos:"pcs", pkts:"pkt", btl:"bottle", bottles:"bottle", qtl:"quintal", mt:"ton" };
  const skipRe = /^(cgst|sgst|igst|cess|total|sub[\s-]?total|grand|tax|discount|advance|balance|freight|round|net|amount|hsn|sac|description|particulars|narration|taxable|value|rate|e\.\s*&\s*o|rupees|declaration|we declare|authoris|signatory|computer generated|invoice shows|goods described|actual price|subject to|invoice no|dated|sl\s*no|sr\s*no)/i;
  const companySkipRe = /\b(traders|enterprises|agency|agencies|pharma|pharmaceuticals|ayurved|herbs|herbal|exports|imports|pvt|ltd|llp|corp|company|associates|industries|suppliers|distributors|jurisdiction|invoice)\b/i;

  for (const line of lines) {
    if (line.length < 5) continue;
    if (skipRe.test(line.trim())) continue;

    // Must have a number followed by a valid unit
    const unitMatch = line.match(qtyUnitRe);
    if (!unitMatch) continue;

    // Skip lines that look like invoice numbers or financial years (e.g. 2025-26 or 26-27/0698)
    if (/\b\d{4}\s*[-–]\s*\d{2,4}\b/.test(line)) continue;
    if (/[A-Z]{2,}\/\d{2}-\d{2}\//i.test(line)) continue;

    const nums = [];
    const numRe = /[\d,]+(?:\.\d+)?/g;
    let m;
    while ((m = numRe.exec(line)) !== null) {
      const val = parseFloat(m[0].replace(/,/g, ""));
      if (val > 0) nums.push({ val, idx: m.index, raw: m[0] });
    }
    if (nums.length < 2) continue;

    // Ignore 4-to-8 digit HSN codes when finding the start of quantity/rate/amount numbers
    const nonHsnNums = nums.filter(n => !(n.raw.length >= 4 && n.raw.length <= 8 && !n.raw.includes(".") && !n.raw.includes(",") && n.val >= 1000));
    const calcNums = nonHsnNums.length >= 2 ? nonHsnNums : nums;

    let qty = 0, rate = 0, amount = 0;
    if (calcNums.length >= 3) {
      qty    = calcNums[calcNums.length - 3].val;
      rate   = calcNums[calcNums.length - 2].val;
      amount = calcNums[calcNums.length - 1].val;
      if (qty > 0 && rate > 0 && amount > 0) {
        const expected = qty * rate;
        const err = Math.abs(expected - amount) / Math.max(amount, 1);
        if (err > 0.20 && calcNums.length >= 4) {
          qty    = calcNums[calcNums.length - 4].val;
          rate   = calcNums[calcNums.length - 3].val;
          amount = calcNums[calcNums.length - 2].val;
        }
      }
    } else {
      qty = calcNums[0].val;
      amount = calcNums[1].val;
      rate = qty > 0 ? parseFloat((amount / qty).toFixed(2)) : 0;
    }

    // Verify that Qty * Rate reasonably matches Amount (prevents random header numbers from passing)
    if (qty <= 0 || rate <= 0 || amount <= 0) continue;
    const mathErr = Math.abs((qty * rate) - amount) / Math.max(amount, 1);
    if (mathErr > 0.25) continue;

    // Extract material name before the first non-serial number
    const firstNonSerialIdx = (nums.length > 3 && nums[0].idx < 4 && nums[0].val <= 50) ? nums[1].idx : nums[0].idx;
    let namePart = line
      .slice(0, firstNonSerialIdx)
      .replace(/^\d{1,3}[\s.)\-]+/, "")
      .replace(/\b\d{4,8}\b/g, "")
      .replace(/[^a-zA-Z0-9\s\-()/]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!namePart || namePart.length < 3) continue;
    if (skipRe.test(namePart) || companySkipRe.test(namePart)) continue;
    if ((namePart.match(/[a-zA-Z]/g) || []).length < 3) continue;
    if (/\d{6}/.test(namePart)) continue;
    if (/road|peth|nagar|street|plot|gali|chowk|pune|mumbai|delhi|colony|near|opp|behind|sector|phase/i.test(namePart)) continue;

    const unit = unitMatch[1].toLowerCase();
    const normUnit = unitMap[unit] || unit;

    items.push({
      name:     namePart.slice(0, 80),
      quantity: qty,
      unit:     normUnit,
      rate:     parseFloat(rate.toFixed(2)),
      amount:   parseFloat(amount.toFixed(2)),
    });
  }

  let grandTotal = 0;
  for (const line of lines) {
    const m = line.match(/^total\s+[\d,.]+\s+(?:kg|g|l|ml|pcs|nos)?\s+([\d,]+(?:\.\d+)?)/i);
    if (m) { grandTotal = parseFloat(m[1].replace(/,/g, "")); break; }
    const m2 = line.match(/total.*?([\d,]+\.\d{2})$/i);
    if (m2 && !grandTotal) { grandTotal = parseFloat(m2[1].replace(/,/g, "")); }
  }

  return { supplier, date, invoice, items, grandTotal };
}


// ─── PDF FORMULA EXTRACTOR ───────────────────────────────────────────────────
// ─── FDA & STANDARD PDF FORMULA EXTRACTOR ────────────────────────────────────
// ─── FDA & STANDARD PDF FORMULA EXTRACTOR ────────────────────────────────────
function parseSingleFormulaBlock(text, currentMats = [], forcedName = null, prodCode = "") {
  const active = [], excipient = [], preservative = [], bhavna = [];
  const oil_base = [], oil_bhavna = [], oil_added = [];
  let tabletWeight = null, batchWeight = null, prodName = forcedName, prodType = null;

  const findRate = (name) => {
    if (!name || name.length < 3) return "";
    const clean = name.replace(/\(In\s*House\)/gi, "").replace(/\[.*?\]|\(.*?\)/g, "").trim();
    const m = currentMats.find(x => fuzzyMatch(x.name, clean) || fuzzyMatch(x.name, name));
    return m ? String(m.rate) : "";
  };

  // 1. Clean out FDA page footers, watermarks, and Domestic/Export tags
  const cleanText = text
    .replace(/Fee Payment\(s\)[\s\S]*?(?:Issue Date\s*\d{2}\/\d{2}\/\d{4}|1567)/gi, "\n")
    .replace(/This License\/Certificate is eSIGNED[\s\S]*?1567/gi, "\n")
    .replace(/FDA\s+MAHARASHTRA/gi, " ")
    .replace(/(?:Domestic|Export)\s*\(\s*IHS\s*\(\s*In\s*House\s*\)\s*\)/gi, " ");

  if (!prodName) {
    const nameMatch = cleanText.match(/(?:product\s*name|formula\s*for|name\s*of\s*product|brand\s*name)\s*[:\-]\s*([^\n\r;]+)/i);
    if (nameMatch) prodName = nameMatch[1].trim().slice(0, 60);
  }

  const headerCheck = (prodName || "") + " " + cleanText.slice(0, 250);
  if (/\b(taila|tailam|tail|thailam|tel|oil|liniment)\b/i.test(headerCheck) && !/\b(tablet|capsule)\b/i.test(prodName || "")) prodType = "Oil";
  else if (/\bcapsule/i.test(headerCheck)) prodType = "Capsule";
  else if (/\b(sachet|granule|churna|kalpa|powder|syrup|liquid|lotion|cream|ointment|wash|utane|chyavanprash)\b/i.test(headerCheck) && !/\b(tablet|vati)\b/i.test(prodName || "")) prodType = "Sachet";
  else prodType = "Tablet";

  const wtMatch = cleanText.match(/(?:tab(?:let)?\s*weight|capsule\s*weight|average\s*weight|-\s*\d+\s*mg\s*\/\s*tab(?:let)?|each\s+tablet\s+(?:contains\s+[^0-9\n]*?)?)[:\-\s]*([0-9]+(?:\.[0-9]+)?)\s*mg/i)
               || cleanText.match(/([0-9]+(?:\.[0-9]+)?)\s*mg\s*\/\s*tablet/i);
  if (wtMatch) tabletWeight = wtMatch[1];

  const batchMatch = cleanText.match(/(?:batch\s*(?:size|weight|volume|qty))\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)\s*(kg|l|ltr|litre)/i);
  if (batchMatch) batchWeight = batchMatch[1];

  const excipKeywords = /\b(dcp|talc|starch|lactose|mcc|microcrystalline|magnesium\s+stearate|mag\.?\s*stearate|sugar|syrup\s+base|flavored\s+syrup|cream\s+base|ointment\s+base|shampoo\s+base|face\s+wash|gel\s+base|base|flavour|flavor|fragrance|perfume|colour|color|approved\s+colour|excipient)\b/i;
  const preservKeywords = /\b(sodium\s+benzoate|nipagin|nipagen|nipasol|paraben|potassium\s+sorbate|preservative|mps|pps|citric\s+acid|aerosil|silicon\s+dioxide)\b/i;
  const bhavnaKeywords = /\b(bhavna|bhavana|bhavita|triturated|kwath|decoction|swaras|swarasa|ark|arka|kashaya|gomutra|water\s+for\s+decoction)\b/i;

  // 2. Strip out everything BEFORE the first ingredient bullet `- ` so the Product Name is NEVER glued to the 1st ingredient!
  let bodyText = cleanText;
  const compMatch = bodyText.match(/(?:COMPOSITION\s*(?:%W\/W)?\s*[:.,;]*|EACH\s+[0-9A-Z\s.]*(?:TABLET|CAPSULE|ML|G|GM|GR)[^:\n]*[:.,;]+|prepared\s+with\s*[,:.]*)/i);
  if (compMatch) {
    bodyText = bodyText.slice(compMatch.index + compMatch[0].length);
  } else {
    const firstDash = bodyText.search(/(?:^|\n|\s)-\s*[A-Za-z]/);
    if (firstDash !== -1) bodyText = bodyText.slice(firstDash);
  }

  // Ensure every `- Ingredient` starts on its own line even if PDF.js put two on the same Y coordinate
  bodyText = bodyText
    .replace(/\)\s+-\s*([A-Za-z])/g, ")\n- $1")
    .replace(/([,:;])\s+-\s*([A-Za-z])/g, "$1\n- $2");

  const rawLines = bodyText.split(/\n/).map(l => l.trim()).filter(Boolean);
  const mergedLines = [];
  for (const line of rawLines) {
    if (/^-\s*[A-Za-z0-9]/.test(line)) {
      mergedLines.push(line);
    } else if (mergedLines.length > 0) {
      mergedLines[mergedLines.length - 1] += " " + line;
    }
  }

  for (const line of mergedLines) {
    let cleanLine = line.replace(/^-\s*/, "").trim();
    if (!cleanLine) continue;

    const hasInHouse = /\(In\s*House\)/i.test(cleanLine);

    // Check if it's an explicit Bhavana line
    if (/^(?:\d+\s*[-\s]*)?(?:mix\s+)?bhavana/i.test(cleanLine)) {
      let bName = cleanLine
        .replace(/^(?:\d+\s*[-\s]*)?(?:mix\s+)?bhavana\s*(?:dravya)?\s*[:\-]?\s*/i, "")
        .replace(/\(In\s*House\)/gi, "")
        .replace(/\(Q\.?S\.?\s*(?:mg)?\)|\(\s*-\s*\)/gi, "")
        .replace(/\s+/g, " ").trim();
      if (bName.length >= 2) {
        const displayName = hasInHouse ? `${bName.slice(0, 65)} (In House)` : bName.slice(0, 75);
        bhavna.push({ id: uid(), name: displayName, qty: "Q.S.", unit: "Q.S.", rate: findRate(bName) });
      }
      continue;
    }

    // Split at (In House)
    const parts = cleanLine.split(/\(In\s*House\)/i);
    let rawName = parts[0].trim();
    let rawQtyPart = (parts.slice(1).join(" ") || "").trim();

    // Check if traditional qty/unit is written right before (In House), e.g., "- Bilwa saal [...] 5 Tola (In House) (-)"
    let preTradMatch = rawName.match(/(?:[-\s]+|\])([0-9]+(?:\.[0-9]+)?(?:\s+(?:Ardha|Pav|Chatak|Tola|Masha|Ser|Sera|Sher))*)\s*(Tola|Masha|Shan|Sera|Sher|Ser|Chatak|Prastha|Karsha|Ana|Parts?|Bhag)\s*$/i);
    let preTextTradMatch = !preTradMatch ? rawName.match(/[-\s]*(Sama\s*bhag(?:a)?|Equal\s*to\s*all|One\s*Part(?:\s*Each)?|Yathavashyak|Sarvasama|Chaturthaunsha|Twice\s*of\s*churnas|Ardh\s*karsha)\s*$/i) : null;

    // Clean the ingredient name while keeping botanical names and appending (In House)
    let cleanName = rawName
      .replace(/\[([^\]]*?)(?:;|Bhav(?:a)?prakash|Ayu\.?\s*Sara|A\.S\.S\.|Bharat\s*Bhaishajya)[^\]]*\]/gi, "[$1]")
      .replace(/\(([^)]*?)(?:;\vert{}Bhav(?:a)?prakash\vert{}Ayu\.?\s*Sara\vert{}A\.S\.S\.\vert{}Bharat\s*Bhaishajya)[^)]*\)/gi, "($1)")
      .replace(/\s+/g, " ")
      .trim();

    if (!cleanName || cleanName.length < 2) continue;

    // Determine exact Quantity and exact Unit from the PDF
    const qMatch = rawQtyPart.match(/\(\s*([0-9]+(?:\.[0-9]+)?)\s*(mg\vert{}g\vert{}gm\vert{}gms\vert{}gr\vert{}kg\vert{}ml\vert{}mL\vert{}lit\vert{}ltr\vert{}l\vert{}\%)\s*\.?\s*\)/i)
                || rawQtyPart.match(/([0-9]+(?:\.[0-9]+)?)\s*(mg|g|gm|gms|gr|kg|ml|mL|lit|ltr|l|%)/i);
    const isDash = /\(\s*-\s*\)/.test(rawQtyPart);
    const isQS   = /q\.?\s*s\.?/i.test(rawQtyPart) || /q\.?\s*s\.?/i.test(rawName);

    let qty = "", unit = "mg";

    if (qMatch) {
      qty = qMatch[1]; // Exact number from PDF (no multiplying % by 100!)
      const u = qMatch[2].toLowerCase();
      if (u === "mg") unit = "mg";
      else if (u === "g" || u === "gm" || u === "gms" || u === "gr") unit = "g";
      else if (u === "kg") unit = "kg";
      else if (u === "ml") unit = "mL";
      else if (u === "lit" || u === "ltr" || u === "l") unit = "L";
      else if (u === "%") unit = "%";
    } else if (preTradMatch) {
      qty = preTradMatch[1].trim();
      unit = preTradMatch[2].trim();
      // Remove the traditional quantity from the end of cleanName if we put it in the Qty/Unit box, OR keep (-) note if PDF had (-)
      cleanName = cleanName.replace(/(?:[-\s]+)?([0-9]+(?:\.[0-9]+)?(?:\s+(?:Ardha|Pav|Chatak|Tola|Masha|Ser|Sera|Sher))*)\s*(Tola|Masha|Shan|Sera|Sher|Ser|Chatak|Prastha|Karsha|Ana|Parts?|Bhag)\s*$/i, "").trim();
      if (isDash) unit = `${unit} (-)`;
    } else if (preTextTradMatch) {
      qty = "1";
      unit = isDash ? `${preTextTradMatch[1].trim()} (-)` : preTextTradMatch[1].trim();
      cleanName = cleanName.replace(/[-\s]*(Sama\s*bhag(?:a)?|Equal\s*to\s*all|One\s*Part(?:\s*Each)?|Yathavashyak|Sarvasama|Chaturthaunsha|Twice\s*of\s*churnas|Ardh\s*karsha)\s*$/i, "").trim();
    } else if (isQS) {
      qty = "Q.S.";
      unit = "Q.S.";
    } else if (isDash) {
      qty = "-";
      unit = "-";
    } else {
      continue;
    }

    const displayName = hasInHouse ? `${cleanName} (In House)` : cleanName;
    const rate = findRate(cleanName);

    if (prodType === "Oil") {
      if (/\b(taila|tailam|tail|tel|oil)\b/i.test(cleanName)) {
        oil_base.push({ id: uid(), name: displayName, qty, unit, rate });
      } else if (bhavnaKeywords.test(cleanName) || unit === "mL" || unit === "L") {
        oil_bhavna.push({ id: uid(), name: displayName, qty, unit, rate });
      } else {
        oil_added.push({ id: uid(), name: displayName, qty, unit, rate });
      }
      continue;
    }

    if (preservKeywords.test(cleanName)) {
      preservative.push({ id: uid(), name: displayName, qty, unit, rate });
    } else if (excipKeywords.test(cleanName) || isQS) {
      excipient.push({ id: uid(), name: displayName, qty, unit, rate });
    } else if (bhavnaKeywords.test(cleanName) || unit === "L") {
      bhavna.push({ id: uid(), name: displayName, qty, unit, rate });
    } else {
      active.push({ id: uid(), name: displayName, qty, unit, rate });
    }
  }

  if (!tabletWeight && active.length > 0 && prodType !== "Oil") {
    const sumMg = active.reduce((s, x) => s + (x.unit === "mg" ? (parseFloat(x.qty) || 0) : 0), 0);
    if (sumMg >= 50 && sumMg <= 1500) tabletWeight = String(Math.round(sumMg));
  }

  return {
    prodCode,
    prodName: prodName || "Imported Formula",
    prodType,
    tabletWeight,
    batchWeight,
    activeIngredients: active,
    excipientItems: excipient,
    preservativeItems: preservative,
    bhavnaItems: bhavna,
    oilBase: oil_base,
    oilBhavna: oil_bhavna,
    oilAdded: oil_added,
  };
}

async function extractFormulaFromPdf(file, currentMats = []) {
  const text = await extractPdfText(file);

  // Clean out FDA page headers/footers and Domestic/Export nested parens first
  const cleaned = text
    .replace(/Fee Payment\(s\)[\s\S]*?(?:Issue Date\s*\d{2}\/\d{2}\/\d{4}|1567)/gi, "\n")
    .replace(/This License\/Certificate is eSIGNED[\s\S]*?1567/gi, "\n")
    .replace(/(?:Domestic|Export)\s*\(\s*IHS\s*\(\s*In\s*House\s*\)\s*\)/gi, " ");

  const fdaSplitRe = /(?:^|\n)\s*(\d{1,3})\.\s*(?:(\d{6})\s+)?([^\n]+)/g;
  const matches = [...cleaned.matchAll(fdaSplitRe)];

  if (matches.length >= 2) {
    const parsedFormulas = [];
    for (let i = 0; i < matches.length; i++) {
      const startIdx = matches[i].index;
      const endIdx = i + 1 < matches.length ? matches[i + 1].index : cleaned.length;
      const blockText = cleaned.slice(startIdx, endIdx);

      const itemNum = matches[i][1];
      let code = matches[i][2] || "";
      if (!code) {
        const codeMatch = blockText.slice(0, 300).match(/\b(\d{6})\b/);
        if (codeMatch) code = codeMatch[1];
      }

      const headerChunk = blockText
        .slice(0, 300)
        .replace(/^\s*\d{1,3}\.\s*/, "")
        .replace(/\b\d{6}\b/, "")
        .replace(/(?:Domestic|Export)\s*\(\s*IHS\s*\(\s*In\s*House\s*\)\s*\)/gi, "")
        .replace(/\n+/g, " ");

      const slashParts = headerChunk.split("/").map(s => s.replace(/^[\s\-]+|[\s\-]+$/g, "").trim()).filter(Boolean);
      let rawProdName = slashParts[0] || `Product #${itemNum}`;
      if (/^(ayurvedic\s+proprietary.*|granthokta\s+ayurvedic.*|ayu\s+prop\s+med.*|shreeyash\s*)$/i.test(rawProdName) && slashParts[1]) {
        rawProdName = slashParts[1];
      }
      rawProdName = rawProdName
        .replace(/\[.*?\]|\(.*?\)/g, "")
        .replace(/^(?:Domestic|Export)\s*\)*\s*/i, "")
        .replace(/\s+/g, " ")
        .trim();

      const parsed = parseSingleFormulaBlock(blockText, currentMats, rawProdName, code);
      if (parsed.activeIngredients.length || parsed.excipientItems.length || parsed.preservativeItems.length || parsed.bhavnaItems.length || parsed.oilBase.length) {
        parsedFormulas.push(parsed);
      }
    }
    if (parsedFormulas.length > 0) return parsedFormulas;
  }

  const blocks = cleaned.split(/(?=(?:^|\n)\s*(?:product\s*name|formula\s*\d+|formulation\s*\d+)\s*[:\-])/i).map(b => b.trim()).filter(Boolean);
  return (blocks.length > 1 ? blocks : [cleaned])
    .map(b => parseSingleFormulaBlock(b, currentMats))
    .filter(f => f.activeIngredients.length || f.excipientItems.length || f.preservativeItems.length || f.bhavnaItems.length || f.oilBase.length);
}
const SK_MATS = "infinix_mats_v3", SK_FORMULAS = "infinix_formulas_v3";

const persist  = async (k, v) => { try { await window.storage?.set(k, JSON.stringify(v)); } catch {} };
const retrieve = async k => { try { const r = await window.storage?.get(k); return r?.value ? JSON.parse(r.value) : null; } catch { return null; } };

const ING_SECTIONS = [
  { key: "active",       label: "Active Ingredients",  color: "#00c8ff", hint: "Main therapeutic herbs · qty in mg per tablet/capsule",  perBatch: false },
  { key: "excipient",    label: "Excipients",           color: "#a78bfa", hint: "Binders · fillers · lubricants · qty per batch",         perBatch: true  },
  { key: "preservative", label: "Preservatives",        color: "#34d399", hint: "Antioxidants · antimicrobials · qty per batch",          perBatch: true  },
  { key: "bhavna",       label: "Bhavna Dravya",        color: "#f59e0b", hint: "Trituration liquid · qty per batch",                     perBatch: true  },
];

const OIL_ING_SECTIONS = [
  { key: "oil_base",   label: "Oils",              color: "#f59e0b", hint: "Base oils + added oils · qty in mL per batch", perBatch: true },
  { key: "oil_bhavna", label: "Bhavna / Kwath",    color: "#34d399", hint: "Decoction / herbal water · qty in mL per batch", perBatch: true },
  { key: "oil_added",  label: "Added Ingredients", color: "#a78bfa", hint: "Camphor, turpentine, wax etc. · g or mL per batch", perBatch: true },
];

const PACK_UNIT_OPTIONS = ["tablets", "capsules", "grams", "mL", "sachets"];
const PACK_COLORS = ["#00c8ff", "#10b981", "#a78bfa", "#f59e0b"];

const DEFAULT_MATS = [
  { id:"m01", name:"Ashwagandha Root Powder",   unit:"kg", stock:12,  minStock:5,  rate:480,  supplier:"Himalaya Herbs Co." },
  { id:"m02", name:"Brahmi Extract",             unit:"kg", stock:3,   minStock:8,  rate:1200, supplier:"Ayur Extracts Ltd." },
  { id:"m03", name:"Shatavari Powder",           unit:"kg", stock:7,   minStock:4,  rate:650,  supplier:"Himalaya Herbs Co." },
  { id:"m04", name:"Triphala Churna",            unit:"kg", stock:15,  minStock:6,  rate:320,  supplier:"Nature's Best" },
  { id:"m05", name:"Giloy Stem Powder",          unit:"kg", stock:2,   minStock:5,  rate:890,  supplier:"Ayur Extracts Ltd." },
  { id:"m06", name:"Turmeric Extract",           unit:"kg", stock:20,  minStock:10, rate:280,  supplier:"Nature's Best" },
  { id:"m07", name:"Neem Leaf Powder",           unit:"kg", stock:0,   minStock:4,  rate:310,  supplier:"GreenLeaf Suppliers" },
  { id:"m08", name:"Microcrystalline Cellulose", unit:"kg", stock:8,   minStock:5,  rate:380,  supplier:"ExciChem India" },
  { id:"m09", name:"Magnesium Stearate",         unit:"kg", stock:5,   minStock:3,  rate:620,  supplier:"ExciChem India" },
  { id:"m10", name:"Aerosil Silicon Dioxide",    unit:"kg", stock:3,   minStock:2,  rate:850,  supplier:"ExciChem India" },
  { id:"m11", name:"Sodium Benzoate",            unit:"kg", stock:2,   minStock:2,  rate:490,  supplier:"PreservaChem" },
  { id:"m12", name:"Tulsi Ark",                  unit:"L",  stock:10,  minStock:5,  rate:340,  supplier:"Ayur Extracts Ltd." },
  { id:"m13", name:"Ginger Root Powder",         unit:"kg", stock:1,   minStock:6,  rate:260,  supplier:"SpiceWorks India" },
  { id:"m14", name:"Amla Fruit Powder",          unit:"kg", stock:18,  minStock:8,  rate:390,  supplier:"Nature's Best" },
  { id:"m15", name:"Black Pepper Extract",       unit:"kg", stock:8,   minStock:4,  rate:480,  supplier:"SpiceWorks India" },
];

const DEFAULT_INGS = {
  active:       [{ id: uid(), name: "Ashwagandha Root Powder", qty: "300", rate: "480" }, { id: uid(), name: "Shatavari Powder", qty: "150", rate: "650" }],
  excipient:    [{ id: uid(), name: "Microcrystalline Cellulose", qty: "400", unit: "g", rate: "380" }, { id: uid(), name: "Magnesium Stearate", qty: "50", unit: "g", rate: "620" }],
  preservative: [{ id: uid(), name: "Aerosil Silicon Dioxide", qty: "30", unit: "g", rate: "850" }],
  bhavna:       [{ id: uid(), name: "Tulsi Ark", qty: "500", unit: "mL", rate: "340" }],
  oil_base:   [{ id: uid(), name: "Sesame Oil (Til Tel)", qty: "8000", unit: "mL", rate: "320" }],
  oil_bhavna: [{ id: uid(), name: "Ashwagandha Kwath", qty: "1000", unit: "mL", rate: "80" }],
  oil_added:  [{ id: uid(), name: "Camphor (Kapoor)", qty: "50", unit: "g", rate: "480" }],
};

const DEFAULT_PACK = [
  { id: "p1", label: "Pack A", packUnit: "tablets", size: "60",  container: "12", box: "3", label_c: "1.5", fill: "4",  active: true  },
  { id: "p2", label: "Pack B", packUnit: "tablets", size: "120", container: "18", box: "4", label_c: "1.5", fill: "5",  active: false },
  { id: "p3", label: "Pack C", packUnit: "grams",   size: "100", container: "8",  box: "2", label_c: "1",   fill: "3",  active: false },
  { id: "p4", label: "Pack D", packUnit: "tablets", size: "",    container: "",   box: "",  label_c: "",    fill: "",   active: false },
];

const NAV_ITEMS = [
  { id: 0, icon: "⊞", label: "Stock"       },
  { id: 1, icon: "↑", label: "Bill Upload" },
  { id: 2, icon: "⬡", label: "Formula Directory" },
  { id: 3, icon: "◫", label: "Packing"     },
  { id: 4, icon: "₹", label: "Costing"     },
  { id: 5, icon: "⎘", label: "Procurement" },
];

async function loadJsPDF() {
  if (window.jspdf?.jsPDF) return window.jspdf.jsPDF;
  await new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js";
    s.onload = res; s.onerror = () => rej(new Error("jsPDF load failed"));
    document.head.appendChild(s);
  });
  if (!window.jspdf?.jsPDF) throw new Error("jsPDF unavailable");
  return window.jspdf.jsPDF;
}

const pdfHdr = (doc, title, sub, W, P) => {
  doc.setFillColor(4, 8, 18); doc.rect(0, 0, W, 46, "F");
  doc.setFillColor(0, 180, 230); doc.rect(0, 44, W, 2, "F");
  doc.setFont("helvetica", "bold"); doc.setFontSize(20); doc.setTextColor(0, 200, 255);
  doc.text("INFINIX", P, 16);
  doc.setFontSize(8); doc.setTextColor(80, 150, 180); doc.text("Integrated Inventory & Pricing Software", P, 23);
  doc.setFontSize(11); doc.setTextColor(220, 230, 240); doc.text(title, P, 32);
  doc.setFontSize(7.5); doc.setTextColor(100, 130, 160); doc.text(sub.slice(0, 110), P, 40);
  return 52;
};
const pdfFtr = (doc, W, P) => {
  const pg = doc.getNumberOfPages();
  for (let i = 1; i <= pg; i++) {
    doc.setPage(i); doc.setFillColor(4, 8, 18); doc.rect(0, 287, W, 10, "F");
    doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(60, 90, 110);
    doc.text("INFINIX · Confidential", P, 293); doc.text(`${i}/${pg}`, W - 20, 293);
  }
};

async function buildProcurementPDF({ prodName, prodType, tabletWt, batchWt, totalTablets, totalBottles, cogPerBottle, mrpPerBottle, allIngredientsCalc, procureMats, orderQty, today }) {
  const jsPDF = await loadJsPDF();
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const W = 210, P = 14;
  let y = pdfHdr(doc, `PROCUREMENT — ${prodName} (${prodType})`, `Batch: ${fmtInt(totalTablets)} ${prodType}s | ${tabletWt}mg | ${batchWt}kg | Bottles: ${fmtInt(totalBottles)} | COGS: Rs.${fmt(cogPerBottle)}/btl | MRP: Rs.${fmt(mrpPerBottle)}/btl | ${today}`, W, P);

  const need = (h = 10) => { if (y + h > 280) { doc.addPage(); y = 14; } };
  const secH = (title, rgb) => { need(14); doc.setFillColor(...rgb); doc.rect(P, y, W - P * 2, 8, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(255, 255, 255); doc.text(title, P + 3, y + 5.5); y += 11; };
  const tH = (cols, labels) => { need(8); doc.setFillColor(16, 26, 46); doc.rect(P, y, W - P * 2, 7, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(7.5); doc.setTextColor(0, 200, 255); labels.forEach((h, i) => doc.text(String(h), cols[i] + 1, y + 5)); y += 8; };
  const tR = (cols, cells, even) => { need(8); doc.setFillColor(...(even ? [16, 22, 36] : [12, 16, 28])); doc.rect(P, y, W - P * 2, 7, "F"); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(200, 215, 230); cells.forEach((v, i) => doc.text(String(v ?? "-").slice(0, 28), cols[i] + 1, y + 5)); y += 7; };

  ING_SECTIONS.forEach(sec => {
    const items = allIngredientsCalc[sec.key] || [];
    if (!items.length) return;
    const rgb = sec.key === "active" ? [10, 70, 140] : sec.key === "excipient" ? [50, 30, 110] : sec.key === "preservative" ? [10, 80, 55] : [90, 55, 10];
    secH(`${sec.label.toUpperCase()} (${items.length})`, rgb);
    const ci = [P, 62, 88, 110, 134, 160];
    tH(ci, ["Ingredient", sec.perBatch ? "Qty/Batch" : "mg/tab", "Req.(kg)", "Rate(Rs./kg)", "Cost(Rs.)", "Status"]);
    items.forEach((x, i) => {
      const qtyDisplay = sec.perBatch ? `${x.qty} ${x.unit || ""}` : String(x.qty);
      tR(ci, [(x.name || "-").slice(0, 26), qtyDisplay, fmt(x.reqKg, 3), String(x.rate), fmt(x.cost, 0), x.inStockKg === null ? "N/A" : x.shortfall > 0 ? "⚠ ORDER" : "OK"], i % 2 === 0);
    });
    y += 4;
  });

  if (procureMats.length) {
    secH(`MATERIALS TO PROCURE (${procureMats.length})`, [160, 50, 10]);
    const cp = [P, 58, 82, 100, 116, 132, 150, 170];
    tH(cp, ["Material", "Supplier", "Stock", "Min", "Deficit", "Order Qty", "Rate", "Est.Cost"]);
    let total = 0;
    procureMats.forEach((m, i) => {
      const deficit = Math.max(0, m.minStock - m.stock), qty = pN(orderQty[m.id] ?? deficit * 2), cost = qty * m.rate; total += cost;
      tR(cp, [(m.name || "").slice(0, 20), (m.supplier || "").slice(0, 12), `${m.stock}${m.unit}`, `${m.minStock}${m.unit}`, `${deficit}${m.unit}`, `${qty}${m.unit}`, `${m.rate}`, cost.toLocaleString("en-IN")], i % 2 === 0);
    });
    need(10); doc.setFillColor(28, 18, 4); doc.rect(P, y, W - P * 2, 8, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(255, 180, 60);
    doc.text("TOTAL ESTIMATED PROCUREMENT COST", P + 3, y + 5.5); doc.text(`Rs. ${Math.round(total).toLocaleString("en-IN")}`, W - P - 38, y + 5.5); y += 12;
  }
  pdfFtr(doc, W, P);
  return URL.createObjectURL(doc.output("blob"));
}

async function buildCostingPDF({ prodName, prodType, tabletWt, batchWt, totalTablets, variantCalc, allIngredientsCalc, rawMatCost, totalProdCost, totalPackCost, totalCOGS, labour, mchCost, overhead, margin, gst, retMgn, cogPerBottle, mrpPerBottle, today }) {
  const jsPDF = await loadJsPDF();
  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
    encryption: {
      userPassword: "admin",
      ownerPassword: "admin",
      userPermissions: ["print", "modify", "copy", "annot-forms"]
    }
  });
  const W = 210, P = 14;
  let y = pdfHdr(doc, `COSTING SHEET — ${prodName} (${prodType})`, `Batch: ${fmtInt(totalTablets)} ${prodType}s | ${tabletWt}mg | ${batchWt}kg | ${today}`, W, P);

  const need = (h = 10) => { if (y + h > 280) { doc.addPage(); y = 14; } };
  const secH = (title, rgb) => { need(14); doc.setFillColor(...rgb); doc.rect(P, y, W - P * 2, 8, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(255, 255, 255); doc.text(title, P + 3, y + 5.5); y += 11; };
  const tH = (cols, labels) => { need(8); doc.setFillColor(16, 26, 46); doc.rect(P, y, W - P * 2, 7, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(7.5); doc.setTextColor(0, 200, 255); labels.forEach((h, i) => doc.text(String(h), cols[i] + 1, y + 5)); y += 8; };
  const tR = (cols, cells, even) => { need(8); doc.setFillColor(...(even ? [16, 22, 36] : [12, 16, 28])); doc.rect(P, y, W - P * 2, 7, "F"); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(200, 215, 230); cells.forEach((v, i) => doc.text(String(v ?? "-").slice(0, 30), cols[i] + 1, y + 5)); y += 7; };
  const sumR = (a, b, bold = false, rgb = [200, 215, 230]) => { need(8); doc.setFillColor(12, 18, 30); doc.rect(P, y, W - P * 2, 7, "F"); doc.setFont("helvetica", bold ? "bold" : "normal"); doc.setFontSize(8); doc.setTextColor(...rgb); doc.text(String(a), P + 2, y + 5); doc.text(String(b), W - P - 36, y + 5); y += 7; };

  ING_SECTIONS.forEach(sec => {
    const items = allIngredientsCalc[sec.key] || [];
    if (!items.length) return;
    const rgb = sec.key === "active" ? [10, 70, 140] : sec.key === "excipient" ? [50, 30, 110] : sec.key === "preservative" ? [10, 80, 55] : [90, 55, 10];
    secH(`${sec.label.toUpperCase()} COST`, rgb);
    const ci = [P, 78, 102, 126, 156];
    tH(ci, ["Ingredient", "Qty", "Req.(kg)", "Rate(Rs./kg)", "Cost(Rs.)"]);
    items.forEach((x, i) => tR(ci, [(x.name || "-").slice(0, 30), `${x.qty} ${x.unit || ""}`, fmt(x.reqKg, 3), String(x.rate), fmt(x.cost, 0)], i % 2 === 0));
    const secTotal = items.reduce((s, x) => s + safeN(x.cost), 0);
    sumR(`${sec.label} Total`, `Rs. ${fmt(secTotal, 0)}`, true, [0, 200, 255]);
    y += 4;
  });

  secH("COST SUMMARY", [10, 60, 120]);
  sumR("Total Raw Material Cost", `Rs. ${fmt(rawMatCost, 0)}`, true, [0, 200, 255]);
  sumR("Labour", `Rs. ${fmt(pN(labour), 0)}`);
  sumR("Machinery", `Rs. ${fmt(pN(mchCost), 0)}`);
  sumR("Overhead", `Rs. ${fmt(pN(overhead), 0)}`);
  sumR("Total Production Cost", `Rs. ${fmt(totalProdCost, 0)}`, true);
  sumR("Total Packaging Cost", `Rs. ${fmt(totalPackCost, 0)}`, true);
  need(12); doc.setFillColor(0, 50, 80); doc.rect(P, y, W - P * 2, 9, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.setTextColor(0, 220, 255);
  doc.text("TOTAL BATCH COGS", P + 2, y + 6.5); doc.text(`Rs. ${fmt(totalCOGS, 0)}`, W - P - 42, y + 6.5); y += 14;

  secH("PACK-WISE MRP", [10, 80, 30]);
  variantCalc.filter(v => v.active && v.size > 0).forEach(v => {
    const cog = v.bottles > 0 ? totalCOGS / v.bottles : 0;
    const wm = cog / (1 - pN(margin) / 100), wg = wm * (1 + pN(gst) / 100), mrp = wg / (1 - pN(retMgn) / 100);
    need(56); doc.setFillColor(10, 20, 40); doc.rect(P, y, W - P * 2, 8, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(0, 200, 255);
    doc.text(`${v.label} — ${v.displaySize} ${v.packUnit}/container | ${fmtInt(v.bottles)} containers`, P + 2, y + 5.5); y += 11;
    [["Pack Cost/Container", `Rs. ${fmt(v.packCost || 0)}`], ["Total Packaging", `Rs. ${fmt(v.totalPack || 0, 0)}`], ["COGS/Container", `Rs. ${fmt(cog)}`, true, [0, 200, 255]], [`After Margin (${margin}%)`, `Rs. ${fmt(wm)}`], [`After GST (${gst}%)`, `Rs. ${fmt(wg)}`], ["MRP/Container", `Rs. ${fmt(mrp)}`, true, [60, 220, 140]]].forEach(([a, b, bold, rgb]) => sumR(a, b, bold || false, rgb || [200, 215, 230]));
    y += 6;
  });

  pdfFtr(doc, W, P);
  return URL.createObjectURL(doc.output("blob"));
}

const Badge = ({ stock, minStock }) => {
  const s = stock === 0 ? { background: "#ef4444" } : stock < minStock ? { background: "#f59e0b" } : { background: "#10b981" };
  return <span style={{ ...s, color: "#fff", borderRadius: 20, padding: "2px 10px", fontSize: 10, fontWeight: 800, letterSpacing: 1, fontFamily: "monospace" }}>{stock === 0 ? "OUT" : stock < minStock ? "LOW" : "OK"}</span>;
};

const KPI = ({ label, value, color, sub }) => (
  <div style={{ background: "#0c1424", border: `1px solid ${color}22`, borderRadius: 7, padding: "10px 14px", textAlign: "center" }}>
    <div style={{ fontSize: 20, fontWeight: 800, color, lineHeight: 1, fontFamily: "'Rajdhani',sans-serif" }}>{value}</div>
    <div style={{ fontSize: 8, color: "#2a4558", textTransform: "uppercase", letterSpacing: 2, fontFamily: "monospace", marginTop: 2 }}>{label}</div>
    {sub && <div style={{ fontSize: 9, color: "#2a4558", marginTop: 1 }}>{sub}</div>}
  </div>
);

// ─── STOCK KEEPER PASSWORD GATE ──────────────────────────────────────────────
function StockKeeperGate({ onUnlock, onCancel }) {
  const [pwd, setPwd] = useState("");
  const [error, setError] = useState(false);

  const handleVerify = (e) => {
    if (e) e.preventDefault();
    if (pwd === "admin123" || pwd === "1234") {
      onUnlock();
    } else {
      setError(true);
      setPwd("");
    }
  };

  return (
    <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "60vh" }}>
      <form onSubmit={handleVerify} style={{ background: "#080e1a", border: "1px solid #00c8ff33", borderRadius: 10, padding: "30px 24px", maxWidth: 360, width: "100%", textAlign: "center", boxShadow: "0 8px 32px rgba(0,0,0,0.6)" }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", background: "#00c8ff18", border: "1px solid #00c8ff44", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 12px", fontSize: 22, color: "#00c8ff" }}>
          🔒
        </div>
        <div style={{ fontSize: 18, fontWeight: 800, color: "#fff", letterSpacing: 2, fontFamily: "'Rajdhani',sans-serif", textTransform: "uppercase" }}>
          Restricted Access
        </div>
        <div style={{ fontSize: 11, color: "#607b96", marginTop: 4, marginBottom: 20 }}>
          Please enter the <strong>Stock Keeper Password</strong> to continue
        </div>

        <input
          type="password"
          autoFocus
          placeholder="Stock Keeper Password…"
          value={pwd}
          onChange={(e) => { setPwd(e.target.value); setError(false); }}
          style={{ background: "#040810", border: `1px solid ${error ? "#ef4444" : "#0d1e36"}`, borderRadius: 6, padding: "10px 14px", color: "#fff", fontSize: 14, width: "100%", outline: "none", boxSizing: "border-box", textAlign: "center", fontFamily: "monospace", letterSpacing: 3, marginBottom: 8 }}
        />

        {error && (
          <div style={{ color: "#ef4444", fontSize: 11, fontFamily: "monospace", marginBottom: 12 }}>
            ⚠ Incorrect Stock Keeper Password
          </div>
        )}

        <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
          <button type="button" onClick={onCancel} style={{ flex: 1, background: "#0c1424", color: "#607b96", border: "1px solid #0d1e36", borderRadius: 6, padding: "9px 0", fontWeight: 700, cursor: "pointer", fontSize: 12, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 }}>
            Cancel
          </button>
          <button type="submit" style={{ flex: 1, background: "#00c8ff", color: "#040810", border: "none", borderRadius: 6, padding: "9px 0", fontWeight: 800, cursor: "pointer", fontSize: 12, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 }}>
            Unlock
          </button>
        </div>
        
      </form>
    </div>
  );
}

// ─── ADMIN PASSWORD GATE ──────────────────────────────────────────────
function AdminGate({ onUnlock, onCancel }) {
  const [pwd, setPwd] = useState("");
  const [error, setError] = useState(false);

  const handleVerify = (e) => {
    if (e) e.preventDefault();
    if (pwd === "6767") {
      onUnlock();
    } else {
      setError(true);
      setPwd("");
    }
  };

  return (
    <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "60vh" }}>
      <form onSubmit={handleVerify} style={{ background: "#080e1a", border: "1px solid #a78bfa33", borderRadius: 10, padding: "30px 24px", maxWidth: 360, width: "100%", textAlign: "center", boxShadow: "0 8px 32px rgba(0,0,0,0.6)" }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", background: "#a78bfa18", border: "1px solid #a78bfa44", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 12px", fontSize: 22, color: "#a78bfa" }}>
          👑
        </div>
        <div style={{ fontSize: 18, fontWeight: 800, color: "#fff", letterSpacing: 2, fontFamily: "'Rajdhani',sans-serif", textTransform: "uppercase" }}>
          Admin Access Only
        </div>
        <div style={{ fontSize: 11, color: "#607b96", marginTop: 4, marginBottom: 20 }}>
          Please enter the <strong>Admin Password</strong> to continue
        </div>

        <input
          type="password"
          autoFocus
          placeholder="Admin Password…"
          value={pwd}
          onChange={(e) => { setPwd(e.target.value); setError(false); }}
          style={{ background: "#040810", border: `1px solid ${error ? "#ef4444" : "#0d1e36"}`, borderRadius: 6, padding: "10px 14px", color: "#fff", fontSize: 14, width: "100%", outline: "none", boxSizing: "border-box", textAlign: "center", fontFamily: "monospace", letterSpacing: 3, marginBottom: 8 }}
        />

        {error && (
          <div style={{ color: "#ef4444", fontSize: 11, fontFamily: "monospace", marginBottom: 12 }}>
            ⚠ Incorrect Admin Password
          </div>
        )}

        <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
          <button type="button" onClick={onCancel} style={{ flex: 1, background: "#0c1424", color: "#607b96", border: "1px solid #0d1e36", borderRadius: 6, padding: "9px 0", fontWeight: 700, cursor: "pointer", fontSize: 12, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 }}>
            Cancel
          </button>
          <button type="submit" style={{ flex: 1, background: "#a78bfa", color: "#040810", border: "none", borderRadius: 6, padding: "9px 0", fontWeight: 800, cursor: "pointer", fontSize: 12, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 }}>
            Unlock
          </button>
        </div>
      </form>
    </div>
  );
}

function LoadingScreen({ onDone }) {
  const [pct, setPct] = useState(0);
  const steps = ["Initialising…", "Loading stock…", "Restoring formulas…", "Calibrating…", "Ready"];
  useEffect(() => {
    const t = setInterval(() => {
      setPct(p => {
        const n = p + Math.random() * 7 + 2;
        if (n >= 100) { clearInterval(t); setTimeout(onDone, 500); return 100; }
        return n;
      });
    }, 100);
    return () => clearInterval(t);
  }, [onDone]);
  const step = steps[Math.min(Math.floor(pct / 25), steps.length - 1)];
  return (
    <div style={{ position: "fixed", inset: 0, background: "#04080f", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", zIndex: 99999 }}>
      <link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@400;500;600;700&display=swap" rel="stylesheet" />
      <style>{`@keyframes orb{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}@keyframes orbR{0%{transform:rotate(360deg)}100%{transform:rotate(0)}}`}</style>
      <div style={{ position: "relative", width: 160, height: 160, marginBottom: 32 }}>
        {[0, 1, 2].map(i => <div key={i} style={{ position: "absolute", inset: i * 20, border: `1px solid #00c8ff${i === 0 ? "44" : i === 1 ? "22" : "11"}`, borderRadius: "50%", animation: `${i % 2 === 0 ? "orb" : "orbR"} ${7 + i * 3}s linear infinite` }} />)}
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 36, color: "#00c8ff", fontFamily: "'Rajdhani',sans-serif", fontWeight: 700 }}>∞</div>
      </div>
      <div style={{ fontFamily: "'Rajdhani',sans-serif", fontSize: 30, fontWeight: 700, color: "#fff", letterSpacing: 8, marginBottom: 4 }}>INFINIX</div>
      <div style={{ fontSize: 10, color: "#1a3a50", letterSpacing: 4, marginBottom: 30, fontFamily: "'Rajdhani',sans-serif" }}>INTEGRATED INVENTORY & PRICING SOFTWARE</div>
      <div style={{ width: 300, height: 3, background: "#061020", borderRadius: 2, overflow: "hidden", marginBottom: 12 }}>
        <div style={{ height: "100%", width: `${pct}%`, background: "linear-gradient(90deg,#004488,#00c8ff)", transition: "width 0.08s linear" }} />
      </div>
      <div style={{ fontSize: 10, color: "#1a3a50", fontFamily: "monospace", letterSpacing: 2 }}>{step}</div>
      <div style={{ fontSize: 9, color: "#0a1a28", fontFamily: "monospace", marginTop: 4 }}>{Math.round(pct)}%</div>
    </div>
  );
}

function PackVariantCard({ v, vc, isPrimary, color, prodType, updVariant }) {
  const cardStyle = { background: "#080e1a", border: `1px solid ${v.active ? color + "44" : "#0d1e36"}`, borderRadius: 8, padding: 14, opacity: v.active ? 1 : 0.55 };
  const inpStyle = { background: "#040810", border: "1px solid #0d1e36", borderRadius: 5, padding: "6px 10px", color: "#b8ccd8", fontSize: 12, width: "100%", outline: "none", boxSizing: "border-box", fontFamily: "'Rajdhani',sans-serif" };
  const inpSmStyle = { ...inpStyle, fontSize: 11, padding: "4px 7px" };
  const lblStyle = { fontSize: 9, color: "#2a4558", textTransform: "uppercase", letterSpacing: 2, fontFamily: "monospace", marginBottom: 3, display: "block" };
  const smInpNameStyle = { ...inpStyle, background: "transparent", border: "none", padding: 0, fontSize: 13, fontWeight: 700, color, width: 90 };

  return (
    <div style={cardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <div style={{ width: 8, height: 8, borderRadius: "50%", background: v.active ? color : "#333", flexShrink: 0 }} />
        <input style={smInpNameStyle} value={v.label} onChange={e => updVariant(v.id, "label", e.target.value)} />
        <label style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 9, color: "#2a4558", fontFamily: "monospace" }}>
          <input type="checkbox" checked={v.active} onChange={e => updVariant(v.id, "active", e.target.checked)} style={{ accentColor: color }} />
          {v.active ? "ON" : "OFF"}
        </label>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <div>
          <span style={lblStyle}>Pack Unit</span>
          <select style={inpStyle} value={v.packUnit} onChange={e => updVariant(v.id, "packUnit", e.target.value)}>
            {PACK_UNIT_OPTIONS.map(u => <option key={u}>{u}</option>)}
          </select>
        </div>
        <div>
          <span style={lblStyle}>Qty per Container</span>
          <input type="number" style={inpStyle} value={v.size} onChange={e => updVariant(v.id, "size", e.target.value)} placeholder="e.g. 60, 100, 500" />
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, marginBottom: 8 }}>
        {[["Container (Rs.)", "container"], ["Box/Carton (Rs.)", "box"], ["Label (Rs.)", "label_c"], ["Fill & Pack (Rs.)", "fill"]].map(([lbl2, key]) => (
          <div key={key}>
            <span style={lblStyle}>{lbl2}</span>
            <input type="number" style={inpSmStyle} value={v[key]} onChange={e => updVariant(v.id, key, e.target.value)} placeholder="0" />
          </div>
        ))}
      </div>

      {v.active && pN(v.size) > 0 && (
        <div style={{ background: "#0c1424", borderRadius: 5, padding: "8px 10px", borderLeft: `3px solid ${color}` }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
            {[
              ["Containers",  fmtInt(vc?.bottles || 0)],
              ["Leftover",    vc?.leftover > 0 ? `${fmtInt(vc.leftover)} units` : "None"],
              ["Cost/Cont.",  `Rs.${fmt(vc?.packCost || 0)}`],
              ["Total Pack",  `Rs.${fmt(vc?.totalPack || 0, 0)}`],
            ].map(([lbl3, val]) => (
              <div key={lbl3}>
                <div style={{ fontSize: 7, color: "#2a4558", fontFamily: "monospace", textTransform: "uppercase", letterSpacing: 1 }}>{lbl3}</div>
                <div style={{ fontSize: 13, fontWeight: 700, color, fontFamily: "'Rajdhani',sans-serif" }}>{val}</div>
              </div>
            ))}
          </div>
          {isPrimary && <div style={{ marginTop: 4, fontSize: 8, color: "#2a4558", fontFamily: "monospace" }}>★ PRIMARY — used for costing</div>}
        </div>
      )}
    </div>
  );
}

function IngredientSection({ secDef, items, calcs, onAdd, onUpdate, onDelete }) {
  const secCost = calcs.reduce((s, x) => s + safeN(x.cost), 0);
  const inpBase = { background: "#040810", border: "1px solid #0d1e36", borderRadius: 5, padding: "6px 10px", color: "#b8ccd8", fontSize: 12, outline: "none", boxSizing: "border-box", fontFamily: "'Rajdhani',sans-serif" };
  const STD_UNITS = ["mg", "g", "kg", "%", "mL", "L", "Q.S.", "-"];

  return (
    <div style={{ background: "#080e1a", border: `1px solid ${secDef.color}22`, borderRadius: 8, padding: 14, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: secDef.color, letterSpacing: 2, textTransform: "uppercase", fontFamily: "'Rajdhani',sans-serif" }}>{secDef.label}</div>
          <div style={{ fontSize: 9, color: "#2a4558", fontFamily: "monospace" }}>{secDef.hint}</div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ fontFamily: "monospace", fontSize: 11, color: secDef.color, fontWeight: 700 }}>Rs.{fmt(secCost, 0)}</span>
          <button
            style={{ background: `${secDef.color}22`, color: secDef.color, border: `1px solid ${secDef.color}44`, borderRadius: 5, padding: "4px 10px", fontSize: 10, cursor: "pointer", fontWeight: 700, fontFamily: "'Rajdhani',sans-serif" }}
            onClick={onAdd}>+ Add</button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 140px 96px 76px 76px 22px", gap: 6, marginBottom: 5, padding: "0 4px" }}>
        {["Ingredient Name", "Qty & Unit", "Rate (Rs./kg)", "Req. (kg)", "Cost (Rs.)", ""].map(h => (
          <span key={h} style={{ fontSize: 8, color: "#2a4558", fontFamily: "monospace", textTransform: "uppercase", letterSpacing: 1 }}>{h}</span>
        ))}
      </div>

      {items.length === 0 && (
        <div style={{ fontSize: 10, color: "#2a4558", fontFamily: "monospace", padding: "5px 4px", fontStyle: "italic" }}>No items — click + Add</div>
      )}

      {items.map(ing => {
        const calc = calcs.find(x => x.id === ing.id);
        const curUnit = ing.unit || (secDef.perBatch ? "g" : "mg");
        const unitOptions = STD_UNITS.includes(curUnit) ? STD_UNITS : [curUnit, ...STD_UNITS];
        return (
          <div key={ing.id} style={{ display: "grid", gridTemplateColumns: "1fr 140px 96px 76px 76px 22px", gap: 6, marginBottom: 5, alignItems: "center", background: "#0c1424", borderRadius: 5, padding: "5px 8px" }}>
            <input
              style={{ ...inpBase, width: "100%", fontSize: 11, padding: "4px 8px" }}
              placeholder="Enter ingredient name…"
              value={ing.name}
              onChange={e => onUpdate(ing.id, "name", e.target.value)}
            />
            <div style={{ display: "flex", gap: 3 }}>
              <input type="text" style={{ ...inpBase, flex: 1, fontSize: 11, padding: "4px 5px", textAlign: "center", minWidth: 0 }}
                value={ing.qty} onChange={e => onUpdate(ing.id, "qty", e.target.value)} placeholder="0" />
              <select style={{ ...inpBase, width: 64, fontSize: 10, padding: "4px 2px", color: "#00c8ff", fontWeight: 700 }}
                value={curUnit} onChange={e => onUpdate(ing.id, "unit", e.target.value)}>
                {unitOptions.map(u => <option key={u} value={u}>{u}</option>)}
              </select>
            </div>
            <input type="number" style={{ ...inpBase, width: "100%", fontSize: 11, padding: "4px 6px" }}
              value={ing.rate} onChange={e => onUpdate(ing.id, "rate", e.target.value)} placeholder="Rs./kg" />
            <span style={{ fontSize: 11, color: "#10b981", fontFamily: "monospace" }}>{calc && calc.reqKg > 0 ? fmt(calc.reqKg, 3) : "—"}</span>
            <span style={{ fontSize: 11, color: "#f59e0b", fontFamily: "monospace" }}>{calc && pN(ing.rate) > 0 ? fmt(calc.cost, 0) : "—"}</span>
            <button style={{ background: "transparent", border: "none", color: "#ef4444", cursor: "pointer", fontSize: 13, lineHeight: 1 }} onClick={() => onDelete(ing.id)}>✕</button>
          </div>
        );
      })}
    </div>
  );
}
export default function App() {
  const [loading,  setLoading]  = useState(true);
  const [tab,      setTab]      = useState(0);
  const [toast,    setToast]    = useState(null);
  const toastRef = useRef(null);

  const [isStockKeeperUnlocked, setIsStockKeeperUnlocked] = useState(false);
  const [isAdminUnlocked, setIsAdminUnlocked] = useState(false);

  const showToast = useCallback((msg, color = "#10b981") => {
    if (toastRef.current) clearTimeout(toastRef.current);
    setToast({ msg, color });
    toastRef.current = setTimeout(() => setToast(null), 3500);
  }, []);

  const matsRef = useRef(DEFAULT_MATS);
  const [mats, _setMats] = useState(DEFAULT_MATS);
  const setMats = useCallback(u => {
    _setMats(prev => { const n = typeof u === "function" ? u(prev) : u; matsRef.current = n; persist(SK_MATS, n); return n; });
  }, []);
  const [search,     setSearch]     = useState("");
  const [fSt,        setFSt]        = useState("all");
  const [editRow,    setEditRow]    = useState(null);
  const [showAdd,    setShowAdd]    = useState(false);
  const [newMat,     setNewMat]     = useState({ name: "", unit: "kg", stock: "", minStock: "", rate: "", supplier: "" });
  const [confirmDel, setConfirmDel] = useState(null);

  const [billMeta,     setBillMeta]     = useState({ supplier: "", date: "", invoice: "" });
  const [billItems,    setBillItems]    = useState([]);
  const [billLoading,  setBillLoading]  = useState(false);
  const [billFileName, setBillFileName] = useState("");
  const [billError,    setBillError]    = useState("");
  const [applyResult,  setApplyResult]  = useState(null);
  const [billRawText,  setBillRawText]  = useState("");
  const [billGrandTotal, setBillGrandTotal] = useState(0);
  const fileRef = useRef();

  const [prodName,    setProdName]    = useState("Ashwagandha Plus");
  const [prodType,    setProdType]    = useState("Capsule");
  const [tabletWt,    setTabletWt]    = useState("500");
  const [batchWt,     setBatchWt]     = useState("10");
  const [overRun,     setOverRun]     = useState("2");
  const [ingredients, setIngredients] = useState(DEFAULT_INGS);

  const [savedFormulas,  setSavedFormulas]  = useState([]);
  const [showFormulas,   setShowFormulas]   = useState(false);
const [formulaSearch,  setFormulaSearch]  = useState("");
  const [formulaNameInp, setFormulaNameInp] = useState("");
  const [wordLoading, setWordLoading] = useState(false);
  const [wordError,   setWordError]   = useState("");
  const wordRef = useRef();

  const [packVariants, setPackVariants] = useState(DEFAULT_PACK);
  const updVariant = useCallback((id, key, val) => setPackVariants(p => p.map(v => v.id === id ? { ...v, [key]: val } : v)), []);

  const [labour,   setLabour]   = useState("8000");
  const [mchCost,  setMchCost]  = useState("5000");
  const [overhead, setOverhead] = useState("3000");
  const [margin,   setMargin]   = useState("35");
  const [gst,      setGst]      = useState("12");
  const [retMgn,   setRetMgn]   = useState("20");
  const [approved, setApproved] = useState(false);
  const [orderQty, setOrderQty] = useState({});

  const [procPdfUrl,  setProcPdfUrl]  = useState(null);
  const [costPdfUrl,  setCostPdfUrl]  = useState(null);
  const [procPdfLoad, setProcPdfLoad] = useState(false);
  const [costPdfLoad, setCostPdfLoad] = useState(false);
  const procRef = useRef(null), costRef = useRef(null);

  const today = useMemo(() => new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }), []);

  useEffect(() => {
    (async () => {
      const sm = await retrieve(SK_MATS); if (Array.isArray(sm) && sm.length) { matsRef.current = sm; _setMats(sm); }
      const sf = await retrieve(SK_FORMULAS); if (Array.isArray(sf)) setSavedFormulas(sf);
    })();
  }, []);

  const tabletWtN = pN(tabletWt), batchWtN = pN(batchWt), overRunN = pN(overRun);
  const totalTablets = useMemo(() => {
    if (prodType === "Oil") return Math.floor(batchWtN * 1000);
    return tabletWtN > 0 ? Math.floor(batchWtN * 1_000_000 / tabletWtN) : 0;
  }, [tabletWtN, batchWtN, prodType]);
  const overRunTabs  = useMemo(() => Math.ceil(totalTablets * (1 + overRunN / 100)), [totalTablets, overRunN]);

  const allIngredientsCalc = useMemo(() => {
    const out = {};
    const allSections = [...ING_SECTIONS, ...OIL_ING_SECTIONS];
    allSections.forEach(sec => {
      out[sec.key] = (ingredients[sec.key] || []).map(ing => {
        const qty = pN(ing.qty), rate = pN(ing.rate);
        const unit = (ing.unit || (sec.perBatch ? "g" : "mg")).toLowerCase();
        let reqKg = 0;
        if (unit === "mg") {
          reqKg = qty * totalTablets / 1_000_000;
        } else if (unit === "%") {
          reqKg = (qty / 100) * batchWtN;
        } else if (unit === "kg" || unit === "l") {
          reqKg = qty;
        } else if (unit === "g" || unit === "ml") {
          reqKg = qty / 1000;
        } else if (unit.includes("tola") || unit.includes("karsha")) {
          reqKg = (qty * 11.66) / 1000;
        } else if (unit.includes("masha") || unit.includes("shan")) {
          reqKg = (qty * 1.0) / 1000;
        } else {
          reqKg = 0;
        }
        const cost = reqKg * rate;
        const name = (ing.name || "").replace(/\(In\s*House\)/gi, "").trim();
        const matched = name.length >= 3 ? mats.find(x => fuzzyMatch(x.name, name)) : null;
        const inStockKg = matched ? safeN(matched.stock) : null;
        const shortfall = inStockKg !== null ? Math.max(0, reqKg - inStockKg) : 0;
        return { ...ing, qty: ing.qty, rate, reqKg, cost, inStockKg, shortfall, matched };
      });
    });
    return out;
  }, [ingredients, totalTablets, batchWtN, mats]);
  const rawMatCost   = useMemo(() => {
    const relevantKeys = prodType === "Oil"
      ? OIL_ING_SECTIONS.map(s => s.key)
      : ING_SECTIONS.map(s => s.key);
    return relevantKeys.reduce((total, key) => {
      return total + (allIngredientsCalc[key] || []).reduce((s, x) => s + safeN(x.cost), 0);
    }, 0);
  }, [allIngredientsCalc, prodType]);
  const totalMgPerTab = useMemo(() =>
    prodType !== "Oil" ? (ingredients.active || []).reduce((s, x) => s + pN(x.qty), 0) : 0,
  [ingredients, prodType]);

  const activeVariants = useMemo(() => packVariants.filter(v => v.active && pN(v.size) > 0), [packVariants]);
  const primaryVariant = activeVariants[0] || packVariants[0];

  const variantCalc = useMemo(() => packVariants.map(v => {
    const size = pN(v.size);
    const isWeight = v.packUnit === "grams" || v.packUnit === "mL";
    const totalUnits = isWeight ? batchWtN * 1000 : totalTablets;
    const bottles = size > 0 ? Math.floor(totalUnits / size) : 0;
    const leftover = totalUnits - bottles * size;
    const packCost = pN(v.container) + pN(v.box) + pN(v.label_c) + pN(v.fill);
    const totalPack = packCost * bottles;
    const displaySize = String(size);
    return { ...v, size, bottles, leftover, packCost, totalPack, displaySize, isWeight };
  }), [packVariants, totalTablets, batchWtN]);

  const primaryCalc   = variantCalc.find(v => v.id === primaryVariant?.id) || variantCalc[0] || { bottles: 0, packCost: 0, totalPack: 0 };
  const totalBottles  = primaryCalc.bottles;
  const packPerBottle = primaryCalc.packCost;
  const totalPackCost = primaryCalc.totalPack;
  const leftoverTabs  = totalTablets - totalBottles * pN(primaryVariant?.size ?? 0);

  const totalProdCost = pN(labour) + pN(mchCost) + pN(overhead);
  const totalCOGS     = rawMatCost + totalPackCost + totalProdCost;
  const cogPerBottle  = totalBottles > 0 ? totalCOGS / totalBottles : 0;
  const marginN = Math.min(pN(margin), 99.9), gstN = pN(gst), retMgnN = Math.min(pN(retMgn), 99.9);
  const withMargin    = cogPerBottle / (1 - marginN / 100);
  const withGST       = withMargin * (1 + gstN / 100);
  const mrpPerBottle  = withGST / (1 - retMgnN / 100);

  const lowStock = useMemo(() => mats.filter(m => m.stock < m.minStock), [mats]);
  const visMats  = useMemo(() => mats.filter(m => {
    const q = search.toLowerCase();
    return (!q || m.name.toLowerCase().includes(q) || (m.supplier || "").toLowerCase().includes(q))
      && (fSt === "all" || (fSt === "out" ? m.stock === 0 : fSt === "low" ? (m.stock > 0 && m.stock < m.minStock) : m.stock >= m.minStock));
  }), [mats, search, fSt]);

  const procureMats = useMemo(() => {
    const ids = new Set(lowStock.map(m => m.id));
    const relevantKeys = prodType === "Oil"
      ? OIL_ING_SECTIONS.map(s => s.key)
      : ING_SECTIONS.map(s => s.key);
    const relevantCalcs = relevantKeys.flatMap(k => allIngredientsCalc[k] || []);
    const extra = relevantCalcs.filter(x => x.shortfall > 0 && x.matched && !ids.has(x.matched.id)).map(x => x.matched);
    return [...lowStock, ...extra];
  }, [lowStock, allIngredientsCalc, prodType]);

  const applyStockEdit = useCallback(id => {
    const qty = pN(editRow?.qty ?? 0);
    if (editRow?.mode === "add" && qty <= 0) { showToast("Enter qty > 0", "#f59e0b"); return; }
    setMats(p => p.map(m => m.id !== id ? m : { ...m, stock: editRow.mode === "add" ? m.stock + qty : qty }));
    setEditRow(null); showToast("Stock updated ✓");
  }, [editRow, setMats, showToast]);

  const deleteMat = useCallback(id => {
    setMats(p => p.filter(m => m.id !== id));
    if (editRow?.id === id) setEditRow(null);
    setConfirmDel(null); showToast("Deleted", "#f59e0b");
  }, [editRow, setMats, showToast]);

  const addMat = useCallback(() => {
    if (!newMat.name.trim()) { showToast("Name required", "#f59e0b"); return; }
    if (mats.some(m => m.name.toLowerCase() === newMat.name.trim().toLowerCase())) { showToast("Already exists", "#f59e0b"); return; }
    setMats(p => [...p, { id: uid(), name: newMat.name.trim(), unit: newMat.unit || "kg", stock: pN(newMat.stock), minStock: pN(newMat.minStock), rate: pN(newMat.rate), supplier: newMat.supplier.trim() }]);
    setNewMat({ name: "", unit: "kg", stock: "", minStock: "", rate: "", supplier: "" });
    setShowAdd(false); showToast("Material added ✓");
  }, [newMat, mats, setMats, showToast]);

  const handleFile = useCallback(async e => {
    const file = e.target.files?.[0]; if (!file) return;
    e.target.value = "";
    setBillFileName(file.name); setBillLoading(true); setBillItems([]);
    setBillError(""); setApplyResult(null); setBillRawText(""); setBillGrandTotal(0);
    try {
      const rawText = await extractPdfText(file);
      setBillRawText(rawText);

      const parsed = parseBillText(rawText);
      setBillMeta({
        supplier: parsed.supplier || "",
        date:     parsed.date     || "",
        invoice:  parsed.invoice  || "",
      });

      if (!parsed.items.length) {
        setBillError("PDF text extracted but no line items detected. Review the raw text below and add items manually.");
        setBillItems([{ name: "", quantity: 0, unit: "kg", rate: 0, amount: 0 }]);
      } else {
        setBillItems(parsed.items);
        if (parsed.grandTotal > 0) setBillGrandTotal(parsed.grandTotal);
      }
    } catch (err) {
      setBillError(err.message || "Could not read PDF — try a text-based PDF (not a scanned image)");
      setBillItems([{ name: "", quantity: 0, unit: "kg", rate: 0, amount: 0 }]);
    }
    setBillLoading(false);
  }, []);

  const applyBill = useCallback(() => {
    const valid = billItems.filter(it => it.name.trim().length > 0);
    if (!valid.length) { showToast("No valid items", "#f59e0b"); return; }
    let added = 0, updated = 0;
    const current = [...matsRef.current];
    const touched = new Set();
    valid.forEach(item => {
      let bestIdx = -1, bestScore = 0;
      current.forEach((m, idx) => { const sc = fuzzyScore(m.name, item.name); if (sc > bestScore && sc >= FUZZY_THRESHOLD) { bestScore = sc; bestIdx = idx; } });
      if (bestIdx !== -1 && !touched.has(current[bestIdx].id)) {
        const m = current[bestIdx];
        current[bestIdx] = { ...m, stock: m.stock + pN(item.quantity), rate: pN(item.rate) > 0 ? pN(item.rate) : m.rate, supplier: billMeta.supplier || m.supplier, unit: item.unit || m.unit };
        touched.add(m.id); updated++;
      } else if (bestIdx === -1) {
        current.push({ id: uid(), name: item.name.trim(), unit: item.unit || "kg", stock: pN(item.quantity), minStock: 5, rate: pN(item.rate), supplier: billMeta.supplier || "" });
        added++;
      }
    });
    setMats(() => current);
    setApplyResult({ added, updated, total: valid.length });
    showToast(`✓ ${updated} updated · ${added} new`);
  }, [billItems, billMeta.supplier, setMats, showToast]);

  const saveFormula = useCallback(async () => {
    const name = formulaNameInp.trim() || `${prodName} · ${today}`;
    const f = { id: uid(), name, prodName, prodType, tabletWt, batchWt, overRun, ingredients: JSON.parse(JSON.stringify(ingredients)), savedAt: today };
    const updated = [f, ...savedFormulas.filter(x => x.name !== name)].slice(0, 30);
    setSavedFormulas(updated); await persist(SK_FORMULAS, updated);
    setFormulaNameInp(""); showToast(`"${name}" saved ✓`);
  }, [formulaNameInp, prodName, prodType, tabletWt, batchWt, overRun, ingredients, savedFormulas, today, showToast]);

 const loadFormula = useCallback(f => {
    setProdName(f.prodName); setProdType(f.prodType);
    setTabletWt(String(f.tabletWt)); setBatchWt(String(f.batchWt)); setOverRun(String(f.overRun));
    const reId = arr => (arr || []).map(x => ({ ...x, id: uid() }));
    setIngredients({
      active:       reId(f.ingredients?.active),
      excipient:    reId(f.ingredients?.excipient),
      preservative: reId(f.ingredients?.preservative),
      bhavna:       reId(f.ingredients?.bhavna),
      oil_base:     reId(f.ingredients?.oil_base),
      oil_bhavna:   reId(f.ingredients?.oil_bhavna),
      oil_added:    reId(f.ingredients?.oil_added),
    });
    setShowFormulas(false); showToast(`Loaded: ${f.prodName || f.name}`);
  }, [showToast]);

  const delFormula = useCallback(async id => {
    const updated = savedFormulas.filter(f => f.id !== id);
    setSavedFormulas(updated); await persist(SK_FORMULAS, updated);
    showToast("Deleted", "#f59e0b");
  }, [savedFormulas, showToast]);

  const handleWordFile = useCallback(async e => {
    const file = e.target.files?.[0]; if (!file) return;
    e.target.value = "";
    setWordLoading(true); setWordError("");
    try {
      const formulas = await extractFormulaFromPdf(file, matsRef.current);
      if (!formulas.length)
        throw new Error("No ingredients found in PDF — check that the PDF contains text");

      const first = formulas[0];
      if (first.prodName) setProdName(first.prodName);
      if (first.prodType) setProdType(first.prodType);
      if (first.tabletWeight) setTabletWt(first.tabletWeight);
      if (first.batchWeight) setBatchWt(first.batchWeight);

      setIngredients(prev => ({
        ...prev,
        active:       first.activeIngredients,
        excipient:    first.excipientItems,
        preservative: first.preservativeItems,
        bhavna:       first.bhavnaItems,
        oil_base:     first.oilBase,
        oil_bhavna:   first.oilBhavna,
        oil_added:    first.oilAdded,
      }));

      // Save all extracted formulas from the PDF so they appear in the Recipe Dropdown!
      const newSaved = formulas.map((f, idx) => ({
        id: uid(),
        name: `${idx + 1}. ${f.prodName}${f.prodCode ? ` (${f.prodCode})` : ""}`,
        prodName: f.prodName || `Formula #${idx + 1}`,
        prodType: f.prodType || "Tablet",
        tabletWt: f.tabletWeight || "250",
        batchWt: f.batchWeight || batchWt,
        overRun,
        ingredients: {
          active: f.activeIngredients,
          excipient: f.excipientItems,
          preservative: f.preservativeItems,
          bhavna: f.bhavnaItems,
          oil_base: f.oilBase,
          oil_bhavna: f.oilBhavna,
          oil_added: f.oilAdded,
        },
        savedAt: today,
      }));
      const merged = [...newSaved, ...savedFormulas.filter(old => !newSaved.some(n => n.prodName === old.prodName))].slice(0, 200);
      setSavedFormulas(merged);
      await persist(SK_FORMULAS, merged);

      setWordError(`✅ Loaded ${formulas.length} recipe${formulas.length > 1 ? "s" : ""} from PDF! Select any recipe from the dropdown.`);
    } catch (err) {
      setWordError("⚠ " + (err.message || "Could not read PDF"));
    }
    setWordLoading(false);
  }, [batchWt, overRun, savedFormulas, today]);

  const addIng    = (sec) => setIngredients(p => ({ ...p, [sec]: [...(p[sec] || []), { id: uid(), name: "", qty: "", rate: "", unit: "g" }] }));
  const updIng    = (sec, id, key, val) => setIngredients(p => ({ ...p, [sec]: (p[sec] || []).map(x => x.id === id ? { ...x, [key]: val } : x) }));
  const delIng    = (sec, id) => setIngredients(p => ({ ...p, [sec]: (p[sec] || []).filter(x => x.id !== id) }));

  const genProcPdf = useCallback(async () => {
    setProcPdfLoad(true);
    if (procRef.current) { URL.revokeObjectURL(procRef.current); setProcPdfUrl(null); procRef.current = null; }
    try {
      const url = await buildProcurementPDF({ prodName, prodType, tabletWt: tabletWtN, batchWt: batchWtN, totalTablets, totalBottles, cogPerBottle, mrpPerBottle, allIngredientsCalc, procureMats, orderQty, today });
      procRef.current = url; setProcPdfUrl(url); showToast("Procurement PDF ready ✓");
    } catch (e) { showToast("PDF failed: " + e.message, "#ef4444"); }
    setProcPdfLoad(false);
  }, [prodName, prodType, tabletWtN, batchWtN, totalTablets, totalBottles, cogPerBottle, mrpPerBottle, allIngredientsCalc, procureMats, orderQty, today, showToast]);

  const genCostPdf = useCallback(async () => {
    setCostPdfLoad(true);
    if (costRef.current) { URL.revokeObjectURL(costRef.current); setCostPdfUrl(null); costRef.current = null; }
    try {
      const url = await buildCostingPDF({ prodName, prodType, tabletWt: tabletWtN, batchWt: batchWtN, totalTablets, variantCalc, allIngredientsCalc, rawMatCost, totalProdCost, totalPackCost, totalCOGS, labour, mchCost, overhead, margin, gst, retMgn, cogPerBottle, mrpPerBottle, today });
      costRef.current = url; setCostPdfUrl(url); showToast("Costing Sheet ready ✓");
    } catch (e) { showToast("PDF failed: " + e.message, "#ef4444"); }
    setCostPdfLoad(false);
  }, [prodName, prodType, tabletWtN, batchWtN, totalTablets, variantCalc, allIngredientsCalc, rawMatCost, totalProdCost, totalPackCost, totalCOGS, labour, mchCost, overhead, margin, gst, retMgn, cogPerBottle, mrpPerBottle, today, showToast]);

  const C = { bg: "#040810", bg2: "#080e1a", bg3: "#0c1424", bg4: "#101c30", bdr: "#0d1e36", acc: "#00c8ff", grn: "#10b981", gold: "#f59e0b", red: "#ef4444", pur: "#a78bfa", txt: "#b8ccd8", dim: "#2a4558" };

  const ST = {
    card:  { background: C.bg2, border: `1px solid ${C.bdr}`, borderRadius: 8, padding: 14, marginBottom: 10 },
    inp:   { background: C.bg, border: `1px solid ${C.bdr}`, borderRadius: 5, padding: "6px 10px", color: C.txt, fontSize: 12, width: "100%", outline: "none", boxSizing: "border-box", fontFamily: "'Rajdhani',sans-serif" },
    btnPrimary:  { background: C.acc,  color: C.bg,   border: "none", borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 },
    btnGrn:      { background: C.grn,  color: "#fff", border: "none", borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1 },
    btnGhost:    { background: C.bg4,  color: C.acc,  border: `1px solid ${C.bdr}`, borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif" },
    btnRed:      { background: "#1a0808", color: C.red, border: `1px solid ${C.red}33`, borderRadius: 5, padding: "4px 8px", fontWeight: 700, cursor: "pointer", fontSize: 10, fontFamily: "'Rajdhani',sans-serif" },
    btnPur:      { background: C.pur,  color: "#fff", border: "none", borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif" },
    btnDark:     { background: C.bg4,  color: C.dim,  border: `1px solid ${C.bdr}`, borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif" },
    th:    { textAlign: "left", padding: "7px 10px", fontSize: 9, color: C.acc, textTransform: "uppercase", letterSpacing: 2, fontFamily: "monospace", borderBottom: `1px solid ${C.bdr}`, whiteSpace: "nowrap" },
    td:    { padding: "8px 10px", fontSize: 12, borderBottom: `1px solid ${C.bg3}`, verticalAlign: "middle" },
    lbl:   { fontSize: 9, color: C.dim, textTransform: "uppercase", letterSpacing: 2, fontFamily: "monospace", marginBottom: 3, display: "block" },
    prow:  { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "7px 0", borderBottom: `1px solid ${C.bg3}` },
    secTit:{ fontSize: 10, fontWeight: 800, color: C.acc, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 2, textTransform: "uppercase", marginBottom: 9, paddingBottom: 5, borderBottom: `1px solid ${C.acc}22` },
    chip:  (c, a) => ({ background: a ? c + "33" : c + "11", color: c, border: `1px solid ${c}33`, borderRadius: 14, padding: "2px 10px", fontSize: 9, cursor: "pointer", fontFamily: "monospace", fontWeight: a ? 800 : 600, userSelect: "none" }),
    aBtn:  { background: C.grn, color: "#fff", border: "none", borderRadius: 5, padding: "7px 14px", fontWeight: 700, cursor: "pointer", fontSize: 11, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1, textDecoration: "none", display: "inline-block" },
  };

  const handleLoadingFinish = () => setLoading(false);
  const handleStockUnlock = () => { setIsStockKeeperUnlocked(true); showToast("Stock keeper access granted ✓"); };
  const handleStockCancel = () => setTab(2);
  const handleAdminUnlock = () => { setIsAdminUnlocked(true); showToast("Admin access granted ✓", "#a78bfa"); };
  const handleAdminCancel = () => setTab(0);

  useEffect(() => {
    const handleKeyDown = (e) => {
      // Alt + S to lock Stock Keeper
      if (e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        setIsStockKeeperUnlocked(false);
        showToast("Stock keeper session locked 🔒", "#f59e0b");
      }
      // Alt + A to lock Admin
      if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setIsAdminUnlocked(false);
        showToast("Admin session locked 🔒", "#f59e0b");
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showToast]);


  if (loading) return <LoadingScreen onDone={handleLoadingFinish} />;

  return (
    <div style={{ fontFamily: "'Rajdhani',sans-serif", background: C.bg, minHeight: "100vh", color: C.txt, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@400;500;600;700&display=swap" rel="stylesheet" />
      <style>{`input[type=number]::-webkit-inner-spin-button{opacity:.4}::-webkit-scrollbar{width:4px;height:4px}::-webkit-scrollbar-track{background:${C.bg}}::-webkit-scrollbar-thumb{background:${C.bdr};border-radius:4px}select option{background:${C.bg2}}`}</style>

      {toast && <div style={{ position: "fixed", top: 12, right: 12, zIndex: 9999, background: toast.color, color: "#fff", padding: "8px 16px", borderRadius: 6, fontWeight: 700, fontFamily: "monospace", fontSize: 12, boxShadow: "0 4px 20px rgba(0,0,0,0.7)", maxWidth: 300 }}>{toast.msg}</div>}

      {confirmDel && (
        <div style={{ position: "fixed", inset: 0, zIndex: 9998, background: "rgba(0,0,0,0.82)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ background: C.bg2, border: `1px solid ${C.red}44`, borderRadius: 10, padding: 22, maxWidth: 300, textAlign: "center" }}>
            <div style={{ fontSize: 26, marginBottom: 6 }}>🗑️</div>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 5, color: "#fff" }}>Delete Material?</div>
            <div style={{ color: C.dim, fontSize: 11, marginBottom: 16 }}>"<strong style={{ color: C.txt }}>{mats.find(m => m.id === confirmDel)?.name}</strong>"</div>
            <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
              <button style={ST.btnRed} onClick={() => deleteMat(confirmDel)}>Delete</button>
              <button style={ST.btnDark} onClick={() => setConfirmDel(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* TOP BAR */}
      <div style={{ background: `linear-gradient(90deg,${C.bg2},${C.bg3})`, borderBottom: `1px solid ${C.bdr}`, padding: "8px 20px", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 34, height: 34, background: `linear-gradient(135deg,#004488,#00c8ff)`, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, fontWeight: 800, color: C.bg, boxShadow: `0 0 14px #00c8ff44`, flexShrink: 0 }}>∞</div>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#fff", letterSpacing: 4, lineHeight: 1 }}>INFINIX</div>
            <div style={{ fontSize: 8, color: C.dim, letterSpacing: 3, textTransform: "uppercase" }}>Inventory & Pricing Software</div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {isStockKeeperUnlocked && (
         <button title="Shortcut: Alt + S" onClick={() => { setIsStockKeeperUnlocked(false); showToast("Stock keeper session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 5, padding: "5px 10px", fontSize: 10, cursor: "pointer", fontFamily: "monospace", fontWeight: 700, marginRight: 6 }}>
           🔒 Lock Stock
         </button>
       )}
       {isAdminUnlocked && (
         <button title="Shortcut: Alt + A" onClick={() => { setIsAdminUnlocked(false); showToast("Admin session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 5, padding: "5px 10px", fontSize: 10, cursor: "pointer", fontFamily: "monospace", fontWeight: 700, marginRight: 6 }}>
           👑 Lock Admin
         </button>
       )}
          {[["Materials", mats.length, C.acc], ["Low/Out", lowStock.length, lowStock.length > 0 ? C.gold : C.grn], ["Formulas", savedFormulas.length, C.pur]].map(([l, v, c]) => (
            <div key={l} style={{ background: C.bg3, border: `1px solid ${c}22`, borderRadius: 6, padding: "6px 12px", textAlign: "center" }}>
              <div style={{ fontSize: 16, fontWeight: 800, color: c, lineHeight: 1 }}>{v}</div>
              <div style={{ fontSize: 7, color: C.dim, fontFamily: "monospace", textTransform: "uppercase", letterSpacing: 2 }}>{l}</div>
            </div>
          ))}
        </div>
      </div>

      <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
        {/* SIDEBAR */}
        <div style={{ width: 90, background: C.bg2, borderRight: `1px solid ${C.bdr}`, display: "flex", flexDirection: "column", alignItems: "center", padding: "10px 0", gap: 2, flexShrink: 0 }}>
          {NAV_ITEMS.map(n => (
            <button key={n.id} onClick={() => setTab(n.id)} style={{ background: tab === n.id ? `${C.acc}18` : "transparent", border: `1px solid ${tab === n.id ? C.acc + "44" : "transparent"}`, borderRadius: 7, width: 74, padding: "9px 5px", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
              <span style={{ fontSize: 15, color: tab === n.id ? C.acc : C.dim }}>{n.icon}</span>
              <span style={{ fontSize: 8, color: tab === n.id ? C.acc : C.dim, fontFamily: "'Rajdhani',sans-serif", letterSpacing: 1, fontWeight: tab === n.id ? 700 : 500, textAlign: "center", lineHeight: 1.2 }}>
                {n.label}
                {(n.id === 0 || n.id === 1) && !isStockKeeperUnlocked && " 🔒"}
                {(n.id >= 2 && n.id <= 5) && !isAdminUnlocked && " 👑"}
              </span>
              {tab === n.id && <div style={{ width: 20, height: 2, background: C.acc, borderRadius: 1 }} />}
            </button>
          ))}
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "16px 20px" }}>

          {/* ═══ TAB 0 — STOCK (PROTECTED) ════════════ */}
          {tab === 0 && (
            !isStockKeeperUnlocked ? (
              <StockKeeperGate onUnlock={handleStockUnlock} onCancel={handleStockCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Stock Register</div>
                  <button onClick={() => { setIsStockKeeperUnlocked(false); showToast("Session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                    🔒 Lock Tab
                  </button>
                </div>
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 10 }}>Manage raw materials · update qty · delete · add · auto-saved</div>
                <div style={ST.card}>
                  <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap", alignItems: "center" }}>
                    <input style={{ ...ST.inp, maxWidth: 240 }} placeholder="🔍 Search material or supplier…" value={search} onChange={e => setSearch(e.target.value)} />
                    <div style={{ display: "flex", gap: 5 }}>
                      {[["all", "All", C.acc], ["ok", "OK", C.grn], ["low", "Low", C.gold], ["out", "Out", C.red]].map(([v, l, c]) => (
                        <span key={v} style={ST.chip(c, fSt === v)} onClick={() => setFSt(v)}>{l}</span>
                      ))}
                    </div>
                    <button style={{ ...ST.btnPrimary, marginLeft: "auto" }} onClick={() => setShowAdd(p => !p)}>+ Add Material</button>
                  </div>

                  {showAdd && (
                    <div style={{ background: C.bg3, borderRadius: 7, padding: 12, marginBottom: 10, display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 8 }}>
                      {[["Material Name", "name", "text"], ["Unit", "unit", "text"], ["Stock", "stock", "number"], ["Min Stock", "minStock", "number"], ["Rate (Rs./unit)", "rate", "number"], ["Supplier", "supplier", "text"]].map(([lbl2, k, t]) => (
                        <div key={k}><span style={ST.lbl}>{lbl2}</span><input style={ST.inp} type={t} value={newMat[k]} onChange={e => setNewMat(p => ({ ...p, [k]: e.target.value }))} /></div>
                      ))}
                      <div style={{ gridColumn: "1/-1", display: "flex", gap: 8 }}>
                        <button style={ST.btnPrimary} onClick={addMat}>Save</button>
                        <button style={ST.btnDark} onClick={() => setShowAdd(false)}>Cancel</button>
                      </div>
                    </div>
                  )}

                  <div style={{ fontSize: 9, color: C.dim, fontFamily: "monospace", marginBottom: 6 }}>{visMats.length} / {mats.length} materials</div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead><tr>{["#", "Material", "Supplier", "Stock", "Min", "Rate", "Status", "Update", "Delete"].map(h => <th key={h} style={ST.th}>{h}</th>)}</tr></thead>
                      <tbody>
                        {visMats.map((m, i) => (
                          <tr key={m.id} style={{ background: i % 2 === 0 ? C.bg3 : "transparent" }}>
                            <td style={{ ...ST.td, color: C.dim, fontSize: 10, fontFamily: "monospace" }}>{i + 1}</td>
                            <td style={ST.td}><strong style={{ color: "#fff" }}>{m.name}</strong></td>
                            <td style={{ ...ST.td, color: C.dim, fontSize: 11 }}>{m.supplier}</td>
                            <td style={{ ...ST.td, color: m.stock === 0 ? C.red : m.stock < m.minStock ? C.gold : "#fff", fontWeight: 700 }}>{m.stock} {m.unit}</td>
                            <td style={{ ...ST.td, color: C.dim }}>{m.minStock} {m.unit}</td>
                            <td style={{ ...ST.td, fontFamily: "monospace" }}>Rs.{m.rate.toLocaleString()}</td>
                            <td style={ST.td}><Badge minStock={m.minStock} stock={m.stock}/></td>
                            <td style={ST.td}>
                              {editRow?.id === m.id ? (
                                <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                                  <select style={{ ...ST.inp, width: 52, fontSize: 10, padding: "3px" }} value={editRow.mode} onChange={e => setEditRow(r => ({ ...r, mode: e.target.value }))}>
                                    <option value="add">Add</option><option value="set">Set</option>
                                  </select>
                                  <input type="number" style={{ ...ST.inp, width: 64, fontSize: 11, padding: "3px 6px" }} value={editRow.qty} autoFocus
                                    onChange={e => setEditRow(r => ({ ...r, qty: e.target.value }))}
                                    onKeyDown={e => { if (e.key === "Enter") applyStockEdit(m.id); if (e.key === "Escape") setEditRow(null); }} />
                                  <button style={{ ...ST.btnGrn, padding: "3px 8px" }} onClick={() => applyStockEdit(m.id)}>✓</button>
                                  <button style={{ ...ST.btnDark, padding: "3px 6px" }} onClick={() => setEditRow(null)}>✕</button>
                                </div>
                              ) : (
                                <button style={ST.btnGhost} onClick={() => setEditRow({ id: m.id, qty: "", mode: "add" })}>✏ Update</button>
                              )}
                            </td>
                            <td style={ST.td}><button style={ST.btnRed} onClick={() => setConfirmDel(m.id)}>🗑 Del</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )
          )}

          {/* ═══ TAB 1 — BILL UPLOAD (PROTECTED) ═══════ */}
          {tab === 1 && (
            !isStockKeeperUnlocked ? (
              <StockKeeperGate onUnlock={handleStockUnlock} onCancel={handleStockCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Bill Upload</div>
                  <button onClick={() => { setIsStockKeeperUnlocked(false); showToast("Session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                    🔒 Lock Tab
                  </button>
                </div>
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 10 }}>Upload PDF invoice · text extracted locally with PDF.js — <strong style={{color:C.grn}}>no AI, no internet, instant</strong> · works with any text-based PDF</div>
                <div style={ST.card}>
                  <div onClick={() => fileRef.current?.click()} style={{ border: `2px dashed ${C.acc}33`, borderRadius: 7, padding: "22px 20px", textAlign: "center", cursor: "pointer", background: C.bg3, marginBottom: 12 }}>
                    <div style={{ fontSize: 28 }}>📄</div>
                    <div style={{ color: C.acc, fontWeight: 700, fontSize: 13, marginTop: 6 }}>{billFileName || "Click to upload PDF invoice"}</div>
                    <div style={{ color: C.dim, fontSize: 10, marginTop: 3, fontFamily: "monospace" }}>Invoices · Purchase orders · GRNs</div>
                    <input ref={fileRef} type="file" accept=".pdf,application/pdf" style={{ display: "none" }} onChange={handleFile} />
                  </div>
                  {billLoading && <div style={{ textAlign: "center", padding: 16, color: C.acc, fontFamily: "monospace", fontSize: 11 }}>⏳ Extracting text from PDF… (PDF.js, local processing)</div>}
                  {billError && (
                    <div style={{ background: "#1a0808", border: `1px solid ${C.red}44`, borderRadius: 5, padding: "8px 12px", color: C.red, fontSize: 11, fontFamily: "monospace", marginBottom: 10 }}>
                      ⚠ {billError}
                      <button style={{ ...ST.btnRed, marginLeft: 10 }} onClick={() => { setBillError(""); setBillItems([{ name: "", quantity: 0, unit: "kg", rate: 0, amount: 0 }]); }}>Add manually</button>
                    </div>
                  )}
                  {billRawText && (
                    <details style={{ marginBottom: 10 }}>
                      <summary style={{ fontSize: 10, color: C.dim, fontFamily: "monospace", cursor: "pointer", padding: "4px 0" }}>
                        📄 View extracted raw text from PDF ({billRawText.length} chars) — useful for manual review
                      </summary>
                      <pre style={{ background: C.bg3, border: `1px solid ${C.bdr}`, borderRadius: 5, padding: 10, fontSize: 9, color: C.dim, fontFamily: "monospace", maxHeight: 200, overflowY: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", marginTop: 6 }}>
                        {billRawText}
                      </pre>
                    </details>
                  )}
                  {billItems.length > 0 && (
                    <>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 12 }}>
                        {[["Supplier", "supplier"], ["Invoice No.", "invoice"], ["Date", "date"]].map(([lbl2, k]) => (
                          <div key={k}><span style={ST.lbl}>{lbl2}</span><input style={ST.inp} value={billMeta[k]} onChange={e => setBillMeta(p => ({ ...p, [k]: e.target.value }))} /></div>
                        ))}
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                          <div style={{ fontSize: 10, color: C.acc, fontWeight: 700, fontFamily: "monospace" }}>LINE ITEMS ({billItems.length})</div>
                          {billGrandTotal > 0 && <div style={{ fontSize: 10, color: C.grn, fontFamily: "monospace" }}>Grand Total (incl. GST): <strong>Rs.{billGrandTotal.toLocaleString("en-IN")}</strong></div>}
                        </div>
                        <button style={ST.btnGhost} onClick={() => setBillItems(p => [...p, { name: "", quantity: 0, unit: "kg", rate: 0, amount: 0 }])}>+ Row</button>
                      </div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead><tr>{["Material Name", "Qty", "Unit", "Rate (Rs.)", "Amount", ""].map(h => <th key={h} style={ST.th}>{h}</th>)}</tr></thead>
                          <tbody>
                            {billItems.map((item, i) => (
                              <tr key={i} style={{ background: i % 2 === 0 ? C.bg3 : "transparent" }}>
                                <td style={ST.td}><input style={{ ...ST.inp, fontSize: 11 }} value={item.name} onChange={e => setBillItems(p => p.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} /></td>
                                <td style={ST.td}><input type="number" style={{ ...ST.inp, width: 76, fontSize: 11 }} value={item.quantity} onChange={e => setBillItems(p => p.map((x, j) => j === i ? { ...x, quantity: pN(e.target.value) } : x))} /></td>
                                <td style={ST.td}><input style={{ ...ST.inp, width: 52, fontSize: 11 }} value={item.unit} onChange={e => setBillItems(p => p.map((x, j) => j === i ? { ...x, unit: e.target.value } : x))} /></td>
                                <td style={ST.td}><input type="number" style={{ ...ST.inp, width: 90, fontSize: 11 }} value={item.rate} onChange={e => setBillItems(p => p.map((x, j) => j === i ? { ...x, rate: pN(e.target.value) } : x))} /></td>
                                <td style={{ ...ST.td, color: C.gold, fontFamily: "monospace" }}>Rs.{(pN(item.quantity) * pN(item.rate)).toLocaleString("en-IN")}</td>
                                <td style={ST.td}><button style={{ background: "transparent", border: "none", color: C.red, cursor: "pointer", fontSize: 13 }} onClick={() => setBillItems(p => p.filter((_, j) => j !== i))}>✕</button></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {applyResult && <div style={{ marginTop: 8, background: "#081810", border: `1px solid ${C.grn}33`, borderRadius: 5, padding: "7px 12px", fontSize: 11, color: C.grn, fontFamily: "monospace" }}>✅ Applied {applyResult.total} — {applyResult.updated} updated · {applyResult.added} new</div>}
                      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                        <button style={ST.btnPrimary} onClick={applyBill}>✅ Apply to Stock Register</button>
                        <button style={ST.btnPur} onClick={() => setTab(2)}>→ Formula</button>
                      </div>
                    </>
                  )}
                </div>
              </>
            )
          )}

          {/* ═══ TAB 2 — FORMULA (ADMIN PROTECTED) ════════════════════════════════ */}
          {tab === 2 && (
            !isAdminUnlocked ? (
              <AdminGate onUnlock={handleAdminUnlock} onCancel={handleAdminCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Formula & Batch</div>
                  <button onClick={() => { setIsAdminUnlocked(false); showToast("Admin session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                    👑 Lock Tab
                  </button>
                </div>
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 10 }}>Active ingredients (mg/tab) · Excipients · Preservatives · Bhavna Dravya (per-batch qty)</div>

                

                <div style={{ ...ST.card, padding: "10px 14px", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", borderColor: "#a78bfa44" }}>
                  <span style={{ fontSize: 11, color: "#a78bfa", fontWeight: 700, letterSpacing: 2 }}>📄 IMPORT FROM PDF</span>
<span style={{ fontSize: 10, color: C.dim, fontFamily: "monospace" }}>Upload product composition .pdf → auto-fills all formula sections</span>
<input ref={wordRef} type="file" accept=".pdf,application/pdf" style={{ display: "none" }} onChange={handleWordFile} />
<button
  style={{ ...ST.btnPur, padding: "6px 14px", fontSize: 11, opacity: wordLoading ? 0.6 : 1 }}
  onClick={() => wordRef.current?.click()}
  disabled={wordLoading}>
  {wordLoading ? "⏳ Reading PDF…" : "📂 Upload .pdf"}
</button>
                  {wordError && (
                    <span style={{ fontSize: 10, fontFamily: "monospace", color: wordError.startsWith("✅") ? C.grn : C.red, maxWidth: 400 }}>
                      {wordError}
                    </span>
                  )}
                </div>

                {showFormulas && (
                  <div style={{ ...ST.card, background: C.bg3 }}>
                    {savedFormulas.length === 0
                      ? <div style={{ fontSize: 10, color: C.dim, fontFamily: "monospace" }}>No saved formulas yet.</div>
                      : savedFormulas.map(f => (
                        <div key={f.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", background: C.bg2, borderRadius: 5, marginBottom: 5 }}>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontWeight: 700, fontSize: 13, color: "#fff" }}>{f.name}</div>
                            <div style={{ fontSize: 9, color: C.dim, fontFamily: "monospace" }}>{f.prodType} · {f.tabletWt}mg · {f.batchWt}kg · {f.savedAt}</div>
                          </div>
                          <button style={ST.btnGrn} onClick={() => loadFormula(f)}>Load</button>
                          <button style={ST.btnRed} onClick={() => delFormula(f.id)}>Del</button>
                        </div>
                      ))
                    }
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "300px 1fr", gap: 14 }}>
                  <div>
                    <div style={ST.card}>
                    <div style={ST.secTit}>Product Details</div>
                    {savedFormulas.length > 0 && (
                      <div style={{ marginBottom: 10 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginBottom: 4 }}>
                          <span style={{ ...ST.lbl, color: C.acc, marginBottom: 0 }}>📋 Select Recipe / Formula ({savedFormulas.length})</span>
                        </div>
                        <input 
                          type="text" 
                          placeholder="🔍 Search recipes..." 
                          value={formulaSearch} 
                          onChange={e => setFormulaSearch(e.target.value)} 
                          style={{ ...ST.inp, marginBottom: 6, borderColor: `${C.acc}44` }} 
                        />
                        <select
                          style={{ ...ST.inp, border: `1px solid ${C.acc}55`, color: "#fff", fontWeight: 700, cursor: "pointer" }}
                          value={savedFormulas.find(f => f.prodName === prodName)?.id || ""}
                          onChange={e => {
                            const found = savedFormulas.find(f => f.id === e.target.value);
                            if (found) loadFormula(found);
                          }}
                        >
                          <option value="">-- Choose a Recipe ({savedFormulas.filter(f => f.name.toLowerCase().includes(formulaSearch.toLowerCase())).length} found) --</option>
                          {savedFormulas.filter(f => f.name.toLowerCase().includes(formulaSearch.toLowerCase())).map(f => (
                            <option key={f.id} value={f.id}>{f.name}</option>
                          ))}
                        </select>
                      </div>
                    )}
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                        <div><span style={ST.lbl}>Product Name</span><input style={ST.inp} value={prodName} onChange={e => setProdName(e.target.value)} /></div>
                        <div><span style={ST.lbl}>Dosage Form</span>
                          <select style={ST.inp} value={prodType} onChange={e => setProdType(e.target.value)}>
                            <option>Tablet</option><option>Capsule</option><option>Sachet</option><option>Oil</option>
                          </select>
                        </div>
                      </div>
                      <div style={ST.secTit}>Batch Parameters</div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                        {prodType !== "Oil" && (
                          <div><span style={ST.lbl}>{prodType} Weight (mg)</span><input style={ST.inp} type="number" value={tabletWt} onChange={e => setTabletWt(e.target.value)} /></div>
                        )}
                        <div><span style={ST.lbl}>{prodType === "Oil" ? "Batch Volume (L)" : "Batch Weight (kg)"}</span><input style={ST.inp} type="number" value={batchWt} onChange={e => setBatchWt(e.target.value)} /></div>
                        {prodType !== "Oil" && (
                          <div style={{ gridColumn: "1/-1" }}><span style={ST.lbl}>Overrun / Wastage (%)</span><input style={ST.inp} type="number" value={overRun} onChange={e => setOverRun(e.target.value)} /></div>
                        )}
                      </div>
                    </div>

                    <div style={{ ...ST.card, background: C.bg3, border: `1px solid ${C.acc}22` }}>
                      <div style={ST.secTit}>Batch Output</div>
                      {prodType === "Oil" ? (
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                          <KPI color={C.grn} label="Batch Volume" sub="total oil batch" value={`${batchWt}L`}/>
                          <KPI color={C.acc} label={`${primaryVariant?.label}`} sub={`${pN(primaryVariant?.size)}mL/bottle`} value={fmtInt(totalBottles)}/>
                        </div>
                      ) : (
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                          <KPI color={C.grn} label={`Total ${prodType}s`} sub={`${batchWt}kg ÷ ${tabletWt}mg`} value={fmtInt(totalTablets)}/>
                          <KPI color={C.gold} label="With Overrun" sub={`+${overRun}% wastage`} value={fmtInt(overRunTabs)}/>
                          <KPI color={C.acc} label={`${primaryVariant?.label}`} sub={`${pN(primaryVariant?.size)}/${prodType.toLowerCase()}`} value={`${fmtInt(totalBottles)} Btls`}/>
                          <KPI color={C.dim} label="Leftover" sub={`${prodType.toLowerCase()}s`} value={fmtInt(leftoverTabs)}/>
                        </div>
                      )}
                      <div style={{ background: C.bg2, borderRadius: 5, padding: "8px 10px" }}>
                        {prodType !== "Oil" && (
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, marginBottom: 3 }}>
                            <span style={{ color: C.dim }}>Total mg / {prodType.toLowerCase()}</span>
                            <span style={{ fontFamily: "monospace", color: totalMgPerTab > tabletWtN ? C.red : C.grn, fontWeight: 700 }}>{fmtInt(totalMgPerTab)} / {fmtInt(tabletWtN)} mg</span>
                          </div>
                        )}
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                          <span style={{ color: C.dim }}>Total Raw Material Cost</span>
                          <span style={{ fontFamily: "monospace", color: C.gold, fontWeight: 700 }}>Rs.{fmt(rawMatCost, 0)}</span>
                        </div>
                      </div>
                      {Object.values(allIngredientsCalc).flat().filter(x => x.shortfall > 0).map(x => (
                        <div key={x.id} style={{ marginTop: 4, background: "#1a0808", borderRadius: 4, padding: "3px 8px", fontSize: 9, color: "#fca5a5", fontFamily: "monospace" }}>
                          ⚠ {x.name}: need {fmt(x.reqKg, 2)}kg · have {fmt(safeN(x.inStockKg), 2)}kg · short {fmt(x.shortfall, 2)}kg
                        </div>
                      ))}
                    </div>
                    <button style={{ ...ST.btnGrn, width: "100%", padding: "9px", fontSize: 12, letterSpacing: 1 }} onClick={() => setTab(3)}>→ Packing Schedule</button>
                  </div>

                  <div style={{ overflowY: "auto", maxHeight: "calc(100vh - 160px)", paddingRight: 4 }}>
                    {prodType === "Oil"
                      ? OIL_ING_SECTIONS.map(sec => (
                          <IngredientSection key={sec.key} secDef={sec} items={ingredients[sec.key] || []} calcs={allIngredientsCalc[sec.key] || []} onAdd={() => addIng(sec.key)}
                            onUpdate={(id, key, val) => updIng(sec.key, id, key, val)}
                            onDelete={(id) => delIng(sec.key, id)}
                          />
                        ))
                      : ING_SECTIONS.map(sec => (
                          <IngredientSection key={sec.key} secDef={sec} items={ingredients[sec.key] || []} calcs={allIngredientsCalc[sec.key] || []} onAdd={() => addIng(sec.key)}
                            onUpdate={(id, key, val) => updIng(sec.key, id, key, val)}
                            onDelete={(id) => delIng(sec.key, id)}
                          />
                        ))
                    }
                  </div>
                </div>
              </>
            )
          )}

          {/* ═══ TAB 3 — PACKING (ADMIN PROTECTED) ════════════════════════════════ */}
          {tab === 3 && (
            !isAdminUnlocked ? (
              <AdminGate onUnlock={handleAdminUnlock} onCancel={handleAdminCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Packing Schedule</div>
                  <button onClick={() => { setIsAdminUnlocked(false); showToast("Admin session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                    👑 Lock Tab
                  </button>
                </div>
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 14 }}>Up to 4 packing variants · tablets/capsules/grams/mL/sachets · set container qty & costs</div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 12, marginBottom: 14 }}>
                  {packVariants.map((v, idx) => {
                    const vc = variantCalc.find(x => x.id === v.id);
                    return (
                      <PackVariantCard key={v.id} v={v} vc={vc} isPrimary={idx === 0} color={PACK_COLORS[idx]} prodType={prodType} updVariant={updVariant} />
                    );
                  })}
                </div>

                {activeVariants.length > 0 && (
                  <div style={{ ...ST.card, background: C.bg3, border: `1px solid ${C.acc}22` }}>
                    <div style={ST.secTit}>Distribution Summary</div>
                    <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(activeVariants.length + 1, 5)}, 1fr)`, gap: 10 }}>
                      <KPI color={C.gold} label={`Total ${prodType}s`} value={fmtInt(totalTablets)}/>
                      {activeVariants.map((v) => {
                        const vc = variantCalc.find(x => x.id === v.id);
                        const c = PACK_COLORS[packVariants.findIndex(pv => pv.id === v.id)];
                        return <KPI key={v.id} color={c} label={`${v.label} containers`} sub={`Rs.${fmt(vc?.packCost || 0)}/container`} value={`${fmtInt(vc?.bottles || 0)} (${v.size} ${v.packUnit})`}/>;
                      })}
                    </div>
                    <div style={{ marginTop: 10, fontSize: 10, color: C.dim, fontFamily: "monospace", background: C.bg2, borderRadius: 5, padding: "8px 10px" }}>
                      ★ Primary for costing: <strong style={{ color: C.acc }}>{primaryVariant?.label} · {primaryVariant?.size} {primaryVariant?.packUnit}/container</strong>
                    </div>
                  </div>
                )}

                <button style={{ ...ST.btnPrimary, padding: "9px 24px", fontSize: 12, letterSpacing: 1 }} onClick={() => setTab(4)}>→ Continue to Costing</button>
              </>
            )
          )}

          {/* ═══ TAB 4 — COSTING (ADMIN PROTECTED) ════════════════════════════════ */}
          {tab === 4 && (
            !isAdminUnlocked ? (
              <AdminGate onUnlock={handleAdminUnlock} onCancel={handleAdminCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Product Costing & MRP</div>
                    <div style={{ fontSize: 11, color: C.dim }}>Raw materials + packaging + production → per-container cost → MRP</div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <button onClick={() => { setIsAdminUnlocked(false); showToast("Admin session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                      👑 Lock Tab
                    </button>
                    {costPdfUrl && <a href={costPdfUrl} download={`Costing_${prodName.replace(/\s+/g, "_")}.pdf`} style={ST.aBtn}>⬇ Download Costing Sheet</a>}
                    <button onClick={genCostPdf} disabled={costPdfLoad} style={{ ...ST.btnGhost, opacity: costPdfLoad ? 0.6 : 1 }}>
                      {costPdfLoad ? "⏳ Building…" : costPdfUrl ? "🔄 Regenerate" : "📊 Download Costing Sheet"}
                    </button>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
                  <div>
                    <div style={ST.card}>
                      <div style={ST.secTit}>Cost Build-Up</div>
                      {[...ING_SECTIONS, ...OIL_ING_SECTIONS].filter(sec => {
                        const isOilSec = OIL_ING_SECTIONS.some(s => s.key === sec.key);
                        if (prodType === "Oil") return isOilSec;
                        return !isOilSec;
                      }).map(sec => {
                        const items = allIngredientsCalc[sec.key] || [];
                        if (!items.length) return null;
                        const secCost = items.reduce((s, x) => s + safeN(x.cost), 0);
                        return (
                          <div key={sec.key} style={{ background: C.bg3, borderRadius: 5, padding: "8px 10px", marginBottom: 7, borderLeft: `3px solid ${sec.color}` }}>
                            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                              <span style={{ fontSize: 11, color: sec.color, fontWeight: 700 }}>{sec.label}</span>
                              <span style={{ fontFamily: "monospace", color: sec.color }}>Rs.{fmt(secCost, 0)}</span>
                            </div>
                            {items.map(x => (
                              <div key={x.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: C.dim, padding: "1px 0 1px 8px" }}>
                                <span>{x.name || "Unknown"} ({fmt(x.reqKg, 3)}kg @ Rs.{x.rate}/kg)</span>
                                <span style={{ fontFamily: "monospace" }}>Rs.{fmt(x.cost, 0)}</span>
                              </div>
                            ))}
                          </div>
                        );
                      })}
                      <div style={{ background: C.bg3, borderRadius: 5, padding: "8px 10px", marginBottom: 7, borderLeft: `3px solid ${C.pur}` }}>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                          <span style={{ fontSize: 11, color: C.pur, fontWeight: 700 }}>Packaging — {primaryVariant?.label} ({primaryVariant?.size} {primaryVariant?.packUnit} · {fmtInt(primaryCalc.bottles)} containers)</span>
                          <span style={{ fontFamily: "monospace", color: C.pur }}>Rs.{fmt(totalPackCost, 0)}</span>
                        </div>
                        {[["Container", primaryVariant?.container], ["Box", primaryVariant?.box], ["Label", primaryVariant?.label_c], ["Fill & Pack", primaryVariant?.fill]].map(([l, v]) => (
                          <div key={l} style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: C.dim, padding: "1px 0 1px 8px" }}>
                            <span>{l} (Rs.{v} × {fmtInt(primaryCalc.bottles)})</span>
                            <span style={{ fontFamily: "monospace" }}>Rs.{fmt(pN(v) * primaryCalc.bottles, 0)}</span>
                          </div>
                        ))}
                      </div>
                      <div style={{ background: C.bg3, borderRadius: 5, padding: "8px 10px", marginBottom: 7, borderLeft: `3px solid ${C.gold}` }}>
                        <div style={{ fontSize: 9, color: C.dim, fontFamily: "monospace", marginBottom: 7, textTransform: "uppercase", letterSpacing: 1 }}>Production / Manufacturing</div>
                        {[["Labour (Rs.)", labour, setLabour], ["Machinery (Rs.)", mchCost, setMchCost], ["Overhead (Rs.)", overhead, setOverhead]].map(([lbl2, val, setter]) => (
                          <div style={ST.prow} key={lbl2}>
                            <span style={{ fontSize: 11 }}>{lbl2}</span>
                            <input type="number" style={{ ...ST.inp, width: 110, textAlign: "right", fontSize: 12 }} value={val} onChange={e => setter(e.target.value)} />
                          </div>
                        ))}
                        <div style={{ ...ST.prow, borderBottom: "none" }}><span style={{ fontSize: 10, color: C.dim }}>Total</span><span style={{ fontFamily: "monospace", color: C.gold }}>Rs.{fmt(totalProdCost, 0)}</span></div>
                      </div>
                      <div style={{ background: "#080e20", borderRadius: 6, padding: "10px 12px", border: `1px solid ${C.acc}33` }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 5 }}>
                          <span style={{ fontWeight: 800, fontSize: 14, color: "#fff" }}>Total COGS (Batch)</span>
                          <span style={{ color: C.acc, fontWeight: 900, fontSize: 20, fontFamily: "'Rajdhani',sans-serif" }}>Rs.{fmt(totalCOGS, 0)}</span>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}><span style={{ color: C.dim }}>Cost per container ({fmtInt(totalBottles)} containers)</span><span style={{ color: C.acc, fontFamily: "monospace" }}>Rs.{fmt(cogPerBottle)}</span></div>
                      </div>
                    </div>
                  </div>

                  <div>
                    <div style={ST.card}>
                      <div style={ST.secTit}>Margins & MRP</div>
                      {[["Profit Margin (%)", margin, setMargin], ["GST (%)", gst, setGst], ["Retailer / Distributor Margin (%)", retMgn, setRetMgn]].map(([lbl2, val, setter]) => (
                        <div style={ST.prow} key={lbl2}>
                          <span style={{ fontSize: 11 }}>{lbl2}</span>
                          <input type="number" style={{ ...ST.inp, width: 90, textAlign: "right" }} value={val} onChange={e => setter(e.target.value)} />
                        </div>
                      ))}
                      <div style={{ textAlign: "center", margin: "16px 0 8px" }}>
                        <div style={{ fontSize: 8, color: C.dim, fontFamily: "monospace", letterSpacing: 2 }}>SUGGESTED MRP PER CONTAINER</div>
                        <div style={{ fontSize: 44, fontWeight: 900, color: C.grn, lineHeight: 1.1, fontFamily: "'Rajdhani',sans-serif" }}>Rs.{fmt(mrpPerBottle)}</div>
                        <div style={{ fontSize: 9, color: C.dim, fontFamily: "monospace" }}>incl. all margins + GST</div>
                      </div>
                      <div style={{ background: C.bg3, borderRadius: 6, padding: "10px 12px", marginBottom: 12 }}>
                        {[["Raw Materials", safeN(rawMatCost / (totalBottles || 1)), C.grn], ["Packaging", packPerBottle, C.pur], ["Production share", safeN(totalProdCost / (totalBottles || 1)), C.gold], ["COGS / Container", cogPerBottle, C.acc], [`After Margin (${margin}%)`, withMargin, "#86efac"], [`After GST (${gst}%)`, withGST, "#fde68a"], [`MRP (${retMgn}% trade)`, mrpPerBottle, C.grn]].map(([l, v, c]) => (
                          <div key={l} style={{ display: "flex", justifyContent: "space-between", padding: "4px 0", borderBottom: `1px solid ${C.bg2}`, fontSize: 11 }}>
                            <span style={{ color: C.dim }}>{l}</span>
                            <span style={{ color: c, fontWeight: 700, fontFamily: "monospace" }}>Rs.{fmt(v)}</span>
                          </div>
                        ))}
                      </div>
                      {!approved
                        ? <button onClick={() => { setApproved(true); setProcPdfUrl(null); setTab(5); }} style={{ background: "linear-gradient(135deg,#004488,#00c8ff)", color: C.bg, border: "none", borderRadius: 7, padding: "11px 20px", fontSize: 12, fontWeight: 800, cursor: "pointer", width: "100%", letterSpacing: 1, boxShadow: `0 0 18px ${C.acc}33` }}>
                          ✅ APPROVE & GO TO PROCUREMENT
                        </button>
                        : <div style={{ textAlign: "center", color: C.grn, fontWeight: 800, fontFamily: "monospace", padding: 10, background: "#081810", borderRadius: 6 }}>✅ Approved</div>
                      }
                    </div>
                  </div>
                </div>
              </>
            )
          )}

          {/* ═══ TAB 5 — PROCUREMENT (ADMIN PROTECTED) ════════════════════════════ */}
          {tab === 5 && (
            !isAdminUnlocked ? (
              <AdminGate onUnlock={handleAdminUnlock} onCancel={handleAdminCancel} />
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: "#fff", letterSpacing: 1 }}>Procurement Sheet</div>
                    <div style={{ fontSize: 11, color: C.dim }}>Batch ingredient requirement · materials to procure · PDF export</div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <button onClick={() => { setIsAdminUnlocked(false); showToast("Admin session locked 🔒", "#f59e0b"); }} style={{ background: "#1a0808", border: "1px solid #ef444444", color: "#f87171", borderRadius: 4, padding: "3px 8px", fontSize: 10, cursor: "pointer", fontFamily: "monospace" }}>
                      👑 Lock Tab
                    </button>
                    {procPdfUrl && <a href={procPdfUrl} download={`Procurement_${prodName.replace(/\s+/g, "_")}.pdf`} style={ST.aBtn}>⬇ Download PDF</a>}
                    <button onClick={genProcPdf} disabled={procPdfLoad} style={{ ...ST.btnGhost, opacity: procPdfLoad ? 0.6 : 1 }}>
                      {procPdfLoad ? "⏳ Building…" : procPdfUrl ? "🔄 Regenerate" : "📄 Generate PDF"}
                    </button>
                  </div>
                </div>

                {approved && (
                  <div style={{ ...ST.card, border: `1px solid ${C.grn}33`, background: C.bg3 }}>
                    <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                      {[["Product", prodName, C.grn], ["Form", prodType, C.acc], ["Wt", `${tabletWt}mg`, C.gold], ["Batch", `${batchWt}kg`, C.acc], ["Total", `${fmtInt(totalTablets)} units`, C.grn], ["Containers", fmtInt(totalBottles), C.grn], ["MRP/Cont.", `Rs.${fmt(mrpPerBottle)}`, C.grn], ["Cost/Cont.", `Rs.${fmt(cogPerBottle)}`, C.gold], ["Date", today, C.dim]].map(([l, v, c]) => (
                        <div key={l}><span style={ST.lbl}>{l}</span><div style={{ fontSize: 12, color: c, fontWeight: 700 }}>{v}</div></div>
                      ))}
                    </div>
                  </div>
                )}

                {[...ING_SECTIONS, ...OIL_ING_SECTIONS].filter(sec => {
                  const items = allIngredientsCalc[sec.key] || [];
                  const isOilSec = OIL_ING_SECTIONS.some(s => s.key === sec.key);
                  if (prodType === "Oil") return isOilSec && items.length > 0;
                  return !isOilSec && items.length > 0;
                }).map(sec => {
                  const items = allIngredientsCalc[sec.key] || [];
                  if (!items.length) return null;
                  return (
                    <div key={sec.key} style={{ ...ST.card, border: `1px solid ${sec.color}22` }}>
                      <div style={{ color: sec.color, fontWeight: 800, fontSize: 11, marginBottom: 8, fontFamily: "monospace", textTransform: "uppercase", letterSpacing: 2 }}>{sec.label} ({items.length})</div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead><tr>{["Ingredient", sec.perBatch ? "Qty/Batch" : "mg/Tab", "Required(kg)", "In Stock(kg)", "Shortfall", "Rate", "Cost(Rs.)", "Status"].map(h => <th key={h} style={ST.th}>{h}</th>)}</tr></thead>
                          <tbody>
                            {items.map((x, i) => (
                              <tr key={x.id} style={{ background: i % 2 === 0 ? C.bg3 : "transparent" }}>
                                <td style={ST.td}><strong style={{ color: "#fff" }}>{x.name || "—"}</strong></td>
                                <td style={{ ...ST.td, fontFamily: "monospace" }}>{x.qty} {sec.perBatch ? x.unit : "mg"}</td>
                                <td style={{ ...ST.td, fontFamily: "monospace", color: C.gold }}>{fmt(x.reqKg, 3)}</td>
                                <td style={{ ...ST.td, fontFamily: "monospace", color: x.inStockKg === null ? C.dim : x.shortfall > 0 ? C.gold : C.grn }}>{x.inStockKg === null ? "Not in register" : fmt(x.inStockKg, 2)}</td>
                                <td style={{ ...ST.td, fontFamily: "monospace", color: x.shortfall > 0 ? C.red : C.grn }}>{x.inStockKg === null ? "—" : x.shortfall > 0 ? `${fmt(x.shortfall, 3)} ⚠` : "—"}</td>
                                <td style={{ ...ST.td, fontFamily: "monospace" }}>Rs.{x.rate}/kg</td>
                                <td style={{ ...ST.td, fontFamily: "monospace", color: C.gold }}>Rs.{fmt(x.cost, 0)}</td>
                                <td style={ST.td}>
                                  {x.inStockKg === null
                                    ? <span style={{ background: "#1a2a3a", color: C.dim, borderRadius: 20, padding: "2px 10px", fontSize: 10, fontWeight: 800, letterSpacing: 1, fontFamily: "monospace" }}>N/A</span>
                                    : x.shortfall > 0
                                      ? <span style={{ background: C.red, color: "#fff", borderRadius: 20, padding: "2px 10px", fontSize: 10, fontWeight: 800, letterSpacing: 1, fontFamily: "monospace" }}>ORDER</span>
                                      : <span style={{ background: C.grn, color: "#fff", borderRadius: 20, padding: "2px 10px", fontSize: 10, fontWeight: 800, letterSpacing: 1, fontFamily: "monospace" }}>OK</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}

                {procureMats.length > 0 && (
                  <div style={ST.card}>
                    <div style={{ color: C.gold, fontWeight: 800, fontSize: 11, marginBottom: 8, fontFamily: "monospace", textTransform: "uppercase", letterSpacing: 2 }}>⚠ Materials to Procure — {procureMats.length} Items</div>
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead><tr>{["Material", "Supplier", "In Stock", "Min Req.", "Deficit", "Rate", "Order Qty", "Est. Cost"].map(h => <th key={h} style={ST.th}>{h}</th>)}</tr></thead>
                        <tbody>
                          {procureMats.map((m, i) => {
                            const deficit = Math.max(0, m.minStock - m.stock), suggested = deficit * 2, qty = pN(orderQty[m.id] ?? suggested);
                            return (
                              <tr key={m.id} style={{ background: m.stock === 0 ? "#1a0808" : i % 2 === 0 ? C.bg3 : "transparent" }}>
                                <td style={ST.td}><strong style={{ color: "#fff" }}>{m.name}</strong></td>
                                <td style={{ ...ST.td, fontSize: 11, color: C.dim }}>{m.supplier}</td>
                                <td style={{ ...ST.td, color: m.stock === 0 ? C.red : C.gold, fontWeight: 700 }}>{m.stock} {m.unit}</td>
                                <td style={{ ...ST.td, color: C.dim }}>{m.minStock} {m.unit}</td>
                                <td style={{ ...ST.td, color: C.gold }}>{deficit} {m.unit}</td>
                                <td style={ST.td}>Rs.{m.rate}</td>
                                <td style={ST.td}>
                                  <input type="number" style={{ ...ST.inp, width: 76, fontSize: 11, padding: "3px 6px" }} value={orderQty[m.id] ?? suggested} onChange={e => setOrderQty(p => ({ ...p, [m.id]: e.target.value }))} />
                                  <span style={{ fontSize: 9, color: C.dim, fontFamily: "monospace" }}> {m.unit}</span>
                                </td>
                                <td style={{ ...ST.td, color: C.gold, fontWeight: 700, fontFamily: "monospace" }}>Rs.{(qty * m.rate).toLocaleString("en-IN")}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div style={{ textAlign: "right", marginTop: 8, fontSize: 13, fontWeight: 800, color: C.gold }}>
                      TOTAL: Rs.{procureMats.reduce((s, m) => s + pN(orderQty[m.id] ?? Math.max(0, m.minStock - m.stock) * 2) * m.rate, 0).toLocaleString("en-IN")}
                    </div>
                  </div>
                )}

                {procureMats.length === 0 && (
                  <div style={{ ...ST.card, textAlign: "center", padding: 24, color: C.grn, fontFamily: "monospace" }}>
                    ✅ All batch ingredients are adequately stocked!
                  </div>
                )}
              </>
            )
          )}

        </div>
      </div>
    </div>
  );
}