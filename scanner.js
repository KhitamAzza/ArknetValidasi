// ============================================
// Cek Validasi Siswa — face scan + manual search (read-only)
// Same rules as validasi.js on the student app. Uses the same Supabase DB.
// ============================================
const SUPABASE_URL = 'https://wkflyxloaywqigowjsfd.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndrZmx5eGxvYXl3cWlnb3dqc2ZkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYwNTczOTQsImV4cCI6MjEwMTYzMzM5NH0.ppm4u2fWS3Mz3kGqN5zGOvYSC6vSaETzS4hzEfXIcwQ';
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// ---------- Face scan tuning ----------
const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/';
const CYCLES = 3;               // same student must match this many times in a row
const FRAME_GAP_MS = 300;       // pause between scan cycles
const MATCH_THRESHOLD = 0.5;    // max Euclidean distance (0.6 = looser, 0.45 = stricter)
const MARGIN = 0.03;            // 2nd-best student must be at least this much farther
const MIN_FACE_RATIO = 0.18;    // face width / video width; smaller = "come closer"

// ---------- State ----------
let semester = 'STS (Ganjil)';
let cfg = {};
let roster = [];                // [{id, nama, kelas}] for autocomplete
let scanning = true;            // false while paused (also paused on manual lookup)
let busy = false;
let streak = { id: null, count: 0, dists: [] };
let shownId = null;             // student currently displayed
let shownKelas = null;          // class list currently displayed (for refresh)
let suggItems = [], suggIndex = -1;
let viewMode = 'camera';        // 'camera' | 'manual'
try { viewMode = localStorage.getItem('scannerView') === 'manual' ? 'manual' : 'camera'; } catch (e) { /* ignore */ }
let modelsLoaded = false, camBusy = false, loopStarted = false;
let lastShown = null;           // { s, meta } of the student card on screen

const $ = (id) => document.getElementById(id);
const video = $('video'), hint = $('hint'), debug = $('debug');

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function loading(on) { $('loading').classList.toggle('on', on); }
function rupiah(n) { return 'Rp' + Math.abs(n || 0).toLocaleString('id-ID'); }

// ============================================
// SHARED RULES (copied from core.js / validasi.js so results match)
// ============================================
function getPenaltyRates() {
  return {
    dendaAlpha: cfg.denda_alpha ?? 0,
    dendaTerlambat: cfg.denda_terlambat ?? 0,
    dendaPagi: cfg.denda_pagi ?? 0,
    minusAlpha: cfg.nilai_minus_alpha ?? -10,
    minusTerlambat: cfg.nilai_minus_terlambat ?? -5,
    minusPagi: cfg.nilai_minus_pagi ?? 0
  };
}
function computePenalty(c) {
  const r = getPenaltyRates();
  const a = c.alpha || 0, t = c.terlambat || 0, p = c.pagi || 0;
  return {
    debt: a * r.dendaAlpha + t * r.dendaTerlambat + p * r.dendaPagi,
    minus: a * r.minusAlpha + t * r.minusTerlambat + p * r.minusPagi
  };
}
function deriveStatus(rows) {
  if (!rows || rows.length === 0) return null;
  const explicit = rows.find(r => r.status?.trim());
  return explicit ? explicit.status.trim().toUpperCase() : null;
}
function groupByKey(rows, key) {
  const m = {};
  (rows || []).forEach(r => { (m[r[key]] = m[r[key]] || []).push(r); });
  return m;
}
function buildRequirements(regStatus, hasSyaratIssue, hasDebt, hasMinusPoint) {
  return [
    { key: 'ekskul', label: 'Ekskul', ok: regStatus === 'accepted' },
    { key: 'syarat', label: 'Syarat', ok: !hasSyaratIssue },
    { key: 'denda',  label: 'Denda',  ok: !hasDebt },
    { key: 'poin',   label: 'Poin',   ok: !hasMinusPoint }
  ];
}
function regStatusLabel(s) {
  switch (s) {
    case 'accepted': return 'Diterima';
    case 'pending': return 'Menunggu persetujuan';
    case 'rejected_once': return 'Ditolak (1x, bisa daftar ulang)';
    case 'exhausted': return 'Ditolak (kesempatan habis)';
    case 'expelled': return 'Dikeluarkan dari ekskul';
    default: return 'Belum mendaftar';
  }
}

// ============================================
// DATA
// ============================================
async function loadConfig() {
  // Only the columns we need — never pull helper_password etc. into this page.
  const { data, error } = await sb.from('Config')
    .select('current_semester, minus_point_threshold, denda_alpha, denda_terlambat, denda_pagi, nilai_minus_alpha, nilai_minus_terlambat, nilai_minus_pagi')
    .eq('id', 1).single();
  if (error) throw error;
  cfg = data || {};
  semester = cfg.current_semester || semester;
}

async function loadRoster() {
  // Supabase returns max 1000 rows per request, so page through.
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('Database').select('id, nama, kelas').order('id').range(from, from + 999);
    if (error) throw error;
    all.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  roster = all;
}

// lite = class overview: skips HADIR rows, photos and manual-penalty reasons.
// Eligibility only depends on the days a student was NOT present, so this is a fraction of the data.
async function fetchAndCompute(ids, { lite = false } = {}) {
  const { data: students, error: sErr } = await sb.from('Database')
    .select(lite ? 'id, nama, kelas, ekstra, syarat_khusus' : 'id, nama, kelas, ekstra, syarat_khusus, photo_url').in('id', ids);
  if (sErr) throw sErr;

  let attQ = sb.from('AttendanceV2').select('student_id, status, date').eq('semester', semester).in('student_id', ids);
  if (lite) attQ = attQ.not('status', 'ilike', 'hadir');

  const [att, reg, red, pay, man] = await Promise.all([
    attQ,
    sb.from('registrations').select(lite ? 'student_id, status' : 'student_id, status, ekstra, created_at').in('student_id', ids),
    sb.from('Redemptions').select('student_id, poin').eq('semester', semester).in('student_id', ids),
    sb.from('bayardenda').select('student_id, amount').eq('semester', semester).in('student_id', ids),
    lite
      ? sb.from('PoinManual').select('student_id, poin').eq('semester', semester).eq('dibatalkan', false).in('student_id', ids)
      : sb.from('PoinManual').select('student_id, poin, alasan, diinput_oleh, created_at')
          .eq('semester', semester).eq('dibatalkan', false).in('student_id', ids).order('created_at', { ascending: false })
  ]);
  [att, reg, red, pay, man].forEach(r => { if (r.error) console.error('query failed', r.error); });

  return compute(students || [], att.data || [], reg.data || [], red.data || [], pay.data || [], man.data || []);
}

