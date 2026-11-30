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

async function fetchAndCompute(ids) {
  const { data: students, error: sErr } = await sb.from('Database')
    .select('id, nama, kelas, ekstra, syarat_khusus, photo_url').in('id', ids);
  if (sErr) throw sErr;

  const [att, reg, red, pay, man] = await Promise.all([
    sb.from('AttendanceV2').select('student_id, status, date').eq('semester', semester).in('student_id', ids),
    sb.from('registrations').select('student_id, status, ekstra, created_at').in('student_id', ids),
    sb.from('Redemptions').select('student_id, poin').eq('semester', semester).in('student_id', ids),
    sb.from('bayardenda').select('student_id, amount').eq('semester', semester).in('student_id', ids),
    sb.from('PoinManual').select('student_id, poin, alasan, diinput_oleh, created_at')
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
      ${p.redemption ? `<div class="detail-row"><span>Penebusan poin</span><b class="green">+${p.redemption}</b></div>` : ''}
    </div>
    ${manualHtml}
  `;
  // restart the flash animation
  const banner = box.querySelector('.banner');
  if (banner) { banner.classList.remove('pulse-ok'); void banner.offsetWidth; if (s.ready) banner.classList.add('pulse-ok'); }
}

function showClass(kelas, list) {
  $('empty').style.display = 'none';
  const box = $('result');
  box.style.display = 'block';
  const ready = list.filter(s => s.ready).length;
  box.innerHTML = `
    <div class="who-name">${esc(kelas)}</div>
    <div class="who-sub">${ready} / ${list.length} siap validasi — ketuk nama untuk detail</div>
    ${list.map(s => `
      <div class="class-row" data-id="${esc(s.id)}">
        <div><div class="sugg-name">${esc(s.nama)}</div><div class="sugg-sub">${s.score}/4 syarat</div></div>
        <span class="badge ${s.ready ? 'ok' : 'no'}">${s.ready ? 'SIAP' : 'BELUM'}</span>
      </div>`).join('')}
  `;
  box.querySelectorAll('.class-row').forEach(el => {
    el.onclick = () => openStudent(el.dataset.id, 'manual');
  });
}

function clearResult() {
  shownId = null;
  shownKelas = null;
  setReticle(null);
  resetStreak();
  $('result').style.display = 'none';
  $('result').innerHTML = '';
  $('empty').style.display = 'flex';
  if (!scanning) toggleScan();
}

// ============================================
// OPEN STUDENT / CLASS
// ============================================
async function openStudent(id, source, meta) {
  loading(true);
  try {
    const [s] = await fetchAndCompute([id]);
    if (s) {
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
    const ids = roster.filter(s => s.kelas === kelas).map(s => s.id);
    const list = await fetchAndCompute(ids);
    list.sort((a, b) => b.score - a.score || a.nama.localeCompare(b.nama));
    showClass(kelas, list);
    shownKelas = kelas;
    shownId = null;
  } catch (err) {
    console.error(err);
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
    if (shownId) await openStudent(shownId, 'refresh');
    else if (shownKelas) await openClass(shownKelas);
    hint.textContent = 'Data diperbarui ✓';
  } catch (err) {
    console.error(err);
    hint.textContent = 'Gagal memperbarui data';
  }
  loading(false);
}

// ============================================
// HOTKEYS
// ============================================
document.addEventListener('keydown', (e) => {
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

  if (e.code === 'Space') { e.preventDefault(); toggleScan(); }
  else if (e.key === '/') { e.preventDefault(); focusSearch(); }
  else if (e.key === 'r' || e.key === 'R') { refreshData(); }
  else if (e.key === 'm' || e.key === 'M') { toggleSound(); }
  else if (e.key === 'Escape') { clearResult(); }
});

// ============================================
// START
// ============================================
async function start() {
  try {
    await Promise.all([loadConfig(), loadRoster()]);
  } catch (err) {
    console.error(err);
    $('camMsg').textContent = 'Gagal memuat data dari server. Pencarian manual & scan tidak tersedia.';
    return;
  }

  try {
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
    ]);
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false
    });
    video.srcObject = stream;
    await new Promise(res => { video.onloadedmetadata = res; });
    $('camWrap').style.aspectRatio = video.videoWidth + ' / ' + video.videoHeight;
    $('camMsg').style.display = 'none';
    hint.textContent = 'Mencari wajah…';
    scanLoop();
  } catch (err) {
    console.error(err);
    $('camMsg').textContent = 'Kamera tidak bisa dipakai (' + (err.message || err.name) + '). Gunakan pencarian manual.';
    hint.textContent = 'Kamera mati';
  }
}

updateSoundBtn();
start();