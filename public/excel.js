'use strict';
/* Import d'un devis depuis Excel (.xlsx) ou CSV, entièrement dans le navigateur (aucun envoi à un tiers).
   Les colonnes sont reconnues par leur titre (Désignation, Quantité, Unité, Prix, TVA, Référence, Total…),
   puis le devis passe par le même écran de vérification que l'import PDF. Un modèle Excel est proposé. */
(function () {
  const td = new TextDecoder('utf-8');

  /* ---------- lecture d'un fichier .xlsx (archive ZIP de fichiers XML) ---------- */
  async function unzip(buf) {
    const v = new DataView(buf), u8 = new Uint8Array(buf), files = {};
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Ce fichier n\'est pas un classeur Excel (.xlsx) valide.');
    const count = v.getUint16(eocd + 10, true); let p = v.getUint32(eocd + 16, true);
    for (let n = 0; n < count; n++) {
      if (v.getUint32(p, true) !== 0x02014b50) break;
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
      files[name] = { method, csize, off };
      p += 46 + nlen + elen + clen;
    }
    return async name => {
      const f = files[name]; if (!f) return null;
      const start = f.off + 30 + v.getUint16(f.off + 26, true) + v.getUint16(f.off + 28, true), data = u8.subarray(start, start + f.csize);
      if (f.method === 0) return td.decode(data);
      if (f.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('Format de compression non pris en charge par ce navigateur : enregistrez le fichier en CSV.');
      const out = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
      return td.decode(out);
    };
  }
  const xml = s => new DOMParser().parseFromString(s, 'application/xml');
  const byTag = (node, tag) => Array.from(node.getElementsByTagName(tag));
  const colIndex = ref => { const m = /^([A-Z]+)/.exec(ref || ''); let n = 0; if (m) for (const ch of m[1]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  async function readXlsx(buf) {
    const get = await unzip(buf);
    const wb = await get('xl/workbook.xml'); if (!wb) throw new Error('Classeur Excel illisible.');
    const rels = xml(await get('xl/_rels/workbook.xml.rels') || '<r/>');
    const target = {}; byTag(rels, 'Relationship').forEach(r => { target[r.getAttribute('Id')] = r.getAttribute('Target'); });
    const sheets = byTag(xml(wb), 'sheet').map(s => {
      const t = target[s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')] || '';
      return { name: s.getAttribute('name'), path: t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '') };
    });
    const ssx = await get('xl/sharedStrings.xml');
    const shared = ssx ? byTag(xml(ssx), 'si').map(si => byTag(si, 't').map(t => t.textContent).join('')) : [];
    const out = [];
    for (const sh of sheets) {
      const sx = await get(sh.path); if (!sx) continue;
      const rows = [];
      byTag(xml(sx), 'row').forEach(r => {
        const ri = (+r.getAttribute('r') || rows.length + 1) - 1, row = [];
        byTag(r, 'c').forEach((c, k) => {
          const t = c.getAttribute('t'), vEl = byTag(c, 'v')[0], ci = c.getAttribute('r') ? colIndex(c.getAttribute('r')) : k;
          let val = '';
          if (t === 's') val = shared[+(vEl && vEl.textContent)] || '';
          else if (t === 'inlineStr') val = byTag(c, 't').map(x => x.textContent).join('');
          else if (t === 'b') val = vEl && vEl.textContent === '1' ? 'VRAI' : 'FAUX';
          else val = vEl ? vEl.textContent : '';
          row[ci] = t === 's' || t === 'inlineStr' || t === 'str' ? String(val) : (val !== '' && isFinite(+val) ? +val : val);
        });
        rows[ri] = row;
      });
      out.push({ name: sh.name, rows: Array.from(rows, r => Array.from(r || [], x => (x == null ? '' : x))) });
    }
    return out;
  }
  /* ---------- CSV (séparateur ; , ou tabulation, guillemets) ---------- */
  function readCsv(buf) {
    let text = td.decode(buf);
    if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
    text = text.replace(/^﻿/, '');
    const first = text.split(/\r?\n/).slice(0, 5).join('\n');
    const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"') q = true;
      else if (ch === sep) { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return [{ name: 'CSV', rows }];
  }

  /* ---------- reconnaissance des colonnes et des lignes ---------- */
  const fold = s => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
  const numOf = v => {
    if (typeof v === 'number') return v;
    const s = String(v == null ? '' : v).replace(/[\s  €]/g, '').replace(/%$/, '');
    if (!/^-?[\d.,]+$/.test(s)) return null;
    const t = s.includes(',') && s.includes('.') ? (s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')) : s.replace(',', '.');
    const n = parseFloat(t); return isFinite(n) ? n : null;
  };
  const COLS = [
    ['total', /\b(total|montant)\b/],
    ['price', /prix|p\.?\s?u\b|^pu\b|tarif|cout unit/],
    ['vat', /\btva\b|taxe/],
    ['qty', /^qte|quantit|^qt\b|^nb\b|nombre/],
    ['unit', /^unit(e|es)?\b|^u\.?$|^un\.?$|^u\.?\s?v\.?$|^uv$/],
    ['ref', /^ref|reference|^code/],
    ['desc', /designation|description|libelle|prestation|article|produit|intitule|travaux|detail|ouvrage/],
  ];
  function mapHeader(row) {
    const map = {};
    row.forEach((cell, i) => {
      const f = fold(cell); if (!f || f.length > 40) return;
      for (const [k, re] of COLS) if (map[k] == null && re.test(f)) { map[k] = i; break; }
    });
    return map;
  }
  function findTable(rows) {
    let best = null;
    rows.slice(0, 40).forEach((r, i) => {
      const m = mapHeader(r), score = Object.keys(m).length + (m.desc != null ? 2 : 0) + (m.price != null || m.total != null ? 2 : 0);
      if (m.desc != null && (m.price != null || m.total != null || m.qty != null) && (!best || score > best.score)) best = { i, map: m, score };
    });
    if (best) return best;
    // pas de titres : texte le plus long = désignation, puis les colonnes de nombres dans l'ordre (quantité, prix, total)
    const width = Math.max(0, ...rows.map(r => r.length)), stat = [];
    for (let c = 0; c < width; c++) {
      let txt = 0, nb = 0, len = 0;
      rows.forEach(r => { const v = r[c]; if (v === '' || v == null) return; if (numOf(v) != null) nb++; else { txt++; len += String(v).length; } });
      stat.push({ c, txt, nb, len });
    }
    const desc = stat.filter(s => s.txt).sort((a, b) => b.len - a.len)[0]; if (!desc) return null;
    const nums = stat.filter(s => s.nb >= 2 && s.c !== desc.c).map(s => s.c);
    const map = { desc: desc.c };
    if (nums.length >= 3) { map.qty = nums[0]; map.price = nums[1]; map.total = nums[2]; } else if (nums.length === 2) { map.qty = nums[0]; map.price = nums[1]; } else if (nums.length === 1) map.price = nums[0];
    return { i: -1, map, score: 0 };
  }
  const isoFromExcel = v => {
    if (typeof v === 'number' && v > 20000 && v < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + v * 864e5); return d.toISOString().slice(0, 10); }
    const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(String(v || '')); if (!m) return '';
    const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  };
  function toDoc(sheet, forced) {
    const rows = sheet.rows.filter(Boolean), t = forced || findTable(rows);
    if (!t) throw new Error('Aucune ligne de devis trouvée dans ce fichier. Utilisez le modèle Excel proposé.');
    const M = t.map, cell = (r, k) => (M[k] != null ? r[M[k]] : '');
    const defVat = num(db.settings.defaultVat), exempt = !!db.company.vatExempt;
    const doc = { kind: 'devis', number: '', date: '', validUntil: '', dueDate: '', title: '', discount: 0,
      client: { type: 'particulier', name: '', address: '', siret: '', vatNumber: '', email: '', phone: '', contact: '' },
      lines: [], notes: '', bank: '', payments: [], totalHt: 0, totalTtc: 0 };
    // informations au-dessus du tableau : « Client : … », « Objet : … », « Devis n° … », « Date : … »
    rows.slice(0, t.i < 0 ? 0 : t.i).forEach(r => r.forEach((v, c) => {
      const f = fold(v), inCell = /^(devis|facture)\s*(n[°o]|numero)\s*:?\s*([\w./-]+)$/i.exec(String(v).trim());
      if (inCell && !doc.number) { doc.number = inCell[3].slice(0, 40); return; }          // « DEVIS N° 2026-118 » dans une seule case
      const next = r.slice(c + 1).find(x => x !== '' && x != null);
      const val = next != null ? next : String(v).split(/[:：]/).slice(1).join(':').trim();
      if (!val) return;
      if (/^client|^nom du client/.test(f) && !doc.client.name) doc.client.name = String(val).trim();
      else if (/^adresse/.test(f) && !doc.client.address) doc.client.address = String(val).trim();
      else if (/^(e-?mail|courriel)/.test(f) && !doc.client.email) doc.client.email = String(val).trim();
      else if (/^(tel|telephone|portable)/.test(f) && !doc.client.phone) doc.client.phone = String(val).trim();
      else if (/^(objet|chantier|titre|projet)/.test(f) && !doc.title) doc.title = String(val).trim();
      else if (/^(devis|facture)?\s*(n[°o]|numero)/.test(f) && !doc.number) doc.number = String(val).trim().slice(0, 40);
      else if (/^date/.test(f) && !doc.date) doc.date = isoFromExcel(val);
      else if (/^remise/.test(f)) doc.discount = Math.min(100, Math.max(0, numOf(val) || 0));
    }));
    if (/facture/.test(fold(sheet.name)) || rows.slice(0, 6).some(r => r.some(v => /^facture\b/.test(fold(v))))) doc.kind = 'facture';
    for (const r of rows.slice(t.i + 1)) {
      const desc = String(cell(r, 'desc') == null ? '' : cell(r, 'desc')).trim(), f = fold(desc);
      const qty = numOf(cell(r, 'qty')), price = numOf(cell(r, 'price')), total = numOf(cell(r, 'total'));
      let vat = numOf(cell(r, 'vat'));
      if (!desc && qty == null && price == null && total == null) continue;
      // lignes de totaux : servent seulement à vérifier le calcul
      if (/^(sous[- ]?total|total|montant|net a payer|tva\b|acompte|reste)/.test(f) || (!desc && total != null && price == null)) {
        const val = total != null ? total : price != null ? price : r.map(numOf).filter(x => x != null).pop();
        if (/ttc|net a payer/.test(f) && val) doc.totalTtc = val; else if (/^total\s*h\.?t|^montant\s*h\.?t|^total$/.test(f) && val) doc.totalHt = val;
        if (/^sous[- ]?total/.test(f)) doc.lines.push({ type: 'subtotal', ref: '', desc: 'Sous Total', qty: 0, unit: '', price: 0, vat: 0 });
        continue;
      }
      const unitTxt = String(cell(r, 'unit') || '').trim();
      if (desc && qty == null && price == null && (total == null || (M.qty != null && !unitTxt))) { doc.lines.push({ type: 'title', ref: '', desc, qty: 0, unit: '', price: 0, vat: 0 }); continue; }
      const priceCell = M.price != null ? cell(r, 'price') : cell(r, 'total');
      if (price == null && total == null && priceCell !== '' && priceCell != null) doc.notes = (doc.notes ? doc.notes + '\n' : '') + `${desc} : « ${String(priceCell).trim()} »`;
      let q = qty != null ? qty : 1, p = price;
      if (p == null && total != null) p = q ? total / q : total;
      if (vat != null && vat > 0 && vat <= 1) vat *= 100;            // 20 % saisi au format pourcentage d'Excel (0,2)
      doc.lines.push({ type: 'item', ref: String(cell(r, 'ref') || '').trim().slice(0, 40), desc: desc || 'Prestation', qty: Math.round(q * 1e4) / 1e4,
        unit: String(cell(r, 'unit') || '').trim().slice(0, 20), price: Math.round((p || 0) * 1e4) / 1e4, vat: exempt ? 0 : vat != null ? vat : defVat });
    }
    while (doc.lines.length && doc.lines[doc.lines.length - 1].type !== 'item') doc.lines.pop();
    return doc;
  }

  /* ---------- modèle Excel à télécharger (.xlsx généré ici, sans bibliothèque) ---------- */
  const crcT = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function zip(entries) {
    const enc = new TextEncoder(), parts = [], central = []; let off = 0;
    for (const [name, text] of entries) {
      const data = enc.encode(text), nm = enc.encode(name), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nm.length, true);
      parts.push(new Uint8Array(h.buffer), nm, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), nm);
      off += 30 + nm.length + data.length;
    }
    const csize = central.reduce((s, x) => s + x.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }
  function template() {
    const x = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const vat = num(db.settings.defaultVat) || 20;
    const rows = [
      [['Client', 1], ['', 0]], [['Adresse', 1], ['', 0]], [['Objet des travaux', 1], ['', 0]], [],
      [['Référence', 2], ['Désignation', 2], ['Quantité', 2], ['Unité', 2], ['Prix unitaire HT', 2], ['TVA %', 2]],
      [['', 0], ['Préparation du chantier', 0], [1, 0], ['forfait', 0], [150, 0], [vat, 0]],
      [['', 0], ['Fourniture et pose (exemple : à remplacer)', 0], [12, 0], ['m²', 0], [45, 0], [vat, 0]],
    ];
    const col = i => String.fromCharCode(65 + i);
    const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="18" customWidth="1"/><col min="2" max="2" width="52" customWidth="1"/><col min="3" max="4" width="11" customWidth="1"/><col min="5" max="5" width="17" customWidth="1"/><col min="6" max="6" width="8" customWidth="1"/></cols><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map(([v, s], c) => v === '' ? `<c r="${col(c)}${i + 1}" s="${s}"/>` : typeof v === 'number' ? `<c r="${col(c)}${i + 1}" s="${s}"><v>${v}</v></c>` : `<c r="${col(c)}${i + 1}" t="inlineStr" s="${s}"><is><t>${x(v)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
    const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF263238"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="0" applyFont="1"><alignment horizontal="left"/></xf><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/></cellXfs></styleSheet>';
    const blob = zip([
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Devis" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
      ['xl/worksheets/sheet1.xml', sheet], ['xl/styles.xml', styles],
    ]);
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'modele-devis-optidevis.xlsx';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  /* ---------- écran d'import ---------- */
  let file = null, sheets = null, table = null;
  /* ---------- choix des colonnes : ligne des titres et correspondance de chaque colonne ---------- */
  const FIELDS = [['desc', 'Désignation', true], ['qty', 'Quantité'], ['unit', 'Unité'], ['price', 'Prix unitaire HT'], ['total', 'Total de la ligne'], ['vat', 'TVA'], ['ref', 'Référence']];
  const letter = c => { let s = ''; c++; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
  const short = v => { const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return t.length > 28 ? t.slice(0, 27) + '…' : t; };
  const curSheet = () => sheets[+(($('#xlSheet') || {}).value || 0)];
  function renderMap() {
    const box = $('#xlMap'); if (!box || !sheets) return;
    const rows = curSheet().rows.filter(Boolean);
    if (!table) table = findTable(rows) || { i: -1, map: {} };
    const width = Math.max(1, ...rows.slice(0, 200).map(r => r.length));
    const head = table.i >= 0 ? rows[table.i] || [] : [];
    // libellé d'une colonne : son titre, sinon un exemple de contenu
    const colLabel = c => { const h = short(head[c]); if (h) return `${letter(c)} — ${h}`; const ex = rows.slice(table.i + 1, table.i + 30).map(r => r[c]).find(v => v !== '' && v != null); return `${letter(c)}${ex != null ? ' — ex. ' + short(ex) : ''}`; };
    const rowOpts = rows.slice(0, 40).map((r, i) => `<option value="${i}" ${table.i === i ? 'selected' : ''}>Ligne ${i + 1} : ${esc(r.filter(v => v !== '' && v != null).slice(0, 5).map(short).join(' | ') || '(vide)')}</option>`).join('');
    box.innerHTML = `<div class="xl-map"><h3 style="margin:16px 0 4px">Colonnes à prendre en compte</h3>
      <p class="muted" style="font-size:.85rem;margin:0 0 10px">OptiDevis a reconnu les colonnes ci-dessous. Changez-les si besoin : l'aperçu se met à jour.</p>
      <div class="field"><label>Ligne des titres du tableau</label><select id="xlHead"><option value="-1" ${table.i < 0 ? 'selected' : ''}>Aucune (le tableau n'a pas de titres)</option>${rowOpts}</select></div>
      <div class="xl-grid">${FIELDS.map(([k, l, req]) => `<div class="field"><label>${l}${req ? ' *' : ''}</label><select data-xlk="${k}"><option value="">— ne pas utiliser —</option>${Array.from({ length: width }, (_, c) => `<option value="${c}" ${table.map[k] === c ? 'selected' : ''}>${esc(colLabel(c))}</option>`).join('')}</select></div>`).join('')}</div>
      <p class="muted" style="font-size:.8rem;margin:2px 0 0">Plusieurs colonnes de prix (par exemple vos tarifs et ceux d'un expert) ? Choisissez celle à reprendre. Une colonne de <b>totaux</b> peut servir seule : choisissez-la dans « Total de la ligne » et « ne pas utiliser » pour le prix unitaire, le prix est alors calculé (total ÷ quantité).</p>
      <div id="xlPrev"></div></div>`;
    $('#xlHead').onchange = e => {
      const i = +e.target.value;
      if (i < 0) { const g = findTable(rows.filter((_, k) => k > 0)); table = { i: -1, map: g ? g.map : {} }; }
      else { const m = mapHeader(rows[i]); table = { i, map: m }; }
      renderMap();
    };
    box.querySelectorAll('[data-xlk]').forEach(s => { s.onchange = () => { const k = s.dataset.xlk; if (s.value === '') delete table.map[k]; else table.map[k] = +s.value; renderPrev(); }; });
    renderPrev();
  }
  function renderPrev() {
    const el = $('#xlPrev'); if (!el) return;
    if (table.map.desc == null) { el.innerHTML = '<p class="form-err" style="margin:8px 0">Choisissez la colonne « Désignation ».</p>'; $('#xlGo').disabled = true; return; }
    let d; try { d = toDoc(curSheet(), table); } catch (e) { el.innerHTML = `<p class="form-err">${esc(e.message)}</p>`; return; }
    const items = d.lines.filter(l => l.type !== 'subtotal').slice(0, 6), n = d.lines.filter(l => l.type === 'item').length;
    $('#xlGo').disabled = !n;
    el.innerHTML = `<p class="muted" style="font-size:.85rem;margin:10px 0 6px">Aperçu : <b>${n} ligne${n > 1 ? 's' : ''}</b> de prestation${d.lines.length > 6 ? ' (6 premières affichées)' : ''}</p>
      <div style="overflow-x:auto"><table class="list xl-prev"><thead><tr><th>Désignation</th><th class="right">Qté</th><th>Unité</th><th class="right">PU HT</th><th class="right">TVA</th><th class="right">Total HT</th></tr></thead><tbody>${items.map(l => l.type === 'title'
        ? `<tr class="kindrow"><td colspan="6"><b>${esc(l.desc)}</b></td></tr>`
        : `<tr><td>${esc(l.desc)}</td><td class="right">${fmtNum.format(l.qty)}</td><td>${esc(l.unit)}</td><td class="right">${money(l.price)}</td><td class="right">${fmtNum.format(l.vat)} %</td><td class="right">${money(l.qty * l.price)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Aucune ligne avec ces colonnes.</td></tr>'}</tbody></table></div>`;
  }
  function excelOpen() {
    document.querySelectorAll('.seg2 [data-act]').forEach(b => b.classList.toggle('on', b.dataset.act === 'imp-excel'));
    file = null; sheets = null;
    $('#impBody').innerHTML = `<p class="muted" style="margin:10px 0">Votre devis est dans un tableau Excel ? Déposez le fichier : OptiDevis reconnaît les colonnes (désignation, quantité, unité, prix, TVA, référence) et recrée le devis. Vous vérifiez et corrigez avant de le créer. Le fichier est lu sur votre appareil, il n'est envoyé nulle part.</p>
      <label class="dropzone" id="xlDrop"><input type="file" id="xlFile" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" hidden><b>Choisir un fichier Excel</b><span class="muted">.xlsx ou .csv — ou glissez-le ici</span><span id="xlName" class="muted"></span></label>
      <div class="field" id="xlSheetF" hidden style="margin-top:12px"><label>Feuille à importer</label><select id="xlSheet"></select></div>
      <div id="xlMap"></div>
      <p class="muted" style="font-size:.82rem;margin:12px 0">Pas encore de tableau ? <a href="#" data-act="xl-template">Télécharger le modèle Excel</a> : une ligne par prestation, puis importez-le ici.</p>
      <div class="form-err" id="impErr" hidden></div>
      <div class="row" style="justify-content:flex-end"><button class="btn primary" id="xlGo" data-act="xl-run" disabled>Lire le fichier</button></div>`;
    const inp = $('#xlFile'), drop = $('#xlDrop');
    const set = async f => {
      const err = $('#impErr'); err.hidden = true; if (!f) return;
      if (/\.(xls|ods|numbers)$/i.test(f.name)) { err.hidden = false; err.textContent = 'Ce format n\'est pas lu : dans Excel, faites « Fichier → Enregistrer sous » et choisissez « Classeur Excel (.xlsx) » ou « CSV ».'; return; }
      if (!/\.(xlsx|csv|txt)$/i.test(f.name)) { err.hidden = false; err.textContent = 'Choisissez un fichier Excel (.xlsx) ou CSV.'; return; }
      if (f.size > 10e6) { err.hidden = false; err.textContent = 'Fichier trop volumineux (10 Mo maximum).'; return; }
      file = f; $('#xlName').textContent = f.name + ' — ' + Math.round(f.size / 1024) + ' Ko';
      try {
        const buf = await f.arrayBuffer();
        sheets = /\.xlsx$/i.test(f.name) ? await readXlsx(buf) : readCsv(buf);
        sheets = sheets.filter(s => s.rows.some(r => r && r.some(v => v !== '' && v != null)));
        if (!sheets.length) throw new Error('Ce fichier est vide.');
        const sel = $('#xlSheet'); sel.innerHTML = sheets.map((s, i) => `<option value="${i}">${esc(s.name)}</option>`).join('');
        sel.onchange = () => { table = null; renderMap(); };
        $('#xlSheetF').hidden = sheets.length < 2; $('#xlGo').disabled = false;
        table = null; renderMap();
      } catch (e) { err.hidden = false; err.textContent = e.message || 'Fichier illisible.'; $('#xlGo').disabled = true; }
    };
    inp.onchange = () => set(inp.files[0]);
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); }; drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); set(e.dataTransfer.files[0]); };
  }
  function excelRun() {
    const err = $('#impErr'); err.hidden = true; if (!sheets) return;
    try {
      const doc = toDoc(curSheet(), table);
      if (!doc.lines.some(l => l.type === 'item')) throw new Error('Aucune ligne avec un prix trouvée. Vérifiez que le tableau a une colonne « Désignation » et une colonne « Prix » (ou utilisez le modèle).');
      imp.doc = doc; imp.source = 'excel'; imp.warnings = [];
      const n = doc.lines.filter(l => l.type === 'item').length;
      if (!doc.client.name) imp.warnings.push('Client non trouvé dans le fichier : indiquez-le ci-dessous.');
      const zero = doc.lines.filter(l => l.type === 'item' && !l.price).length;
      if (zero) imp.warnings.push(`${zero} ligne${zero > 1 ? 's' : ''} sans tarif dans la colonne choisie (prix à 0 €) : complétez-les ou retirez-les.${doc.notes ? ' Remarques trouvées : ' + doc.notes.split('\n').join(' · ') : ''}`);
      doc.notes = '';
      importReview(); toast(`${n} ligne${n > 1 ? 's' : ''} importée${n > 1 ? 's' : ''} depuis ${file.name}`);
    } catch (e) { err.hidden = false; err.textContent = e.message; }
  }
  Object.assign(actions, { 'imp-excel': excelOpen, 'xl-run': excelRun, 'xl-template': () => template() });
  window.excelImport = { readXlsx, readCsv, toDoc };      // utilisé par les tests
})();