function compute(students, attendance, registrations, redemptions, payments, manualRows) {
  const pointThreshold = cfg.minus_point_threshold ?? -30;
  const attBy = groupByKey(attendance, 'student_id');
  const regBy = groupByKey(registrations, 'student_id');
  const redBy = groupByKey(redemptions, 'student_id');
  const payBy = groupByKey(payments, 'student_id');
  const manBy = groupByKey(manualRows, 'student_id');

  return students.map(s => {
    const byDate = {};
    (attBy[s.id] || []).forEach(a => { (byDate[a.date] = byDate[a.date] || []).push(a); });
    const stats = { HADIR: 0, ALPHA: 0, TERLAMBAT: 0, PAGI: 0, TELAT: 0 };
    Object.values(byDate).forEach(rows => {
      const st = (deriveStatus(rows) || '-').toUpperCase();
      if (stats[st] !== undefined) stats[st]++;
    });

    const alpha = stats.ALPHA, terlambat = stats.TERLAMBAT + stats.TELAT, pagi = stats.PAGI;
    const penalty = computePenalty({ alpha, terlambat, pagi });
    const paid = (payBy[s.id] || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const sisa = penalty.debt - paid;

    const manual = manBy[s.id] || [];
    const manualPoin = manual.reduce((sum, m) => sum + (m.poin || 0), 0);
    const redemptionTotal = (redBy[s.id] || []).reduce((sum, r) => sum + (r.poin || 0), 0);
    const netPoint = penalty.minus + manualPoin + redemptionTotal;

    const sReg = regBy[s.id] || [];
    const pending = sReg.find(r => r.status === 'pending');
    const rejected = sReg.filter(r => r.status === 'rejected');
    const expelled = sReg.find(r => r.status === 'expelled');
    const hasDbEkstra = s.ekstra && s.ekstra !== '0' && s.ekstra.trim() !== '';

    let regStatus = 'none';
    if (expelled) regStatus = 'expelled';
    else if (hasDbEkstra) regStatus = pending ? 'pending' : 'accepted';
    else if (pending) regStatus = 'pending';
    else if (rejected.length >= 2) regStatus = 'exhausted';
    else if (rejected.length === 1) regStatus = 'rejected_once';

    const hasSyaratIssue = (s.syarat_khusus || 'BELUM') !== 'SUDAH';
    const requirements = buildRequirements(regStatus, hasSyaratIssue, sisa > 0, netPoint < pointThreshold);
    const score = requirements.filter(r => r.ok).length;

    return {
      id: s.id, nama: s.nama, kelas: s.kelas, photo: s.photo_url,
      ekstra: hasDbEkstra ? s.ekstra : null,
      requirements, score, ready: score === requirements.length,
      regStatus, syaratOk: !hasSyaratIssue,
      attendance: { hadir: stats.HADIR, alpha, terlambat, pagi },
      denda: { total: penalty.debt, paid, sisa },
      poin: { net: netPoint, threshold: pointThreshold, manual: manualPoin, redemption: redemptionTotal },
      manualEntries: manual
    };
  });
}

// ============================================
// RENDER
// ============================================
function initials(name) {
  return (name || '').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
}

function showStudent(s, meta) {
  lastShown = { s, meta };
  $('empty').style.display = 'none';
  const box = $('result');
  box.style.display = 'block';

  const reqs = s.requirements.map(r =>
    `<div class="req ${r.ok ? 'ok' : 'no'}"><span class="ic">${r.ok ? '✓' : '✗'}</span>${esc(r.label)}</div>`).join('');

  const missing = s.requirements.filter(r => !r.ok).map(r => r.label);
  const a = s.attendance, d = s.denda, p = s.poin;

  const manualHtml = s.manualEntries.length === 0 ? '' : `
    <div class="sec-title">MINUS MANUAL (${s.manualEntries.length})</div>
    ${s.manualEntries.map(m => `
      <div class="manual-item">
        <b style="color:var(--red)">${m.poin} poin</b> — ${esc(m.alasan)}
        <div style="color:var(--muted);font-size:11px;margin-top:2px;">${esc(m.diinput_oleh || '-')} • ${new Date(m.created_at).toLocaleDateString('id-ID')}</div>
      </div>`).join('')}`;

  box.innerHTML = `
    <div class="who">
      <div class="photo">${s.photo ? `<img src="${esc(s.photo)}" alt="" onerror="this.remove()">` : esc(initials(s.nama))}</div>
      <div>
        <div class="who-name">${esc(s.nama)}</div>
        <div class="who-sub">${esc(s.kelas)}${s.ekstra ? ' • ' + esc(s.ekstra) : ''}</div>
        <div class="who-sub">ID ${esc(s.id)}${meta ? ' • ' + esc(meta) : ''}</div>
      </div>
    </div>

    <div class="banner ${s.ready ? 'ok pulse-ok' : 'no'}">
      ${s.ready ? '✓ SIAP VALIDASI' : '✗ BELUM SIAP'}
      ${s.ready ? '' : `<div style="font-size:13px;font-weight:600;margin-top:4px;">Kurang: ${esc(missing.join(', '))}</div>`}
    </div>

    <div class="reqs">${reqs}</div>

    <div class="detail">
      <div class="detail-row"><span>Ekskul</span><b class="${s.regStatus === 'accepted' ? 'green' : 'red'}">${esc(regStatusLabel(s.regStatus))}</b></div>
      <div class="detail-row"><span>Syarat khusus</span><b class="${s.syaratOk ? 'green' : 'red'}">${s.syaratOk ? 'Sudah' : 'Belum'}</b></div>
      <div class="detail-row"><span>Denda (total / dibayar)</span><b>${rupiah(d.total)} / ${rupiah(d.paid)}</b></div>
      <div class="detail-row"><span>Sisa denda</span><b class="${d.sisa > 0 ? 'red' : 'green'}">${d.sisa > 0 ? rupiah(d.sisa) : 'Lunas'}</b></div>
      <div class="detail-row"><span>Poin (batas ${p.threshold})</span><b class="${p.net < p.threshold ? 'red' : 'green'}">${p.net}</b></div>
      <div class="detail-row"><span>Kehadiran</span><b>Hadir ${a.hadir} • Alpha ${a.alpha} • Telat ${a.terlambat} • Pagi ${a.pagi}</b></div>
      ${(a.alpha + a.terlambat + a.pagi) > 0 ? `<button class="expander" data-exp="att"></button><div class="exp-body" id="expAtt"></div>` : ''}
      ${p.redemption ? `<div class="detail-row"><span>Penebusan poin</span><b class="green">+${p.redemption}</b></div>
      <button class="expander" data-exp="red"></button><div class="exp-body" id="expRed"></div>` : ''}
    </div>
    ${manualHtml}
    ${actionsHtml(s)}
  `;
  bindActions(box);
  initExpanders(box, s);
  // restart the flash animation
  const banner = box.querySelector('.banner');
  if (banner) { banner.classList.remove('pulse-ok'); void banner.offsetWidth; if (s.ready) banner.classList.add('pulse-ok'); }
}

function showClass(kelas, rawList) {
  lastShown = null;
  $('empty').style.display = 'none';
  const box = $('result');
  box.style.display = 'block';

  const list = [...rawList].sort((a, b) => b.score - a.score || a.nama.localeCompare(b.nama));
  const total = list.length;
  const ready = list.filter(s => s.ready).length;
  const not = total - ready;
  const pct = total ? Math.round((ready / total) * 100) : 0;

  const fails = {};
  list.forEach(s => s.requirements.forEach(r => { if (!r.ok) fails[r.label] = (fails[r.label] || 0) + 1; }));
  const failLine = Object.entries(fails).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)}: ${v}`).join(' • ');

  box.innerHTML = `
    <button class="back-link" data-back>← Semua kelas</button>
    <div class="kls-top"><b style="font-size:20px;">${esc(kelas)}</b><span class="who-sub">${total} siswa • ${pct}% siap</span></div>
    <div class="kls-bar"><div class="kls-fill" style="width:${pct}%"></div></div>
    <div class="kls-nums">
      <div class="kls-num ok"><span class="n">${ready}</span>siap validasi</div>
      <div class="kls-num no"><span class="n">${not}</span>belum siap</div>
    </div>
    ${failLine ? `<div class="kls-fails">Yang paling sering kurang — ${failLine}</div>` : `<div class="kls-fails">Semua siswa di kelas ini sudah memenuhi syarat 🎉</div>`}
    <div class="sec-title">DAFTAR SISWA — ketuk nama untuk detail</div>
    ${list.map(s => `
      <div class="class-row" data-id="${esc(s.id)}">
        <div><div class="sugg-name">${esc(s.nama)}</div><div class="sugg-sub">${s.score}/4 syarat</div></div>
        <span class="badge ${s.ready ? 'ok' : 'no'}">${s.ready ? 'SIAP' : 'BELUM'}</span>
      </div>`).join('')}
  `;
  box.querySelector('[data-back]').onclick = openClassIndex;
  box.querySelectorAll('.class-row').forEach(el => {
    el.onclick = () => openStudent(el.dataset.id, 'manual');
  });
}

// ============================================
// CLASS OVERVIEW (the "Status kelas" button / K key)
// The list of classes comes from the roster that is already loaded, so opening it is free.
// A class is only calculated when you open it (or press "Hitung semua kelas"), then cached.
// ============================================
let showingClassIndex = false;
const calcInflight = new Map();

async function getClassList(kelas) {
  if (classCache[kelas]) return classCache[kelas];
  if (calcInflight.has(kelas)) return calcInflight.get(kelas);
  const p = (async () => {
    const ids = roster.filter(s => s.kelas === kelas).map(s => s.id);
    const list = await fetchAndCompute(ids, { lite: true });
    classCache[kelas] = list;
    return list;
  })();
  calcInflight.set(kelas, p);
  try { return await p; } finally { calcInflight.delete(kelas); }
}

function classNames() {
  const count = {};
  roster.forEach(s => { count[s.kelas] = (count[s.kelas] || 0) + 1; });
  return Object.keys(count)
    .sort((a, b) => a.localeCompare(b, 'id', { numeric: true }))
    .map(kelas => ({ kelas, total: count[kelas] }));
}

function openClassIndex() {
  pauseForManual();               // a passing face must not replace the overview
  showingClassIndex = true;
  shownKelas = null; shownId = null; lastShown = null;
  renderClassIndex();
}

function renderClassIndex() {
  $('empty').style.display = 'none';
  const box = $('result');
  box.style.display = 'block';

  const classes = classNames();
  const done = classes.filter(c => classCache[c.kelas]);
  const sum = done.reduce((acc, c) => {
    const l = classCache[c.kelas];
    acc.ready += l.filter(s => s.ready).length; acc.total += l.length; return acc;
  }, { ready: 0, total: 0 });

  const rows = classes.map(c => {
    const l = classCache[c.kelas];
    if (!l) {
      return `<div class="class-pick" data-kelas="${esc(c.kelas)}">
        <div class="grow"><div class="sugg-name">${esc(c.kelas)}</div><div class="sugg-sub">${c.total} siswa</div></div>
        <span class="sugg-sub">hitung ›</span></div>`;
    }
    const r = l.filter(s => s.ready).length, pct = l.length ? Math.round((r / l.length) * 100) : 0;
    return `<div class="class-pick" data-kelas="${esc(c.kelas)}">
      <div class="grow"><div class="sugg-name">${esc(c.kelas)}</div><div class="sugg-sub">${r} siap • ${l.length - r} belum • ${l.length} siswa</div>
        <div class="mini"><div style="width:${pct}%"></div></div></div>
      <span class="badge ${pct === 100 ? 'ok' : 'no'}">${pct}%</span></div>`;
  }).join('');

  const allDone = done.length === classes.length && classes.length > 0;
  box.innerHTML = `
    <div class="who-name">Status Kelas</div>
    <div class="who-sub">${classes.length} kelas • ketuk kelas untuk melihat siswa yang siap / belum</div>
    ${done.length ? `<div class="kls-fails">Sudah dihitung: ${done.length} kelas • ${sum.ready} dari ${sum.total} siswa siap validasi${allDone ? ' (seluruh sekolah)' : ''}</div>` : ''}
    ${allDone ? '' : `<button class="btn" id="calcAllBtn" style="width:100%;margin:10px 0 4px;">📊 Hitung semua kelas</button>`}
    ${rows}`;

  box.querySelectorAll('.class-pick').forEach(el => { el.onclick = () => openClass(el.dataset.kelas); });
  const btn = $('calcAllBtn');
  if (btn) btn.onclick = calcAllClasses;
}

// ============================================
// WHATSAPP REPORT
// Recalculates every class (fresh numbers, lite queries), then builds the message.
// ============================================
let reportText = '';

function classPercent(list) {
  const total = list.length;
  if (!total) return null;
  const ready = list.filter(s => s.ready).length;
  if (ready === total) return 100;
  return Math.min(99, Math.round((ready / total) * 100));   // never show 100% unless everyone is ready
}

function buildReportText() {
  const rows = classNames()
    .map(c => ({ kelas: c.kelas, pct: classPercent(classCache[c.kelas] || []) }))
    .filter(r => r.pct !== null);
  const byName = (a, b) => a.kelas.localeCompare(b.kelas, 'id', { numeric: true });
  const done = rows.filter(r => r.pct === 100).sort(byName);
  const notDone = rows.filter(r => r.pct < 100).sort((a, b) => b.pct - a.pct || byName(a, b));   // highest first
  const line = (r) => `${r.kelas} (${r.pct}%)`;

  return [
    'Prosentase penyelesaian validasi ekstrakurikuler',
    '',
    'Kelas sudah tervalidasi 100%',
    '',
    ...(done.length ? done.map(line) : ['-']),
    '',
    'Kelas belum selesai validasi',
    ...(notDone.length ? notDone.map(line) : ['-'])
  ].join('\n');
}

function renderReport() {
  const box = $('result');
  box.innerHTML = `
    <div class="who-name">Laporan WhatsApp</div>
    <div class="who-sub">Data dihitung ulang barusan. Periksa dulu sebelum dikirim.</div>
    <pre class="report-pre">${esc(reportText)}</pre>
    <div class="row-btns">
      <button class="btn primary" id="reportSend">📤 Kirim ke WhatsApp</button>
      <button class="btn" id="reportCopy">📋 Salin teks</button>
    </div>
    <div class="row-btns">
      <button class="btn" id="reportRedo">🔄 Hitung ulang</button>
      <button class="btn" id="reportBack">← Status kelas</button>
    </div>`;
  $('reportSend').onclick = sendReportWhatsApp;
  $('reportCopy').onclick = copyReport;
  $('reportRedo').onclick = openReport;
  $('reportBack').onclick = openClassIndex;
}

function sendReportWhatsApp() {
  // wa.me with no number opens WhatsApp's chat picker, so the admin chooses the group.
  window.open('https://wa.me/?text=' + encodeURIComponent(reportText), '_blank');
}

async function copyReport() {
  try {
    await navigator.clipboard.writeText(reportText);
  } catch (e) {
    const ta = document.createElement('textarea');   // fallback for browsers without clipboard access
    ta.value = reportText;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('Teks laporan disalin', 'ok');
}

async function openReport() {
  pauseForManual();
  showingClassIndex = false;
  shownKelas = null; shownId = null; lastShown = null;
  $('empty').style.display = 'none';
  const box = $('result');
  box.style.display = 'block';

  const names = classNames().map(c => c.kelas);
  if (!names.length) { box.innerHTML = '<div class="exp-note">Data siswa belum dimuat</div>'; return; }
  box.innerHTML = `<div class="who-name">Laporan WhatsApp</div><div class="exp-note" id="reportProg">Menghitung data terbaru… 0/${names.length} kelas</div>`;

  Object.keys(classCache).forEach(k => delete classCache[k]);   // always send fresh numbers
  try {
    for (let i = 0; i < names.length; i += 3) {
      await Promise.all(names.slice(i, i + 3).map(getClassList));
      const p = $('reportProg');
      if (p) p.textContent = `Menghitung data terbaru… ${Math.min(i + 3, names.length)}/${names.length} kelas`;
    }
  } catch (err) {
    console.error(err);
    box.innerHTML = `<div class="who-name">Laporan WhatsApp</div><div class="exp-note">Gagal menghitung (${esc(err.message)}). Laporan tidak dibuat supaya tidak salah kirim.</div>
      <div class="row-btns"><button class="btn" id="reportRetry">Coba lagi</button></div>`;
    $('reportRetry').onclick = openReport;
    return;
  }
  reportText = buildReportText();
  renderReport();
}

async function calcAllClasses() {
  const pending = classNames().map(c => c.kelas).filter(k => !classCache[k]);
  if (!pending.length) return;
  const btn = $('calcAllBtn');
  if (btn) btn.disabled = true;
  try {
    for (let i = 0; i < pending.length; i += 3) {
      await Promise.all(pending.slice(i, i + 3).map(getClassList));
      const b = $('calcAllBtn');
      if (b && showingClassIndex) b.textContent = `Menghitung ${Math.min(i + 3, pending.length)}/${pending.length}…`;
    }
  } catch (err) {
    console.error(err);
    toast('Gagal menghitung: ' + err.message, 'err');
  }
  if (showingClassIndex) renderClassIndex();
}

function clearResult() {
  showingClassIndex = false;
  lastShown = null;
  shownId = null;
  shownKelas = null;
  setReticle(null);
  resetStreak();
  $('result').style.display = 'none';
  $('result').innerHTML = '';
  $('empty').style.display = 'flex';
  if (!scanning && viewMode === 'camera') toggleScan();
}

// ============================================
// OPEN STUDENT / CLASS
// ============================================
async function openStudent(id, source, meta) {
  loading(true);
  try {
    const [s] = await fetchAndCompute([id]);
    if (s) {
      showingClassIndex = false;
      showStudent(s, meta);
      shownId = id;
      shownKelas = null;
      if (source !== 'refresh') {
        playResult(s.ready);
        if (source === 'face') flashReticle(s.ready);
      }
    }
  } catch (err) {
    console.error(err);
    hint.textContent = 'Gagal memuat data siswa';
  }
  loading(false);
}

async function openClass(kelas) {
  loading(true);
  try {
    const list = await getClassList(kelas);
    showingClassIndex = false;
    showClass(kelas, list);
    shownKelas = kelas;
    shownId = null;
  } catch (err) {
    console.error(err);
    toast('Gagal memuat kelas: ' + err.message, 'err');
  }
  loading(false);
}

// ============================================
// MANUAL SEARCH (name or class, predictive)
// ============================================
const searchEl = $('search'), suggEl = $('sugg');

function closeSugg() { suggEl.style.display = 'none'; suggItems = []; suggIndex = -1; }

function highlightSugg() {
  [...suggEl.children].forEach((el, i) => el.classList.toggle('active', i === suggIndex));
  const active = suggEl.children[suggIndex];
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function moveSugg(delta) {
  if (!suggItems.length) return;
  suggIndex = (suggIndex + delta + suggItems.length) % suggItems.length;
  highlightSugg();
}

function chooseSugg(i = suggIndex) {
  const it = suggItems[i];
  if (!it) return;
  closeSugg();
  searchEl.blur();            // so hotkeys (Space etc.) work again
  pauseForManual();
  if (it.kelas) { searchEl.value = it.kelas; openClass(it.kelas); }
  else { searchEl.value = ''; openStudent(it.id, 'manual'); }
}

function focusSearch() { searchEl.focus(); searchEl.select(); }

searchEl.addEventListener('input', () => {
  const q = searchEl.value.trim().toLowerCase();
  if (q.length < 2) { closeSugg(); return; }

  const kelasList = [...new Set(roster.map(s => s.kelas))].filter(k => k.toLowerCase().includes(q)).slice(0, 4);
  const students = roster.filter(s => s.nama.toLowerCase().includes(q)).slice(0, 6);
  if (!kelasList.length && !students.length) { closeSugg(); return; }

  suggItems = [
    ...kelasList.map(k => ({ kelas: k, html: `<div>🏫</div><div><div class="sugg-name">${esc(k)}</div><div class="sugg-sub">${roster.filter(s => s.kelas === k).length} siswa</div></div>` })),
    ...students.map(s => ({ id: s.id, html: `<div>🎓</div><div><div class="sugg-name">${esc(s.nama)}</div><div class="sugg-sub">${esc(s.kelas)}</div></div>` }))
  ];
  suggEl.innerHTML = suggItems.map((it, i) => `<div class="sugg-item" data-i="${i}">${it.html}</div>`).join('');
  suggEl.style.display = 'block';
  suggIndex = 0;              // Enter picks the top match straight away
  highlightSugg();

  suggEl.querySelectorAll('.sugg-item').forEach(el => {
    el.onclick = () => chooseSugg(Number(el.dataset.i));
  });
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) closeSugg();
});

// Manual lookups pause the camera so a passer-by can't replace what the admin is reading.
function pauseForManual() {
  if (scanning) toggleScan();
}

// ============================================
// FACE SCAN
// ============================================
function toggleScan() {
  scanning = !scanning;
  $('btnPause').textContent = scanning ? '⏸ Jeda kamera' : '▶ Lanjut scan';
  hint.textContent = scanning ? 'Mencari wajah…' : 'Kamera dijeda';
  if (!scanning) { resetStreak(); setReticle(null); }
}

function resetStreak() {
  streak = { id: null, count: 0, dists: [] };
  renderDots(0);
}

function renderDots(n) {
  [...$('dots').children].forEach((d, i) => d.classList.toggle('on', i < n));
}

async function matchDescriptor(descriptor) {
  const { data, error } = await sb.rpc('match_face', { query_embedding: JSON.stringify(Array.from(descriptor)) });
  if (error) throw error;
  return data || [];
}

async function scanOnce() {
  if (!scanning || busy || video.readyState < 2) return;
  busy = true;
  try {
    const faces = await faceapi
      .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
      .withFaceLandmarks()
      .withFaceDescriptors();

    if (!faces.length) { hint.textContent = 'Tidak ada wajah'; debug.textContent = ''; setReticle(null); resetStreak(); return; }

    // Largest face = the person at the scanner.
    faces.sort((a, b) => b.detection.box.width - a.detection.box.width);
    const main = faces[0];
    if (faces[1] && faces[1].detection.box.width > main.detection.box.width * 0.6) {
      hint.textContent = 'Satu siswa saja, ya'; setReticle(main, 'unknown'); resetStreak(); return;
    }
    if (main.detection.box.width / video.videoWidth < MIN_FACE_RATIO) {
      hint.textContent = 'Dekatkan wajah ke kamera'; setReticle(main, 'tracking'); resetStreak(); return;
    }

    setReticle(main, 'tracking');
    const [best, second] = await matchDescriptor(main.descriptor);
    if (!best || best.distance > MATCH_THRESHOLD) {
      hint.textContent = 'Wajah tidak dikenali';
      debug.textContent = best ? `terdekat: jarak ${best.distance.toFixed(2)} (batas ${MATCH_THRESHOLD})` : '';
      setReticle(main, 'unknown'); resetStreak(); return;
    }
    if (second && second.distance - best.distance < MARGIN) {
      hint.textContent = 'Mirip beberapa siswa — pakai cari manual';
      debug.textContent = `jarak ${best.distance.toFixed(2)} vs ${second.distance.toFixed(2)}`;
      setReticle(main, 'unknown'); resetStreak(); return;
    }

    // Same student, again?
    if (streak.id === best.id) { streak.count++; streak.dists.push(best.distance); }
    else streak = { id: best.id, count: 1, dists: [best.distance] };
    renderDots(streak.count);
    setReticle(main, 'verifying');
    playBlip(streak.count);
    hint.textContent = `Memverifikasi… ${streak.count}/${CYCLES}`;

    if (streak.count >= CYCLES) {
      const avg = streak.dists.reduce((x, y) => x + y, 0) / streak.dists.length;
      debug.textContent = `cocok: jarak rata-rata ${avg.toFixed(2)}`;
      const id = streak.id;
      resetStreak();
      hint.textContent = 'Cocok ✓';
      if (id !== shownId) await openStudent(id, 'face', `wajah cocok (${avg.toFixed(2)})`);
    }
  } catch (err) {
    console.error(err);
    hint.textContent = 'Error scan — lihat console';
    resetStreak();
  } finally {
    busy = false;
  }
}

async function scanLoop() {
  await scanOnce();
  setTimeout(scanLoop, FRAME_GAP_MS);
}

// ============================================
// RETICLE (canvas over the video; mirrored with the video via CSS)
// ============================================
const canvas = $('reticle'), g = canvas.getContext('2d');
const RET_COLORS = { tracking: '#60a5fa', verifying: '#f59e0b', unknown: '#f97316', ok: '#10b981', bad: '#ef4444' };
let ret = { box: null, cur: null, pts: null, curPts: null, state: 'tracking', seen: 0, flashUntil: 0, flash: 'ok' };

function avgPt(pts) {
  return { x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length };
}

// face = one result from detectAllFaces().withFaceLandmarks(); null clears the reticle.
function setReticle(face, state) {
  if (!face) { ret.box = null; ret.cur = null; return; }
  const b = face.detection.box, lm = face.landmarks;
  ret.box = { x: b.x, y: b.y, w: b.width, h: b.height };
  ret.pts = [avgPt(lm.getLeftEye()), avgPt(lm.getRightEye()), avgPt(lm.getMouth())];
  ret.state = state;
  ret.seen = performance.now();
}

function flashReticle(ok) {
  ret.flash = ok ? 'ok' : 'bad';
  ret.flashUntil = performance.now() + 1600;
}

function drawCorners(x, y, w, h, len, lw, color) {
  g.strokeStyle = color; g.lineWidth = lw; g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(x, y + len); g.lineTo(x, y); g.lineTo(x + len, y);
  g.moveTo(x + w - len, y); g.lineTo(x + w, y); g.lineTo(x + w, y + len);
  g.moveTo(x + w, y + h - len); g.lineTo(x + w, y + h); g.lineTo(x + w - len, y + h);
  g.moveTo(x + len, y + h); g.lineTo(x, y + h); g.lineTo(x, y + h - len);
  g.stroke();
}

function drawReticle(now) {
  requestAnimationFrame(drawReticle);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return;
  if (canvas.width !== vw || canvas.height !== vh) { canvas.width = vw; canvas.height = vh; }
  g.clearRect(0, 0, vw, vh);

  const flashing = now < ret.flashUntil;
  const visible = ret.box && (now - ret.seen < 700);

  // No face: pulsing frame guide in the middle
  if (!visible) {
    const w = vw * 0.38, h = w * 1.25, x = (vw - w) / 2, y = (vh - h) / 2;
    g.globalAlpha = 0.35 + 0.15 * Math.sin(now / 400);
    drawCorners(x, y, w, h, w * 0.18, 3, '#ffffff');
    g.globalAlpha = 1;
    ret.cur = null;
    return;
  }

  // Ease toward the latest detection so the box glides instead of jumping.
  const t = ret.box, k = 0.35;
  if (!ret.cur) { ret.cur = { ...t }; ret.curPts = ret.pts.map(p => ({ ...p })); }
  ['x', 'y', 'w', 'h'].forEach(key => { ret.cur[key] += (t[key] - ret.cur[key]) * k; });
  ret.pts.forEach((p, i) => {
    ret.curPts[i].x += (p.x - ret.curPts[i].x) * k;
    ret.curPts[i].y += (p.y - ret.curPts[i].y) * k;
  });

  const state = flashing ? ret.flash : ret.state;
  const color = RET_COLORS[state];
  const c = ret.cur, pad = c.w * 0.08;
  const x = c.x - pad, y = c.y - pad, w = c.w + pad * 2, h = c.h + pad * 2;
  const final = state === 'ok' || state === 'bad';

  g.shadowColor = color; g.shadowBlur = 12;
  drawCorners(x, y, w, h, Math.min(w, h) * 0.22, final ? 5 : 3, color);
  g.shadowBlur = 0;

  // Triangle through both eyes and the mouth
  const [le, re, mo] = ret.curPts;
  g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1.5; g.globalAlpha = final ? 0.9 : 0.7;
  g.beginPath(); g.moveTo(le.x, le.y); g.lineTo(re.x, re.y); g.lineTo(mo.x, mo.y); g.closePath(); g.stroke();
  [le, re, mo].forEach(p => { g.beginPath(); g.arc(p.x, p.y, 3.5, 0, Math.PI * 2); g.fill(); });

  // Sweeping scan line while searching / verifying
  if (!final) {
    const yy = y + ((now / 900) % 1) * h;
    g.globalAlpha = 0.45;
    g.beginPath(); g.moveTo(x, yy); g.lineTo(x + w, yy); g.stroke();
  }
  g.globalAlpha = 1;
}
requestAnimationFrame(drawReticle);

// ============================================
// SOUND (generated with WebAudio, no files)
// ============================================
let audioCtx = null;
let muted = false;
try { muted = localStorage.getItem('scannerMute') === '1'; } catch (e) { /* ignore */ }

function unlockAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) { /* no audio available */ }
}

function tone(freq, start, dur, type = 'sine', vol = 0.12) {
  if (muted || !audioCtx || audioCtx.state !== 'running') return;
  const t0 = audioCtx.currentTime + start;
  const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain).connect(audioCtx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

function playBlip(n) { tone(480 + n * 150, 0, 0.07, 'triangle', 0.07); }
function playOk() { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, i * 0.09, 0.24, 'sine', 0.14)); }
function playSaved() { tone(880, 0, 0.1, 'sine', 0.12); tone(1318.5, 0.1, 0.18, 'sine', 0.12); }
function playNo() { tone(196, 0, 0.18, 'sawtooth', 0.11); tone(155.56, 0.22, 0.34, 'sawtooth', 0.11); }

function playResult(ok) {
  if (!muted && (!audioCtx || audioCtx.state !== 'running')) {
    debug.textContent = 'Ketuk / tekan tombol sekali untuk mengaktifkan suara';
    return;
  }
  if (ok) playOk(); else playNo();
}

function updateSoundBtn() { $('btnSound').textContent = muted ? '🔇 Suara mati' : '🔊 Suara'; }

function toggleSound() {
  muted = !muted;
  try { localStorage.setItem('scannerMute', muted ? '1' : '0'); } catch (e) { /* ignore */ }
  updateSoundBtn();
  if (!muted) { unlockAudio(); setTimeout(() => playBlip(2), 60); }
}

// Browsers only allow audio after a user gesture.
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, unlockAudio));

// ============================================
// REFRESH DATA (no full page reload)
// ============================================
async function refreshData() {
  loading(true);
  try {
    await Promise.all([loadConfig(), loadRoster()]);
    Object.keys(detailCache).forEach(k => delete detailCache[k]);
    Object.keys(classCache).forEach(k => delete classCache[k]);
    if (shownId) await openStudent(shownId, 'refresh');
    else if (shownKelas) await openClass(shownKelas);
    else if (showingClassIndex) renderClassIndex();
    hint.textContent = 'Data diperbarui ✓';
  } catch (err) {
    console.error(err);
    hint.textContent = 'Gagal memperbarui data';
  }
  loading(false);
}

// ============================================
// LAZY DETAILS (only fetched when the admin opens them)
//   - Kehadiran: the dates of ALPHA / TERLAMBAT / PAGI (HADIR rows are never downloaded)
//   - Penebusan poin: who gave each redemption
// Results are cached per student until "Muat ulang data", so closing and
// re-opening a section does not download anything again.
// ============================================
const detailCache = {};            // `${studentId}|att|red` -> rows
const detailInflight = new Set();
const classCache = {};            // kelas -> computed students of that class
let expState = { id: null, att: false, red: false, kls: false };

const EXP_LABELS = {
  att: ['▸ Lihat tanggal alpha / terlambat / pagi', '▾ Sembunyikan rincian kehadiran'],
  red: ['▸ Lihat siapa yang menginput', '▾ Sembunyikan rincian penebusan']
};

function hasDetail(kind, s) { return !!detailCache[s.id + '|' + kind]; }
function fetchDetail(kind, s) { return loadDetail(kind, s.id); }

function initExpanders(box, s) {
  if (expState.id !== s.id) expState = { id: s.id, att: false, red: false, kls: false };
  box.querySelectorAll('[data-exp]').forEach(btn => { btn.onclick = () => toggleDetail(btn.dataset.exp); });
  ['att', 'red'].forEach(kind => {
    renderExpander(kind);
    // re-render after login/lock/refresh: if it was open, show it again (fetches only if not cached)
    if (expState[kind] && !hasDetail(kind, s)) fetchDetail(kind, s);
  });
}

async function toggleDetail(kind) {
  if (!lastShown) return;
  const s = lastShown.s;
  if (expState.id !== s.id) expState = { id: s.id, att: false, red: false, kls: false };
  expState[kind] = !expState[kind];
  renderExpander(kind);
  if (expState[kind] && !hasDetail(kind, s)) await fetchDetail(kind, s);
}

function statusChip(status) {
  const st = (status || '').trim().toUpperCase();
  const cls = st === 'ALPHA' ? 'red' : (st === 'HADIR' ? 'green' : 'yellow');
  return `<span class="chip ${cls}">${esc(st || '-')}</span>`;
}

function renderExpander(kind) {
  const btn = document.querySelector(`[data-exp="${kind}"]`);
  const body = $(kind === 'att' ? 'expAtt' : 'expRed');
  if (!btn || !body || !lastShown) return;
  const id = lastShown.s.id;
  const open = expState.id === id && expState[kind];

  btn.textContent = EXP_LABELS[kind][open ? 1 : 0];
  body.classList.toggle('on', open);
  if (!open) return;

  const rows = detailCache[id + '|' + kind];
  if (!rows) { body.innerHTML = `<div class="exp-note">Memuat…</div>`; return; }
  if (rows.length === 0) { body.innerHTML = `<div class="exp-note">Tidak ada data</div>`; return; }

  if (kind === 'att') {
    body.innerHTML = rows.map(r => `
      <div class="exp-row">
        ${statusChip(r.status)}
        <div class="grow">
          <div>${esc(r.date)}</div>
          <div class="meta">dicatat oleh ${esc(r.operator || '-')}</div>
        </div>
      </div>`).join('');
  } else {
    body.innerHTML = rows.map(r => `
      <div class="exp-row">
        <span class="chip green">+${r.poin}</span>
        <div class="grow">
          <div>${esc(r.deskripsi || '-')}</div>
          <div class="meta">oleh ${esc(r.guru || '-')} • ${r.created_at ? new Date(r.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-'}</div>
        </div>
      </div>`).join('');
  }
}

async function loadDetail(kind, id) {
  const key = id + '|' + kind;
  if (detailInflight.has(key)) return;
  detailInflight.add(key);
  try {
    let query;
    if (kind === 'att') {
      // Only the days that matter: everything except HADIR.
      query = sb.from('AttendanceV2')
        .select('date, status, operator')
        .eq('student_id', id).eq('semester', semester)
        .not('status', 'ilike', 'hadir')
        .order('id', { ascending: false })
        .limit(200);
    } else {
      query = sb.from('Redemptions')
        .select('poin, deskripsi, guru, created_at')
        .eq('student_id', id).eq('semester', semester)
        .order('created_at', { ascending: false })
        .limit(200);
    }
    const { data, error } = await query;
    if (error) throw error;
    detailCache[key] = data || [];
  } catch (err) {
    console.error(err);
    toast('Gagal memuat rincian: ' + err.message, 'err');
    if (expState.id === id) expState[kind] = false;   // collapse so the next click retries
  } finally {
    detailInflight.delete(key);
    if (lastShown && lastShown.s.id === id) renderExpander(kind);
  }
}

// ============================================
// ADMIN: LOGIN + WRITE ACTIONS
// Same rules as the admin web app:
//   - Admin  : a payment is self-confirmed ("Diterima oleh ...") with received_at today.
//   - Tatib  : a payment is saved WITHOUT a note, so it shows up as "belum diterima admin"
//              on the main app until an admin confirms the hand-over.
// Every payment records who entered it (bayardenda.submitter).
//
// Passwords are stored here only as SHA-256 hashes of the lowercase password.
// That hides them from a casual look at the source, but this check still runs in the
// browser: it is a gate for the desk, not real security.
// ============================================
const ADMINS = [
  { hash: '3227c613ffc7bfe996251a87c355ad7c252c406995236fe36309f0cfd171ec16', name: 'Chusnul Khitam Azza', role: 'admin' },
  { hash: 'a7a21ff6f78ea072c5cfe672bf8911b2c347ef68662434d0a26dc3b1cc4b7ae0', name: 'Hernanda', role: 'admin' },
  { hash: '15c85e7db08da79eb9c2959687715de2c63509d881ebe74cc1d96db8d9e8f8bb', name: 'Syamsul Arif', role: 'tatib' },
  { hash: '1e6a1c4d67850d0f660bf6d852ec53808c4af92ede043795690b564828265620', name: 'Masduki Zen', role: 'tatib' },
  { hash: '8cf4e8b59b645ed282f796546071a59cd8097f4885609dbaff6593c6440e17a9', name: 'Bu Shofi (BK)', role: 'tatib' },
  { hash: '9a9bf4604894d5fb46a7ee5fc7765949c9678a92f6608023556df4a1af338ad1', name: 'Bu Avi farida (BK)', role: 'tatib' }
];
const IDLE_LOCK_MS = 5 * 60 * 1000;   // auto-lock after 5 minutes without touching the page
const MAX_BAD_LOGINS = 5;
const LOGIN_COOLDOWN_MS = 30 * 1000;

let session = null;                   // { name, role } — memory only, gone on reload
let idleTimer = null;
let badLogins = 0, lockedUntil = 0;
let busyWrite = false;

const roleLabel = (r) => (r === 'tatib' ? 'Tatib' : 'Admin');

async function sha256Hex(text) {
  if (!window.crypto || !crypto.subtle) throw new Error('Butuh HTTPS untuk login');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function todayJakarta() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
}

function toast(msg, type = 'info') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast on ' + type;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = 'toast ' + type; }, 2600);
}

// ---------- modals ----------
const MODAL_IDS = ['loginModal', 'payModal'];
function anyModalOpen() { return MODAL_IDS.some(id => $(id).classList.contains('on')); }
function openModal(id, focusId) {
  closeModals();
  $(id).classList.add('on');
  if (focusId) setTimeout(() => $(focusId).focus(), 50);
}
function closeModals() {
  MODAL_IDS.forEach(id => $(id).classList.remove('on'));
  const f = $('loginField');
  if (f) f.innerHTML = '';          // remove the password box so the browser never sees it while idle
}

// The only password field on the page. It exists just while the login dialog is open,
// so the browser's password manager has nothing to attach to the search box.
function mountLoginInput() {
  const input = document.createElement('input');
  input.type = 'password';
  input.id = 'loginPass';
  input.name = 'admin-code';
  input.setAttribute('autocomplete', 'new-password');
  input.setAttribute('data-lpignore', 'true');
  input.setAttribute('data-1p-ignore', '');
  $('loginField').innerHTML = '';
  $('loginField').appendChild(input);
  return input;
}

// ---------- session ----------
function resetIdle() {
  clearTimeout(idleTimer);
  if (session) idleTimer = setTimeout(() => lockSession('Dikunci otomatis (tidak aktif)'), IDLE_LOCK_MS);
}
['pointerdown', 'keydown', 'pointermove'].forEach(ev => document.addEventListener(ev, resetIdle, { passive: true }));

function updateAuthUI() {
  const chip = $('authChip');
  if (session) { chip.textContent = `🔓 ${session.name} (${roleLabel(session.role)})`; chip.classList.add('on'); }
  else { chip.textContent = '🔒 Login admin'; chip.classList.remove('on'); }
  if (lastShown) showStudent(lastShown.s, lastShown.meta);   // show / hide action buttons
}

function lockSession(msg) {
  session = null;
  clearTimeout(idleTimer);
  closeModals();
  updateAuthUI();
  if (msg) toast(msg, 'info');
}

function authButton() {
  if (session) lockSession('Terkunci');
  else {
    openModal('loginModal');
    $('loginErr').textContent = '';
    mountLoginInput().focus();
  }
}

async function submitLogin() {
  const now = Date.now();
  if (now < lockedUntil) {
    $('loginErr').textContent = `Terlalu banyak percobaan. Coba lagi ${Math.ceil((lockedUntil - now) / 1000)} dtk.`;
    return;
  }
  const passEl = $('loginPass');
  if (!passEl) return;
  const pass = passEl.value.trim().toLowerCase();
  if (!pass) return;
  try {
    const hash = await sha256Hex(pass);
    const match = ADMINS.find(a => a.hash === hash);
    if (!match) {
      badLogins++;
      if (badLogins >= MAX_BAD_LOGINS) { badLogins = 0; lockedUntil = Date.now() + LOGIN_COOLDOWN_MS; }
      $('loginErr').textContent = '❌ Password salah';
      $('loginPass').value = '';
      $('loginPass').focus();
      return;
    }
    badLogins = 0;
    session = { name: match.name, role: match.role };
    closeModals();
    resetIdle();
    updateAuthUI();
    toast(`Masuk sebagai ${match.name} (${roleLabel(match.role)})`, 'ok');
  } catch (err) {
    $('loginErr').textContent = err.message;
  }
}

// ---------- action buttons on the student card ----------
function actionsHtml(s) {
  if (!session) {
    return `<div class="locked-note">🔒 Login admin (<kbd>L</kbd>) untuk mencatat pembayaran denda</div>`;
  }
  const canPay = s.denda.sisa > 0;
  return `
    <div class="actions">
      <button class="btn good" data-act="pay" ${canPay ? '' : 'disabled style="opacity:.4;cursor:not-allowed;"'}>${canPay ? '💰 Catat bayar denda' : '✓ Denda lunas'}</button>
    </div>`;
}

function bindActions(box) {
  box.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = () => { if (btn.dataset.act === 'pay') openPayModal(); };
  });
}

// ---------- payment ----------
function digitsOnly(v) { return parseInt(String(v || '').replace(/\D/g, ''), 10) || 0; }

function openPayModal() {
  if (!session || !lastShown) return;
  const s = lastShown.s;
  if (s.denda.sisa <= 0) { toast('Denda siswa ini sudah lunas', 'info'); return; }
  $('payWho').textContent = `${s.nama} • ${s.kelas} • sisa ${rupiah(s.denda.sisa)}`;
  $('payAmount').value = '';
  $('payHelp').className = 'help';
  $('payHelp').textContent = session.role === 'tatib'
    ? 'Tatib: pembayaran menunggu konfirmasi admin di aplikasi utama.'
    : 'Admin: pembayaran langsung tercatat diterima.';
  openModal('payModal', 'payAmount');
}

// Hotkey P: open the payment dialog for the student on screen.
function payHotkey() {
  if (!lastShown) { toast('Buka data siswa dulu', 'info'); return; }
  if (!session) { toast('Login admin dulu (tekan L)', 'info'); return; }
  openPayModal();               // says "sudah lunas" itself when there is nothing to pay
}

function fillPayFull() {
  if (!lastShown) return;
  $('payAmount').value = lastShown.s.denda.sisa.toLocaleString('id-ID');
}

$('payAmount').addEventListener('input', () => {
  const n = digitsOnly($('payAmount').value);
  $('payAmount').value = n ? n.toLocaleString('id-ID') : '';
  const sisa = lastShown ? lastShown.s.denda.sisa : 0;
  const help = $('payHelp');
  if (n > sisa) { help.textContent = `Melebihi sisa denda (${rupiah(sisa)})`; help.className = 'help err'; }
  else { help.textContent = `Maksimal: ${rupiah(sisa)}`; help.className = 'help'; }
});
$('payAmount').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPayment(); });

async function submitPayment() {
  if (!session || !lastShown || busyWrite) return;
  const target = lastShown.s;
  const amount = digitsOnly($('payAmount').value);
  if (amount <= 0) { toast('Jumlah pembayaran harus lebih dari 0', 'err'); return; }

  busyWrite = true; $('payBtn').disabled = true; loading(true);
  try {
    // Re-check the balance right before writing — it may have changed since the card was opened.
    const [fresh] = await fetchAndCompute([target.id]);
    const sisa = fresh ? fresh.denda.sisa : 0;
    if (sisa <= 0) { toast('Denda siswa ini sudah lunas', 'info'); closeModals(); await openStudent(target.id, 'refresh'); return; }
    if (amount > sisa) { toast(`Melebihi sisa denda (${rupiah(sisa)})`, 'err'); return; }

    const row = { student_id: target.id, amount, submitter: session.name, semester };
    if (session.role === 'admin') {
      row.note = `Diterima oleh ${session.name}`;
      row.received_at = todayJakarta();
    }                                   // tatib: note stays NULL = waiting for admin hand-over
    const { error } = await sb.from('bayardenda').insert(row);
    if (error) throw error;

    closeModals();
    delete classCache[target.kelas];     // class totals may have changed (a student may now be eligible)
    toast(`✓ Pembayaran ${rupiah(amount)} dicatat (${session.name})`, 'ok');
    playSaved();
    await openStudent(target.id, 'refresh');
  } catch (err) {
    console.error(err);
    toast('Gagal menyimpan: ' + err.message, 'err');
  } finally {
    busyWrite = false; $('payBtn').disabled = false; loading(false);
  }
}

// ============================================
// HOTKEYS
// ============================================
document.addEventListener('keydown', (e) => {
  // While a login/payment dialog is open, only Esc is handled here.
  if (anyModalOpen()) {
    if (e.key === 'Escape') closeModals();
    else if (e.key === 'Enter' && $('loginModal').classList.contains('on')) submitLogin();
    return;
  }
  const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault(); focusSearch(); return;
  }

  if (typing) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSugg(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSugg(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); chooseSugg(); }
    else if (e.key === 'Escape') { closeSugg(); searchEl.blur(); }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;   // leave browser shortcuts alone

  if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur(); // Space shouldn't also "click" it

  if (e.code === 'Space') { e.preventDefault(); if (viewMode === 'camera') toggleScan(); }
  else if (e.key === '/') { e.preventDefault(); focusSearch(); }
  else if (e.key === 'r' || e.key === 'R') { refreshData(); }
  else if (e.key === 'm' || e.key === 'M') { toggleSound(); }
  else if (e.key === 'l' || e.key === 'L') { authButton(); }
  else if (e.key === 'p' || e.key === 'P') { payHotkey(); }
  else if (e.key === 'k' || e.key === 'K') { openClassIndex(); }
  else if (e.key === 'w' || e.key === 'W') { openReport(); }
  else if (e.key === 'v' || e.key === 'V') { setView(viewMode === 'camera' ? 'manual' : 'camera'); }
  else if (e.key === 'Escape') { clearResult(); }
});

// ============================================
// START
// ============================================
function stopCamera() {
  const stream = video.srcObject;
  if (stream) stream.getTracks().forEach(t => t.stop());   // releases the webcam light too
  video.srcObject = null;
}

async function startCamera() {
  if (camBusy || video.srcObject) return;
  camBusy = true;
  $('camMsg').style.display = 'flex';
  $('camMsg').textContent = 'Memuat kamera & model wajah…';
  try {
    if (!modelsLoaded) {
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
      ]);
      modelsLoaded = true;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false
    });
    // The admin may have switched to manual view while the camera was starting.
    if (viewMode !== 'camera') { stream.getTracks().forEach(t => t.stop()); return; }

    video.srcObject = stream;
    await new Promise(res => { video.onloadedmetadata = res; });
    $('camWrap').style.aspectRatio = video.videoWidth + ' / ' + video.videoHeight;
    $('camMsg').style.display = 'none';
    scanning = true;
    $('btnPause').textContent = '⏸ Jeda kamera';
    hint.textContent = 'Mencari wajah…';
    if (!loopStarted) { loopStarted = true; scanLoop(); }
  } catch (err) {
    console.error(err);
    $('camMsg').textContent = 'Kamera tidak bisa dipakai (' + (err.message || err.name) + '). Pakai mode Manual.';
    hint.textContent = 'Kamera mati';
  } finally {
    camBusy = false;
  }
}

function updateViewBtns() {
  $('segCamera').classList.toggle('on', viewMode === 'camera');
  $('segManual').classList.toggle('on', viewMode === 'manual');
}

// Camera view = webcam + face scan. Manual view = name/class search only,
// with the webcam fully switched off (no scanning, no camera light).
function setView(mode) {
  if (mode !== 'camera' && mode !== 'manual') return;
  viewMode = mode;
  try { localStorage.setItem('scannerView', mode); } catch (e) { /* ignore */ }
  $('camSection').style.display = mode === 'camera' ? 'block' : 'none';
  updateViewBtns();

  if (mode === 'manual') {
    scanning = false;
    resetStreak();
    setReticle(null);
    stopCamera();
    focusSearch();
  } else {
    startCamera();
  }
}

async function start() {
  try {
    await Promise.all([loadConfig(), loadRoster()]);
  } catch (err) {
    console.error(err);
    $('camMsg').textContent = 'Gagal memuat data dari server. Pencarian manual & scan tidak tersedia.';
    toast('Gagal memuat data dari server', 'err');
    return;
  }
  setView(viewMode);   // opens in whichever view was used last
}

updateSoundBtn();
updateViewBtns();
start();