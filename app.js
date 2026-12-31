import { db } from "./firebase-config.js";
import {
  ref, get, set, update, remove, query, orderByChild, equalTo, onValue, onDisconnect, serverTimestamp, runTransaction
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";

// =========================================================================
// 0. KONFIGURASI URL APPS SCRIPT (/exec) & DAFTAR 20 MILL + 8 DEPARTMENT
// =========================================================================
const GOOGLE_SHEETS_WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbw288M-HUuvSMLFe0D2OK_kK3peOLQ-xwhMj2i2LwiN3nk5BsdcAi72PJeMsRpEWigJ/exec";

// Daftar lama dipertahankan hanya sebagai fallback/migrasi awal.
// Wilayah tambahan selanjutnya dikelola Admin melalui Firebase node Master_Mills.
const LEGACY_MILL_CODES = [
  "K05", "K06", "K07", "K09", "K10", "K11", "K12", "K13", "K14", "K15",
  "K18", "K19", "K21", "K23", "K24", "K25", "K26", "K27", "K28", "K29"
];
// Kompatibilitas untuk fungsi lama yang mungkin masih merujuk nama ALL_20_MILLS.
// Daftar ini hanya fallback wilayah lama; registry Firebase tetap menjadi sumber dinamis.
const ALL_20_MILLS = LEGACY_MILL_CODES;
const MASTER_MILLS_NODE = "Master_Mills";
let masterMillRegistry = LEGACY_MILL_CODES.map(code => ({
  Mill_Code: code, Mill_Name: code, Is_Active: true, Is_Legacy: true
}));
let masterMillRegistryUnsubscribe = null;

const ALL_8_DEPARTMENTS = [
  "PROSES 1", "PROSES 2", "KCP", "SORTASI", "LABORATORIUM", "BENGKEL", "KANTOR", "KEAMANAN"
];

const DIRECT_TO_KTU_DEPTS = ["KANTOR", "KEAMANAN", "LABORATORIUM"];

function requiresAsistenStep(dept) {
  const d = String(dept || "").trim().toUpperCase();
  return !DIRECT_TO_KTU_DEPTS.includes(d);
}

function getInitialPendingStatus(dept) {
  return requiresAsistenStep(dept) ? "Pending Asisten" : "Pending KTU";
}

const CUTI_SUB_OPTIONS = [
  "Cuti Tahunan",
  "Cuti Menikah",
  "Cuti Menikahkan/Khitan/Baptis Anak",
  "Cuti Istri Melahirkan/Keguguran",
  "Cuti Keluarga Inti Meninggal",
  "Cuti Anggota Serumah Meninggal",
  "Cuti Melahirkan",
  "Cuti Haid",
  "Cuti Khusus",
  "Pinjam Cuti"
];

// Nilai lama yang tersimpan dengan keterangan jumlah hari tetap dikenali.
function normalizeSubCutiOption(value) {
  return String(value || "Cuti Tahunan").trim().replace(/\s*\(\d+\s*hari\)\s*$/i, "").trim() || "Cuti Tahunan";
}

const CUTI_KHUSUS_QUOTA_MAP = {
  "Cuti Menikah": 3,
  "Cuti Menikahkan/Khitan/Baptis Anak": 2,
  "Cuti Istri Melahirkan/Keguguran": 2,
  "Cuti Keluarga Inti Meninggal": 2,
  "Cuti Anggota Serumah Meninggal": 1,
  "Cuti Melahirkan": 90,
  "Cuti Haid": 2
};

// =========================================================================
// ENGINE PERHITUNGAN BUDGET CUTI TAHUNAN (CT: 12 HARI) & ITD (6 HARI) DARI TMK
// =========================================================================
function parseIsoDateLocal(isoStr) {
  const s = String(isoStr || "").trim();
  if (!s) return null;
  const parts = s.split(/[\/-]/);
  if (parts.length !== 3) return null;
  let y, m, d;
  if (parts[0].length === 4) {
    y = parseInt(parts[0], 10);
    m = parseInt(parts[1], 10) - 1;
    d = parseInt(parts[2], 10);
  } else {
    d = parseInt(parts[0], 10);
    m = parseInt(parts[1], 10) - 1;
    y = parseInt(parts[2], 10);
  }
  const dt = new Date(y, m, d);
  return isNaN(dt.getTime()) ? null : dt;
}

function getEmployeeLeaveQuotaSummary(empOrNik, refDateIso = getTodayStr()) {
  const emp = typeof empOrNik === "object" && empOrNik !== null
    ? empOrNik
    : masterEmployees.find(x => String(x.EmployeeNo || "").toUpperCase() === String(empOrNik || "").toUpperCase());

  const empNo = String(emp?.EmployeeNo || empOrNik || "").trim().toUpperCase();
  const tmkStr = String(emp?.TMK || emp?.Tanggal_Masuk || "").trim();
  const tmkDate = parseIsoDateLocal(tmkStr);
  const refDate = parseIsoDateLocal(refDateIso) || new Date();

  if (!tmkDate) {
    return {
      hasTmk: false,
      tmkStr: "-",
      periodLabel: "TMK belum diisi di Data_Master",
      eligibleCt: false,
      ctBudget: 0,
      ctUsed: 0,
      ctRemaining: 0,
      itdBudget: 6,
      itdUsed: 0,
      itdRemaining: 6
    };
  }

  // Hitung masa kerja dalam tahun penuh
  let yearsOfService = refDate.getFullYear() - tmkDate.getFullYear();
  const annivThisYear = new Date(refDate.getFullYear(), tmkDate.getMonth(), tmkDate.getDate());
  if (refDate < annivThisYear) {
    yearsOfService -= 1;
  }

  // Tentukan periode siklus 1 tahun aktif berdasarkan ulang tahun TMK
  let cycleStart = new Date(refDate.getFullYear(), tmkDate.getMonth(), tmkDate.getDate());
  if (refDate < cycleStart) {
    cycleStart = new Date(refDate.getFullYear() - 1, tmkDate.getMonth(), tmkDate.getDate());
  }
  const cycleEnd = new Date(cycleStart.getFullYear() + 1, cycleStart.getMonth(), cycleStart.getDate() - 1);

  const fmtIso = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  const startIso = fmtIso(cycleStart);
  const endIso = fmtIso(cycleEnd);

  // Hitung pemakaian CT (Cuti Tahunan) & ITD pada siklus berjalan dari Approved_SPPL + Realisasi/Rencana aktif
  const usedDatesCt = new Set();
  const usedDatesItd = new Set();

  const registerUsage = (tgl, stKerja, subCuti) => {
    if (!tgl || tgl < startIso || tgl > endIso) return;
    const st = String(stKerja || "").toUpperCase();
    if (st === "ITD") {
      usedDatesItd.add(tgl);
    } else if (st === "CT") {
      const sub = normalizeSubCutiOption(subCuti);
      // Cuti Khusus UU tidak memotong kuota 12 hari Cuti Tahunan
      if (!sub || sub === "Cuti Tahunan") {
        usedDatesCt.add(tgl);
      }
    }
  };

  // 1. Dari Approved_SPPL
  allApproved.forEach(a => {
    if (String(a.EmployeeNo || "").toUpperCase() === empNo) {
      registerUsage(a.Tanggal_Lembur, a.Status_Kerja, a.Sub_Cuti);
    }
  });

  // 2. Dari Dokumen_Sakit_ITD (yang belum masuk atau sudah masuk Approved)
  allSakitItd.forEach(s => {
    if (String(s.EmployeeNo || "").toUpperCase() === empNo) {
      registerUsage(s.Tanggal_Lembur, s.Status_Kerja, s.Sub_Cuti);
    }
  });

  // 3. Dari Rencana_Lembur yang belum ditolak dan belum masuk Approved_SPPL
  allRencana.forEach(p => {
    if (String(p.Status_Rencana || "").startsWith("Rejected")) return;
    const det = (p.Details || []).find(d => String(d.EmployeeNo || "").toUpperCase() === empNo);
    if (det) {
      registerUsage(p.Tanggal_Lembur, det.Status_Kerja, det.Sub_Cuti);
    }
  });

  const eligibleCt = yearsOfService >= 1;
  const ctBudget = eligibleCt ? 12 : 0;
  const ctUsed = usedDatesCt.size;
  const ctRemaining = Math.max(0, ctBudget - ctUsed);

  const itdBudget = 6;
  const itdUsed = usedDatesItd.size;
  const itdRemaining = Math.max(0, itdBudget - itdUsed);

  return {
    hasTmk: true,
    tmkStr,
    yearsOfService: Math.max(0, yearsOfService),
    periodLabel: `${formatDateDDMMYYYY(startIso)} s/d ${formatDateDDMMYYYY(endIso)}`,
    eligibleCt,
    ctBudget,
    ctUsed,
    ctRemaining,
    itdBudget,
    itdUsed,
    itdRemaining
  };
}

const STATUS_KERJA_OPTIONS = [
  { code: "LEMBUR", label: "LEMBUR (Ada Lembur)" },
  { code: "HK", label: "HK (Kerja Tepat Waktu)" },
  { code: "CT", label: "CT (Cuti)" },
  { code: "S", label: "S (Sakit)" },
  { code: "ITD", label: "ITD (Izin Tidak Dibayar)" },
  { code: "P1", label: "P1 (Izin Dibayar)" },
  { code: "M", label: "M (Mangkir)" }
];

// Helper tanggal +N bulan kalender (contoh 04 Des 2026 + 1 bln = 03 Jan 2027)
function addMonthsLockEnd(baseDateObj, monthsToAdd) {
  const y = baseDateObj.getFullYear();
  const m = baseDateObj.getMonth() + monthsToAdd;
  const d = baseDateObj.getDate();
  const target = new Date(y, m, d);
  // Jika tanggal melompat bulan (misal 31 Jan + 1 bln), mundurkan ke akhir bulan tujuan
  if (target.getMonth() !== ((m % 12) + 12) % 12) {
    target.setDate(0);
  }
  // Kurangi 1 hari untuk periode inklusif (04 Des s/d 03 Jan)
  target.setDate(target.getDate() - 1);
  return target;
}

function addMonthsExpiry(baseDateObj, monthsValid = 6) {
  const y = baseDateObj.getFullYear();
  const m = baseDateObj.getMonth() + monthsValid;
  const d = baseDateObj.getDate();
  const target = new Date(y, m, d);
  if (target.getMonth() !== ((m % 12) + 12) % 12) {
    target.setDate(0);
  }
  return target;
}

function fmtIsoDate(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

// =========================================================================
// ENGINE MANGKIR (M), ESKALASI SP 1/2/3 (6 BULAN), & KUNCI LEMBUR BERANTAI
// =========================================================================
function getEmployeeSpAndLockStatus(empOrNik, refDateIso = getTodayStr()) {
  const empNo = String(
    (typeof empOrNik === "object" && empOrNik !== null ? empOrNik.EmployeeNo : empOrNik) || ""
  ).trim().toUpperCase();

  const refDate = parseIsoDateLocal(refDateIso) || new Date();
  refDate.setHours(0, 0, 0, 0);

  // Kumpulkan seluruh tanggal kejadian Mangkir (M) unik dari Approved_SPPL, Dokumen_Sakit_ITD, dan Rencana aktif
  const mangkirDatesSet = new Set();

  allApproved.forEach(a => {
    if (String(a.EmployeeNo || "").trim().toUpperCase() === empNo && String(a.Status_Kerja || "").toUpperCase() === "M") {
      if (a.Tanggal_Lembur) mangkirDatesSet.add(a.Tanggal_Lembur);
    }
  });

  allSakitItd.forEach(s => {
    if (String(s.EmployeeNo || "").trim().toUpperCase() === empNo && String(s.Status_Kerja || "").toUpperCase() === "M") {
      if (s.Tanggal_Lembur) mangkirDatesSet.add(s.Tanggal_Lembur);
    }
  });

  allRencana.forEach(p => {
    if (String(p.Status_Rencana || "").startsWith("Rejected")) return;
    const det = (p.Details || []).find(d => String(d.EmployeeNo || "").trim().toUpperCase() === empNo);
    if (det && String(det.Status_Kerja || "").toUpperCase() === "M" && p.Tanggal_Lembur) {
      mangkirDatesSet.add(p.Tanggal_Lembur);
    }
  });

  // Urutkan kronologis dari kejadian terlama ke terbaru
  const sortedDates = Array.from(mangkirDatesSet).sort();

  const spHistory = [];
  let currentLevel = 0;
  let lastValidUntil = null;
  let lastLockEnd = null;

  sortedDates.forEach(tglStr => {
    const evDate = parseIsoDateLocal(tglStr);
    if (!evDate) return;
    evDate.setHours(0, 0, 0, 0);

    // Tentukan tingkat SP berdasarkan apakah SP sebelumnya masih dalam masa berlaku 6 bulan
    if (lastValidUntil && evDate <= lastValidUntil) {
      currentLevel = Math.min(3, currentLevel + 1);
    } else {
      currentLevel = 1;
    }

    // Durasi kunci lembur: SP 1 = 1 bln, SP 2 = 2 bln, SP 3 = 3 bln
    const lockMonths = currentLevel;
    // Chaining: jika masa kunci sebelumnya masih berjalan saat SP baru terbit, sambung dari akhir kunci sebelumnya
    const lockStart = (lastLockEnd && evDate <= lastLockEnd)
      ? new Date(lastLockEnd.getFullYear(), lastLockEnd.getMonth(), lastLockEnd.getDate() + 1)
      : new Date(evDate.getTime());

    const lockEnd = addMonthsLockEnd(lockStart, lockMonths);
    const validUntil = addMonthsExpiry(evDate, 6);

    spHistory.push({
      level: currentLevel,
      spLabel: `SP ${currentLevel}`,
      eventIso: tglStr,
      lockStartIso: fmtIsoDate(lockStart),
      lockEndIso: fmtIsoDate(lockEnd),
      validUntilIso: fmtIsoDate(validUntil),
      lockEndDate: lockEnd,
      validUntilDate: validUntil
    });

    lastValidUntil = validUntil;
    lastLockEnd = lockEnd;
  });

  // Evaluasi status pada tanggal referensi (refDate)
  // 1. Cek apakah refDate berada dalam periode kunci lembur aktif
  let activeLock = null;
  for (let i = spHistory.length - 1; i >= 0; i--) {
    const item = spHistory[i];
    const startDt = parseIsoDateLocal(item.lockStartIso);
    const endDt = item.lockEndDate;
    if (startDt && endDt && refDate >= startDt && refDate <= endDt) {
      activeLock = item;
      break;
    }
  }

  // 2. Cek SP aktif (masa berlaku 6 bulan) sebelum atau pada refDate untuk menentukan SP berikutnya jika mangkir lagi
  let activeSpBeforeRef = null;
  for (let i = spHistory.length - 1; i >= 0; i--) {
    const item = spHistory[i];
    const evDt = parseIsoDateLocal(item.eventIso);
    if (evDt && evDt <= refDate && refDate <= item.validUntilDate) {
      activeSpBeforeRef = item;
      break;
    }
  }

  // Hitung sisa hari kunci lembur (countdown inklusif)
  let remainingLockDays = 0;
  if (activeLock) {
    const diffMs = activeLock.lockEndDate.getTime() - refDate.getTime();
    remainingLockDays = Math.max(1, Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1);
  }

  // SP yang wajib dilampirkan jika karyawan mangkir PADA refDate
  const nextSpLevelOnRef = activeSpBeforeRef ? Math.min(3, activeSpBeforeRef.level + 1) : 1;
  const nextSpLabelOnRef = `SP ${nextSpLevelOnRef}`;

  return {
    isOvertimeLocked: Boolean(activeLock),
    activeLock,
    remainingLockDays,
    activeSp6Months: activeSpBeforeRef,
    nextSpLevelOnRef,
    nextSpLabelOnRef,
    spHistory
  };
}

function getDefaultDescByStatus(statusCode, subCuti = "Cuti Tahunan", spLabel = "SP 1") {
  switch (statusCode) {
    case "HK": return "";
    case "CT": {
      const cleanSub = normalizeSubCutiOption(subCuti);
      return cleanSub === "Cuti Khusus" ? "" : `CT - ${cleanSub}`;
    }
    case "S": return "S - Sakit (Wajib Surat Dokter)";
    case "ITD": return "ITD - Izin Tidak Dibayar";
    case "P1": return "P1 - Izin Dibayar";
    case "M": return `M - Mangkir (Wajib Lampiran ${spLabel})`;
    default: return "";
  }
}

function requiresMandatoryWorkDetail(statusCode, subCuti) {
  if (statusCode === "LEMBUR" || statusCode === "HK") return true;
  if (statusCode === "CT" && subCuti === "Cuti Khusus") return true;
  return false;
}

// Detail manual disimpan terpisah dari keterangan otomatis per Status_Kerja.
// Penting: app.js dimuat sebagai ES module, sehingga inline HTML tidak boleh
// mengakses variabel let seperti modalRencanaRows/modalRealisasiRows secara langsung.
function syncRencanaDetailsFromDOM() {
  const tbody = document.getElementById("rencana-detail-tbody");
  if (!tbody || !Array.isArray(modalRencanaRows)) return;
  tbody.querySelectorAll(".rencana-desc-input[data-rencana-detail-idx]").forEach(input => {
    const idx = Number(input.dataset.rencanaDetailIdx);
    const row = modalRencanaRows[idx];
    if (!row) return;
    const employeeNo = String(input.dataset.employeeNo || "").trim();
    if (!employeeNo || employeeNo !== String(row.EmployeeNo || "").trim()) return;
    const value = String(input.value ?? "");
    const renderedStatus = String(input.dataset.statusAtRender || row.Status_Kerja || "HK").toUpperCase();
    const renderedSub = normalizeSubCutiOption(input.dataset.subcutiAtRender || row.Sub_Cuti || "Cuti Tahunan");

    if (renderedStatus === "HK" || renderedStatus === "LEMBUR") {
      row.Detail_Rencana_Manual = value;
    } else if (renderedStatus === "CT" && renderedSub === "Cuti Khusus") {
      row.Detail_Rencana_CT_Khusus = value;
    }
    const currentStatus = String(row.Status_Kerja || "HK").toUpperCase();
    const sameStatus = currentStatus === renderedStatus;
    const sameSub = currentStatus !== "CT" || normalizeSubCutiOption(row.Sub_Cuti) === renderedSub;
    if (sameStatus && sameSub) row.Detail_Rencana_Pekerjaan = value;
  });
}

window.onRencanaDetailInput = function (idx, value) {
  const row = modalRencanaRows[idx];
  if (!row) return;
  const text = String(value ?? "");
  row.Detail_Rencana_Pekerjaan = text;
  const status = String(row.Status_Kerja || "HK").toUpperCase();
  if (status === "HK" || status === "LEMBUR") {
    row.Detail_Rencana_Manual = text;
  } else if (status === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") {
    row.Detail_Rencana_CT_Khusus = text;
  }
};

function restoreRencanaDetailForStatus(row) {
  const status = String(row?.Status_Kerja || "HK").toUpperCase();
  if (status === "HK" || status === "LEMBUR") {
    row.Detail_Rencana_Pekerjaan = String(row.Detail_Rencana_Manual ?? "");
  } else if (status === "CT") {
    const sub = normalizeSubCutiOption(row.Sub_Cuti);
    row.Detail_Rencana_Pekerjaan = sub === "Cuti Khusus"
      ? String(row.Detail_Rencana_CT_Khusus ?? "")
      : getDefaultDescByStatus("CT", sub);
  } else {
    row.Detail_Rencana_Pekerjaan = getDefaultDescByStatus(status, row.Sub_Cuti, row.SP_Level || "SP 1");
  }
}

function formatStatusKerjaExcel(d) {
  const st = String(d.Status_Kerja || "LEMBUR").toUpperCase();
  const sub = d.Sub_Cuti ? ` - ${d.Sub_Cuti}` : "";
  const mapLabel = {
    LEMBUR: "LEMBUR (Ada Lembur)",
    HK: "HK (Kerja Tepat Waktu)",
    CT: `CT (Cuti${sub})`,
    S: "S (Sakit)",
    ITD: "ITD (Izin Tidak Dibayar)",
    P1: "P1 (Izin Dibayar)",
    M: `M (Mangkir${d.SP_Level ? ` - ${d.SP_Level}` : ""})`
  };
  return mapLabel[st] || `${st}${sub}`;
}

function buildDetailRealisasiExcel(d) {
  const st = String(d.Status_Kerja || "LEMBUR").toUpperCase();
  const rawDetail = String(d.Detail_Realisasi_Pekerjaan || d.Detail_Rencana_Pekerjaan || "").trim();
  const det = rawDetail.replace(/^\[[^\]]+\]\s*/g, "").trim();
  const statusDesc = formatStatusKerjaExcel(d);

  if (st === "LEMBUR" || st === "HK") {
    return det || "-";
  }

  const defaultDesc = getDefaultDescByStatus(st, d.Sub_Cuti || "Cuti Tahunan");
  if (!det || det === "-" || det === defaultDesc) {
    return defaultDesc || statusDesc;
  }
  return `[${statusDesc}] ${det}`;
}

// =========================================================================
// 1. STATE GLOBAL & DEVICE ID
// =========================================================================
let currentUser = null;
let masterEmployees = [];
let masterSortState = { key: "Created_At", direction: "desc" };
let allRencana = [];
let allRealisasi = [];
let allApproved = [];
let allSakitItd = [];
let allMutasiRequests = [];
// Direktori lintas Mill hanya dimuat saat pengguna memakai fitur Mutasi.
// Field asal dipakai internal untuk membuat pengajuan, tidak dirender ke form.
let mutasiSearchDirectory = [];
let mutasiSearchDirectoryPromise = null;
let mutasiSearchDirectoryLoaded = false;
let mutasiSearchDebounceTimer = null;
let mutasiSearchRequestToken = 0;
let modalRencanaRows = [];
let modalRealisasiRows = [];
// Token unik untuk mencegah snapshot DOM dari modal/rencana sebelumnya masuk ke data baru.
let modalRealisasiSessionKey = "";
let activeDetailEditRows = [];
let currentUserPermissions = {};
let accessUsersCache = [];
let accessSelectedUserIds = new Set();
let accessPermissionRecordsCache = {};
let accessPermissionMapCache = {};
let accessSettingsCache = {};
let accessPermissionDraft = {};
let accessDraftAnchorUserId = "";
let accessSaveInProgress = false;
let accessControlReady = false;
let accessUiInitialized = false;
let activeSessionUnsubscribe = null;
let activeConnectionUnsubscribe = null;
let notificationUnsubscribers = [];
let idleMonitorInterval = null;
let currentSessionId = null;
let lastActivityAt = 0;
let lastActivityWriteAt = 0;
let idleWarningActive = false;
let idleLogoutStarted = false;
let adminSessionMonitorUnsubscribers = [];
let adminMonitorUsersCache = [];
let adminMonitorSessionsCache = {};
let adminMonitorConnectionsCache = {};

const IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const IDLE_WARNING_LEAD_MS = 60 * 1000;
const ACTIVITY_WRITE_THROTTLE_MS = 15 * 1000;
const SESSION_ID_STORAGE_KEY = "sppl_v7_session_id";
const ACTIVITY_STORAGE_PREFIX = "sppl_v7_last_activity_";

// Akun Super Admin SPPL MILL yang disepakati untuk pemasangan ini.
// Pastikan User_ID pada Sheet Users juga menggunakan ADM99.
const SUPER_ADMIN_USER_IDS = ["ADM99"];

const ACCESS_PERMISSION_GROUPS = [
  { key: "dashboard", title: "Dashboard Analitik SPPL-MILL", permissions: [
    ["dashboard.chart.view", "Melihat Dashboard Analitik (Import Excel, KPI, Grafik dan Rincian Data)"]
  ]},
  { key: "rencana", title: "Dashboard ID & Rencana Lembur", permissions: [
    ["rencana.view", "Melihat Dashboard dan daftar Rencana"],
    ["rencana.create", "Membuat pengajuan Rencana baru"],
    ["rencana.edit", "Mengubah / merevisi Rencana"],
    ["rencana.delete", "Menghapus ID Rencana"],
    ["rencana.approve_asisten", "Approve Asisten Department"],
    ["rencana.reject_asisten", "Reject pada tahap Asisten"],
    ["rencana.approve_ktu", "Approve KTU"],
    ["rencana.reject_ktu", "Reject pada tahap KTU"],
    ["rencana.approve_final", "Final Approval MM / Askep"],
    ["rencana.reject_final", "Reject pada tahap Final MM / Askep"],
    ["rencana.edit_ops", "Mengubah data Jam Olah, Shift, NPH dan Breakdown"],
    ["rencana.unlock_revision", "Membuka / mengunci revisi Payroll"]
  ]},
  { key: "realisasi", title: "Dashboard Realisasi Lembur", permissions: [
    ["realisasi.view", "Melihat Dashboard dan daftar Realisasi"],
    ["realisasi.create", "Membuat pengajuan Realisasi"],
    ["realisasi.edit", "Mengubah / merevisi Realisasi"],
    ["realisasi.approve_asisten", "Approve Asisten Department"],
    ["realisasi.reject_asisten", "Reject pada tahap Asisten"],
    ["realisasi.approve_ktu", "Approve KTU"],
    ["realisasi.reject_ktu", "Reject pada tahap KTU"],
    ["realisasi.approve_final", "Final Approval MM / Askep"],
    ["realisasi.reject_final", "Reject pada tahap Final MM / Askep"],
    ["realisasi.edit_ops", "Mengubah data Jam Olah, Shift, NPH dan Breakdown"],
    ["realisasi.unlock_late", "Membuka kunci Realisasi terlambat"]
  ]},
  { key: "approved", title: "Approved SPPL Final & Export", permissions: [
    ["approved.view", "Melihat seluruh data Approved sesuai cakupan Mill / Department"],
    ["approved.export_txt_rencana", "Export TXT Rencana"],
    ["approved.export_txt_realisasi", "Export TXT Realisasi"],
    ["approved.export_hrms", "Export HRMS (XLS)"],
    ["approved.export_pdf", "Export PDF"],
    ["approved.export_excel", "Download Excel (XLSX)"]
  ]},
  { key: "sakit", title: "Dashboard Sakit & ITD", permissions: [
    ["sakit.view", "Melihat data Sakit, ITD, CT, P1 dan Mangkir"],
    ["sakit.upload", "Upload / mengganti lampiran dokumen"],
    ["sakit.approve_ktu", "Approval KTU"],
    ["sakit.reject", "Menolak lampiran dengan alasan"],
    ["sakit.download_bulk", "Download massal seluruh lampiran periode (khusus Kerani Personalia)"]
  ]},
  { key: "closing", title: "Monitoring & Pengelolaan Periode", permissions: [
    ["closing.view", "Melihat monitoring periode sesuai wilayah Payroll"]
  ]},
  { key: "master", title: "Kelola Data Master Karyawan", permissions: [
    ["master.view", "Melihat Data Master Karyawan"],
    ["master.add", "Menambahkan karyawan baru"],
    ["master.edit", "Mengubah status / data karyawan"],
    ["master.mutasi_request", "Mengajukan mutasi karyawan"]
  ]},
  { key: "mutasi", title: "Approval Mutasi Lintas Wilayah", permissions: [
    ["mutasi.view", "Melihat antrean mutasi"],
    ["mutasi.approve", "Approve / Reject mutasi lintas wilayah"]
  ]},
  { key: "admin", title: "Monitor Sesi, Akun & Pengaturan", permissions: [
    ["admin.sessions.view", "Melihat akun dan status perangkat aktif"],
    ["admin.sessions.kick", "Kick sesi pengguna"],
    ["admin.users.create", "Membuat akun pengguna"],
    ["admin.users.reset_password", "Reset password akun"],
    ["admin.sheets.sync", "Sinkronisasi Google Sheets"],
    ["admin.import.users", "Import Excel Users"],
    ["admin.import.master", "Import Excel Data Master"],
    ["admin.trial.purge", "Menghapus seluruh data transaksi Trial"],
    ["admin.mills.manage", "Menambah wilayah/Mill baru dan mengelola Master Wilayah"]
  ]}
];

const ALL_PERMISSION_KEYS = ACCESS_PERMISSION_GROUPS.flatMap(g => g.permissions.map(p => p[0]));

function isSuperAdmin(user = currentUser) {
  if (!user) return false;
  return SUPER_ADMIN_USER_IDS.includes(String(user.User_ID || "").trim().toUpperCase());
}

// Akses periode: Admin/Super Admin memiliki akses penuh; akun lain mengikuti closing.view
// atau aturan cakupan khusus Personalia PJ yang sudah ada.
function canAccessPeriodClosingPanel(user = currentUser) {
  if (!user) return false;
  const role = String(user.Role || "").trim().toUpperCase();
  if (isSuperAdmin(user) || role === "ADMIN") return true;
  // Izin individual Super Admin dapat membuka panel ini tanpa bergantung pada Role.
  if (String(user.User_ID || "") === String(currentUser?.User_ID || "") && hasPermission("closing.view")) return true;
  // Akses Personalia PJ tetap mengikuti aturan cakupan wilayah yang telah berlaku.
  return isKeraniPersonalia(user) && role === "PJ" &&
    hasPermission("rencana.view") && hasPermission("realisasi.view") && hasPermission("approved.view") &&
    getSinglePersonaliaMill(user) !== "";
}

function canManageGlobalClosingPeriod(user = currentUser) {
  if (!user) return false;
  const role = String(user.Role || "").trim().toUpperCase();
  return isSuperAdmin(user) || role === "ADMIN";
}

function canAccessPersonaliaClosingMonitor(user = currentUser) {
  return Boolean(user) && String(user.Role || "").trim().toUpperCase() === "PJ" &&
    isKeraniPersonalia(user) && getSinglePersonaliaMill(user) !== "" &&
    hasPermission("rencana.view") && hasPermission("realisasi.view") && hasPermission("approved.view");
}


// Monitor akun hanya untuk Payroll, Admin, dan Super Admin.
// Batasan ini juga diterapkan pada pemeriksaan izin, bukan hanya menyembunyikan panel.
function canAccessAccountMonitor(user = currentUser) {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  const sameAccount = String(user.User_ID || "") === String(currentUser?.User_ID || "");
  return sameAccount && currentUserPermissions["admin.sessions.view"] === true;
}

function canRevealMonitoredPassword(targetUser) {
  if (!canAccessAccountMonitor() || !hasPermission("admin.sessions.view") || !targetUser) return false;
  if (isSuperAdmin()) return true;
  const actorRole = String(currentUser?.Role || "").trim().toUpperCase();
  if (isSuperAdmin(targetUser)) return false;
  if (actorRole === "ADMIN") return true;
  if (actorRole === "PAYROLL") {
    const targetRole = String(targetUser.Role || "").trim().toUpperCase();
    return targetRole !== "ADMIN" && !String(targetUser.User_ID || "").trim().toUpperCase().startsWith("ADM");
  }
  return false;
}

function canChangeAccountStatus(targetUser) {
  if (!canAccessAccountMonitor() || !hasPermission("admin.sessions.view") || !hasPermission("admin.sessions.kick") || !targetUser) return false;
  if (String(targetUser.User_ID || "").trim().toUpperCase() === String(currentUser?.User_ID || "").trim().toUpperCase()) return false;
  // Akun Super Admin tetap dilindungi; izin kick hanya berlaku pada akun lain.
  if (isSuperAdmin(targetUser)) return false;
  return true;
}

function isProtectedBulkAccount(user) {
  if (!user) return true;
  const role = String(user.Role || "").trim().toUpperCase().replace(/[\s_-]+/g, "");
  return isSuperAdmin(user) || ["PAYROLL", "ADMIN", "SUPERADMIN"].includes(role);
}

function canRunBulkAccountAction(user = currentUser) {
  if (!user || !canAccessAccountMonitor(user)) return false;
  return isSuperAdmin(user) || hasPermission("admin.sessions.kick");
}

function getActivityStorageKey(userId) {
  return ACTIVITY_STORAGE_PREFIX + sanitizeKey(userId);
}

function getOrCreateSessionId() {
  let sessionId = localStorage.getItem(SESSION_ID_STORAGE_KEY);
  if (!sessionId) {
    sessionId = "SES-" + (window.crypto?.randomUUID
      ? window.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`).toUpperCase();
    localStorage.setItem(SESSION_ID_STORAGE_KEY, sessionId);
  }
  currentSessionId = sessionId;
  return sessionId;
}

function stopIdleSessionMonitor() {
  if (idleMonitorInterval) {
    clearInterval(idleMonitorInterval);
    idleMonitorInterval = null;
  }
  ["pointerdown", "pointermove", "keydown", "wheel", "scroll", "touchstart", "click", "input", "focus"].forEach(eventName => {
    document.removeEventListener(eventName, recordSessionActivity, true);
  });
  window.removeEventListener("storage", handleActivityStorageEvent);
  window.removeEventListener("focus", handleSessionWindowFocus, true);
  document.removeEventListener("visibilitychange", handleSessionVisibilityChange, true);
  idleWarningActive = false;
  idleLogoutStarted = false;
  document.getElementById("idle-warning-modal")?.classList.add("hidden");
}

function stopSessionPresence() {
  if (typeof activeConnectionUnsubscribe === "function") {
    activeConnectionUnsubscribe();
    activeConnectionUnsubscribe = null;
  }
}

function stopActiveSessionGuard() {
  if (typeof activeSessionUnsubscribe === "function") {
    activeSessionUnsubscribe();
    activeSessionUnsubscribe = null;
  }
  stopSessionPresence();
  stopIdleSessionMonitor();
}

function stopAdminSessionMonitor() {
  adminSessionMonitorUnsubscribers.forEach(unsubscribe => {
    try { unsubscribe(); } catch (_) {}
  });
  adminSessionMonitorUnsubscribers = [];
  adminMonitorUsersCache = [];
  adminMonitorSessionsCache = {};
  adminMonitorConnectionsCache = {};
}

function showIdleWarning(remainingMs) {
  const modal = document.getElementById("idle-warning-modal");
  const countdown = document.getElementById("idle-warning-countdown");
  if (!modal || !countdown) return;
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
  const restSeconds = String(seconds % 60).padStart(2, "0");
  countdown.textContent = `${minutes}:${restSeconds}`;
  modal.classList.remove("hidden");
  idleWarningActive = true;
}

function hideIdleWarning() {
  document.getElementById("idle-warning-modal")?.classList.add("hidden");
  idleWarningActive = false;
}

function writeSessionActivity(timestamp = Date.now()) {
  if (!currentUser || !currentSessionId) return;
  const uid = sanitizeKey(currentUser.User_ID);
  const sessionId = currentSessionId;
  const iso = new Date(timestamp).toISOString();
  const updates = {
    [`Active_Sessions/${uid}/Last_Activity_At`]: iso,
    [`Active_Sessions/${uid}/Last_Activity_Epoch`]: timestamp,
    [`Connection_Sessions/${uid}/${sessionId}/Last_Activity_At`]: iso,
    [`Connection_Sessions/${uid}/${sessionId}/Last_Activity_Epoch`]: timestamp
  };
  update(ref(db), updates).catch(err => console.warn("Gagal memperbarui aktivitas sesi:", err));
}

function recordSessionActivity() {
  if (!currentUser || idleLogoutStarted) return;
  const now = Date.now();
  // Pointer movement dibatasi agar tidak menulis localStorage/Firebase pada setiap pixel.
  if (now - lastActivityAt < 1000) return;
  lastActivityAt = now;
  try {
    localStorage.setItem(getActivityStorageKey(currentUser.User_ID), String(now));
  } catch (_) {}
  hideIdleWarning();

  if (now - lastActivityWriteAt >= ACTIVITY_WRITE_THROTTLE_MS) {
    lastActivityWriteAt = now;
    writeSessionActivity(now);
  }
}

function handleActivityStorageEvent(event) {
  if (!currentUser || event.key !== getActivityStorageKey(currentUser.User_ID)) return;
  const sharedTime = Number(event.newValue || 0);
  if (Number.isFinite(sharedTime) && sharedTime > lastActivityAt) {
    lastActivityAt = sharedTime;
    hideIdleWarning();
  }
}

function handleSessionWindowFocus() {
  if (Date.now() - lastActivityAt >= IDLE_TIMEOUT_MS) {
    checkIdleSession();
    return;
  }
  recordSessionActivity();
}

function handleSessionVisibilityChange() {
  if (document.visibilityState !== "visible") return;
  if (Date.now() - lastActivityAt >= IDLE_TIMEOUT_MS) {
    checkIdleSession();
    return;
  }
  recordSessionActivity();
}

function checkIdleSession() {
  if (!currentUser || idleLogoutStarted || !lastActivityAt) return;
  const elapsed = Date.now() - lastActivityAt;
  const remaining = IDLE_TIMEOUT_MS - elapsed;

  if (remaining <= 0) {
    idleLogoutStarted = true;
    hideIdleWarning();
    performLogout("idle");
    return;
  }

  if (remaining <= IDLE_WARNING_LEAD_MS) {
    showIdleWarning(remaining);
  } else if (idleWarningActive) {
    hideIdleWarning();
  }
}

function startIdleSessionMonitor(userId, initialActivityTimestamp = null) {
  stopIdleSessionMonitor();
  const key = getActivityStorageKey(userId);
  const storedTime = Number(localStorage.getItem(key) || 0);
  const suppliedTime = Number(initialActivityTimestamp || 0);
  const possibleTimes = [storedTime, suppliedTime].filter(value => Number.isFinite(value) && value > 0);
  // Untuk sesi lama sebelum fitur ini dipasang, mulai hitungan dari waktu pemulihan.
  lastActivityAt = possibleTimes.length ? Math.min(Date.now(), Math.max(...possibleTimes)) : Date.now();
  lastActivityWriteAt = 0;
  idleLogoutStarted = false;
  localStorage.setItem(key, String(lastActivityAt));

  ["pointerdown", "pointermove", "keydown", "wheel", "scroll", "touchstart", "click", "input", "focus"].forEach(eventName => {
    document.addEventListener(eventName, recordSessionActivity, { capture: true, passive: true });
  });
  window.addEventListener("storage", handleActivityStorageEvent);
  window.addEventListener("focus", handleSessionWindowFocus, true);
  document.addEventListener("visibilitychange", handleSessionVisibilityChange, true);
  idleMonitorInterval = setInterval(checkIdleSession, 1000);
  checkIdleSession();
}

function forceLocalSessionLogout(message) {
  const oldUserId = currentUser?.User_ID;
  stopActiveSessionGuard();
  if (oldUserId) localStorage.removeItem(getActivityStorageKey(oldUserId));
  localStorage.removeItem("sppl_v6_user");
  localStorage.removeItem(SESSION_ID_STORAGE_KEY);
  currentSessionId = null;
  clearUserScopedState();
  document.getElementById("app-shell")?.classList.add("hidden");
  document.getElementById("login-screen")?.classList.remove("hidden");
  showLoginError(message || "Sesi Anda telah berakhir. Silakan login kembali.");
}

function startActiveSessionGuard(userId) {
  stopActiveSessionGuard();
  const safeUid = sanitizeKey(userId);
  const expectedSessionId = currentSessionId;
  activeSessionUnsubscribe = onValue(ref(db, `Active_Sessions/${safeUid}`), snapshot => {
    if (!currentUser || sanitizeKey(currentUser.User_ID) !== safeUid) return;
    const session = snapshot.exists() ? snapshot.val() : null;
    const sameDevice = session && (!session.Device_ID || session.Device_ID === DEVICE_ID);
    const sameSession = session && (!session.Session_ID || session.Session_ID === expectedSessionId);
    if (sameDevice && sameSession) return;
    forceLocalSessionLogout("Sesi akun Anda telah dicabut, diputus oleh Admin / Payroll, atau digunakan dari sesi lain. Silakan login kembali.");
  }, error => console.warn("Pemantauan sesi gagal:", error));
}

function startSessionPresence(userId) {
  stopSessionPresence();
  const safeUid = sanitizeKey(userId);
  const expectedSessionId = currentSessionId || getOrCreateSessionId();
  const presenceRef = ref(db, `Connection_Sessions/${safeUid}/${expectedSessionId}`);
  const sessionRef = ref(db, `Active_Sessions/${safeUid}`);

  activeConnectionUnsubscribe = onValue(ref(db, ".info/connected"), async snapshot => {
    if (snapshot.val() !== true || !currentUser || currentSessionId !== expectedSessionId) return;
    try {
      // Pastikan sesi belum dicabut sebelum mendaftarkan ulang status online.
      const activeSnap = await get(sessionRef);
      const active = activeSnap.exists() ? activeSnap.val() : null;
      if (!active || active.Device_ID !== DEVICE_ID || active.Session_ID !== expectedSessionId) {
        forceLocalSessionLogout("Koneksi terputus dan sesi Anda sudah tidak berlaku. Silakan login kembali.");
        return;
      }

      await onDisconnect(presenceRef).remove();
      if (!currentUser || currentSessionId !== expectedSessionId) return;
      const connectedAt = new Date().toISOString();
      await set(presenceRef, {
        User_ID: String(currentUser.User_ID || userId),
        Nama_Lengkap: String(currentUser.Nama_Lengkap || ""),
        Device_ID: DEVICE_ID,
        Session_ID: expectedSessionId,
        Status: "CONNECTED",
        Connected_At: connectedAt,
        Last_Activity_At: new Date(lastActivityAt || Date.now()).toISOString(),
        Last_Activity_Epoch: lastActivityAt || Date.now()
      });
      await update(sessionRef, {
        Connection_Status: "CONNECTED",
        Last_Connected_At: connectedAt
      });
    } catch (error) {
      console.warn("Gagal mendaftarkan status koneksi perangkat:", error);
    }
  }, error => console.warn("Pemantauan koneksi Firebase gagal:", error));
}

function hasPermission(permissionKey, scope = {}) {
  if (isSuperAdmin()) return true;
  if (!currentUser || !accessControlReady) return false;
  if (currentUserPermissions[permissionKey] !== true) return false;
  if (scope.mill && !canAccessMill(currentUser, scope.mill)) return false;
  const keraniMillAdminScope = isKeraniPersonalia(currentUser) && /^(approved|master|sakit)\./.test(permissionKey);
  if (scope.department && !keraniMillAdminScope && !canAccessDept(currentUser, scope.department)) return false;
  return true;
}

function requirePermission(permissionKey, message = "Akses ditolak. Hubungi Super Admin untuk meminta izin.", scope = {}) {
  if (hasPermission(permissionKey, scope)) return true;
  alert(message);
  return false;
}

function isKeraniPersonalia(user) {
  if (!user) return false;
  const jab = String(user.Jabatan_Spesifik || "").trim().toLowerCase();
  const pos = String(user.Position || "").trim().toLowerCase();
  return jab.includes("kerani personalia") || jab.includes("kr-personalia") || pos.includes("kerani personalia") || pos.includes("kr-personalia");
}

function isMultiMillPrivilegedUser(user) {
  if (!user) return false;
  const role = String(user.Role || "").trim().toUpperCase();
  return isSuperAdmin(user) || ["PAYROLL", "ADMIN"].includes(role);
}

function getSinglePersonaliaMill(user) {
  if (!user || !isKeraniPersonalia(user)) return "";
  const mills = parseAllowedMills(user.Mill_Code || "");
  if (mills.length !== 1 || mills[0] === "ALL" || !isKnownMillCode(mills[0], true)) return "";
  return mills[0];
}

function validateSingleMillScope(user) {
  if (!user || isMultiMillPrivilegedUser(user)) return true;
  const mills = parseAllowedMills(user.Mill_Code || "");
  return mills.length === 1 && mills[0] !== "ALL" && isKnownMillCode(mills[0], true);
}

function curatedRecommendedPermissionsForUser(user) {
  const p = {};
  const allow = (...keys) => keys.forEach(k => p[k] = true);
  const deny = (...keys) => keys.forEach(k => p[k] = false);
  const role = String(user?.Role || "").trim();
  const jab = String(user?.Jabatan_Spesifik || "").toLowerCase();
  const personalia = role === "PJ" && isKeraniPersonalia(user);

  if (role === "PJ") {
    allow("rencana.view", "rencana.create", "rencana.edit", "realisasi.view", "realisasi.create", "realisasi.edit", "approved.view");
    if (personalia) {
      // Kerani Personalia sekaligus KR-Personalia: PJ KANTOR + administrator wilayah.
      // Dapat melihat Approved Final semua Department di Mill sendiri, tanpa approval lintas Department.
      allow("sakit.view", "sakit.upload", "master.view", "master.add", "master.edit",
        "master.mutasi_request", "mutasi.view", "approved.export_pdf", "approved.export_excel",
        "sakit.download_bulk");
    }
  } else if (role === "Asisten") {
    // Asisten hanya menangani persetujuan Department sendiri, bukan edit data operasional.
    allow("rencana.view", "rencana.approve_asisten", "rencana.reject_asisten",
      "realisasi.view", "realisasi.approve_asisten", "realisasi.reject_asisten");
  } else if (role === "KTU") {
    allow("rencana.view", "rencana.approve_ktu", "rencana.reject_ktu", "rencana.edit_ops",
      "realisasi.view", "realisasi.approve_ktu", "realisasi.reject_ktu", "realisasi.edit_ops",
      "approved.view", "approved.export_pdf", "approved.export_excel", "sakit.view", "sakit.approve_ktu", "sakit.reject");
  } else if (role === "MM") {
    allow("rencana.view", "rencana.approve_final", "rencana.reject_final", "rencana.edit_ops",
      "realisasi.view", "realisasi.approve_final", "realisasi.reject_final", "realisasi.edit_ops",
      "approved.view", "approved.export_pdf", "approved.export_excel");
  } else if (role === "Askep") {
    // Askep merupakan approver final alternatif MM tanpa proses delegasi.
    allow("rencana.view", "rencana.approve_final", "rencana.reject_final", "rencana.edit_ops",
      "realisasi.view", "realisasi.approve_final", "realisasi.reject_final", "realisasi.edit_ops",
      "approved.view", "approved.export_pdf", "approved.export_excel");
  } else if (role === "Payroll") {
    allow("rencana.view", "rencana.unlock_revision", "realisasi.view", "realisasi.unlock_late", "approved.view", "approved.export_txt_rencana", "approved.export_txt_realisasi", "approved.export_hrms", "approved.export_pdf", "approved.export_excel", "sakit.view", "master.view", "mutasi.view", "mutasi.approve", "admin.sessions.view", "admin.sessions.kick", "admin.users.reset_password", "closing.view");
  } else if (role === "Admin") {
    allow("rencana.view", "rencana.create", "rencana.edit", "rencana.delete", "rencana.approve_asisten", "rencana.reject_asisten", "rencana.approve_ktu", "rencana.reject_ktu", "rencana.approve_final", "rencana.reject_final", "rencana.edit_ops", "rencana.unlock_revision",
      "realisasi.view", "realisasi.create", "realisasi.edit", "realisasi.approve_asisten", "realisasi.reject_asisten", "realisasi.approve_ktu", "realisasi.reject_ktu", "realisasi.approve_final", "realisasi.reject_final", "realisasi.edit_ops", "realisasi.unlock_late",
      "approved.view", "approved.export_txt_rencana", "approved.export_txt_realisasi", "approved.export_hrms", "approved.export_pdf", "approved.export_excel",
      "sakit.view", "sakit.upload", "sakit.approve_ktu", "sakit.reject", "master.view", "master.add", "master.edit", "master.mutasi_request",
      "mutasi.view", "mutasi.approve", "admin.sessions.view", "admin.sessions.kick", "admin.users.create", "admin.users.reset_password", "admin.sheets.sync", "admin.import.users", "admin.import.master", "admin.trial.purge", "admin.mills.manage");
  }
  // Manajemen hak akses tetap eksklusif Super Admin, bukan izin yang bisa diwariskan Role.
  return p;
}

// Kelompok rekomendasi mengikuti Role. PJ Kerani Personalia dipisahkan karena
// cakupan akses khususnya berbeda dari PJ lainnya.
function accessRoleCohortKey(user) {
  const role = normalizeAccessIdentity(user?.Role || "");
  if (!role) return "";
  if (role === "PJ") return `${role}|${isKeraniPersonalia(user) ? "KERANI_PERSONALIA" : "PJ_REGULER"}`;
  return role;
}

function getActiveRolePermissionSample(user) {
  const cohortKey = accessRoleCohortKey(user);
  if (!cohortKey) return [];
  return accessUsersCache.filter(candidate => {
    if (!candidate || isSuperAdmin(candidate) || accessRoleCohortKey(candidate) !== cohortKey) return false;
    const record = accessPermissionRecordsCache[normalizeAccessUserKey(candidate.User_ID)];
    return Boolean(record) && String(record.Access_Status || "").trim().toUpperCase() === "ACTIVE";
  });
}

// Rekomendasi dinamis memakai kondisi izin ACTIVE saat ini, bukan riwayat audit.
// Minimal 3 akun aktif diperlukan agar pola mayoritas cukup representatif.
function recommendedPermissionsForUser(user) {
  const sampleUsers = getActiveRolePermissionSample(user);
  const sampleCount = sampleUsers.length;
  if (sampleCount >= 3) {
    const threshold = Math.floor(sampleCount / 2) + 1;
    const permissions = {};
    ALL_PERMISSION_KEYS.forEach(key => {
      const usedCount = sampleUsers.reduce((count, peer) => {
        const peerPermissions = accessPermissionMapFor(peer.User_ID);
        return count + (peerPermissions[key] === true ? 1 : 0);
      }, 0);
      permissions[key] = usedCount >= threshold;
    });
    // Izin Dashboard harus dipilih eksplisit oleh Super Admin, bukan diwariskan dari mayoritas Role.
    permissions["dashboard.chart.view"] = false;
    return { permissions, source: "majority", sampleCount, threshold };
  }
  return {
    permissions: curatedRecommendedPermissionsForUser(user),
    source: "template",
    sampleCount,
    threshold: 0
  };
}

function normalizeAccessUserKey(value) {
  return sanitizeKey(String(value || "").trim()).toUpperCase();
}

function normalizeAccessIdentity(value) {
  return String(value ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ").trim().toUpperCase();
}

function normalizeAccessDepartmentList(value) {
  const raw = normalizeAccessIdentity(value);
  if (!raw || raw === "ALL") return raw;
  return raw.split(/[,;|]/).map(v => v.replace(/\s+/g, " ").trim()).filter(Boolean).sort().join("|");
}

// Jabatan_Spesifik adalah nama jabatan baku tanpa kode Mill.
// Normalisasi ini tetap menerima data lama, misalnya "Mandor Proses 1 K10".
function normalizeAccessJobTitle(value) {
  return normalizeAccessIdentity(value)
    .replace(/\s+K0*\d{1,3}$/i, "")
    .replace(/\s+/g, " ").trim();
}

function normalizeAccessMillList(value) {
  const raw = normalizeAccessIdentity(value);
  if (!raw || raw === "ALL") return raw;
  return raw.split(/[,;|]/).map(v => v.replace(/\s+/g, "").trim()).filter(Boolean).sort().join(",");
}

function parseAccessPermissionObject(rawValue, row) {
  const candidates = [rawValue, row?.Permission_JSON, row?.Permissions_JSON, row?.Permissions, row?.JSON, row?.Permission];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return candidate;
    if (typeof candidate === "string" && candidate.trim()) {
      try {
        const parsed = JSON.parse(candidate.trim());
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch (_) { /* coba kolom JSON alternatif */ }
    }
  }
  return null;
}

async function fetchAccessControlData() {
  if (!GOOGLE_SHEETS_WEBHOOK_URL || !GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    throw new Error("URL Google Apps Script (/exec) belum diatur.");
  }
  const response = await fetch(`${GOOGLE_SHEETS_WEBHOOK_URL}?action=access&_=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`Gagal membaca data hak akses (HTTP ${response.status}).`);
  const data = await response.json();
  if (data.status !== "OK") throw new Error(data.message || "Google Sheets tidak mengembalikan data hak akses.");

  accessPermissionRecordsCache = {};
  accessPermissionMapCache = {};
  const roleOnlyRows = new Set(["ASKEP", "ASISTEN", "PJ", "KTU", "MM", "PAYROLL", "ADMIN", "SUPER ADMIN", "SUPERADMIN"]);
  (data.User_Permissions || []).forEach(row => {
    const uid = String(row.User_ID || row.UserId || row.user_id || "").trim();
    if (!uid) return; // Baris template Role/Jabatan tanpa User_ID bukan record akun.
    const key = normalizeAccessUserKey(uid);
    const status = String(row.Access_Status || "").trim().toUpperCase();
    // Mendukung template lama yang pernah diletakkan pada kolom User_ID/Role.
    if (roleOnlyRows.has(normalizeAccessIdentity(uid)) && !status) return;

    const permissions = parseAccessPermissionObject(row.Permission_JSON, row);
    if (!permissions) return;
    const normalizedPermissions = {};
    Object.keys(permissions).forEach(permissionKey => {
      const value = permissions[permissionKey];
      normalizedPermissions[permissionKey] = value === true || String(value).trim().toLowerCase() === "true" || value === 1;
    });
    const record = {
      ...row,
      User_ID: uid,
      Role: row.Role || "",
      Jabatan_Spesifik: row.Jabatan_Spesifik || row.Jabatan || "",
      Mill_Code: row.Mill_Code || "",
      Department: row.Department || "",
      Access_Status: status,
      Permissions: normalizedPermissions
    };
    accessPermissionRecordsCache[key] = record;
    accessPermissionMapCache[key] = normalizedPermissions;
  });

  accessSettingsCache = {};
  (data.Access_Control_Settings || []).forEach(row => {
    const key = String(row.Setting_Key || "").trim();
    if (key) accessSettingsCache[key] = String(row.Setting_Value || "");
  });
  return data;
}

async function initializeAccessControlOnce() {
  if (!isSuperAdmin()) return;
  await fetchAccessControlData();
  if (String(accessSettingsCache.initialized || "").toUpperCase() === "TRUE") return;

  const usersSnap = await get(ref(db, "Users"));
  const users = usersSnap.exists() ? Object.values(usersSnap.val()) : [];
  const now = new Date().toISOString();
  // Inisialisasi satu kali hanya menandai akun yang belum memiliki baris izin.
  // Jangan menimpa record ACTIVE yang sudah dibuat dari templat akun massal.
  const permissionIdsAlreadyRecorded = new Set(Object.keys(accessPermissionRecordsCache));
  const pendingUsers = users.filter(u => {
    const uid = String(u.User_ID || "").trim();
    return uid && !isSuperAdmin(u) && !permissionIdsAlreadyRecorded.has(normalizeAccessUserKey(uid));
  }).map(u => ({
    User_ID: String(u.User_ID).trim(), Role: u.Role || "", Jabatan_Spesifik: u.Jabatan_Spesifik || "",
    Mill_Code: u.Mill_Code || "", Department: u.Department || "", Permissions: {},
    Access_Status: "PENDING", Source: "INITIAL_RESET", Updated_By: currentUser.User_ID, Updated_At: now
  }));

  const saved = await mirrorAccessToGoogleSheets({
    action: "initializeAccessControl", users: pendingUsers,
    updatedBy: currentUser.User_ID, updatedAt: now
  });
  if (!saved) throw new Error("Gagal mengirim reset akses satu kali ke Google Sheets. Periksa deployment Code.gs.");
  await fetchAccessControlData();
  if (String(accessSettingsCache.initialized || "").toUpperCase() !== "TRUE") {
    throw new Error("Google Sheets belum mengonfirmasi inisialisasi hak akses. Pastikan tab akses sudah dibuat dan deployment Code.gs sudah diperbarui.");
  }
}

async function loadCurrentUserPermissions() {
  currentUserPermissions = {};
  accessControlReady = false;
  await fetchAccessControlData();
  if (isSuperAdmin()) {
    accessControlReady = true;
    return;
  }

  const currentUidKey = normalizeAccessUserKey(currentUser?.User_ID);
  const record = accessPermissionRecordsCache[currentUidKey] || null;
  const roleMatches = Boolean(record &&
    normalizeAccessIdentity(record.Role) === normalizeAccessIdentity(currentUser.Role));
  const jabatanMatches = Boolean(record &&
    normalizeAccessJobTitle(record.Jabatan_Spesifik) === normalizeAccessJobTitle(currentUser.Jabatan_Spesifik));
  const millMatches = Boolean(record &&
    normalizeAccessMillList(record.Mill_Code) === normalizeAccessMillList(currentUser.Mill_Code));
  const departmentMatches = Boolean(record &&
    normalizeAccessDepartmentList(record.Department) === normalizeAccessDepartmentList(currentUser.Department));
  const identityMatches = Boolean(record && roleMatches && jabatanMatches && millMatches && departmentMatches);
  const isActive = String(record?.Access_Status || "").trim().toUpperCase() === "ACTIVE";

  if (record && isActive && identityMatches) currentUserPermissions = record.Permissions || {};
  accessControlReady = Boolean(record && isActive && identityMatches);
  window.spplAccessDiagnostic = {
    User_ID: currentUser?.User_ID || "",
    RecordFound: Boolean(record),
    AccessStatus: record?.Access_Status || "MISSING",
    IdentityMatches: identityMatches,
    RoleMatches: roleMatches,
    JabatanMatches: jabatanMatches,
    MillMatches: millMatches,
    DepartmentMatches: departmentMatches,
    RoleSheet: record?.Role || "",
    JabatanSheet: record?.Jabatan_Spesifik || "",
    MillSheet: record?.Mill_Code || "",
    DepartmentSheet: record?.Department || "",
    RoleLogin: currentUser?.Role || "",
    JabatanLogin: currentUser?.Jabatan_Spesifik || "",
    MillLogin: currentUser?.Mill_Code || "",
    DepartmentLogin: currentUser?.Department || ""
  };
}

async function mirrorAccessToGoogleSheets(payload) {
  if (!GOOGLE_SHEETS_WEBHOOK_URL || !GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) return false;
  try {
    // Apps Script menerima text/plain tanpa preflight. Mode no-cors hanya memberi konfirmasi pengiriman,
    // bukan isi respons; data akan diverifikasi kembali melalui doGet?action=access.
    await fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST", mode: "no-cors", headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(payload)
    });
    return true;
  } catch (err) {
    console.warn("Gagal mencadangkan pengaturan akses ke Google Sheets:", err);
    return false;
  }
}

window.hasSpplPermission = hasPermission;

// Halaman Admin menampung beberapa panel yang masing-masing memiliki izin sendiri.
// Pengguna yang hanya diberi satu fungsi admin tetap harus dapat membuka wadah halamannya.
function canOpenAdminArea() {
  if (isSuperAdmin()) return true;
  const adminAreaPermissions = [
    "mutasi.view", "mutasi.approve",
    "admin.sessions.view", "admin.sessions.kick",
    "admin.users.create", "admin.users.reset_password",
    "admin.sheets.sync", "admin.import.users", "admin.import.master",
    "admin.trial.purge", "admin.mills.manage", "closing.view"
  ];
  return canAccessPeriodClosingPanel() || adminAreaPermissions.some(key => hasPermission(key));
}

function canOpenMainDashboard() {
  // Dashboard Analitik adalah izin mandiri; izin operasional tidak otomatis membuka Dashboard.
  return hasPermission("dashboard.chart.view");
}

window.canOpenSpplView = function (viewId) {
  const map = {
    "view-rencana": "rencana.view", "view-realisasi": "realisasi.view",
    "view-approved": "approved.view", "view-sakit-itd": "sakit.view",
    "view-master-karyawan": "master.view"
  };
  if (viewId === "view-dashboard") return canOpenMainDashboard();
  if (viewId === "view-admin") return canOpenAdminArea();
  return map[viewId] ? hasPermission(map[viewId]) : viewId === "view-no-access";
};

// Tombol Monitor Sesi Login adalah pintasan ke panel sesi pada halaman Admin.
// Ia hanya tampil jika akun berwenang membuka pemantauan akun dan memiliki izin view.
window.canOpenSessionMonitor = function () {
  return canAccessAccountMonitor() && hasPermission("admin.sessions.view");
};

function applyPermissionNavigation() {
  const map = {
    "view-rencana": "rencana.view", "view-realisasi": "realisasi.view",
    "view-approved": "approved.view", "view-sakit-itd": "sakit.view",
    "view-master-karyawan": "master.view"
  };
  document.querySelectorAll("#nav-menu [data-view]").forEach(btn => {
    const view = btn.dataset.view;
    const allowed = view === "view-dashboard"
      ? canOpenMainDashboard()
      : view === "view-admin"
        ? canOpenAdminArea()
        : hasPermission(map[view] || "");
    btn.classList.toggle("hidden", !allowed);
  });

  // Tombol paling kanan hanya untuk akun yang benar-benar boleh melihat monitor sesi.
  const sessionMonitorButton = document.getElementById("nav-monitor-sessions");
  if (sessionMonitorButton) {
    sessionMonitorButton.classList.toggle("hidden", !window.canOpenSessionMonitor());
  }

  // Popup Operasional/Lainnya hanya muncul bila memiliki minimal satu submenu yang diizinkan.
  ["nav-group-operasional", "nav-group-lainnya"].forEach(groupId => {
    const group = document.getElementById(groupId);
    if (!group) return;
    const visibleChild = Array.from(group.querySelectorAll(".nav-group-child[data-view]"))
      .some(item => !item.classList.contains("hidden"));
    group.classList.toggle("hidden", !visibleChild);
    if (!visibleChild) {
      group.classList.remove("open", "has-active");
      group.querySelector(".nav-group-trigger")?.setAttribute("aria-expanded", "false");
    }
  });

  // Jumlah kolom dock mengikuti jumlah tombol yang memang boleh dilihat akun ini.
  const nav = document.getElementById("nav-menu");
  if (nav) {
    const visibleTopLevel = Array.from(nav.children)
      .filter(item => !item.classList.contains("hidden"));
    nav.style.setProperty("--nav-visible-count", String(Math.max(1, visibleTopLevel.length)));
    nav.classList.toggle("nav-empty", visibleTopLevel.length === 0);
  }
  document.getElementById("access-management-panel")?.classList.toggle("hidden", !isSuperAdmin());
  document.getElementById("period-closing-panel")?.classList.toggle("hidden", !canAccessPeriodClosingPanel());
  document.getElementById("sakit-bulk-download-panel")?.classList.toggle("hidden", !(isKeraniPersonalia(currentUser) && hasPermission("sakit.download_bulk")));
  const canExportAnyTxt = hasPermission("approved.export_txt_rencana") || hasPermission("approved.export_txt_realisasi");
  document.querySelectorAll(".approved-txt-export-controls").forEach(el => el.classList.toggle("hidden", !canExportAnyTxt));
  document.getElementById("btn-export-txt")?.classList.toggle("hidden", !canExportAnyTxt);
  document.getElementById("btn-export-txt-rencana")?.classList.toggle("hidden", !hasPermission("approved.export_txt_rencana"));
  document.getElementById("btn-export-txt-realisasi")?.classList.toggle("hidden", !hasPermission("approved.export_txt_realisasi"));
  document.getElementById("btn-export-hrms")?.classList.toggle("hidden", !hasPermission("approved.export_hrms"));
  document.getElementById("btn-export-pdf")?.classList.toggle("hidden", !hasPermission("approved.export_pdf"));
  document.getElementById("btn-export-excel")?.classList.toggle("hidden", !hasPermission("approved.export_excel"));
  document.getElementById("btn-open-rencana")?.classList.toggle("hidden", !hasPermission("rencana.create"));
  document.getElementById("btn-open-realisasi")?.classList.toggle("hidden", !hasPermission("realisasi.create"));
  document.querySelectorAll(".personalia-only").forEach(el => el.classList.toggle("hidden", !hasPermission("master.view")));
  document.querySelectorAll(".sakit-itd-only").forEach(el => el.classList.toggle("hidden", !hasPermission("sakit.view")));
  document.querySelectorAll("[data-permission-panel]").forEach(el => el.classList.toggle("hidden", !hasPermission(el.dataset.permissionPanel)));
  document.querySelectorAll("[data-permission-toggle]").forEach(el => el.classList.toggle("hidden", !hasPermission(el.dataset.permissionToggle)));
}

function getSelectedAccessUsers() {
  return [...accessSelectedUserIds]
    .map(uid => accessUsersCache.find(user => String(user.User_ID) === String(uid)))
    .filter(user => user && !isSuperAdmin(user));
}

function renderAccessUserPicker() {
  const search = document.getElementById("access-user-search");
  const results = document.getElementById("access-user-results");
  const selectedHost = document.getElementById("access-selected-users");
  const selectedCount = document.getElementById("access-selected-count");
  const resultMeta = document.getElementById("access-user-result-meta");
  if (!search || !results || !selectedHost) return;

  const selectedUsers = getSelectedAccessUsers();
  const selectedIds = new Set(selectedUsers.map(user => String(user.User_ID)));
  const selectedRoleKey = selectedUsers.length ? accessRoleCohortKey(selectedUsers[0]) : "";
  const query = normalizeAccessIdentity(search.value || "");
  const searchableUsers = accessUsersCache
    .filter(user => user && !isSuperAdmin(user) && !selectedIds.has(String(user.User_ID)))
    .filter(user => {
      if (!query) return true;
      const searchableText = normalizeAccessIdentity([
        user.User_ID, user.Nama_Lengkap, user.Role, user.Jabatan_Spesifik,
        user.Mill_Code, user.Department
      ].filter(Boolean).join(" "));
      return searchableText.includes(query);
    })
    .sort((a, b) => String(a.User_ID || "").localeCompare(String(b.User_ID || "")));

  // Tampilkan seluruh hasil pencarian yang cocok. Tidak ada batas 10/40 akun;
  // daftar hasil dapat digulir dan akun terpilih dikeluarkan dari hasil.
  const previousScrollTop = results.scrollTop;
  const visibleUsers = searchableUsers;
  results.innerHTML = visibleUsers.length ? visibleUsers.map(user => {
    const uid = String(user.User_ID || "");
    const compatible = !selectedRoleKey || accessRoleCohortKey(user) === selectedRoleKey;
    const roleMismatchText = compatible ? "" : " · Role berbeda, pilih dalam kelompok terpisah";
    return `
      <label class="access-user-option ${compatible ? "" : "access-user-option-disabled"}">
        <input type="checkbox" data-access-user-id="${escapeHtml(uid)}" ${compatible ? "" : "disabled"} ${accessSaveInProgress ? "disabled" : ""}>
        <span class="access-user-option-main">
          <strong>${escapeHtml(uid)} — ${escapeHtml(user.Nama_Lengkap || "Tanpa Nama")}</strong>
          <small>${escapeHtml(user.Role || "Role tidak diisi")} · ${escapeHtml(user.Jabatan_Spesifik || "Jabatan -")} · Mill ${escapeHtml(user.Mill_Code || "-")} · ${escapeHtml(user.Department || "-")}${escapeHtml(roleMismatchText)}</small>
        </span>
      </label>`;
  }).join("") : `<div class="access-user-empty">${query ? "Tidak ada akun yang cocok dengan pencarian." : "Belum ada akun yang dapat dipilih."}</div>`;
  results.scrollTop = previousScrollTop;

  if (resultMeta) {
    resultMeta.textContent = `${searchableUsers.length} akun cocok ditampilkan`;
  }
  if (selectedCount) selectedCount.textContent = `${selectedUsers.length} akun dipilih`;

  selectedHost.innerHTML = selectedUsers.length ? selectedUsers.map(user => `
    <span class="access-user-chip">
      <span><strong>${escapeHtml(user.User_ID)}</strong> · ${escapeHtml(user.Nama_Lengkap || "Tanpa Nama")}</span>
      <button type="button" data-remove-access-user="${escapeHtml(user.User_ID)}" aria-label="Hapus ${escapeHtml(user.User_ID)} dari pilihan" ${accessSaveInProgress ? "disabled" : ""}>×</button>
    </span>`).join("") : `<span class="access-selected-empty">Belum ada akun dipilih. Ketik kata kunci seperti PSN untuk mencari.</span>`;

  search.disabled = accessSaveInProgress;
}

function updateAccessManagementButtons() {
  const selectedUsers = getSelectedAccessUsers();
  const count = selectedUsers.length;
  const hasUsers = count > 0;
  const protectedSelection = selectedUsers.some(isSuperAdmin);
  const disabled = accessSaveInProgress || !hasUsers || protectedSelection;
  const applyBtn = document.getElementById("btn-access-apply-role");
  const clearBtn = document.getElementById("btn-access-clear");
  const saveBtn = document.getElementById("btn-access-save");
  if (applyBtn) applyBtn.disabled = disabled;
  if (clearBtn) clearBtn.disabled = disabled;
  if (saveBtn) saveBtn.disabled = disabled;
  if (clearBtn) clearBtn.textContent = count > 1 ? `Reset Izin ${count} User Terpilih` : "Reset Izin User Ini";
  if (saveBtn && !accessSaveInProgress) saveBtn.textContent = count > 1 ? `💾 Simpan Hak Akses (${count} User)` : "💾 Simpan Hak Akses";
  if (applyBtn) applyBtn.textContent = count > 1 ? "✨ Terapkan Rekomendasi Mayoritas Role" : "✨ Terapkan Rekomendasi Role";
}

async function loadAccessManagementData() {
  if (!isSuperAdmin()) return;
  const [usersSnap] = await Promise.all([get(ref(db, "Users")), fetchAccessControlData()]);
  accessUsersCache = usersSnap.exists() ? Object.values(usersSnap.val()) : [];
  accessUsersCache.sort((a, b) => String(a.User_ID).localeCompare(String(b.User_ID)));

  // Pertahankan pilihan saat refresh, tetapi singkirkan akun yang sudah tidak ada.
  const validIds = new Set(accessUsersCache.filter(user => user && !isSuperAdmin(user)).map(user => String(user.User_ID)));
  accessSelectedUserIds = new Set([...accessSelectedUserIds].filter(uid => validIds.has(String(uid))));
  if (accessSelectedUserIds.size > 1) {
    const selected = getSelectedAccessUsers();
    const roleKey = selected.length ? accessRoleCohortKey(selected[0]) : "";
    accessSelectedUserIds = new Set(selected.filter(user => accessRoleCohortKey(user) === roleKey).map(user => String(user.User_ID)));
  }

  initAccessManagementUI();
  renderAccessUserPicker();
  renderAccessPermissionMatrix();
}

function renderAccessPermissionMatrix() {
  const host = document.getElementById("access-permission-matrix");
  if (!host) return;
  const selectedUsers = getSelectedAccessUsers();
  const summary = document.getElementById("access-user-summary");
  const notice = document.getElementById("access-selection-notice");
  const saveStatus = document.getElementById("access-save-status");
  const isMulti = selectedUsers.length > 1;

  if (!selectedUsers.length) {
    if (summary) summary.textContent = "Pilih satu atau beberapa akun untuk mengatur hak akses.";
    if (notice) { notice.classList.add("hidden"); notice.textContent = ""; }
    if (saveStatus && !accessSaveInProgress) saveStatus.textContent = "";
    host.innerHTML = `<div class="access-empty-state">Cari User ID, centang akun yang diinginkan, lalu atur hak aksesnya.</div>`;
    updateAccessManagementButtons();
    return;
  }

  const user = selectedUsers[0];
  const savedRecord = accessPermissionRecordsCache[normalizeAccessUserKey(user.User_ID)];
  const grantedCount = Object.values(savedRecord?.Permissions || {}).filter(Boolean).length;
  const statusText = !savedRecord ? "Belum diatur" : String(savedRecord.Access_Status || "").toUpperCase() === "ACTIVE" ? `Aktif · ${grantedCount} izin` : "Belum diberikan / nonaktif";
  const roleLabel = user.Role || "Role tidak diisi";
  if (summary) {
    summary.innerHTML = isMulti
      ? `<strong>${selectedUsers.length} akun dipilih</strong> · Role ${escapeHtml(roleLabel)}<br><small>Hak akses pada matriks akan disamakan untuk semua akun terpilih.</small>`
      : `<strong>${escapeHtml(user.Nama_Lengkap || "-")}</strong> · ${escapeHtml(roleLabel)}<br>${escapeHtml(user.Jabatan_Spesifik || "-")} · Mill ${escapeHtml(user.Mill_Code || "-")} · ${escapeHtml(user.Department || "-")}<br><small>${statusText}</small>`;
  }
  if (notice) {
    if (isMulti) {
      const anchor = selectedUsers.find(item => String(item.User_ID) === String(accessDraftAnchorUserId)) || user;
      notice.textContent = `Mode pemberian massal: hak akses yang tampil di bawah akan disimpan sama untuk ${selectedUsers.length} akun. Rancangan awal mengikuti akun ${anchor.User_ID}; gunakan “Terapkan Rekomendasi Mayoritas Role” untuk memuat pola akses yang paling umum pada Role ${roleLabel}. Periksa kembali sebelum menyimpan karena akses akun terpilih akan ditimpa dengan rancangan ini.`;
      notice.classList.remove("hidden");
    } else {
      notice.classList.add("hidden");
      notice.textContent = "";
    }
  }

  host.innerHTML = ACCESS_PERMISSION_GROUPS.map((group, index) => `
    <section class="access-module-card ${index === 6 ? "access-module-wide" : ""}">
      <div class="access-module-title"><h4>${group.title}</h4><small>${group.permissions.length} izin</small></div>
      <table class="access-permission-table"><thead><tr><th>Dashboard / Fungsi</th><th>Checkbox Akses</th></tr></thead><tbody>
        ${group.permissions.map(([key, label]) => `
          <tr><td>${label}</td><td><input type="checkbox" data-access-permission="${key}" ${accessPermissionDraft[key] === true ? "checked" : ""} aria-label="Izinkan ${label}" ${accessSaveInProgress ? "disabled" : ""}></td></tr>
        `).join("")}
      </tbody></table>
    </section>`).join("");
  updateAccessManagementButtons();
}

function accessPermissionMapFor(userId) {
  return accessPermissionMapCache[normalizeAccessUserKey(userId)] || {};
}

function showAccessRecommendationInfo(message, isFallback = false) {
  const info = document.getElementById("access-recommendation-info");
  if (!info) return;
  info.textContent = message || "";
  info.classList.toggle("hidden", !message);
  info.classList.toggle("access-recommendation-fallback", Boolean(message) && isFallback);
}

function initAccessManagementUI() {
  if (accessUiInitialized) return;
  accessUiInitialized = true;

  document.getElementById("access-user-search")?.addEventListener("input", renderAccessUserPicker);
  document.getElementById("access-user-results")?.addEventListener("change", event => {
    if (accessSaveInProgress) return;
    const checkbox = event.target?.closest?.("[data-access-user-id]");
    if (!checkbox) return;
    const uid = String(checkbox.dataset.accessUserId || "");
    const user = accessUsersCache.find(item => String(item.User_ID) === uid);
    if (!user || isSuperAdmin(user)) return;

    if (checkbox.checked) {
      const selectedUsers = getSelectedAccessUsers();
      if (selectedUsers.length && accessRoleCohortKey(selectedUsers[0]) !== accessRoleCohortKey(user)) {
        showAccessRecommendationInfo(`User ${uid} memiliki Role berbeda. Untuk mencegah salah pemberian izin, satu kelompok hanya boleh berisi akun dengan Role yang sama. Simpan kelompok ini terlebih dahulu, lalu buat kelompok Role berikutnya.`, true);
        renderAccessUserPicker();
        return;
      }
      if (!selectedUsers.length) {
        accessPermissionDraft = { ...accessPermissionMapFor(uid) };
        accessDraftAnchorUserId = uid;
        showAccessRecommendationInfo("");
      }
      accessSelectedUserIds.add(uid);
    } else {
      accessSelectedUserIds.delete(uid);
      const remaining = getSelectedAccessUsers();
      if (!remaining.length) {
        accessPermissionDraft = {};
        accessDraftAnchorUserId = "";
        showAccessRecommendationInfo("");
      } else if (!remaining.some(item => String(item.User_ID) === String(accessDraftAnchorUserId))) {
        accessDraftAnchorUserId = String(remaining[0].User_ID);
      }
    }
    renderAccessUserPicker();
    renderAccessPermissionMatrix();
  });

  document.getElementById("access-selected-users")?.addEventListener("click", event => {
    if (accessSaveInProgress) return;
    const button = event.target?.closest?.("[data-remove-access-user]");
    if (!button) return;
    const uid = String(button.dataset.removeAccessUser || "");
    accessSelectedUserIds.delete(uid);
    const remaining = getSelectedAccessUsers();
    if (!remaining.length) {
      accessPermissionDraft = {};
      accessDraftAnchorUserId = "";
      showAccessRecommendationInfo("");
    } else if (!remaining.some(item => String(item.User_ID) === String(accessDraftAnchorUserId))) {
      accessDraftAnchorUserId = String(remaining[0].User_ID);
    }
    renderAccessUserPicker();
    renderAccessPermissionMatrix();
  });

  document.getElementById("access-permission-matrix")?.addEventListener("change", event => {
    const key = event.target?.dataset?.accessPermission;
    if (key) {
      accessPermissionDraft[key] = Boolean(event.target.checked);
      const saveStatus = document.getElementById("access-save-status");
      if (saveStatus) saveStatus.textContent = "Ada perubahan hak akses yang belum disimpan.";
    }
  });

  document.getElementById("btn-access-apply-role")?.addEventListener("click", () => {
    const selectedUsers = getSelectedAccessUsers();
    const user = selectedUsers[0];
    if (!user || accessSaveInProgress) return;
    const recommendation = recommendedPermissionsForUser(user);
    accessPermissionDraft = { ...recommendation.permissions };
    renderAccessPermissionDraftOnly();
    if (recommendation.source === "majority") {
      showAccessRecommendationInfo(`Rekomendasi Role ${user.Role}: dihitung dari ${recommendation.sampleCount} akun dengan izin ACTIVE dan Role yang sama. Izin dicentang bila digunakan oleh minimal ${recommendation.threshold} dari ${recommendation.sampleCount} akun (mayoritas lebih dari 50%).`, false);
    } else {
      showAccessRecommendationInfo(`Data akun ACTIVE untuk Role ${user.Role} baru ${recommendation.sampleCount}. Belum cukup untuk menghitung mayoritas (minimal 3 akun); sistem menggunakan template rekomendasi Role bawaan SPPL MILL.`, true);
    }
  });

  document.getElementById("btn-access-clear")?.addEventListener("click", async () => {
    const selectedUsers = getSelectedAccessUsers();
    if (!selectedUsers.length || accessSaveInProgress) return;
    const ids = selectedUsers.map(user => user.User_ID).join(", ");
    if (!confirm(`Reset dan simpan seluruh izin untuk ${selectedUsers.length} akun berikut: ${ids}? Semua izin akan dinonaktifkan dan akun tidak dapat membuka dashboard sampai izin diberikan kembali.`)) return;
    accessPermissionDraft = {};
    renderAccessPermissionDraftOnly();
    await saveUserAccessPermissions({ skipConfirm: true });
  });

  document.getElementById("btn-access-save")?.addEventListener("click", () => saveUserAccessPermissions());
}

function renderAccessPermissionDraftOnly() {
  const host = document.getElementById("access-permission-matrix");
  if (!host) return;
  host.querySelectorAll("[data-access-permission]").forEach(input => {
    input.checked = accessPermissionDraft[input.dataset.accessPermission] === true;
  });
}

async function saveUserAccessPermissions(options = {}) {
  if (!isSuperAdmin()) return alert("Hanya Super Admin yang dapat mengatur hak akses.");
  if (accessSaveInProgress) return;
  const users = getSelectedAccessUsers();
  if (!users.length) return alert("Pilih minimal satu User ID terlebih dahulu.");
  const roleKey = accessRoleCohortKey(users[0]);
  if (users.some(user => accessRoleCohortKey(user) !== roleKey || isSuperAdmin(user))) {
    return alert("Pilihan akun tidak valid. Satu proses pemberian akses massal hanya dapat berisi akun dengan Role yang sama dan bukan Super Admin.");
  }

  if (users.length > 1 && !options.skipConfirm) {
    const ids = users.map(user => user.User_ID).join(", ");
    if (!confirm(`Anda akan menyamakan hak akses untuk ${users.length} akun (${ids}). Semua hak akses lama setiap akun akan diganti sesuai checkbox yang tampil. Lanjutkan?`)) return;
  }

  const permissions = {};
  ALL_PERMISSION_KEYS.forEach(key => permissions[key] = accessPermissionDraft[key] === true);
  const saveStatus = document.getElementById("access-save-status");
  const saveButton = document.getElementById("btn-access-save");
  const originalButtonText = saveButton?.textContent || "Simpan Hak Akses";
  const results = [];
  accessSaveInProgress = true;
  renderAccessUserPicker();
  renderAccessPermissionMatrix();

  try {
    for (let index = 0; index < users.length; index++) {
      const user = users[index];
      const uid = String(user.User_ID);
      const now = new Date().toISOString();
      const record = {
        User_ID: uid, Role: user.Role || "", Jabatan_Spesifik: user.Jabatan_Spesifik || "",
        Mill_Code: user.Mill_Code || "", Department: user.Department || "",
        Permissions: { ...permissions }, Access_Status: Object.values(permissions).some(Boolean) ? "ACTIVE" : "PENDING",
        Source: users.length > 1 ? "MANUAL_BULK" : "MANUAL", Updated_By: currentUser.User_ID, Updated_At: now
      };
      if (saveStatus) saveStatus.textContent = `Menyimpan hak akses ${index + 1} dari ${users.length}: ${uid}...`;
      if (saveButton) saveButton.textContent = `Menyimpan ${index + 1}/${users.length}...`;

      const permissionSaved = await mirrorAccessToGoogleSheets({ action: "upsertUserPermission", data: record });
      if (!permissionSaved) {
        results.push({ uid, status: "send_failed" });
        continue;
      }

      const auditRecord = {
        Audit_ID: `${Date.now()}_${index}_${uid}`, Action: "UPDATE_USER_PERMISSION", Target_User_ID: uid,
        Detail_JSON: JSON.stringify(permissions), Actor_User_ID: currentUser.User_ID,
        Actor_Name: currentUser.Nama_Lengkap || currentUser.User_ID, Created_At: new Date().toISOString()
      };
      const auditSaved = await mirrorAccessToGoogleSheets({ action: "appendAccessAudit", data: auditRecord });
      results.push({ uid, status: "sent", auditSaved });
    }

    if (saveStatus) saveStatus.textContent = "Memverifikasi seluruh akun dari Google Sheets...";
    await fetchAccessControlData();

    const verifiedResults = users.map(user => {
      const uid = String(user.User_ID);
      const sendResult = results.find(result => result.uid === uid);
      const verified = accessPermissionRecordsCache[normalizeAccessUserKey(uid)];
      const expectedStatus = Object.values(permissions).some(Boolean) ? "ACTIVE" : "PENDING";
      const permissionsMatch = Boolean(verified) && ALL_PERMISSION_KEYS.every(key => Boolean(verified.Permissions?.[key]) === Boolean(permissions[key]));
      const isVerified = verified && String(verified.Access_Status || "").toUpperCase() === expectedStatus && permissionsMatch;
      return {
        uid,
        status: isVerified ? "verified" : (sendResult?.status === "send_failed" ? "send_failed" : "verify_failed")
      };
    });

    const successCount = verifiedResults.filter(result => result.status === "verified").length;
    const failureItems = verifiedResults.filter(result => result.status !== "verified");
    if (saveStatus) {
      saveStatus.textContent = failureItems.length
        ? `${successCount} dari ${users.length} akun terverifikasi. Periksa akun yang gagal sebelum mengulang.`
        : `Berhasil: ${successCount} akun tersimpan dan terverifikasi.`;
    }
    if (failureItems.length) {
      const failedIds = failureItems.map(result => `${result.uid}${result.status === "send_failed" ? " (gagal dikirim)" : " (belum terverifikasi)"}`).join(", ");
      alert(`Penyimpanan selesai sebagian: ${successCount} dari ${users.length} akun berhasil diverifikasi.\nPerlu diperiksa: ${failedIds}.\nSegarkan data hak akses sebelum mencoba ulang.`);
    } else {
      alert(`Hak akses berhasil disimpan dan diverifikasi untuk ${successCount} akun.`);
    }
  } catch (error) {
    console.error("Gagal menyimpan hak akses massal:", error);
    if (saveStatus) saveStatus.textContent = "Verifikasi gagal. Periksa koneksi, lalu segarkan data hak akses.";
    alert(`Proses penyimpanan hak akses belum dapat diverifikasi. ${error?.message || "Periksa koneksi Google Sheets."}`);
  } finally {
    accessSaveInProgress = false;
    if (saveButton) saveButton.textContent = originalButtonText;
    renderAccessUserPicker();
    renderAccessPermissionMatrix();
  }
}


function getAccessibleViews() {
  return ["view-dashboard", "view-rencana", "view-realisasi", "view-approved", "view-sakit-itd", "view-master-karyawan", "view-admin"].filter(v => window.canOpenSpplView(v));
}

function getFirstAccessibleView() {
  return getAccessibleViews()[0] || "view-no-access";
}

function getDeviceId() {
  let devId = localStorage.getItem("sppl_v6_device_id");
  if (!devId) {
    devId = "DEV-" + Math.random().toString(36).substring(2, 10).toUpperCase();
    localStorage.setItem("sppl_v6_device_id", devId);
  }
  return devId;
}

const DEVICE_ID = getDeviceId();
const devEl = document.getElementById("display-device-id");
if (devEl) devEl.innerText = DEVICE_ID;

function showLoginError(msg) {
  const errBox = document.getElementById("login-error");
  if (errBox) {
    errBox.innerText = "⚠️ " + msg;
    errBox.classList.remove("hidden");
  } else {
    alert(msg);
  }
}

window.closeModal = function (id) {
  document.getElementById(id)?.classList.add("hidden");
};

function sanitizeKey(rawKey) {
  return String(rawKey || "").trim().replace(/[.#$\[\]\/]/g, "_");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// =========================================================================
// 2. PEMETAAN DEPARTMENT, FORMAT TIMESTAMP & GENERATOR NIK OTOMATIS
// =========================================================================
function resolveDepartmentFromCode(codeStr, fallbackDept) {
  const code = String(codeStr || "").trim().toUpperCase();
  const codeMap = {
    "PR001": "PROSES 1",
    "PR002": "PROSES 2",
    "KC001": "KCP",
    "LB001": "LABORATORIUM",
    "LB002": "SORTASI",
    "KM001": "KEAMANAN",
    "MT001": "BENGKEL",
    "KT001": "KANTOR"
  };
  if (codeMap[code]) return codeMap[code];
  return String(fallbackDept || "").trim().toUpperCase();
}

function formatYYMMDD(dateIsoStr) {
  const raw = String(dateIsoStr || "").trim();
  if (!raw || !raw.includes("-")) return "";
  const [yyyy, mm, dd] = raw.split("-");
  if (!yyyy || !mm || !dd || yyyy.length < 4) return "";
  return `${yyyy.slice(-2)}${mm.padStart(2, "0")}${dd.padStart(2, "0")}`;
}

window.generateAutoNikKaryawan = function () {
  const millEl = document.getElementById("emp-new-mill");
  const tmkEl = document.getElementById("emp-new-tmk");
  const tglLahirEl = document.getElementById("emp-new-tgllahir");
  const nikEl = document.getElementById("emp-new-nik");
  if (!nikEl) return "";

  const mill = String(millEl?.value || "").trim().toUpperCase();
  const tmkPart = formatYYMMDD(tmkEl?.value || "");
  const lahirPart = formatYYMMDD(tglLahirEl?.value || "");

  if (mill && tmkPart.length === 6 && lahirPart.length === 6) {
    const generated = `${mill}1${tmkPart}${lahirPart}`;
    nikEl.value = generated;
    return generated;
  } else {
    nikEl.value = "";
    return "";
  }
};

function formatRealtimeStamp(dateObj = new Date()) {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  if (isNaN(d.getTime())) return "-";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function formatDateDDMMYYYY(isoDateStr) {
  const raw = String(isoDateStr || "").trim();
  if (!raw) return "-";
  const parts = raw.split("-");
  if (parts.length !== 3) return raw;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function formatDateDDMMYYYYNoSlash(isoDateStr) {
  const raw = String(isoDateStr || "").trim();
  if (!raw || !raw.includes("-")) return "00000000";
  const parts = raw.split("-");
  if (parts.length !== 3) return raw.replace(/\D/g, "").padStart(8, "0").slice(0, 8);
  return `${parts[2].padStart(2, "0")}${parts[1].padStart(2, "0")}${parts[0].padStart(4, "0")}`;
}

function formatTimeHHMMNoColon(timeStr) {
  const clean = String(timeStr || "").trim();
  if (!isValidTimeHHMM(clean)) return "0000";
  return clean.replace(":", "");
}

function buildCompactApprovalStamp(plan, rea, mmTimeStr) {
  const parts = [];
  const src = rea || plan || {};
  const needAsisten = requiresAsistenStep(src.Department);

  const asstTime = (rea && rea.Approved_Asisten_At) || (plan && plan.Approved_Asisten_At) || "";
  const ktuTime = (rea && rea.Approved_KTU_At) || (plan && plan.Approved_KTU_At) || "";
  const mmTime = mmTimeStr || (rea && rea.Approved_MM_At_Time) || (plan && plan.Approved_MM_At_Time) || formatRealtimeStamp(new Date());

  if (needAsisten) {
    parts.push(`Asst ${asstTime ? `${asstTime}✅` : "...."}`);
  }
  parts.push(`KTU ${ktuTime ? `${ktuTime}✅` : "...."}`);
  parts.push(`MM ${mmTime ? `${mmTime}✅` : "...."}`);
  return parts.join(" ");
}

// =========================================================================
// 3. HELPER KETIK CEPAT JAM (__:__), DURASI (JJ:MM), CUTOFF & HAK AKSES
// =========================================================================
window.handleQuickTimeMask = function (inputEl) {
  let digits = inputEl.value.replace(/\D/g, "").slice(0, 4);
  if (digits.length >= 3) {
    inputEl.value = digits.slice(0, 2) + ":" + digits.slice(2);
  } else {
    inputEl.value = digits;
  }
};

function normalizeQuickTimeStr(rawVal) {
  let digits = String(rawVal || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length <= 2) {
    digits = digits.padStart(2, "0") + "00";
  } else if (digits.length === 3) {
    digits = "0" + digits;
  } else {
    digits = digits.slice(0, 4);
  }
  let hh = parseInt(digits.slice(0, 2), 10);
  let mm = parseInt(digits.slice(2, 4), 10);
  if (isNaN(hh) || hh > 23) hh = 23;
  if (isNaN(mm) || mm > 59) mm = 59;
  return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

window.finalizeQuickTime = function (inputEl, idx, field) {
  const formatted = normalizeQuickTimeStr(inputEl.value);
  inputEl.value = formatted;
  updateRencanaTime(idx, field, formatted || "00:00");
};

window.finalizeReaQuickTime = function (inputEl, idx, field) {
  const formatted = normalizeQuickTimeStr(inputEl.value);
  inputEl.value = formatted;
  updateReaTime(idx, field, formatted || "00:00");
};

window.finalizePanelTime = function (inputEl) {
  const formatted = normalizeQuickTimeStr(inputEl.value);
  inputEl.value = formatted;
  window.recalcOlahAndNph();
};

function isValidTimeHHMM(val) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(val || "").trim());
}

function calcDurationHHMM(startStr, endStr) {
  if (!isValidTimeHHMM(startStr) || !isValidTimeHHMM(endStr)) return "00:00";
  if (startStr === "00:00" && endStr === "00:00") return "00:00";
  const [sh, sm] = startStr.split(":").map(Number);
  const [eh, em] = endStr.split(":").map(Number);
  let startMins = sh * 60 + sm;
  let endMins = eh * 60 + em;
  if (endMins < startMins) endMins += 24 * 60;
  const diff = endMins - startMins;
  const hh = String(Math.floor(diff / 60)).padStart(2, "0");
  const mm = String(diff % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function addDurationHHMM(...durations) {
  const totalMinutes = durations.reduce((sum, value) => {
    const match = String(value || "00:00").match(/^(\d{1,3}):(\d{2})$/);
    return sum + (match ? Number(match[1]) * 60 + Number(match[2]) : 0);
  }, 0);
  return `${String(Math.floor(totalMinutes / 60)).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

function getAdditionalDuration(row) {
  const start = String(row?.Addtitional_Mulai || "00:00").trim() || "00:00";
  const end = String(row?.Addtitional_Selesai || "00:00").trim() || "00:00";
  if (start === "00:00" && end === "00:00") return "00:00";
  return calcDurationHHMM(start, end);
}

function calculateRealisasiTotal(row) {
  if (String(row?.Status_Kerja || "LEMBUR").toUpperCase() !== "LEMBUR") return "00:00";
  const base = calcDurationHHMM(row?.Jam_Mulai_Realisasi, row?.Jam_Selesai_Realisasi);
  return addDurationHHMM(base, getAdditionalDuration(row));
}

function rememberManualRealisasiDetail(row) {
  const status = String(row?.Status_Kerja || "").toUpperCase();
  if (status === "HK" || status === "LEMBUR") {
    row.Detail_Realisasi_Manual = String(row.Detail_Realisasi_Pekerjaan ?? row.Detail_Realisasi_Manual ?? "");
  } else if (status === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") {
    row.Detail_Realisasi_CT_Khusus = String(row.Detail_Realisasi_Pekerjaan ?? row.Detail_Realisasi_CT_Khusus ?? "");
  }
}

// Ambil seluruh teks dari DOM sebelum card Realisasi dirender ulang.
// Ini mencegah isi input karyawan lain hilang saat satu dropdown status berubah.
function syncRealisasiDetailsFromDOM() {
  const tbody = document.getElementById("realisasi-detail-tbody");
  if (!tbody || !Array.isArray(modalRealisasiRows) || !modalRealisasiSessionKey) return;

  // Snapshot dilakukan berdasarkan identitas karyawan + sesi modal, bukan hanya index.
  // Ini penting karena seluruh tbody diganti ulang setiap kali status berubah.
  tbody.querySelectorAll("[data-realisasi-detail-idx]").forEach(input => {
    const idx = Number(input.getAttribute("data-realisasi-detail-idx"));
    if (!Number.isInteger(idx) || idx < 0) return;
    if (input.getAttribute("data-realisasi-session") !== modalRealisasiSessionKey) return;

    const row = modalRealisasiRows[idx];
    if (!row) return;
    const domEmployeeNo = String(input.getAttribute("data-realisasi-employee") || "").trim();
    if (!domEmployeeNo || domEmployeeNo !== String(row.EmployeeNo || "").trim()) return;

    const value = String(input.value ?? "");
    const statusAtRender = String(input.getAttribute("data-status-at-render") || row.Status_Kerja || "").toUpperCase();
    const subCutiAtRender = normalizeSubCutiOption(input.getAttribute("data-subcuti-at-render") || row.Sub_Cuti || "Cuti Tahunan");

    // Detail manual disimpan walaupun status row sudah terlanjur berubah sebelum render.
    if (statusAtRender === "HK" || statusAtRender === "LEMBUR") {
      row.Detail_Realisasi_Manual = value;
    } else if (statusAtRender === "CT" && subCutiAtRender === "Cuti Khusus") {
      row.Detail_Realisasi_CT_Khusus = value;
    }

    // Jangan biarkan snapshot dari status/sub-cuti lama menimpa keterangan otomatis yang baru.
    const currentStatus = String(row.Status_Kerja || "").toUpperCase();
    const sameStatus = currentStatus === statusAtRender;
    const sameSubCuti = currentStatus !== "CT" || normalizeSubCutiOption(row.Sub_Cuti) === subCutiAtRender;
    if (sameStatus && sameSubCuti) row.Detail_Realisasi_Pekerjaan = value;
  });
}

function ensureRealisasiDetailInputListener(tbody) {
  if (!tbody || tbody.dataset.realisasiDetailListenerBound === "1") return;
  // Delegated listener tetap bekerja setelah tbody.innerHTML diganti ulang.
  tbody.addEventListener("input", event => {
    const input = event.target?.closest?.("[data-realisasi-detail-idx]");
    if (!input) return;
    if (input.getAttribute("data-realisasi-session") !== modalRealisasiSessionKey) return;
    const idx = Number(input.getAttribute("data-realisasi-detail-idx"));
    if (!Number.isInteger(idx) || idx < 0) return;
    const row = modalRealisasiRows[idx];
    if (!row) return;
    if (String(input.getAttribute("data-realisasi-employee") || "").trim() !== String(row.EmployeeNo || "").trim()) return;
    window.onRealisasiDetailInput(idx, input.value);
  });
  tbody.dataset.realisasiDetailListenerBound = "1";
}

window.onRealisasiDetailInput = function (idx, value) {
  const row = modalRealisasiRows[idx];
  if (!row) return;
  const detail = String(value ?? "");
  row.Detail_Realisasi_Pekerjaan = detail;
  const status = String(row.Status_Kerja || "").toUpperCase();
  if (status === "HK" || status === "LEMBUR") {
    row.Detail_Realisasi_Manual = detail;
  } else if (status === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") {
    row.Detail_Realisasi_CT_Khusus = detail;
  }
};

function getTodayStr() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function isPastPjDeadline(tanggalLemburStr) {
  const [y, m, d] = tanggalLemburStr.split("-").map(Number);
  const deadline = new Date(y, m - 1, d + 1, 9, 0, 0);
  return new Date() > deadline;
}

function isPastAsistenDeadline(tanggalLemburStr) {
  const [y, m, d] = tanggalLemburStr.split("-").map(Number);
  const deadline = new Date(y, m - 1, d + 1, 10, 0, 0);
  return new Date() > deadline;
}

function isOlahShiftNphDept(dept) {
  const d = String(dept || "").trim().toUpperCase();
  return d === "PROSES 1" || d === "PROSES 2" || d === "KCP";
}

function isBreakdownDept(dept) {
  const d = String(dept || "").trim().toUpperCase();
  return d === "PROSES 1" || d === "PROSES 2" || d === "KCP" || d === "BENGKEL";
}

function parseOlahTbsKgInput(raw) {
  if (raw === undefined || raw === null) return { valid: false, value: null };
  const cleaned = String(raw).trim().replace(/\s+/g, "").replace(/,/g, ".");
  if (cleaned === "" || cleaned === "-") return { valid: false, value: null };
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return { valid: false, value: null };
  return { valid: true, value: Math.round(num * 100) / 100 };
}

function normalizeOlahTbsForStorage(raw) {
  const parsed = parseOlahTbsKgInput(raw);
  return parsed.valid ? parsed.value : "-";
}

function normalizeOlahTbsForExcel(raw) {
  const parsed = parseOlahTbsKgInput(raw);
  return parsed.valid ? parsed.value : "-";
}

function formatOlahTbsDisplay(raw) {
  const parsed = parseOlahTbsKgInput(raw);
  if (!parsed.valid) return "-";
  return `${parsed.value.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg`;
}

function parseAllowedMills(millCodeStr) {
  if (!millCodeStr || String(millCodeStr).toUpperCase() === "ALL") return ["ALL"];
  return String(millCodeStr).split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
}

function normalizeMillCode(value) {
  return String(value || "").trim().toUpperCase();
}

function isValidMillCode(value) {
  const code = normalizeMillCode(value);
  return /^[A-Z0-9_-]{2,12}$/.test(code) && code !== "ALL";
}

function applyMasterMillSnapshot(rawValue) {
  const byCode = new Map(LEGACY_MILL_CODES.map(code => [code, {
    Mill_Code: code, Mill_Name: code, Is_Active: true, Is_Legacy: true
  }]));
  const entries = Array.isArray(rawValue)
    ? rawValue.map((value, index) => [String(index), value])
    : Object.entries(rawValue || {});

  entries.forEach(([key, value]) => {
    if (!value || typeof value !== "object") return;
    const code = normalizeMillCode(value.Mill_Code || key);
    if (!isValidMillCode(code)) return;
    const previous = byCode.get(code) || {};
    const activeValue = value.Is_Active;
    const isActive = activeValue === undefined || activeValue === null
      ? previous.Is_Active !== false
      : !(activeValue === false || String(activeValue).trim().toUpperCase() === "FALSE");
    byCode.set(code, {
      Mill_Code: code,
      Mill_Name: String(value.Mill_Name || value.Nama_Wilayah || previous.Mill_Name || code).trim() || code,
      Is_Active: isActive,
      Is_Legacy: Boolean(previous.Is_Legacy),
      Created_By: value.Created_By || previous.Created_By || "",
      Created_At: value.Created_At || previous.Created_At || "",
      Updated_By: value.Updated_By || previous.Updated_By || "",
      Updated_At: value.Updated_At || previous.Updated_At || ""
    });
  });

  // Urutan 20 wilayah lama tetap dipertahankan; wilayah baru menyusul secara alfabetis.
  const values = Array.from(byCode.values());
  const legacyOrder = new Map(LEGACY_MILL_CODES.map((code, index) => [code, index]));
  values.sort((a, b) => {
    const ai = legacyOrder.has(a.Mill_Code) ? legacyOrder.get(a.Mill_Code) : Number.MAX_SAFE_INTEGER;
    const bi = legacyOrder.has(b.Mill_Code) ? legacyOrder.get(b.Mill_Code) : Number.MAX_SAFE_INTEGER;
    return ai !== bi ? ai - bi : a.Mill_Code.localeCompare(b.Mill_Code);
  });
  masterMillRegistry = values;
}

function getMasterMillRecords(includeInactive = true) {
  return masterMillRegistry.filter(record => includeInactive || record.Is_Active !== false);
}

function getKnownMillCodes(includeInactive = true) {
  return getMasterMillRecords(includeInactive).map(record => record.Mill_Code);
}

function isKnownMillCode(value, includeInactive = true) {
  return getKnownMillCodes(includeInactive).includes(normalizeMillCode(value));
}

function getMillDisplayName(value) {
  const code = normalizeMillCode(value);
  return masterMillRegistry.find(record => record.Mill_Code === code)?.Mill_Name || code;
}

function getUserAllowedMillCodes(user, includeInactive = true) {
  if (!user) return [];
  const allowed = parseAllowedMills(user.Mill_Code);
  if (allowed.includes("ALL")) return getKnownMillCodes(includeInactive);
  return allowed.filter(code => isKnownMillCode(code, includeInactive));
}

function stopMasterMillRegistryListener() {
  if (typeof masterMillRegistryUnsubscribe === "function") {
    try { masterMillRegistryUnsubscribe(); } catch (_) {}
  }
  masterMillRegistryUnsubscribe = null;
}

function refreshMillDependentUi() {
  mutasiSearchDirectoryLoaded = false;
  mutasiSearchDirectory = [];
  mutasiSearchDirectoryPromise = null;
  renderMasterMillAdminPanel();

  const millDatalist = document.getElementById("list-wilayah-mill");
  if (millDatalist) populateAdminMillDatalist();
  if (hasPermission("master.add")) initMasterKaryawanForm();

  const dashboardView = document.getElementById("view-dashboard");
  if (dashboardView && !dashboardView.classList.contains("hidden") && canOpenMainDashboard()) {
    window.renderMainDashboard?.(false);
  }
  if (canAccessPeriodClosingPanel()) renderPeriodClosingPanel();
}

async function loadMasterMillRegistry() {
  stopMasterMillRegistryListener();
  const registryRef = ref(db, MASTER_MILLS_NODE);
  try {
    const snapshot = await get(registryRef);
    applyMasterMillSnapshot(snapshot.exists() ? snapshot.val() : null);
  } catch (error) {
    // Daftar lama tetap dapat dipakai saat node master belum dibuat/izin baca belum disiapkan.
    applyMasterMillSnapshot(null);
    console.warn("Master Wilayah Firebase belum dapat dibaca; memakai daftar wilayah lama:", error);
  }
  refreshMillDependentUi();

  masterMillRegistryUnsubscribe = onValue(registryRef, snapshot => {
    applyMasterMillSnapshot(snapshot.exists() ? snapshot.val() : null);
    refreshMillDependentUi();
  }, error => {
    console.warn("Listener Master Wilayah Firebase gagal:", error);
  });
}

function canManageMasterMills(user = currentUser) {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  const sameAccount = String(user.User_ID || "") === String(currentUser?.User_ID || "");
  return sameAccount && String(user.Role || "").trim().toUpperCase() === "ADMIN" &&
    hasPermission("admin.mills.manage");
}

window.renderMasterMillAdminPanel = function () {
  const panel = document.getElementById("master-mills-management-panel");
  if (!panel) return;
  const allowed = canManageMasterMills();
  panel.classList.toggle("hidden", !allowed);
  if (!allowed) return;

  const tbody = document.getElementById("master-mills-tbody");
  const count = document.getElementById("master-mills-count");
  const records = getMasterMillRecords(true);
  if (count) count.textContent = `${records.length} wilayah terdaftar`;
  if (!tbody) return;
  tbody.innerHTML = records.map(record => `
    <tr>
      <td><strong>${escapeHtml(record.Mill_Code)}</strong></td>
      <td>${escapeHtml(record.Mill_Name || record.Mill_Code)}</td>
      <td><span class="master-mill-status ${record.Is_Active === false ? "inactive" : "active"}">${record.Is_Active === false ? "Nonaktif" : "Aktif"}</span></td>
      <td>${escapeHtml(record.Created_At ? new Date(record.Created_At).toLocaleString("id-ID") : (record.Is_Legacy ? "Daftar awal SPPL" : "-"))}</td>
    </tr>
  `).join("");
};

window.submitMasterMill = async function (event) {
  event?.preventDefault?.();
  if (!canManageMasterMills() || !requirePermission("admin.mills.manage", "Hanya Admin yang diberi izin Master Wilayah oleh Super Admin yang dapat menambah wilayah.")) return;

  const codeInput = document.getElementById("master-mill-code");
  const nameInput = document.getElementById("master-mill-name");
  const status = document.getElementById("master-mill-save-status");
  const button = document.getElementById("btn-save-master-mill");
  const code = normalizeMillCode(codeInput?.value);
  const name = String(nameInput?.value || "").trim();
  const say = (message, isError = false) => {
    if (status) {
      status.textContent = message;
      status.classList.toggle("is-error", isError);
      status.classList.toggle("is-success", !isError);
    }
  };

  if (!isValidMillCode(code)) {
    say("Kode wilayah wajib 2–12 karakter: huruf, angka, garis bawah, atau tanda hubung. Contoh: K30.", true);
    codeInput?.focus();
    return;
  }
  if (!name) {
    say("Nama wilayah wajib diisi.", true);
    nameInput?.focus();
    return;
  }
  if (isKnownMillCode(code, true)) {
    say(`Kode ${code} sudah terdaftar. Gunakan kode wilayah yang berbeda.`, true);
    codeInput?.focus();
    return;
  }

  if (button) { button.disabled = true; button.textContent = "Menyimpan wilayah..."; }
  say("Menyimpan Master Wilayah ke Firebase...");
  const now = new Date().toISOString();
  const record = {
    Mill_Code: code,
    Mill_Name: name,
    Is_Active: true,
    Created_By: currentUser?.User_ID || "",
    Created_Name: currentUser?.Nama_Lengkap || "",
    Created_At: now,
    Updated_By: currentUser?.User_ID || "",
    Updated_At: now
  };

  try {
    const result = await runTransaction(ref(db, `${MASTER_MILLS_NODE}/${code}`), current => {
      if (current !== null) return;
      return record;
    }, { applyLocally: false });
    if (!result.committed) throw new Error(`Kode ${code} baru saja didaftarkan oleh Admin lain. Refresh daftar wilayah.`);

    const snapshot = await get(ref(db, MASTER_MILLS_NODE));
    applyMasterMillSnapshot(snapshot.exists() ? snapshot.val() : null);
    renderMasterMillAdminPanel();
    refreshMillDependentUi();
    if (codeInput) codeInput.value = "";
    if (nameInput) nameInput.value = "";
    say(`Wilayah ${code} — ${name} berhasil ditambahkan. Wilayah sekarang tersedia pada pilihan Mill aplikasi.`);
  } catch (error) {
    console.error("Gagal menambah Master Wilayah:", error);
    say(`Gagal menyimpan wilayah: ${error.message || error}`, true);
  } finally {
    if (button) { button.disabled = false; button.textContent = "＋ Simpan Wilayah Baru"; }
  }
};

function populateAdminMillDatalist() {
  const datalist = document.getElementById("list-wilayah-mill");
  if (!datalist) return;
  const current = datalist.querySelector('option[value="ALL"]');
  datalist.innerHTML = current ? '<option value="ALL">Semua Wilayah (ALL)</option>' : "";
  getMasterMillRecords(false).forEach(record => {
    const option = document.createElement("option");
    option.value = record.Mill_Code;
    option.label = `${record.Mill_Code} — ${record.Mill_Name}`;
    datalist.appendChild(option);
  });
}

function canAccessMill(user, targetMill) {
  if (!user || !targetMill) return false;
  const allowed = parseAllowedMills(user.Mill_Code);
  const target = normalizeMillCode(targetMill);
  if (!isKnownMillCode(target, true)) return false;
  if (isSuperAdmin(user)) return true;
  const role = String(user.Role || "").trim().toUpperCase();
  if (!["PAYROLL", "ADMIN"].includes(role)) {
    // PJ/Asisten/KTU/MM/Askep/Personalia hanya boleh memiliki satu Mill.
    if (allowed.length !== 1 || allowed[0] === "ALL" || !isKnownMillCode(allowed[0], true)) return false;
  }
  if (allowed.includes("ALL")) return ["PAYROLL", "ADMIN"].includes(role);
  return allowed.includes(target);
}

function parseAllowedDepartments(departmentValue) {
  const raw = String(departmentValue || "").trim().toUpperCase();
  if (!raw) return [];
  if (raw === "ALL") return ["ALL"];
  return raw.split(/[,;|]/).map(value => value.trim().toUpperCase()).filter(Boolean);
}

function canAccessDept(user, targetDept) {
  if (!user || !targetDept) return false;
  const role = String(user.Role || "").trim().toUpperCase();
  const allowed = parseAllowedDepartments(user.Department);
  const target = String(targetDept || "").trim().toUpperCase();

  // PJ dan Asisten hanya dapat mengakses Department yang tertulis eksplisit.
  // Nilai ALL tetap tidak membuka seluruh Department untuk kedua role ini.
  if (role === "PJ" || role === "ASISTEN") {
    return allowed.length > 0 && !allowed.includes("ALL") && allowed.includes(target);
  }

  if (["KTU", "MM", "ASKEP", "PAYROLL", "ADMIN"].includes(role) || isSuperAdmin(user)) return true;
  return allowed.length > 0 && !allowed.includes("ALL") && allowed.includes(target);
}

function isPersonaliaUser(user) {
  if (!user) return false;
  const role = String(user.Role || "").trim().toLowerCase();
  const jab = String(user.Jabatan_Spesifik || "").trim().toLowerCase();
  const pos = String(user.Position || "").trim().toLowerCase();
  if (role === "admin" || role === "payroll") return true;
  return role.includes("personalia") || jab.includes("personalia") || pos.includes("personalia") || isKeraniPersonalia(user);
}

function canAccessSakitItd(user) {
  if (!user) return false;
  return isPersonaliaUser(user) || user.Role === "KTU" || user.Role === "Admin" || user.Role === "Payroll";
}

function canExportApprovedPdf(user) { return hasPermission("approved.export_pdf"); }
function canExportApprovedExcel(user) { return hasPermission("approved.export_excel"); }
function canExportHrmsTxt(user) { return hasPermission("approved.export_txt_rencana") || hasPermission("approved.export_txt_realisasi"); }

// =========================================================================
// 4. SINKRONISASI OTOMATIS DATA_MASTER & USERS KE REALTIME DATABASE
// =========================================================================
window.syncFromGoogleSheets = async function (showAlert = false) {
  if (showAlert && !requirePermission("admin.sheets.sync")) return false;
  if (!GOOGLE_SHEETS_WEBHOOK_URL || !GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    if (showAlert) alert("URL Google Apps Script (/exec) belum diisi!");
    return false;
  }

  try {
    const res = await fetch(`${GOOGLE_SHEETS_WEBHOOK_URL}?action=all&_=${Date.now()}`, { cache: "no-store" });
    const json = await res.json();

    if (json.status === "OK") {
      const usersObj = {};
      const masterObj = {};
      let countUsers = 0;
      let countMaster = 0;
      // Simpan metadata login terakhir agar tidak tertimpa saat profil Users
      // disinkronkan dari Google Sheets.
      const existingUsersSnap = await get(ref(db, "Users"));
      const existingUsersObj = existingUsersSnap.exists() ? (existingUsersSnap.val() || {}) : {};

      if (Array.isArray(json.Users)) {
        json.Users.forEach(u => {
          const uid = String(u.User_ID || "").trim();
          if (uid) {
            const safeUserKey = sanitizeKey(uid);
            const previousUser = existingUsersObj[safeUserKey] || {};
            usersObj[safeUserKey] = {
              // Pertahankan metadata Firebase yang tidak dikelola Google Sheets
              // (misalnya riwayat login dan metadata perubahan status).
              ...previousUser,
              User_ID: uid,
              Nama_Lengkap: String(u.Nama_Lengkap || "").trim(),
              // Jangan pernah membuat password default "123" saat kolom Sheets kosong.
              // Password lama dipertahankan dari previousUser; password dari Sheets
              // hanya menimpa jika memang terisi.
              ...(String(u.Password || "").trim() ? { Password: String(u.Password).trim() } : {}),
              Role: String(u.Role || "").trim(),
              Jabatan_Spesifik: String(u.Jabatan_Spesifik || "").trim(),
              Mill_Code: String(u.Mill_Code || "").trim().toUpperCase(),
              Department: String(u.Department || "").trim().toUpperCase(),
              Status_Aktif: String(u.Status_Aktif || "Aktif").trim(),
              // Riwayat login bersifat persisten dan bukan sumber data Google Sheets.
              ...(previousUser.Last_Login_At !== undefined ? { Last_Login_At: previousUser.Last_Login_At } : {}),
              ...(previousUser.Last_Login_At_Client !== undefined ? { Last_Login_At_Client: previousUser.Last_Login_At_Client } : {}),
              ...(previousUser.Last_Login_Device_ID !== undefined ? { Last_Login_Device_ID: previousUser.Last_Login_Device_ID } : {})
            };
            countUsers++;
          }
        });
      }

      if (Array.isArray(json.Data_Master)) {
        json.Data_Master.forEach(m => {
          const empNo = String(m.EmployeeNo || "").trim();
          if (empNo) {
            const codeVal = String(m.Code || "").trim().toUpperCase();
            const posVal = String(m.Position || "").trim().toUpperCase();
            const resolvedDept = resolveDepartmentFromCode(codeVal, m.Department);

            const tmkClean = String(m.TMK || m.Tanggal_Masuk || "").trim();
            const lahirClean = String(m.Tanggal_Lahir || m["Tanggal Lahir"] || "").trim();
            masterObj[sanitizeKey(empNo)] = {
              EmployeeNo: empNo,
              Absen: String(m.Absen || "").trim(),
              Nama_Karyawan: String(m.Nama_Karyawan || "").trim(),
              Mill_Code: String(m.Mill_Code || "").trim().toUpperCase(),
              Department: resolvedDept,
              Position: posVal,
              Tanggal_Lahir: lahirClean,
              TMK: tmkClean,
              Tanggal_Masuk: tmkClean,
              Status_Karyawan: String(m.Status_Karyawan || "Aktif").trim(),
              Code: codeVal
            };
            countMaster++;
          }
        });
      }

      // Hitung akun unik berdasarkan User_ID yang menjadi key di Firebase.
      countUsers = Object.keys(usersObj).length;
      window.lastDataMasterSyncCount = countMaster;

      // Google Sheets / tab Users adalah sumber utama daftar akun.
      // set() menggantikan daftar akun agar User_ID yang telah dihapus dari Sheet
      // tidak tertinggal di Firebase. Metadata akun yang masih terdaftar sudah
      // dipertahankan melalui previousUser; node lain tidak disentuh.
      if (countUsers > 0) await set(ref(db, "Users"), usersObj);

      // Google Sheets / tab Data_Master adalah sumber utama daftar karyawan.
      // Sengaja tetap set() ketika countMaster === 0: jika Admin memang
      // mengosongkan Data_Master di Sheets, Firebase juga harus dikosongkan.
      // Operasi ini hanya mengganti node Data_Master, bukan transaksi/riwayat lain.
      if (Array.isArray(json.Data_Master)) {
        await set(ref(db, "Data_Master"), masterObj);
      }

      if (showAlert) {
        alert(`Sinkronisasi Google Sheets Berhasil!\n• ${countUsers} Akun Users diperbarui\n• ${countMaster} Karyawan Data_Master diperbarui${countMaster === 0 ? "\n• Data_Master Firebase dikosongkan mengikuti Google Sheets" : ""}`);
      }
      return true;
    }
  } catch (err) {
    console.warn("Gagal sinkronisasi dari Google Sheets:", err);
    if (showAlert) alert("Gagal menarik data dari Google Sheets: " + err.message);
  }
  return false;
};



// Menampilkan layar loading saat login, pemulihan sesi, atau pergantian akun.
function showAppLoading(message = "Memuat aplikasi...") {
  const layer = document.getElementById("app-loading-screen");
  const label = document.getElementById("app-loading-message");
  if (label) label.textContent = message;
  layer?.classList.remove("hidden");
}
function hideAppLoading() {
  document.getElementById("app-loading-screen")?.classList.add("hidden");
}
function persistCurrentSessionUser() {
  if (!currentUser) return;
  const safeUser = { ...currentUser };
  delete safeUser.Password;
  localStorage.setItem("sppl_v6_user", JSON.stringify(safeUser));
}
function clearUserScopedState() {
  try { window.deactivateSpplBudgetDashboard?.(); } catch (error) { console.warn("Gagal menutup Dashboard lokal:", error); }
  stopGlobalClosingPeriodListener();
  stopMasterMillRegistryListener();
  applyMasterMillSnapshot(null);
  stopRealtimeNotificationSync();
  stopActiveSessionGuard();
  stopAdminSessionMonitor();
  currentUser = null;
  masterEmployees = [];
  allRencana = [];
  allRealisasi = [];
  allApproved = [];
  allSakitItd = [];
  allMutasiRequests = [];
  modalRencanaRows = [];
  modalRealisasiRows = [];
  activeDetailEditRows = [];
  currentUserPermissions = {};
  accessUsersCache = [];
  accessSelectedUserIds = new Set();
  accessPermissionRecordsCache = {};
  accessPermissionMapCache = {};
  accessSettingsCache = {};
  accessPermissionDraft = {};
  accessDraftAnchorUserId = "";
  accessSaveInProgress = false;
  accessControlReady = false;
  document.querySelectorAll(".view-section tbody").forEach(tbody => tbody.replaceChildren());
  document.getElementById("admin-users-monitor-tbody")?.replaceChildren();
  const accessSearch = document.getElementById("access-user-search");
  if (accessSearch) accessSearch.value = "";
  document.getElementById("access-user-results")?.replaceChildren();
  document.getElementById("access-selected-users")?.replaceChildren();
  document.getElementById("access-permission-matrix")?.replaceChildren();
  document.getElementById("access-recommendation-info")?.replaceChildren();
  document.getElementById("access-save-status")?.replaceChildren();
  document.getElementById("notif-list-body")?.replaceChildren();
}

// ============================================================
// 5. LOGIN, AUTO-RESTORE SAAT REFRESH, & UBAH PASSWORD SENDIRI
// ============================================================
async function restoreSession() {
  showAppLoading("Memulihkan sesi akun...");
  const saved = localStorage.getItem("sppl_v6_user");
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.User_ID) {
        const safeUid = sanitizeKey(parsed.User_ID);
        const [sessSnap, userSnap] = await Promise.all([
          get(ref(db, `Active_Sessions/${safeUid}`)),
          get(ref(db, `Users/${safeUid}`))
        ]);
        if (sessSnap.exists() && userSnap.exists()) {
          const sessData = sessSnap.val();
          const freshUser = userSnap.val();
          const storedSessionId = localStorage.getItem(SESSION_ID_STORAGE_KEY);
          const sessionMatches = !sessData.Session_ID || !storedSessionId || sessData.Session_ID === storedSessionId;
          if ((sessData.Device_ID && sessData.Device_ID !== DEVICE_ID) || !sessionMatches) {
            localStorage.removeItem("sppl_v6_user");
            localStorage.removeItem(SESSION_ID_STORAGE_KEY);
            clearUserScopedState();
            alert("Sesi Anda telah diambil alih oleh perangkat atau sesi lain, atau di-reset oleh Admin / Payroll.");
          } else if (String(freshUser.Status_Aktif || "") === "Aktif") {
            currentSessionId = sessData.Session_ID || getOrCreateSessionId();
            localStorage.setItem(SESSION_ID_STORAGE_KEY, currentSessionId);
            if (!sessData.Session_ID) {
              await update(ref(db, `Active_Sessions/${safeUid}`), {
                Session_ID: currentSessionId,
                Last_Activity_At: new Date().toISOString(),
                Last_Activity_Epoch: Date.now(),
                Connection_Status: "CONNECTING"
              });
            }
            const storedActivity = Number(localStorage.getItem(getActivityStorageKey(parsed.User_ID)) || 0);
            const serverActivity = Number(sessData.Last_Activity_Epoch || 0) || Date.parse(sessData.Last_Activity_At || "") || 0;
            const lastActivity = Math.max(storedActivity, serverActivity);
            if (lastActivity > 0 && Date.now() - lastActivity >= IDLE_TIMEOUT_MS) {
              await remove(ref(db, `Active_Sessions/${safeUid}`));
              await remove(ref(db, `Connection_Sessions/${safeUid}/${currentSessionId}`));
              localStorage.removeItem("sppl_v6_user");
              localStorage.removeItem(SESSION_ID_STORAGE_KEY);
              localStorage.removeItem(getActivityStorageKey(parsed.User_ID));
              currentSessionId = null;
              clearUserScopedState();
              document.getElementById("app-shell")?.classList.add("hidden");
              document.getElementById("login-screen")?.classList.remove("hidden");
              showLoginError("Sesi otomatis diakhiri karena tidak ada aktivitas selama 60 menit. Silakan login kembali.");
              hideAppLoading();
              return;
            }
            currentUser = { User_ID: parsed.User_ID, ...freshUser };
            persistCurrentSessionUser();
            startActiveSessionGuard(parsed.User_ID);
            startIdleSessionMonitor(parsed.User_ID, lastActivity);
            startSessionPresence(parsed.User_ID);
            await initDashboard();
            return;
          } else {
            localStorage.removeItem("sppl_v6_user");
            localStorage.removeItem(SESSION_ID_STORAGE_KEY);
            clearUserScopedState();
          }
        } else {
          localStorage.removeItem("sppl_v6_user");
          localStorage.removeItem(SESSION_ID_STORAGE_KEY);
          clearUserScopedState();
        }
      }
    } catch (e) {
      console.warn("Gagal memulihkan sesi:", e);
      clearUserScopedState();
      localStorage.removeItem("sppl_v6_user");
      localStorage.removeItem(SESSION_ID_STORAGE_KEY);
    }
  }
  document.getElementById("app-shell")?.classList.add("hidden");
  document.getElementById("login-screen")?.classList.remove("hidden");
  hideAppLoading();
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", restoreSession);
} else {
  restoreSession();
}

document.getElementById("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const userId = document.getElementById("login-userid").value.trim().toUpperCase();
  const password = document.getElementById("login-password").value.trim();
  const btn = document.getElementById("btn-login");
  const errBox = document.getElementById("login-error");
  if (errBox) errBox.classList.add("hidden");

  btn.disabled = true;
  btn.innerText = "Memeriksa Akun...";
  showAppLoading("Memverifikasi akun...");
  document.getElementById("app-shell")?.classList.add("hidden");
  let lastLoginRecordSaveError = null;

  try {
    clearUserScopedState();
    const safeUid = sanitizeKey(userId);
    const userSnap = await get(ref(db, `Users/${safeUid}`));
    if (!userSnap.exists()) {
      showLoginError(`User ID "${userId}" tidak ditemukan di database. Jalankan Refresh Semua Data oleh Admin jika akun baru saja dibuat.`);
      return;
    }

    const userData = userSnap.val();
    if (userData.Status_Aktif !== "Aktif") {
      showLoginError(`Akun "${userId}" berstatus Tidak Aktif. Hubungi Admin.`);
      return;
    }
    if (String(userData.Password) !== password) {
      showLoginError(`Password untuk User ID "${userId}" salah! Silakan coba lagi.`);
      return;
    }

    const sessionRef = ref(db, `Active_Sessions/${safeUid}`);
    const sessionSnap = await get(sessionRef);
    const loginSessionId = getOrCreateSessionId();
    if (sessionSnap.exists()) {
      const sVal = sessionSnap.val();
      const sameBrowserSession = sVal.Device_ID === DEVICE_ID && (!sVal.Session_ID || sVal.Session_ID === loginSessionId);
      if (!sameBrowserSession) {
        // Sesi baru dianggap benar-benar aktif jika presence Firebase masih ada.
        const oldSessionId = String(sVal.Session_ID || "");
        const oldPresenceSnap = oldSessionId
          ? await get(ref(db, `Connection_Sessions/${safeUid}/${oldSessionId}`))
          : null;
        if (oldPresenceSnap?.exists()) {
          showLoginError(`Akun ${userId} sedang aktif di perangkat lain (${sVal.Device_ID || "Device tidak diketahui"}). Minta Admin / Payroll melakukan Force Disconnect pada perangkat tersebut.`);
          return;
        }
        // Sesi dengan Session_ID tetapi tanpa presence adalah sisa koneksi lama.
        // Sesi lawas tanpa Session_ID tetap perlu dicabut manual untuk mencegah pengambilalihan.
        if (!oldSessionId) {
          showLoginError(`Akun ${userId} masih memiliki sesi lama yang belum mendukung Connection Monitor. Minta Admin / Payroll membersihkan sesi tersebut terlebih dahulu.`);
          return;
        }
        await remove(sessionRef);
      }
    }

    const loginAt = new Date().toISOString();
    const loginAtClientEpoch = Date.now();
    // Pertahankan mekanisme pembuatan sesi V7 agar pencatatan login tidak
    // mengganggu pengguna masuk jika aturan database metadata belum sesuai.
    await set(sessionRef, {
      User_ID: userId,
      Nama_Lengkap: userData.Nama_Lengkap,
      Device_ID: DEVICE_ID,
      Session_ID: loginSessionId,
      Status: "ACTIVE",
      Connection_Status: "CONNECTING",
      Login_At: loginAt,
      Last_Activity_At: loginAt,
      Last_Activity_Epoch: loginAtClientEpoch
    });

    // Timestamp permanen disimpan di profil Users; sesi logout/terputus tidak
    // menghapusnya. Firebase serverTimestamp menjadi sumber waktu utama.
    try {
      await update(ref(db, `Users/${safeUid}`), {
        Last_Login_At: serverTimestamp(),
        Last_Login_At_Client: loginAtClientEpoch,
        Last_Login_Device_ID: DEVICE_ID
      });
    } catch (loginRecordError) {
      lastLoginRecordSaveError = loginRecordError;
      console.warn("Sesi berhasil dibuat, tetapi waktu login terakhir gagal disimpan:", loginRecordError);
    }

    currentSessionId = loginSessionId;
    currentUser = { User_ID: userId, ...userData };
    persistCurrentSessionUser();
    startActiveSessionGuard(userId);
    startIdleSessionMonitor(userId, Date.now());
    startSessionPresence(userId);
    await initDashboard();
    if (lastLoginRecordSaveError) {
      alert("Login berhasil, tetapi waktu login terakhir belum dapat disimpan ke Firebase. Hubungi Admin untuk memeriksa izin tulis pada profil Users.");
    }
  } catch (err) {
    console.error(err);
    showLoginError("Gagal memuat akun: " + err.message);
    if (currentUser?.User_ID) {
      try { await remove(ref(db, `Active_Sessions/${sanitizeKey(currentUser.User_ID)}`)); } catch (_) {}
    }
    clearUserScopedState();
    localStorage.removeItem("sppl_v6_user");
    localStorage.removeItem(SESSION_ID_STORAGE_KEY);
    currentSessionId = null;
    document.getElementById("app-shell")?.classList.add("hidden");
    document.getElementById("login-screen")?.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.innerText = "Masuk ke Portal";
    hideAppLoading();
  }
});

async function performLogout(reason = "manual") {
  const oldUserId = currentUser?.User_ID;
  const oldSessionId = currentSessionId;
  const safeUid = oldUserId ? sanitizeKey(oldUserId) : "";
  stopActiveSessionGuard();
  showAppLoading(reason === "idle" ? "Sesi berakhir karena tidak ada aktivitas..." : "Mengakhiri sesi akun...");
  if (oldUserId) {
    try {
      const sessionRef = ref(db, `Active_Sessions/${safeUid}`);
      const sessionSnap = await get(sessionRef);
      const session = sessionSnap.exists() ? sessionSnap.val() : null;
      // Jangan menghapus sesi baru milik perangkat lain akibat perlombaan antar-tab.
      if (session && session.Device_ID === DEVICE_ID && (!session.Session_ID || session.Session_ID === oldSessionId)) {
        await remove(sessionRef);
      }
      if (oldSessionId) await remove(ref(db, `Connection_Sessions/${safeUid}/${oldSessionId}`));
    } catch (e) {
      console.warn("Pembersihan sesi saat logout gagal:", e);
    }
    localStorage.removeItem(getActivityStorageKey(oldUserId));
  }
  localStorage.removeItem("sppl_v6_user");
  localStorage.removeItem(SESSION_ID_STORAGE_KEY);
  currentSessionId = null;
  clearUserScopedState();
  document.getElementById("app-shell")?.classList.add("hidden");
  document.getElementById("login-screen")?.classList.remove("hidden");
  const pass = document.getElementById("login-password");
  if (pass) pass.value = "";
  hideAppLoading();
  if (reason === "idle") {
    showLoginError("Sesi otomatis diakhiri karena tidak ada aktivitas selama 60 menit. Silakan login kembali untuk melanjutkan.");
  }
}

document.getElementById("btn-logout")?.addEventListener("click", () => performLogout("manual"));
document.getElementById("btn-idle-keepalive")?.addEventListener("click", () => recordSessionActivity());

document.getElementById("btn-open-change-pass")?.addEventListener("click", () => {
  document.getElementById("form-change-password").reset();
  document.getElementById("modal-change-password")?.classList.remove("hidden");
});

document.getElementById("form-change-password")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const oldP = document.getElementById("cp-old-pass").value.trim();
  const newP = document.getElementById("cp-new-pass").value.trim();
  const confP = document.getElementById("cp-confirm-pass").value.trim();

  if (oldP !== String(currentUser.Password)) {
    alert("Password lama yang Anda masukkan salah!");
    return;
  }
  if (newP !== confP) {
    alert("Konfirmasi password baru tidak cocok!");
    return;
  }
  if (newP.length < 3) {
    alert("Password baru minimal 3 karakter!");
    return;
  }

  await updatePasswordEverywhere(currentUser.User_ID, newP);
  currentUser.Password = newP;
  persistCurrentSessionUser();

  window.closeModal("modal-change-password");
  alert("Password Anda berhasil diubah dan otomatis diperbarui di Google Sheets!");
});

async function updatePasswordEverywhere(targetUserId, newPassword) {
  await update(ref(db, `Users/${sanitizeKey(targetUserId)}`), {
    Password: String(newPassword)
  });
  if (currentUser && String(currentUser.User_ID) === String(targetUserId)) {
    currentUser.Password = String(newPassword);
    persistCurrentSessionUser();
  }

  if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({
        action: "updatePassword",
        userId: targetUserId,
        newPassword: String(newPassword)
      })
    }).catch(err => console.warn("Gagal update password ke Sheets:", err));
  }
}

async function updateUserStatusEverywhere(targetUserId, status) {
  const allowedStatus = status === "Aktif" ? "Aktif" : "Tidak Aktif";
  const now = new Date().toISOString();
  await update(ref(db, `Users/${sanitizeKey(targetUserId)}`), {
    Status_Aktif: allowedStatus,
    Status_Updated_At: now,
    Status_Updated_By: currentUser?.User_ID || ""
  });

  if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    try {
      await fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          action: "updateUserStatus",
          userId: targetUserId,
          status: allowedStatus,
          updatedBy: currentUser?.User_ID || "",
          updatedAt: now
        })
      });
    } catch (err) {
      console.warn("Gagal update status akun ke Sheets:", err);
      throw new Error("Status Firebase sudah diperbarui, tetapi pengiriman status ke Google Sheets gagal. Periksa koneksi dan Apps Script Web App.");
    }
  }
  return allowedStatus;
}

// =========================================================================
// 6. INISIALISASI DASHBOARD SESUAI ROLE & WILAYAH
// =========================================================================
async function initDashboard() {
  showAppLoading("Memeriksa akun dan hak akses...");
  document.getElementById("app-shell")?.classList.add("hidden");
  document.getElementById("login-screen")?.classList.add("hidden");

  try {
    const setText = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
    setText("user-display-name", currentUser.Nama_Lengkap);
    setText("user-display-wilayah", `${currentUser.Mill_Code} • ${currentUser.Department}`);
    setText("user-badge-role", currentUser.Role);
    setText("user-display-jabatan", `${currentUser.User_ID} — ${currentUser.Jabatan_Spesifik || currentUser.Role}`);

    await initializeAccessControlOnce();
    await loadCurrentUserPermissions();
    // Registry harus tersedia sebelum validasi Mill akun dan pengisian dropdown.
    await loadMasterMillRegistry();
    if (!validateSingleMillScope(currentUser)) {
      throw new Error("Akun ini harus memiliki tepat satu Akses Wilayah pada Google Sheets. Hanya Payroll, Admin, dan Super Admin yang boleh memiliki lebih dari satu wilayah.");
    }
    if (isSuperAdmin()) await loadAccessManagementData();

    const isPersonalia = isPersonaliaUser(currentUser);
    document.querySelectorAll("#admin-sync-panel").forEach(el => el.classList.toggle("hidden", !(hasPermission("admin.sheets.sync") || hasPermission("admin.import.users") || hasPermission("admin.import.master"))));
    document.querySelectorAll("[data-access-permission-panel]").forEach(el => el.classList.toggle("hidden", !hasPermission(el.dataset.accessPermissionPanel)));
    document.getElementById("master-mills-management-panel")?.classList.toggle("hidden", !canManageMasterMills());
    renderMasterMillAdminPanel();
    document.querySelectorAll(".payroll-admin-txt-only").forEach(el => el.classList.toggle("hidden", !hasPermission("approved.export_hrms")));
    document.querySelectorAll(".approved-txt-export-controls").forEach(el => el.classList.toggle("hidden", !(hasPermission("approved.export_txt_rencana") || hasPermission("approved.export_txt_realisasi"))));
    applyPermissionNavigation();

    const today = getTodayStr();
    ["filter-rencana-date", "filter-realisasi-date", "filter-approved-date-from", "filter-approved-date-to", "filter-sakit-date-from", "filter-sakit-date-to"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = today;
    });

    // Periode aktif dibaca dari Firebase agar seluruh akun mengikuti periode global yang sama.
    await initializeGlobalClosingPeriod();
    const closingRange = getClosingPeriodInputs();
    const bulkFrom = document.getElementById("sakit-bulk-date-from");
    const bulkTo = document.getElementById("sakit-bulk-date-to");
    if (bulkFrom && !bulkFrom.value) bulkFrom.value = closingRange.from;
    if (bulkTo && !bulkTo.value) bulkTo.value = closingRange.to;

    const approvedDateFromEl = document.getElementById("filter-approved-date-from");
    const approvedDateToEl = document.getElementById("filter-approved-date-to");
    if (approvedDateFromEl && approvedDateToEl && !approvedDateFromEl.dataset.rangeBound) {
      const syncApprovedDateLimits = () => {
        approvedDateToEl.min = approvedDateFromEl.value || "";
        approvedDateFromEl.max = approvedDateToEl.value || "";
      };
      approvedDateFromEl.addEventListener("change", syncApprovedDateLimits);
      approvedDateToEl.addEventListener("change", syncApprovedDateLimits);
      approvedDateFromEl.dataset.rangeBound = "true";
      syncApprovedDateLimits();
    }

    // Filter tanggal Dashboard Verifikasi Ketidakhadiran menggunakan rentang inklusif.
    const sakitDateFromEl = document.getElementById("filter-sakit-date-from");
    const sakitDateToEl = document.getElementById("filter-sakit-date-to");
    if (sakitDateFromEl && sakitDateToEl && !sakitDateFromEl.dataset.rangeBound) {
      const syncSakitDateLimits = () => {
        sakitDateToEl.min = sakitDateFromEl.value || "";
        sakitDateFromEl.max = sakitDateToEl.value || "";
      };
      sakitDateFromEl.addEventListener("change", syncSakitDateLimits);
      sakitDateToEl.addEventListener("change", syncSakitDateLimits);
      sakitDateFromEl.dataset.rangeBound = "true";
      syncSakitDateLimits();
    }

    // Data Master hanya dibaca oleh akun yang memiliki izin Master.
    if (hasPermission("master.view")) await loadMasterEmployees();
    else masterEmployees = [];
    if (isPersonalia) {
      initMasterKaryawanForm();
      initMutasiKaryawanForm();
    }

    showAppLoading("Memuat data sesuai hak akses...");
    await refreshAllData();
    startRealtimeNotificationSync();
    renderPeriodClosingPanel();

    const firstView = getFirstAccessibleView();
    if (firstView === "view-no-access") {
      document.querySelectorAll(".view-section").forEach(sec => sec.classList.add("hidden"));
      document.getElementById("view-no-access")?.classList.remove("hidden");
    } else {
      window.switchView(firstView);
    }

    document.getElementById("login-screen")?.classList.add("hidden");
    document.getElementById("app-shell")?.classList.remove("hidden");
    hideAppLoading();
  } catch (err) {
    console.error("Inisialisasi dashboard gagal:", err);
    document.getElementById("app-shell")?.classList.add("hidden");
    document.getElementById("login-screen")?.classList.remove("hidden");
    hideAppLoading();
    throw err;
  }
}

// Membaca data berdasarkan Mill akun. Akun dengan Mill_Code=ALL tetap membaca
// semua data, sedangkan akun Mill tertentu memakai query server-side agar payload
// yang dikirim ke browser tidak membawa 19 Mill lain.
async function getUserScopedNodeSnapshot(nodeName) {
  if (!currentUser || isSuperAdmin()) return get(ref(db, nodeName));
  const mills = parseAllowedMills(currentUser.Mill_Code);
  if (!mills.length) return { exists: () => false, val: () => null };
  if (!isMultiMillPrivilegedUser(currentUser) && (mills.length !== 1 || mills[0] === "ALL")) {
    return { exists: () => false, val: () => null };
  }
  if (mills.includes("ALL")) return get(ref(db, nodeName));
  const snapshots = await Promise.all(mills.map(mill =>
    get(query(ref(db, nodeName), orderByChild("Mill_Code"), equalTo(mill)))
  ));
  const combined = {};
  snapshots.forEach(snapshot => {
    if (snapshot.exists()) Object.assign(combined, snapshot.val());
  });
  return {
    exists: () => Object.keys(combined).length > 0,
    val: () => Object.keys(combined).length ? combined : null
  };
}

async function loadMasterEmployees() {
  const snap = await getUserScopedNodeSnapshot("Data_Master");
  masterEmployees = [];
  if (snap.exists()) {
    const val = snap.val();
    Object.keys(val).forEach(k => {
      const data = val[k];
      const resolvedDept = resolveDepartmentFromCode(data.Code, data.Department);
      masterEmployees.push({ id: k, ...data, Department: resolvedDept });
    });
  }
  if (hasPermission("master.view") && isPersonaliaUser(currentUser)) {
    renderMasterKaryawanTable();
    populateMutasiPositionsDropdown();
    populateNewEmployeePositionsDatalist();
  }
}

// Posisi yang ditampilkan pada kartu Rencana/Realisasi harus berasal dari
// Data_Master.Position. Position tersimpan pada detail tetap menjadi fallback
// untuk akun yang tidak memiliki akses Master atau data historis lama.
function getEmployeeMasterPosition(employeeOrNo, fallbackPosition = "") {
  const employeeNo = typeof employeeOrNo === "object" && employeeOrNo !== null
    ? String(employeeOrNo.EmployeeNo || "").trim().toUpperCase()
    : String(employeeOrNo || "").trim().toUpperCase();
  const storedPosition = typeof employeeOrNo === "object" && employeeOrNo !== null
    ? String(employeeOrNo.Position || "").trim()
    : String(fallbackPosition || "").trim();

  const masterEmployee = employeeNo
    ? masterEmployees.find(emp => String(emp.EmployeeNo || "").trim().toUpperCase() === employeeNo)
    : null;
  const masterPosition = String(masterEmployee?.Position || "").trim();

  return masterPosition || storedPosition || String(fallbackPosition || "").trim() || "-";
}

// Listener realtime khusus notifikasi Rencana/Realisasi. Listener dibatasi ke Mill
// yang boleh dibaca akun dan dihentikan saat logout/pergantian sesi.
function stopRealtimeNotificationSync() {
  notificationUnsubscribers.forEach(unsubscribe => { try { unsubscribe(); } catch (_) {} });
  notificationUnsubscribers = [];
}

function startRealtimeNotificationSync() {
  stopRealtimeNotificationSync();
  if (!currentUser || !accessControlReady) return;

  const attachNode = (nodeName, setter, permissionKey) => {
    if (!hasPermission(permissionKey)) return;
    const mills = parseAllowedMills(currentUser.Mill_Code);
    const targets = mills.includes("ALL") || isSuperAdmin()
      ? [ref(db, nodeName)]
      : mills.map(mill => query(ref(db, nodeName), orderByChild("Mill_Code"), equalTo(mill)));
    const snapshotsByTarget = new Map();
    targets.forEach((target, index) => {
      const unsubscribe = onValue(target, snapshot => {
        const value = snapshot.exists() ? (snapshot.val() || {}) : {};
        snapshotsByTarget.set(index, value);
        const combined = {};
        snapshotsByTarget.forEach(part => Object.assign(combined, part));
        setter(Object.values(combined));
        updateNotifPanel();
        // Segarkan komponen yang terkait tanpa memuat ulang seluruh aplikasi.
        if (nodeName === "Rencana_Lembur" && document.getElementById("rencana-dashboard-tbody")) {
          renderRencanaList();
        }
        if ((nodeName === "Rencana_Lembur" || nodeName === "Realisasi_Lembur") && canAccessPeriodClosingPanel()) {
          renderPeriodClosingPanel();
        }
        if ((nodeName === "Rencana_Lembur" || nodeName === "Realisasi_Lembur") && canOpenMainDashboard()) {
          const dashEl = document.getElementById("view-dashboard");
          if (dashEl && !dashEl.classList.contains("hidden") && typeof window.renderMainDashboard === "function") {
            window.renderMainDashboard();
          }
        }
      }, error => console.warn(`Listener notifikasi ${nodeName} gagal:`, error));
      notificationUnsubscribers.push(unsubscribe);
    });
  };

  attachNode("Rencana_Lembur", rows => { allRencana = rows; }, "rencana.view");
  attachNode("Realisasi_Lembur", rows => { allRealisasi = rows; }, "realisasi.view");
}

window.refreshAllData = async function () {
  // Baca hanya node yang memang boleh diakses akun ini; akun operasional tidak
  // menarik Approved/Sakit/Mutasi yang tidak mereka gunakan.
  const can = key => hasPermission(key);
  const [planSnap, reaSnap, appSnap, sakitSnap, mutasiSnap] = await Promise.all([
    can("rencana.view") ? getUserScopedNodeSnapshot("Rencana_Lembur") : Promise.resolve(null),
    can("realisasi.view") ? getUserScopedNodeSnapshot("Realisasi_Lembur") : Promise.resolve(null),
    can("approved.view") ? getUserScopedNodeSnapshot("Approved_SPPL") : Promise.resolve(null),
    can("sakit.view") ? getUserScopedNodeSnapshot("Dokumen_Sakit_ITD") : Promise.resolve(null),
    (can("mutasi.view") || can("mutasi.approve")) ? get(ref(db, "Mutasi_Requests")) : Promise.resolve(null)
  ]);

  allRencana = planSnap?.exists() ? Object.values(planSnap.val()) : [];
  allRealisasi = reaSnap?.exists() ? Object.values(reaSnap.val()) : [];
  allApproved = appSnap?.exists() ? Object.values(appSnap.val()) : [];
  allSakitItd = sakitSnap?.exists() ? Object.values(sakitSnap.val()) : [];
  allMutasiRequests = mutasiSnap?.exists() ? Object.values(mutasiSnap.val()) : [];

  updateNotifPanel();
  if (can("rencana.view")) window.renderRencanaList();
  if (can("realisasi.view")) window.renderRealisasiList();
  if (can("approved.view")) window.renderApprovedTable();
  if (can("sakit.view")) window.renderSakitItdDashboard();
  if (can("mutasi.view") || can("mutasi.approve")) window.renderMutasiApprovalTable();
  renderPeriodClosingPanel();
  if (canOpenMainDashboard() && typeof window.renderMainDashboard === "function") {
    window.renderMainDashboard();
  }

  if (can("admin.sessions.view")) await loadAdminUsersAndSessions();
};

// Tombol refresh utama: sinkronkan Users + Data_Master dari Google Sheets,
// segarkan izin, lalu muat ulang node transaksi yang diizinkan.
window.refreshAllSystemData = async function (showAlert = true) {
  if (!requirePermission("admin.sheets.sync", "Hanya akun dengan izin Sinkronisasi Google Sheets yang dapat menjalankan Refresh Semua Data.")) return false;
  const buttons = Array.from(document.querySelectorAll("[data-action='refresh-all-system']"));
  buttons.forEach(btn => { btn.disabled = true; btn.dataset.oldText = btn.innerText; btn.innerText = "⏳ Memperbarui..."; });
  try {
    const synced = await window.syncFromGoogleSheets(false);
    if (!synced) throw new Error("Google Sheets tidak berhasil disinkronkan.");

    const uid = currentUser?.User_ID;
    if (!uid) throw new Error("Sesi pengguna tidak ditemukan.");
    const freshUserSnap = await get(ref(db, `Users/${sanitizeKey(uid)}`));
    if (!freshUserSnap.exists() || String(freshUserSnap.val().Status_Aktif || "") !== "Aktif") {
      alert("Akun ini sudah tidak aktif atau tidak ditemukan setelah sinkronisasi. Anda akan keluar dari aplikasi.");
      await performLogout();
      return false;
    }
    currentUser = { User_ID: uid, ...freshUserSnap.val() };
    persistCurrentSessionUser();
    await loadCurrentUserPermissions();
    if (!isSuperAdmin() && !accessControlReady) {
      alert("Hak akses akun ini sudah tidak aktif. Silakan hubungi Super Admin.");
      await performLogout();
      return false;
    }

    applyPermissionNavigation();
    if (hasPermission("master.view")) await loadMasterEmployees();
    else masterEmployees = [];
    if (isSuperAdmin()) await loadAccessManagementData();
    await refreshAllData();
    applyPermissionNavigation();
    const nextView = getFirstAccessibleView();
    if (nextView === "view-no-access") {
      document.querySelectorAll(".view-section").forEach(sec => sec.classList.add("hidden"));
      document.getElementById("view-no-access")?.classList.remove("hidden");
    }
    if (showAlert) {
      const masterSyncNote = window.lastDataMasterSyncCount === 0
        ? "\n• Data_Master di Google Sheets kosong; daftar karyawan Firebase ikut dikosongkan."
        : `\n• ${window.lastDataMasterSyncCount || 0} data karyawan tersinkron.`;
      alert("Refresh Semua Data berhasil: Users, Data_Master, hak akses, dan data operasional telah diperbarui." + masterSyncNote);
    }
    return true;
  } catch (err) {
    console.error("Refresh Semua Data gagal:", err);
    if (showAlert) alert("Refresh Semua Data gagal: " + err.message);
    return false;
  } finally {
    buttons.forEach(btn => { btn.disabled = false; btn.innerText = btn.dataset.oldText || "🔄 Refresh Semua Data"; delete btn.dataset.oldText; });
  }
};

// =========================================================================
// 6B. PANEL NOTIFIKASI LONCENG (TERBARU DI ATAS, TERMASUK MUTASI LINTAS WILAYAH)
// =========================================================================
function updateNotifPanel() {
  const notifItems = [];

  const isMyActionTurn = (status, item, moduleKey) => {
    const stage = status === "Pending Asisten" ? "asisten"
      : status === "Pending KTU" ? "ktu"
      : status === "Pending MM" ? "final" : "";
    if (!stage) return false;
    const needsAsisten = requiresAsistenStep(item.Department);
    if (status === "Pending Asisten" && !needsAsisten) return false;
    if (status === "Pending KTU" && needsAsisten && !item.Approved_Asisten_By) return false;
    return hasPermission(`${moduleKey}.approve_${stage}`, { mill: item.Mill_Code, department: item.Department });
  };

  // 1. Notifikasi Rencana Lembur
  allRencana.forEach(r => {
    if (!canAccessMill(currentUser, r.Mill_Code) || !canAccessDept(currentUser, r.Department)) return;
    const sortTime = r.Updated_At || r.Created_At || "";

    if (r.Created_By === currentUser.User_ID && (hasPermission("rencana.edit", { mill: r.Mill_Code, department: r.Department }) || hasPermission("realisasi.create", { mill: r.Mill_Code, department: r.Department }))) {
      const hasRealisasi = allRealisasi.some(rea => rea.ID_Rencana === r.ID_Rencana && !String(rea.Status_Realisasi || "").startsWith("Rejected"));
      if (r.Status_Rencana === "Approved MM" && !hasRealisasi) {
        notifItems.push({ sortTime, type: "RENCANA", id: r.ID_Rencana, final: false,
          title: `✅ Rencana Siap Realisasi (${r.ID_Rencana})`,
          desc: `${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur} • Segera input Realisasi` });
      } else if (String(r.Status_Rencana || "").startsWith("Rejected")) {
        notifItems.push({ sortTime, type: "RENCANA", id: r.ID_Rencana, final: false,
          title: `❌ Rencana Ditolak (${r.ID_Rencana})`, desc: `${r.Reject_Reason || "Perlu perbaikan pengajuan"}` });
      }
    }
    if (isMyActionTurn(r.Status_Rencana, r, "rencana")) {
      notifItems.push({ sortTime, type: "RENCANA", id: r.ID_Rencana, final: false,
        title: `📋 Rencana Menunggu Approval (${r.Status_Rencana})`,
        desc: `Dari ${r.Created_By_Name || r.Created_By} • ${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur}` });
    }
  });

  // 2. Notifikasi Realisasi Lembur
  allRealisasi.forEach(r => {
    if (!canAccessMill(currentUser, r.Mill_Code) || !canAccessDept(currentUser, r.Department)) return;
    const sortTime = r.Updated_At || r.Created_At || "";
    if (r.Created_By === currentUser.User_ID && String(r.Status_Realisasi || "").startsWith("Rejected") && hasPermission("realisasi.edit", { mill: r.Mill_Code, department: r.Department })) {
      notifItems.push({ sortTime, type: "REALISASI", id: r.ID_Realisasi, final: false,
        title: `❌ Realisasi Ditolak (${r.ID_Realisasi})`, desc: `${r.Reject_Reason || "Perlu input ulang Realisasi"}` });
    }
    if (isMyActionTurn(r.Status_Realisasi, r, "realisasi")) {
      notifItems.push({ sortTime, type: "REALISASI", id: r.ID_Realisasi, final: false,
        title: `⏱️ Realisasi Menunggu Approval (${r.Status_Realisasi})`,
        desc: `Ref ${r.ID_Rencana} • ${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur}` });
    }
  });

  // 3. Notifikasi Sakit, ITD & Cuti
  allSakitItd.forEach(s => {
    if (!canAccessMill(currentUser, s.Mill_Code)) return;
    const sortTime = s.Updated_At || s.Created_At || "";
    if (hasPermission("sakit.upload") && (s.Status_Verifikasi === "Wajib Attachment Dokumen" || s.Status_Verifikasi === "Rejected KTU")) {
      notifItems.push({ sortTime, type: "SAKIT_ITD", id: s.ID_Dokumen, final: false,
        title: `🏥 Wajib Upload Bukti ${s.Status_Kerja} — ${s.Nama_Karyawan}`,
        desc: `${s.Mill_Code} (${s.Department}) • Tgl ${s.Tanggal_Lembur} • Status: ${s.Status_Verifikasi}` });
    } else if (hasPermission("sakit.approve_ktu") && s.Status_Verifikasi === "Pending Approval KTU") {
      notifItems.push({ sortTime, type: "SAKIT_ITD", id: s.ID_Dokumen, final: false,
        title: `🏥 Approval Surat ${s.Status_Kerja} Menunggu KTU — ${s.Nama_Karyawan}`,
        desc: `${s.Mill_Code} (${s.Department}) • Tgl ${s.Tanggal_Lembur}` });
    }
  });

  // 4. Notifikasi Pengajuan Mutasi lintas wilayah
  if (hasPermission("mutasi.approve")) {
    allMutasiRequests.forEach(m => {
      if (m.Status_Mutasi !== "Pending Payroll/Admin") return;
      if (!canAccessMill(currentUser, m.Mill_Tujuan) && !canAccessMill(currentUser, m.Mill_Asal)) return;
      notifItems.push({ sortTime: m.Created_At || "", type: "MUTASI", id: m.ID_Mutasi, final: false,
        title: `🔄 Permintaan Approval Mutasi (${m.Nama_Karyawan})`,
        desc: `${m.EmployeeNo} • ${m.Mill_Asal} → ${m.Mill_Tujuan} (${m.Department_Tujuan}) • Oleh ${m.Requested_By_Name || m.Requested_By}` });
    });
  }

  notifItems.sort((a, b) => String(b.sortTime).localeCompare(String(a.sortTime)));
  const badge = document.getElementById("notif-badge");
  if (badge) {
    badge.innerText = notifItems.length;
    badge.classList.toggle("hidden", notifItems.length === 0);
  }
  const sub = document.getElementById("notif-subtitle");
  if (sub) sub.innerText = `${notifItems.length} notifikasi aktif`;
  const body = document.getElementById("notif-list-body");
  if (!body) return;
  if (notifItems.length === 0) {
    body.innerHTML = `<div style="padding:18px;text-align:center;color:#64748b;font-size:0.83rem;">Tidak ada notifikasi baru.</div>`;
    return;
  }
  body.innerHTML = notifItems.map(n => {
    let clickAction = `document.getElementById('notif-dropdown').classList.add('hidden'); openDetailModal('${n.type}', '${n.id}');`;
    if (n.type === "SAKIT_ITD") clickAction = `document.getElementById('notif-dropdown').classList.add('hidden'); switchView('view-sakit-itd');`;
    else if (n.type === "MUTASI") clickAction = `document.getElementById('notif-dropdown').classList.add('hidden'); switchView('view-admin');`;
    return `<div class="notif-item ${n.final ? "notif-item-final" : ""}" onclick="${clickAction}"><div class="notif-item-title">${n.title}</div><div class="notif-item-desc">${n.desc}</div></div>`;
  }).join("");
}

function buildApprovalChainSummary(plan, rea) {
  const parts = [];
  const src = rea || plan;
  if (!src) return "-";
  parts.push(`Diajukan (PJ): ${src.Created_By || "-"}`);
  if (src.Approved_Asisten_By) parts.push(`Asisten: ${src.Approved_Asisten_By}`);
  if (src.Approved_KTU_By) parts.push(`KTU: ${src.Approved_KTU_By}`);
  if (src.Approved_MM_By) parts.push(`${src.Approved_Final_By_Role || "MM/Askep"}: ${src.Approved_Final_By_Name || src.Approved_MM_By} (${src.Approved_Final_By_User_ID || ""})`);
  return parts.join(" → ");
}

// =========================================================================
// 7. VIEW A: DASHBOARD STATUS ID RENCANA & POP-UP ALUR APPROVAL
// =========================================================================
function renderRencanaDashboard(filteredItems) {
  const tbody = document.getElementById("rencana-dashboard-tbody");
  const kpiEl = document.getElementById("rencana-kpi-summary");
  if (!tbody) return;

  const totalPlan = filteredItems.length;
  const approvedPlan = filteredItems.filter(x => x.Status_Rencana === "Approved MM").length;
  const pendingPlan = filteredItems.filter(x => String(x.Status_Rencana || "").startsWith("Pending")).length;

  if (kpiEl) {
    kpiEl.innerHTML = `
      <span class="role-pill">Total ID: ${totalPlan}</span>
      <span class="role-pill" style="background:#fef3c7;color:#92400e;">Menunggu: ${pendingPlan}</span>
      <span class="role-pill" style="background:#dcfce7;color:#166534;">Approved Rencana: ${approvedPlan}</span>
    `;
  }

  if (filteredItems.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;">Belum ada ID Rencana pada filter tanggal ini. Klik "Tampilkan Semua Tanggal" jika perlu melihat tanggal lain.</td></tr>`;
    return;
  }

  tbody.innerHTML = filteredItems.map(item => {
    const linkedRea = allRealisasi.find(r => r.ID_Rencana === item.ID_Rencana);
    const reaStatus = linkedRea ? linkedRea.Status_Realisasi : "Belum Realisasi";
    const initialSt = getInitialPendingStatus(item.Department);
    const canDeleteId = hasPermission("rencana.delete", { mill: item.Mill_Code, department: item.Department });

    const isPayrollOrAdmin = hasPermission("rencana.unlock_revision", { mill: item.Mill_Code, department: item.Department });
    const isUnlocked = Boolean(item.Revision_Unlocked);
    const isFinalLocked = item.Status_Rencana === "Approved MM" || reaStatus === "Approved Final";

    const unlockBadge = isUnlocked
      ? `<div style="margin-top:4px;"><span class="role-pill" style="background:#fef3c7;color:#92400e;font-size:0.72rem;" title="Info Personalia: ${escapeHtml(item.Revision_Unlock_Reason || "-")}">🔓 Revisi Dibuka Payroll</span></div>`
      : "";

    const payrollLockBtn = isPayrollOrAdmin && (isFinalLocked || isUnlocked)
      ? (isUnlocked
          ? `<button type="button" class="btn btn-sm" style="background:#f59e0b;color:#fff;border:none;" onclick="togglePayrollRevisionLock('${item.ID_Rencana}')">🔒 Kunci Revisi</button>`
          : `<button type="button" class="btn btn-sm" style="background:#0f766e;color:#fff;border:none;" onclick="togglePayrollRevisionLock('${item.ID_Rencana}')">🔓 Buka Lock Revisi</button>`)
      : "";

    return `
      <tr>
        <td>
          <button type="button" class="btn btn-sm btn-primary" onclick="openPlanStatusPopup('${item.ID_Rencana}')">
            📍 ${item.ID_Rencana}
          </button>
          ${unlockBadge}
        </td>
        <td>${item.Tanggal_Lembur}</td>
        <td><strong>${item.Mill_Code}</strong> – ${item.Department}</td>
        <td>${item.Created_By_Name || item.Created_By || "-"}</td>
        <td>${(item.Details || []).length} Orang</td>
        <td><strong>${item.Status_Rencana}</strong></td>
        <td><strong>${reaStatus}</strong></td>
        <td>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <button type="button" class="btn btn-sm btn-primary" onclick="openDetailModal('RENCANA', '${item.ID_Rencana}')">🔍 Detail Rencana</button>
            ${linkedRea ? `<button type="button" class="btn btn-sm btn-secondary" onclick="openDetailModal('REALISASI', '${linkedRea.ID_Realisasi}')">📄 Detail Realisasi</button>` : ""}
            ${payrollLockBtn}
            ${canDeleteId ? `<button type="button" class="btn btn-sm btn-danger" onclick="deleteIdRencanaFromDashboard('${item.ID_Rencana}')">🗑️ Hapus</button>` : ""}
          </div>
        </td>
      </tr>
    `;
  }).join("");
}

window.deleteIdRencanaFromDashboard = async function (idRencana) {
  if (!requirePermission("rencana.delete")) return;
  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  if (!plan) return;
  if (!requirePermission("rencana.delete", "Tidak memiliki izin menghapus Rencana.", { mill: plan.Mill_Code, department: plan.Department })) return;
  if (!confirm(`Hapus permanen ID Rencana ${idRencana} (${plan.Mill_Code} - ${plan.Department}) beserta seluruh daftar namanya?`)) return;

  await remove(ref(db, `Rencana_Lembur/${idRencana}`));
  const linkedRea = allRealisasi.find(r => r.ID_Rencana === idRencana);
  if (linkedRea) {
    await remove(ref(db, `Realisasi_Lembur/${linkedRea.ID_Realisasi}`));
  }

  await refreshAllData();
  alert(`ID Rencana ${idRencana} berhasil dihapus!`);
};

window.isPlanRevisionUnlocked = function (idRencana) {
  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  return Boolean(plan && plan.Revision_Unlocked === true);
};

window.togglePayrollRevisionLock = async function (idRencana) {
  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  if (!plan) return;
  if (!requirePermission("rencana.unlock_revision", "Izin membuka / mengunci revisi belum diberikan untuk Mill / Department ini.", { mill: plan.Mill_Code, department: plan.Department })) return;

  const isCurrentlyUnlocked = Boolean(plan.Revision_Unlocked);
  const linkedRea = allRealisasi.find(r => r.ID_Rencana === idRencana);

  if (!isCurrentlyUnlocked) {
    const reason = prompt(
      `Buka Lock Revisi untuk ${idRencana} (${plan.Mill_Code} - ${plan.Department})?\nMasukkan keterangan/info perubahan dari Personalia:`
    );
    if (reason === null) return;
    if (!reason.trim()) {
      alert("Alasan perubahan dari Personalia wajib diisi sebelum membuka Lock Revisi.");
      return;
    }

    const actorInfo = `${currentUser.Nama_Lengkap || currentUser.User_ID} (${new Date().toLocaleString("id-ID")})`;
    await update(ref(db, `Rencana_Lembur/${idRencana}`), {
      Revision_Unlocked: true,
      Revision_Unlock_Reason: reason.trim(),
      Revision_Unlocked_By: actorInfo
    });

    if (linkedRea) {
      await update(ref(db, `Realisasi_Lembur/${linkedRea.ID_Realisasi}`), {
        Revision_Unlocked: true,
        Revision_Unlock_Reason: reason.trim(),
        Revision_Unlocked_By: actorInfo
      });
    }

    await refreshAllData();
    alert(`Lock Revisi untuk ${idRencana} BERHASIL DIBUKA.\nSilakan lakukan perubahan/revisi, lalu klik "Kunci Revisi" jika sudah selesai.`);
  } else {
    if (!confirm(`Kunci kembali Lock Revisi untuk ${idRencana}?\nSetelah dikunci, dokumen tidak dapat direvisi lagi.`)) return;

    const actorInfo = `${currentUser.Nama_Lengkap || currentUser.User_ID} (${new Date().toLocaleString("id-ID")})`;
    await update(ref(db, `Rencana_Lembur/${idRencana}`), {
      Revision_Unlocked: false,
      Revision_Locked_By: actorInfo
    });

    if (linkedRea) {
      await update(ref(db, `Realisasi_Lembur/${linkedRea.ID_Realisasi}`), {
        Revision_Unlocked: false,
        Revision_Locked_By: actorInfo
      });
    }

    await refreshAllData();
    alert(`Lock Revisi untuk ${idRencana} telah DIKUNCI KEMBALI.`);
  }
};

window.openPlanStatusPopup = function (idRencana) {
  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  if (!plan) return;

  const linkedRea = allRealisasi.find(r => r.ID_Rencana === idRencana);
  const stPlan = plan.Status_Rencana || "";
  const needAsisten = requiresAsistenStep(plan.Department);

  const step1Done = true;
  const stepAsistenDone = ["Pending KTU", "Pending MM", "Approved MM"].includes(stPlan);
  const stepKtuDone = ["Pending MM", "Approved MM"].includes(stPlan);
  const stepMmDone = stPlan === "Approved MM";
  const reaDone = linkedRea && linkedRea.Status_Realisasi === "Approved Final";

  const renderNode = (done, title, subtitle) => `
    <div class="stepper-node ${done ? "done" : ""}">
      <div class="stepper-circle">${done ? "✓" : "O"}</div>
      <div>
        <strong style="font-size:0.9rem;color:#0f172a;">${title}</strong><br>
        <small style="color:#64748b;">${subtitle}</small>
      </div>
    </div>
  `;

  const renderLine = (done) => `<div class="stepper-line ${done ? "done" : ""}"></div>`;

  let stepsHtml = renderNode(
    step1Done,
    "Diajukan (PJ)",
    `ID Rencana: ${plan.ID_Rencana} • Oleh: ${plan.Created_By_Name || plan.Created_By || "-"}`
  );

  if (needAsisten) {
    stepsHtml += renderLine(stepAsistenDone);
    stepsHtml += renderNode(
      stepAsistenDone,
      `Approved Asisten ${plan.Department}`,
      stepAsistenDone ? `Disetujui oleh ${plan.Approved_Asisten_By || "Asisten"} (${plan.Approved_Asisten_At || "-"})` : "Menunggu persetujuan Asisten"
    );
  }

  stepsHtml += renderLine(stepKtuDone);
  stepsHtml += renderNode(
    stepKtuDone,
    "Approved KTU",
    stepKtuDone ? `Disetujui oleh ${plan.Approved_KTU_By || "KTU"} (${plan.Approved_KTU_At || "-"})` : "Menunggu persetujuan KTU"
  );

  stepsHtml += renderLine(stepMmDone);
  stepsHtml += renderNode(
    stepMmDone,
    "Approved MM / Askep (Rencana Final)",
    stepMmDone ? `Disetujui oleh ${plan.Approved_Final_By_Role || "MM/Askep"}: ${plan.Approved_Final_By_Name || plan.Approved_MM_By || "-"} (${plan.Approved_Final_By_User_ID || "-"}) pada ${plan.Approved_Final_At || plan.Approved_MM_At_Time || "-"} — Siap Realisasi` : "Menunggu persetujuan MM / Askep"
  );

  stepsHtml += renderLine(reaDone);
  stepsHtml += renderNode(
    reaDone,
    "Realisasi & Final Approved SPPL",
    linkedRea
      ? `${linkedRea.ID_Realisasi} — Status: ${linkedRea.Status_Realisasi}${linkedRea.Approved_MM_By ? ` (Final oleh ${linkedRea.Approved_Final_By_Role || "MM/Askep"}: ${linkedRea.Approved_Final_By_Name || linkedRea.Approved_MM_By})` : ""}`
      : "Belum ada pengajuan Realisasi dari ID Rencana ini"
  );

  document.getElementById("modal-detail-title").innerText = `Alur Status Pengajuan — ${plan.ID_Rencana}`;
  document.getElementById("modal-detail-body").innerHTML = `
    <p style="margin-bottom:12px;"><strong>Wilayah:</strong> ${plan.Mill_Code} — ${plan.Department} | <strong>Tanggal Lembur:</strong> ${plan.Tanggal_Lembur} | <strong>Personil:</strong> ${(plan.Details || []).length} Orang</p>
    ${plan.Reject_Reason ? `<div class="alert-error" style="margin-bottom:12px;"><strong>Alasan Penolakan:</strong> ${escapeHtml(plan.Reject_Reason)}</div>` : ""}
    <div class="stepper-box">${stepsHtml}</div>
  `;
  document.getElementById("modal-detail-actions").innerHTML = `
    <button class="btn btn-primary" onclick="openDetailModal('RENCANA', '${plan.ID_Rencana}')">🔍 Buka Rincian, Revisi &amp; Approval</button>
    <button class="btn btn-secondary" onclick="closeModal('modal-detail')">Tutup</button>
  `;
  document.getElementById("modal-detail")?.classList.remove("hidden");
};

window.renderRencanaList = function () {
  if (!hasPermission("rencana.view")) return;
  const dateVal = document.getElementById("filter-rencana-date")?.value || "";
  const statusVal = document.getElementById("filter-rencana-status")?.value || "ALL";
  const searchVal = (document.getElementById("global-search-input")?.value || "").toLowerCase();

  const filtered = allRencana
    .filter(item => {
      if (!canAccessMill(currentUser, item.Mill_Code)) return false;
      if (!canAccessDept(currentUser, item.Department)) return false;
      if (dateVal && item.Tanggal_Lembur !== dateVal) return false;
      if (statusVal === "PENDING" && !String(item.Status_Rencana).startsWith("Pending")) return false;
      if (statusVal === "APPROVED" && item.Status_Rencana !== "Approved MM") return false;
      if (statusVal === "REJECTED" && !String(item.Status_Rencana).startsWith("Rejected")) return false;
      if (searchVal) {
        const hay = `${item.ID_Rencana} ${item.Mill_Code} ${item.Department} ${(item.Details || []).map(d => `${d.EmployeeNo} ${d.Nama_Karyawan}`).join(" ")}`.toLowerCase();
        if (!hay.includes(searchVal)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.Created_At || "").localeCompare(String(a.Created_At || "")));

  renderRencanaDashboard(filtered);
};

document.getElementById("btn-open-rencana")?.addEventListener("click", () => {
  modalRencanaRows = [];
  const millSel = document.getElementById("rencana-mill");
  const deptSel = document.getElementById("rencana-dept");

  const allowedMills = parseAllowedMills(currentUser.Mill_Code);
  const availableMills = getUserAllowedMillCodes(currentUser, false);

  millSel.innerHTML = availableMills.map(m => `<option value="${m}">${m}</option>`).join("");
  millSel.disabled = availableMills.length === 1;

  window.onRencanaWilayahChange = function () {
    const isPersonaliaNonAdmin = isKeraniPersonalia(currentUser);
    const allowedDepartments = parseAllowedDepartments(currentUser.Department);
    const isAllDept = !isPersonaliaNonAdmin && allowedDepartments.includes("ALL");
    const availableDepts = isPersonaliaNonAdmin
      ? ["KANTOR"]
      : (isAllDept ? ALL_8_DEPARTMENTS : allowedDepartments);

    const prevDept = deptSel.value;
    deptSel.innerHTML = availableDepts.map(d => `<option value="${d}" ${d === prevDept ? "selected" : ""}>${d}</option>`).join("");
    deptSel.disabled = availableDepts.length === 1;

    const selectedMill = millSel.value.trim().toUpperCase();
    const selectedDept = deptSel.value.trim().toUpperCase();

    const eligible = masterEmployees
      .filter(e =>
        String(e.Mill_Code).toUpperCase() === selectedMill &&
        String(e.Department).toUpperCase() === selectedDept &&
        e.Status_Karyawan === "Aktif"
      )
      .sort((a, b) => String(a.Nama_Karyawan).localeCompare(String(b.Nama_Karyawan)));

    modalRencanaRows = eligible.map(emp => ({
      EmployeeNo: emp.EmployeeNo,
      Nama_Karyawan: emp.Nama_Karyawan,
      Position: emp.Position || "-",
      Code: emp.Code || "-",
      Status_Kerja: "HK",
      Sub_Cuti: "Cuti Tahunan",
      Jam_Mulai_Rencana: "00:00",
      Jam_Selesai_Rencana: "00:00",
      Total_Jam_Rencana: "00:00",
      Detail_Rencana_Pekerjaan: "",
      Detail_Rencana_Manual: "",
      Detail_Rencana_CT_Khusus: ""
    }));

    const countEl = document.getElementById("rencana-emp-count");
    if (countEl) countEl.innerText = modalRencanaRows.length;

    renderRencanaModalRows();
  };
const tglInput = document.getElementById("rencana-tanggal");
  tglInput.value = getTodayStr();
  tglInput.onchange = () => renderRencanaModalRows();
  window.onRencanaWilayahChange();
  document.getElementById("modal-rencana")?.classList.remove("hidden");
});

window.changeRencanaStatusKerja = function (idx, newStatus) {
  // Simpan seluruh input yang tampak sebelum status berubah dan tabel dirender ulang.
  syncRencanaDetailsFromDOM();
  const row = modalRencanaRows[idx];
  if (!row) return;

  const previousStatus = String(row.Status_Kerja || "HK").toUpperCase();
  if (previousStatus === "HK" || previousStatus === "LEMBUR") {
    row.Detail_Rencana_Manual = String(row.Detail_Rencana_Pekerjaan ?? row.Detail_Rencana_Manual ?? "");
  } else if (previousStatus === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") {
    row.Detail_Rencana_CT_Khusus = String(row.Detail_Rencana_Pekerjaan ?? row.Detail_Rencana_CT_Khusus ?? "");
  }

  const nextStatus = String(newStatus || "HK").toUpperCase();
  const tglRef = document.getElementById("rencana-tanggal")?.value || getTodayStr();
  const spInfo = getEmployeeSpAndLockStatus(row.EmployeeNo, tglRef);

  if (nextStatus === "LEMBUR" && spInfo.isOvertimeLocked) {
    alert(
      `⛔ AKSES LEMBUR TERKUNCI!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Status Sanksi: ${spInfo.activeLock.spLabel} (Kejadian Mangkir: ${formatDateDDMMYYYY(spInfo.activeLock.eventIso)})\n` +
      `Masa Kunci Lembur: ${formatDateDDMMYYYY(spInfo.activeLock.lockStartIso)} s/d ${formatDateDDMMYYYY(spInfo.activeLock.lockEndIso)}\n` +
      `Sisa Waktu Kunci: ${spInfo.remainingLockDays} hari lagi.\n\n` +
      `Karyawan hanya dapat dipilih HK atau status ketidakhadiran lainnya.`
    );
    row.Status_Kerja = "HK";
    restoreRencanaDetailForStatus(row);
    renderRencanaModalRows();
    return;
  }

  row.Status_Kerja = nextStatus;
  const q = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRef);
  if (nextStatus === "CT") {
    if (!row.Sub_Cuti) row.Sub_Cuti = "Cuti Tahunan";
    if (!q.hasTmk) {
      alert(`⚠️ PERINGATAN: Data TMK ${row.Nama_Karyawan} (${row.EmployeeNo}) belum terisi di Data_Master!`);
    } else if (!q.eligibleCt) {
      alert(`⚠️ PERINGATAN: ${row.Nama_Karyawan} belum genap masa kerja 1 tahun (TMK: ${q.tmkStr}). Kuota Cuti Tahunan masih 0 hari!`);
    } else if (q.ctRemaining <= 0 && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Tahunan") {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota Cuti Tahunan (CT) ${row.Nama_Karyawan} sudah 0 hari (Terpakai ${q.ctUsed}/${q.ctBudget} hari pada periode ${q.periodLabel})!`);
    }
    row.SP_Level = "";
  } else if (nextStatus === "ITD") {
    if (q.itdRemaining <= 0) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota ITD ${row.Nama_Karyawan} sudah 0 hari (Terpakai ${q.itdUsed}/${q.itdBudget} hari pada periode ${q.periodLabel})!`);
    }
    row.Sub_Cuti = "";
    row.SP_Level = "";
  } else if (nextStatus === "M") {
    row.Sub_Cuti = "";
    row.SP_Level = spInfo.nextSpLabelOnRef;
    const prevNote = spInfo.activeSp6Months
      ? `\nRiwayat Aktif: ${spInfo.activeSp6Months.spLabel} tgl ${formatDateDDMMYYYY(spInfo.activeSp6Months.eventIso)} (masih berlaku 6 bln s/d ${formatDateDDMMYYYY(spInfo.activeSp6Months.validUntilIso)}).`
      : "";
    alert(
      `⚠️ PERINGATAN MANGKIR (M) — WAJIB LAMPIRKAN ${row.SP_Level}!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})${prevNote}\n` +
      `Sanksi Otomatis: Kunci lembur selama ${spInfo.nextSpLevelOnRef} bulan setelah disetujui.`
    );
  } else {
    row.Sub_Cuti = "";
    row.SP_Level = "";
  }

  if (nextStatus === "LEMBUR") {
    row.Jam_Mulai_Rencana = "";
    row.Jam_Selesai_Rencana = "";
    row.Total_Jam_Rencana = "00:00";
  } else {
    row.Jam_Mulai_Rencana = "00:00";
    row.Jam_Selesai_Rencana = "00:00";
    row.Total_Jam_Rencana = "00:00";
  }

  // Status hanya mengubah teks yang ditampilkan. Nilai manual tetap disimpan terpisah.
  restoreRencanaDetailForStatus(row);
  renderRencanaModalRows();
};

window.changeRencanaSubCuti = function (idx, subVal) {
  syncRencanaDetailsFromDOM();
  const row = modalRencanaRows[idx];
  if (!row) return;
  if (String(row.Status_Kerja || "").toUpperCase() === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") {
    row.Detail_Rencana_CT_Khusus = String(row.Detail_Rencana_Pekerjaan ?? row.Detail_Rencana_CT_Khusus ?? "");
  }
  row.Sub_Cuti = normalizeSubCutiOption(subVal);
  if (row.Sub_Cuti === "Cuti Tahunan") {
    const tglRef = document.getElementById("rencana-tanggal")?.value || getTodayStr();
    const q = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRef);
    if (!q.eligibleCt || q.ctRemaining <= 0) {
      alert(`⚠️ PERINGATAN: Sisa kuota Cuti Tahunan ${row.Nama_Karyawan} adalah ${q.ctRemaining} hari (TMK: ${q.tmkStr}).`);
    }
  }
  restoreRencanaDetailForStatus(row);
  renderRencanaModalRows();
};

function renderRencanaModalRows() {
  const tbody = document.getElementById("rencana-detail-tbody");
  if (!tbody) return;
  const thJenisCuti = document.getElementById("th-rencana-jenis-cuti");
  const mill = document.getElementById("rencana-mill").value.trim().toUpperCase();
  const dept = document.getElementById("rencana-dept").value.trim().toUpperCase();
  const tglRef = document.getElementById("rencana-tanggal")?.value || getTodayStr();

  if (thJenisCuti) {
    thJenisCuti.style.display = "";
  }

  if (modalRencanaRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:#64748b;padding:16px;">Belum ada karyawan aktif pada Mill ${mill} - ${dept}.</td></tr>`;
    return;
  }

  tbody.innerHTML = modalRencanaRows.map((row, idx) => {
    const spInfo = getEmployeeSpAndLockStatus(row.EmployeeNo, tglRef);
    // Jika terkunci lemburnya, paksa turun ke HK jika sebelumnya LEMBUR
    if (spInfo.isOvertimeLocked && row.Status_Kerja === "LEMBUR") {
      row.Status_Kerja = "HK";
      row.Jam_Mulai_Rencana = "00:00";
      row.Jam_Selesai_Rencana = "00:00";
      row.Total_Jam_Rencana = "00:00";
    }

    const isLembur = row.Status_Kerja === "LEMBUR";
    const isCuti = row.Status_Kerja === "CT";
    const isItd = row.Status_Kerja === "ITD";
    const isMangkir = row.Status_Kerja === "M";
    const isDetailEditable = requiresMandatoryWorkDetail(row.Status_Kerja, row.Sub_Cuti);
    const safeDesc = escapeHtml(row.Detail_Rencana_Pekerjaan || "");
    const q = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRef);

    const statusOpts = STATUS_KERJA_OPTIONS.map(opt => {
      const lockDisabled = (opt.code === "LEMBUR" && spInfo.isOvertimeLocked) ? "disabled" : "";
      const lockSuffix = (opt.code === "LEMBUR" && spInfo.isOvertimeLocked) ? " 🔒 [Terkunci SP]" : "";
      return `<option value="${opt.code}" ${opt.code === row.Status_Kerja ? "selected" : ""} ${lockDisabled}>${opt.label}${lockSuffix}</option>`;
    }).join("");

    const ctColor = (!q.eligibleCt || q.ctRemaining <= 0) ? "#dc2626" : "#15803d";
    const itdColor = q.itdRemaining <= 0 ? "#dc2626" : "#0369a1";
    const quotaBadgeHtml = `
      <div style="font-size:0.72rem;line-height:1.35;margin-bottom:${isCuti ? "5px" : "0"};">
        <span style="color:${ctColor};font-weight:700;">CT: ${q.ctRemaining}/${q.ctBudget} hr</span> •
        <span style="color:${itdColor};font-weight:700;">ITD: ${q.itdRemaining}/${q.itdBudget} hr</span>
        <div style="color:#64748b;font-size:0.68rem;">TMK: ${q.tmkStr}</div>
      </div>
    `;

    const spCountdownBanner = spInfo.isOvertimeLocked
      ? `<div style="margin-top:4px;padding:4px 6px;background:#fef2f2;border:1px solid #fca5a5;border-radius:6px;font-size:0.7rem;color:#991b1b;font-weight:700;">
           🔒 Kunci Lembur ${spInfo.activeLock.spLabel}: Sisa <u>${spInfo.remainingLockDays} hari</u> (s/d ${formatDateDDMMYYYY(spInfo.activeLock.lockEndIso)})
         </div>`
      : (spInfo.activeSp6Months
        ? `<div style="margin-top:4px;font-size:0.69rem;color:#b45309;font-weight:600;">
             ⚠️ Aktif ${spInfo.activeSp6Months.spLabel} (berlaku s/d ${formatDateDDMMYYYY(spInfo.activeSp6Months.validUntilIso)})
           </div>`
        : "");

    const mangkirBanner = isMangkir
      ? `<div style="margin-top:4px;padding:3px 6px;background:#fee2e2;border-radius:5px;font-size:0.71rem;color:#b91c1c;font-weight:700;">
           📄 Wajib Lampirkan ${row.SP_Level || spInfo.nextSpLabelOnRef}
         </div>`
      : "";

    const warnBannerHtml = (isCuti && (!row.Sub_Cuti || row.Sub_Cuti === "Cuti Tahunan") && (!q.eligibleCt || q.ctRemaining <= 0))
      ? `<div style="font-size:0.7rem;color:#b91c1c;font-weight:700;margin-top:3px;">⚠️ Saldo Cuti Tahunan 0 hari!</div>`
      : (isItd && q.itdRemaining <= 0
        ? `<div style="font-size:0.7rem;color:#b91c1c;font-weight:700;margin-top:3px;">⚠️ Saldo ITD 0 hari!</div>`
        : "");

    const cutiCellHtml = `
      <td style="background:${isCuti ? "#fffbeb" : (isItd && q.itdRemaining <= 0 ? "#fef2f2" : "transparent")};">
        ${quotaBadgeHtml}
        ${isCuti ? `
          <select style="width:100%;background:#fef3c7;border-color:#f59e0b;font-weight:600;color:#78350f;font-size:0.78rem;" onchange="changeRencanaSubCuti(${idx}, this.value)">
            ${CUTI_SUB_OPTIONS.map(c => `<option value="${c}" ${c === row.Sub_Cuti ? "selected" : ""}>${c}</option>`).join("")}
          </select>
        ` : ""}
        ${warnBannerHtml}
        ${mangkirBanner}
      </td>
    `;

    let descPlaceholder = "Wajib isi keterangan kerja...";
    if (row.Status_Kerja === "LEMBUR") descPlaceholder = "Wajib isi uraian pekerjaan lembur...";
    else if (isCuti && row.Sub_Cuti === "Cuti Khusus") descPlaceholder = "Wajib isi alasan Cuti Khusus...";

    const keteranganCellHtml = isDetailEditable
      ? `<input type="text" class="rencana-desc-input" data-idx="${idx}" data-rencana-detail-idx="${idx}" data-employee-no="${escapeHtml(row.EmployeeNo || "")}" data-status-at-render="${escapeHtml(row.Status_Kerja || "HK")}" data-subcuti-at-render="${escapeHtml(row.Sub_Cuti || "")}" style="min-width:250px;" placeholder="${descPlaceholder}" value="${safeDesc}" oninput="onRencanaDetailInput(${idx}, this.value)" onblur="onRencanaDetailInput(${idx}, this.value)" />`
      : `<input type="text" class="rencana-desc-input" data-idx="${idx}" data-rencana-detail-idx="${idx}" data-employee-no="${escapeHtml(row.EmployeeNo || "")}" data-status-at-render="${escapeHtml(row.Status_Kerja || "HK")}" data-subcuti-at-render="${escapeHtml(row.Sub_Cuti || "")}" style="min-width:250px;background:#f1f5f9;font-weight:600;color:#334155;" value="${safeDesc}" readonly />`;

    return `
      <tr style="${isLembur ? "background:#eff6ff;" : (isCuti ? "background:#fffdf5;" : (isMangkir ? "background:#fff1f2;" : ""))}">
        <td>${idx + 1}</td>
        <td><strong>${row.EmployeeNo}</strong></td>
        <td><strong>${row.Nama_Karyawan}</strong><br><small style="color:#64748b;">${row.Position}</small>${spCountdownBanner}</td>
        <td>
          <select style="width:100%;font-weight:600;" onchange="changeRencanaStatusKerja(${idx}, this.value)">${statusOpts}</select>
        </td>
        ${cutiCellHtml}
        <td>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__"
            value="${isLembur ? (row.Jam_Mulai_Rencana === "00:00" ? "" : row.Jam_Mulai_Rencana) : "00:00"}"
            ${!isLembur ? "disabled style='width:82px;text-align:center;background:#e2e8f0;color:#64748b;'" : "style='width:82px;text-align:center;font-weight:700;letter-spacing:1px;'"}
            onfocus="this.select()"
            oninput="handleQuickTimeMask(this)"
            onblur="finalizeQuickTime(this, ${idx}, 'Jam_Mulai_Rencana')" />
        </td>
        <td>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__"
            value="${isLembur ? (row.Jam_Selesai_Rencana === "00:00" ? "" : row.Jam_Selesai_Rencana) : "00:00"}"
            ${!isLembur ? "disabled style='width:82px;text-align:center;background:#e2e8f0;color:#64748b;'" : "style='width:82px;text-align:center;font-weight:700;letter-spacing:1px;'"}
            onfocus="this.select()"
            oninput="handleQuickTimeMask(this)"
            onblur="finalizeQuickTime(this, ${idx}, 'Jam_Selesai_Rencana')" />
        </td>
        <td><strong>${row.Total_Jam_Rencana}</strong></td>
        <td>${keteranganCellHtml}</td>
      </tr>
    `;
  }).join("");
}

window.updateRencanaTime = function (idx, field, val) {
  modalRencanaRows[idx][field] = val;
  modalRencanaRows[idx].Total_Jam_Rencana = calcDurationHHMM(
    modalRencanaRows[idx].Jam_Mulai_Rencana,
    modalRencanaRows[idx].Jam_Selesai_Rencana
  );
  renderRencanaModalRows();
};

document.getElementById("form-rencana")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("rencana.create")) return;
  if (modalRencanaRows.length === 0) {
    alert("Tidak ada karyawan aktif pada departemen ini!");
    return;
  }

  syncRencanaDetailsFromDOM();
  document.querySelectorAll(".rencana-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && modalRencanaRows[i]) {
      const row = modalRencanaRows[i];
      row.Detail_Rencana_Pekerjaan = String(inp.value ?? "").trim();
      const st = String(row.Status_Kerja || "HK").toUpperCase();
      if (st === "HK" || st === "LEMBUR") row.Detail_Rencana_Manual = row.Detail_Rencana_Pekerjaan;
      else if (st === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") row.Detail_Rencana_CT_Khusus = row.Detail_Rencana_Pekerjaan;
    }
  });

  for (const r of modalRencanaRows) {
    if (r.Status_Kerja === "LEMBUR") {
      if (!isValidTimeHHMM(r.Jam_Mulai_Rencana) || !isValidTimeHHMM(r.Jam_Selesai_Rencana) || r.Total_Jam_Rencana === "00:00") {
        alert(`Jam Mulai & Selesai lembur wajib diisi valid untuk ${r.Nama_Karyawan}!`);
        return;
      }
    }
    if (requiresMandatoryWorkDetail(r.Status_Kerja, r.Sub_Cuti) && !String(r.Detail_Rencana_Pekerjaan || "").trim()) {
      const labelJenis = r.Status_Kerja === "CT" ? "Cuti Khusus" : r.Status_Kerja;
      alert(`Detail Pekerjaan / Keterangan wajib diisi untuk ${r.Nama_Karyawan} (Status: ${labelJenis})!`);
      return;
    }
  }

  const tanggal = document.getElementById("rencana-tanggal").value;
  const mill = document.getElementById("rencana-mill").value.trim().toUpperCase();
  const dept = document.getElementById("rencana-dept").value.trim().toUpperCase();
  if (!requirePermission("rencana.create", "Anda tidak memiliki izin membuat Rencana untuk Mill / Department ini.", { mill, department: dept })) return;
  const idRencana = `PLN-${mill}-${tanggal.replaceAll("-", "")}-${Date.now().toString().slice(-4)}`;
  const initialStatus = getInitialPendingStatus(dept);

  await set(ref(db, `Rencana_Lembur/${idRencana}`), {
    ID_Rencana: idRencana,
    Tanggal_Lembur: tanggal,
    Mill_Code: mill,
    Department: dept,
    Created_By: currentUser.User_ID,
    Created_By_Name: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
    Created_At: new Date().toISOString(),
    Status_Rencana: initialStatus,
    Details: modalRencanaRows
  });

  window.closeModal("modal-rencana");
  await refreshAllData();
  alert(`Rencana ${idRencana} (${modalRencanaRows.length} karyawan aktif) berhasil dibuat dengan status "${initialStatus}"!`);
});

// =========================================================================
// 8. VIEW B: REALISASI LEMBUR (KARTU OTOMATIS DARI APPROVED MM)
// =========================================================================
window.unlockLateRealisasi = async function (idRencana) {
  const plan = allRencana.find(p => p.ID_Rencana === idRencana);
  if (!plan) return;
  if (!requirePermission("realisasi.unlock_late", "Izin membuka kunci Realisasi belum diberikan untuk Mill / Department ini.", { mill: plan.Mill_Code, department: plan.Department })) return;
  const alasan = prompt(`Masukkan keterangan / alasan membuka kunci Realisasi terlambat untuk ${idRencana} (Wajib diisi):`);
  if (alasan === null) return;
  const cleanAlasan = String(alasan).trim();
  if (!cleanAlasan) {
    alert("Keterangan alasan buka kunci wajib diisi!");
    return;
  }

  try {
    const unlockedBy = `${currentUser.Nama_Lengkap || currentUser.User_ID} (${currentUser.Role})`;
    const nowStr = new Date().toLocaleString("id-ID");
    const payload = {
      Realisasi_Unlocked: true,
      Unlock_Reason: cleanAlasan,
      Unlocked_By: unlockedBy,
      Unlocked_At: nowStr
    };
    await update(ref(db, `Rencana_Lembur/${idRencana}`), payload);
    const planObj = allRencana.find(p => p.ID_Rencana === idRencana);
    if (planObj) Object.assign(planObj, payload);

    alert(`Realisasi untuk ${idRencana} berhasil dibuka kuncinya!`);
    renderReadyForRealisasiCards();
  } catch (err) {
    console.error("Gagal unlock realisasi:", err);
    alert("Gagal membuka kunci: " + err.message);
  }
};

function renderReadyForRealisasiCards() {
  const sec = document.getElementById("ready-for-realisasi-section");
  const container = document.getElementById("ready-for-realisasi-cards");
  if (!sec || !container) return;

  const canView = hasPermission("realisasi.create") || hasPermission("realisasi.unlock_late");
  if (!canView) {
    sec.classList.add("hidden");
    return;
  }

  const readyPlans = allRencana
    .filter(p =>
      p.Status_Rencana === "Approved MM" &&
      canAccessMill(currentUser, p.Mill_Code) &&
      canAccessDept(currentUser, p.Department) &&
      (hasPermission("realisasi.create", { mill: p.Mill_Code, department: p.Department }) || hasPermission("realisasi.unlock_late", { mill: p.Mill_Code, department: p.Department })) &&
      !allRealisasi.some(r => r.ID_Rencana === p.ID_Rencana && !String(r.Status_Realisasi).startsWith("Rejected"))
    )
    .sort((a, b) => String(b.Updated_At || b.Created_At || "").localeCompare(String(a.Updated_At || a.Created_At || "")));

  if (readyPlans.length === 0) {
    sec.classList.add("hidden");
    return;
  }

  sec.classList.remove("hidden");
  container.innerHTML = readyPlans.map(p => {
    const lemburCount = (p.Details || []).filter(d => d.Status_Kerja === "LEMBUR").length;
    const isLate = isPastPjDeadline(p.Tanggal_Lembur);
    const isUnlocked = Boolean(p.Realisasi_Unlocked);
    const canUnlockBtn = isLate && !isUnlocked && hasPermission("realisasi.unlock_late", { mill: p.Mill_Code, department: p.Department });
    const isLockedForPj = isLate && !isUnlocked && !canUnlockBtn && hasPermission("realisasi.create", { mill: p.Mill_Code, department: p.Department });

    const borderCol = isLockedForPj ? "#ef4444" : (isUnlocked ? "#f59e0b" : "#3b82f6");
    const bgCol = isLockedForPj ? "#fef2f2" : "#ffffff";
    const pillHtml = isLockedForPj
      ? `<span class="role-pill" style="background:#fee2e2;color:#b91c1c;">TERLAMBAT (Lewat H+1 09:00)</span>`
      : (isUnlocked
        ? `<span class="role-pill" style="background:#fef3c7;color:#92400e;">🔓 Dibuka Payroll</span>`
        : `<span class="role-pill" style="background:#dcfce7;color:#166534;">Approved MM</span>`);

    const noteHtml = isLockedForPj
      ? `<p style="margin:6px 0 0;font-size:0.8rem;color:#b91c1c;font-weight:600;">⚠️ Terlambat mengajukan Realisasi — Hubungi Payroll untuk membuka kunci.</p>`
      : (isUnlocked
        ? `<p style="margin:6px 0 0;font-size:0.8rem;color:#92400e;"><strong>Alasan Unlock (${escapeHtml(p.Unlocked_By || "Payroll")}):</strong> ${escapeHtml(p.Unlock_Reason || "-")}</p>`
        : "");

    let actionBtnHtml = "";
    if (canUnlockBtn) {
      actionBtnHtml = `<button type="button" class="btn btn-sm btn-warning btn-block" onclick="event.stopPropagation(); unlockLateRealisasi('${p.ID_Rencana}')">🔓 Unlock Realisasi (Isi Keterangan)</button>`;
    } else if (isLockedForPj) {
      actionBtnHtml = `<button type="button" class="btn btn-sm btn-block" style="background:#e2e8f0;color:#64748b;cursor:not-allowed;" disabled>🔒 Terkunci — Hubungi Payroll</button>`;
    } else {
      actionBtnHtml = `<span class="btn btn-sm btn-primary btn-block">✏️ Klik untuk Lanjut Isi Realisasi Lembur</span>`;
    }

    const cardClickAttr = isLockedForPj ? "" : `onclick="openRealisasiModalForPlan('${p.ID_Rencana}')"`;
    const cursorStyle = isLockedForPj ? "default" : "pointer";

    return `
      <div class="panel-box" style="cursor:${cursorStyle};border:2px solid ${borderCol};background:${bgCol};transition:0.15s;" ${cardClickAttr}>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:6px;flex-wrap:wrap;">
          <strong style="color:#1d4ed8;">📋 ${p.ID_Rencana}</strong>
          ${pillHtml}
        </div>
        <p style="margin:3px 0;font-size:0.85rem;"><strong>${p.Mill_Code}</strong> - ${p.Department} | <strong>Tgl Lembur:</strong> ${p.Tanggal_Lembur}</p>
        <p style="margin:3px 0;font-size:0.82rem;color:#475569;">Total Roster: <strong>${(p.Details || []).length} Orang</strong> (Lembur: ${lemburCount})</p>
        ${noteHtml}
        <div style="margin-top:10px;">
          ${actionBtnHtml}
        </div>
      </div>
    `;
  }).join("");
}

window.openRealisasiModalForPlan = function (idPlan) {
  if (!requirePermission("realisasi.create")) return;
  const sel = document.getElementById("realisasi-pilih-rencana");
  const eligible = allRencana.filter(p =>
    p.Status_Rencana === "Approved MM" &&
    canAccessMill(currentUser, p.Mill_Code) &&
    canAccessDept(currentUser, p.Department) &&
    hasPermission("realisasi.create", { mill: p.Mill_Code, department: p.Department })
  );

  if (eligible.length === 0) {
    alert("Belum ada Rencana Lembur berstatus 'Approved MM' yang dapat direalisasikan.");
    return;
  }

  sel.innerHTML = eligible.map(p =>
    `<option value="${p.ID_Rencana}" ${p.ID_Rencana === idPlan ? "selected" : ""}>${p.ID_Rencana} | Tgl Kerja: ${p.Tanggal_Lembur} | ${p.Mill_Code} - ${p.Department}</option>`
  ).join("");

  const targetId = idPlan && eligible.some(x => x.ID_Rencana === idPlan) ? idPlan : eligible[0].ID_Rencana;
  populateRealisasiFromPlan(targetId);
  document.getElementById("modal-realisasi")?.classList.remove("hidden");
};

window.renderRealisasiList = function () {
  if (!hasPermission("realisasi.view")) return;
  renderReadyForRealisasiCards();

  const container = document.getElementById("realisasi-list-container");
  if (!container) return;

  const dateVal = document.getElementById("filter-realisasi-date")?.value || "";
  const statusVal = document.getElementById("filter-realisasi-status")?.value || "ALL";

  const filtered = allRealisasi
    .filter(item => {
      if (!canAccessMill(currentUser, item.Mill_Code)) return false;
      if (!canAccessDept(currentUser, item.Department)) return false;
      if (dateVal && item.Tanggal_Lembur !== dateVal) return false;
      if (statusVal === "PENDING" && !String(item.Status_Realisasi).startsWith("Pending")) return false;
      if (statusVal === "APPROVED" && item.Status_Realisasi !== "Approved Final") return false;
      if (statusVal === "REJECTED" && !String(item.Status_Realisasi).startsWith("Rejected")) return false;
      return true;
    })
    .sort((a, b) => String(b.Created_At || "").localeCompare(String(a.Created_At || "")));

  if (filtered.length === 0) {
    container.innerHTML = `<div class="panel-box" style="grid-column:1/-1;text-align:center;color:#64748b;">Tidak ada pengajuan Realisasi Lembur pada filter ini.</div>`;
    return;
  }

  container.innerHTML = filtered.map(item => `
    <div class="panel-box">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px;flex-wrap:wrap;">
        <strong>${item.ID_Realisasi}</strong>
        <span class="role-pill">${item.Status_Realisasi}</span>
      </div>
      <p style="margin:4px 0;font-size:0.86rem;"><strong>Ref Rencana:</strong> ${item.ID_Rencana}</p>
      <p style="margin:4px 0;font-size:0.86rem;"><strong>Wilayah:</strong> ${item.Mill_Code} — ${item.Department} | <strong>Tgl Lembur:</strong> ${item.Tanggal_Lembur}</p>
      ${isOlahShiftNphDept(item.Department) ? `<p style="margin:4px 0;font-size:12px;color:#0369a1;"><strong>Olah:</strong> ${item.Jam_Mulai_Olah}-${item.Jam_Selesai_Olah} (${item.Jam_Operasional}) | <strong>Olah TBS:</strong> ${formatOlahTbsDisplay(item.Olah_TBS_Kg)} | <strong>Shift:</strong> ${item.Jam_Mulai_Shift}-${item.Jam_Selesai_Shift} | <strong>NPH:</strong> ${item.Status_NPH} (${item.Total_Jam_NPH})</p>` : ""}
      ${isBreakdownDept(item.Department) ? `<p style="margin:4px 0;font-size:12px;color:#b45309;"><strong>Break Down:</strong> ${item.Status_Breakdown || "Tidak Ada Break Down"}${item.Status_Breakdown === "Ada Break Down" ? ` (${item.Jam_Mulai_Breakdown || "00:00"}-${item.Jam_Selesai_Breakdown || "00:00"} | ${item.Total_Jam_Breakdown || "00:00"})` : ""}</p>` : ""}
      <div style="margin-top:12px;">
        <button class="btn btn-sm btn-primary" onclick="openDetailModal('REALISASI', '${item.ID_Realisasi}')">🔍 Buka Detail, Revisi &amp; Approval</button>
      </div>
    </div>
  `).join("");
};

document.getElementById("btn-open-realisasi")?.addEventListener("click", () => {
  window.openRealisasiModalForPlan(null);
});

document.getElementById("realisasi-pilih-rencana")?.addEventListener("change", (e) => {
  populateRealisasiFromPlan(e.target.value);
});

window.recalcOlahAndNph = function () {
  const mOlah = document.getElementById("rea-mulai-olah")?.value || "";
  const sOlah = document.getElementById("rea-selesai-olah")?.value || "";
  const opEl = document.getElementById("rea-jam-operasional");
  if (opEl) {
    opEl.value = (isValidTimeHHMM(mOlah) && isValidTimeHHMM(sOlah)) ? calcDurationHHMM(mOlah, sOlah) : "";
  }

  const stNph = document.getElementById("rea-status-nph")?.value || "Tidak Ada NPH";
  const totNphEl = document.getElementById("rea-total-nph");
  if (totNphEl) {
    if (stNph === "Ada NPH") {
      const mNph = document.getElementById("rea-mulai-nph")?.value || "";
      const sNph = document.getElementById("rea-selesai-nph")?.value || "";
      totNphEl.value = (isValidTimeHHMM(mNph) && isValidTimeHHMM(sNph)) ? calcDurationHHMM(mNph, sNph) : "";
    } else {
      totNphEl.value = "00:00";
    }
  }

  const stBd = document.getElementById("rea-status-breakdown")?.value || "Tidak Ada Break Down";
  const totBdEl = document.getElementById("rea-total-breakdown");
  if (totBdEl) {
    if (stBd === "Ada Break Down") {
      const mBd = document.getElementById("rea-mulai-breakdown")?.value || "";
      const sBd = document.getElementById("rea-selesai-breakdown")?.value || "";
      totBdEl.value = (isValidTimeHHMM(mBd) && isValidTimeHHMM(sBd)) ? calcDurationHHMM(mBd, sBd) : "";
    } else {
      totBdEl.value = "00:00";
    }
  }
};

window.toggleNphInputs = function () {
  const isAda = document.getElementById("rea-status-nph").value === "Ada NPH";
  document.querySelectorAll(".nph-time-field").forEach(el => el.classList.toggle("hidden", !isAda));
  if (!isAda) {
    document.getElementById("rea-mulai-nph").value = "";
    document.getElementById("rea-selesai-nph").value = "";
  }
  window.recalcOlahAndNph();
};

window.toggleBreakdownInputs = function () {
  const isAda = document.getElementById("rea-status-breakdown")?.value === "Ada Break Down";
  document.querySelectorAll(".breakdown-time-field").forEach(el => el.classList.toggle("hidden", !isAda));
  if (!isAda) {
    const mBd = document.getElementById("rea-mulai-breakdown");
    const sBd = document.getElementById("rea-selesai-breakdown");
    if (mBd) mBd.value = "";
    if (sBd) sBd.value = "";
  }
  window.recalcOlahAndNph();
};

function populateRealisasiFromPlan(idPlan) {
  const plan = allRencana.find(p => p.ID_Rencana === idPlan);
  if (!plan) return;

  document.getElementById("realisasi-tanggal").value = plan.Tanggal_Lembur;
  const latePj = isPastPjDeadline(plan.Tanggal_Lembur);
  const isUnlocked = Boolean(plan.Realisasi_Unlocked);
  const cutoffEl = document.getElementById("realisasi-cutoff-info");
  const btnSub = document.getElementById("btn-submit-realisasi");

  if (latePj && !isUnlocked && !hasPermission("realisasi.unlock_late", { mill: plan.Mill_Code, department: plan.Department })) {
    cutoffEl.value = "TERKUNCI (Batas PJ Lewat H+1 Pukul 09:00 — Hubungi Payroll)";
    btnSub.disabled = true;
  } else if (latePj && isUnlocked) {
    cutoffEl.value = `DIBUKA PAYROLL (${plan.Unlock_Reason || "-"})`;
    btnSub.disabled = false;
  } else {
    cutoffEl.value = "AMAN (Sebelum Batas PJ H+1 Pukul 09:00)";
    btnSub.disabled = false;
  }

  const showOlahPanel = isOlahShiftNphDept(plan.Department);
  document.getElementById("panel-olah-shift-nph")?.classList.toggle("hidden", !showOlahPanel);
  if (showOlahPanel) {
    document.getElementById("rea-mulai-olah").value = "";
    document.getElementById("rea-selesai-olah").value = "";
    document.getElementById("rea-jam-operasional").value = "";
    const olahTbsEl = document.getElementById("rea-olah-tbs");
    if (olahTbsEl) olahTbsEl.value = "";
    document.getElementById("rea-mulai-shift").value = "";
    document.getElementById("rea-selesai-shift").value = "";
    document.getElementById("rea-status-nph").value = "Tidak Ada NPH";
    document.getElementById("rea-mulai-nph").value = "";
    document.getElementById("rea-selesai-nph").value = "";
    window.toggleNphInputs();
  }

  const showBreakdownPanel = isBreakdownDept(plan.Department);
  document.getElementById("panel-breakdown")?.classList.toggle("hidden", !showBreakdownPanel);
  if (showBreakdownPanel) {
    const stBdEl = document.getElementById("rea-status-breakdown");
    if (stBdEl) stBdEl.value = "Tidak Ada Break Down";
    const mBdEl = document.getElementById("rea-mulai-breakdown");
    const sBdEl = document.getElementById("rea-selesai-breakdown");
    if (mBdEl) mBdEl.value = "";
    if (sBdEl) sBdEl.value = "";
    window.toggleBreakdownInputs();
  }

  // Setiap pembukaan Rencana mendapat token baru. Snapshot dari modal lama tidak boleh
  // menimpa isi Rencana yang baru dibuka, meskipun index karyawan kebetulan sama.
  modalRealisasiSessionKey = `${String(plan.ID_Rencana || "RENCANA")}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  modalRealisasiRows = (plan.Details || []).map(d => {
    const st = d.Status_Kerja || "LEMBUR";
    const isRejected = d.Row_Approval === "Rejected";
    const isNonLembur = st !== "LEMBUR" || isRejected;
    const latestDesc = String(d.Detail_Rencana_Pekerjaan || getDefaultDescByStatus(st)).trim();
    const subCuti = normalizeSubCutiOption(d.Sub_Cuti || "Cuti Tahunan");
    const initialDesc = isRejected ? "Ditolak pada Rencana" : latestDesc;
    const manualFromPlan = String(d.Detail_Rencana_Manual ?? ((st === "HK" || st === "LEMBUR") ? latestDesc : ""));
    const initialRealisasiDetail = isRejected
      ? "Ditolak pada Rencana"
      : ((st === "HK" || st === "LEMBUR")
          ? manualFromPlan
          : (st === "CT" && subCuti === "Cuti Khusus"
              ? String(d.Detail_Rencana_CT_Khusus || d.Detail_Realisasi_CT_Khusus || "")
              : getDefaultDescByStatus(st, subCuti, d.SP_Level || "SP 1")));
    return {
      ...d,
      Status_Rencana: st,
      Status_Kerja: st,
      Sub_Cuti: subCuti,
      Detail_Rencana_Pekerjaan: latestDesc,
      Detail_Rencana_Manual: manualFromPlan,
      Jam_Mulai_Realisasi: isNonLembur ? "00:00" : d.Jam_Mulai_Rencana,
      Jam_Selesai_Realisasi: isNonLembur ? "00:00" : d.Jam_Selesai_Rencana,
      // Additional hanya dapat dibuat pada Form Realisasi, tidak diwarisi dari Rencana.
      Addtitional_Mulai: "00:00",
      Addtitional_Selesai: "00:00",
      Total_Jam_Realisasi: isNonLembur ? "00:00" : d.Total_Jam_Rencana,
      Detail_Realisasi_Pekerjaan: initialRealisasiDetail,
      Detail_Realisasi_Manual: String(d.Detail_Realisasi_Manual || manualFromPlan || ""),
      Detail_Realisasi_CT_Khusus: String(d.Detail_Realisasi_CT_Khusus || d.Detail_Rencana_CT_Khusus || ""),
      Additional_Expanded: false,
      Row_Approval: isRejected ? "Rejected" : "Pending"
    };
  });

  renderRealisasiModalRows();
}

window.onRealisasiStatusChange = function (idx, newStatus) {
  // Simpan nilai semua input saat ini sebelum status apa pun memicu render ulang.
  syncRealisasiDetailsFromDOM();
  const row = modalRealisasiRows[idx];
  if (!row) return;

  rememberManualRealisasiDetail(row);
  if (!row.Status_Rencana) row.Status_Rencana = row.Status_Kerja || "LEMBUR";

  const nextSt = String(newStatus || "LEMBUR").toUpperCase();
  const previousStatus = String(row.Status_Kerja || "LEMBUR").toUpperCase();
  const tglRea = document.getElementById("realisasi-tanggal")?.value || getTodayStr();
  const spInfo = getEmployeeSpAndLockStatus(row.EmployeeNo, tglRea);

  if (nextSt === "LEMBUR" && spInfo.isOvertimeLocked) {
    alert(
      `⛔ AKSES LEMBUR TERKUNCI!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Status Sanksi: ${spInfo.activeLock.spLabel} • Sisa Kunci: ${spInfo.remainingLockDays} hari (s/d ${formatDateDDMMYYYY(spInfo.activeLock.lockEndIso)}).`
    );
    row.Status_Kerja = "HK";
    row.Detail_Realisasi_Pekerjaan = String(row.Detail_Realisasi_Manual || "");
    renderRealisasiModalRows();
    return;
  }

  row.Status_Kerja = nextSt;
  const qRea = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRea);

  if (nextSt === "CT") {
    row.Sub_Cuti = normalizeSubCutiOption(row.Sub_Cuti || "Cuti Tahunan");
    row.SP_Level = "";
    if (row.Sub_Cuti === "Cuti Tahunan" && (!qRea.eligibleCt || qRea.ctRemaining <= 0)) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota Cuti Tahunan ${row.Nama_Karyawan} sudah 0 hari (TMK: ${qRea.tmkStr})!`);
    }
    row.Detail_Realisasi_Pekerjaan = row.Sub_Cuti === "Cuti Khusus"
      ? (row.Detail_Realisasi_CT_Khusus || "")
      : `Batal lembur - ${getDefaultDescByStatus("CT", row.Sub_Cuti)}`;
  } else if (nextSt === "M") {
    row.Sub_Cuti = "";
    row.SP_Level = spInfo.nextSpLabelOnRef;
    row.Detail_Realisasi_Pekerjaan = getDefaultDescByStatus("M", "Cuti Tahunan", row.SP_Level);
    alert(
      `⚠️ PERINGATAN MANGKIR (M) — WAJIB LAMPIRKAN ${row.SP_Level}!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Kunci lembur otomatis selama ${spInfo.nextSpLevelOnRef} bulan setelah disetujui.`
    );
  } else if (["S", "ITD", "P1"].includes(nextSt)) {
    row.Sub_Cuti = "";
    row.SP_Level = "";
    row.Detail_Realisasi_Pekerjaan = getDefaultDescByStatus(nextSt);
    if (nextSt === "ITD" && qRea.itdRemaining <= 0) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota ITD ${row.Nama_Karyawan} sudah 0 hari (TMK: ${qRea.tmkStr})!`);
    }
  } else if (nextSt === "HK" || nextSt === "LEMBUR") {
    row.Sub_Cuti = "";
    row.SP_Level = "";
    // HK dan LEMBUR memakai satu detail manual yang melekat pada karyawan.
    row.Detail_Realisasi_Pekerjaan = String(row.Detail_Realisasi_Manual || "");
  }

  if (nextSt !== "LEMBUR") {
    row.Jam_Mulai_Realisasi = "00:00";
    row.Jam_Selesai_Realisasi = "00:00";
    row.Total_Jam_Realisasi = "00:00";
  } else {
    if (previousStatus !== "LEMBUR" || row.Jam_Mulai_Realisasi === "00:00") {
      row.Jam_Mulai_Realisasi = row.Jam_Mulai_Rencana && row.Jam_Mulai_Rencana !== "00:00" ? row.Jam_Mulai_Rencana : "00:00";
    }
    if (previousStatus !== "LEMBUR" || row.Jam_Selesai_Realisasi === "00:00") {
      row.Jam_Selesai_Realisasi = row.Jam_Selesai_Rencana && row.Jam_Selesai_Rencana !== "00:00" ? row.Jam_Selesai_Rencana : "00:00";
    }
    if (row.Addtitional_Mulai === undefined) row.Addtitional_Mulai = "00:00";
    if (row.Addtitional_Selesai === undefined) row.Addtitional_Selesai = "00:00";
    row.Total_Jam_Realisasi = calculateRealisasiTotal(row);
  }

  if (nextSt === "HK" || nextSt === "LEMBUR") {
    row.Detail_Realisasi_Manual = String(row.Detail_Realisasi_Pekerjaan || "");
  }
  renderRealisasiModalRows();
};

window.onRealisasiSubCutiChange = function (idx, newSub) {
  // Detail karyawan lain juga diamankan sebelum dropdown CT merender ulang tabel.
  syncRealisasiDetailsFromDOM();
  const row = modalRealisasiRows[idx];
  if (!row) return;
  rememberManualRealisasiDetail(row);
  row.Sub_Cuti = normalizeSubCutiOption(newSub);
  if (row.Sub_Cuti === "Cuti Khusus") {
    row.Detail_Realisasi_Pekerjaan = row.Detail_Realisasi_CT_Khusus || "";
  } else {
    row.Detail_Realisasi_Pekerjaan = `Batal lembur - ${getDefaultDescByStatus("CT", row.Sub_Cuti)}`;
  }
  renderRealisasiModalRows();
};

window.toggleAdditionalLembur = function (idx) {
  const row = modalRealisasiRows[idx];
  if (!row || String(row.Status_Kerja || "").toUpperCase() !== "LEMBUR") return;
  row.Additional_Expanded = !row.Additional_Expanded;
  if (row.Addtitional_Mulai === undefined) row.Addtitional_Mulai = "00:00";
  if (row.Addtitional_Selesai === undefined) row.Addtitional_Selesai = "00:00";
  row.Total_Jam_Realisasi = calculateRealisasiTotal(row);
  renderRealisasiModalRows();
};

function renderRealisasiModalRows() {
  const tbody = document.getElementById("realisasi-detail-tbody");
  if (!tbody) return;
  // Simpan seluruh draft input saat ini sebelum tbody diganti. Token + EmployeeNo
  // mencegah data modal sebelumnya atau row lain salah ditempelkan.
  syncRealisasiDetailsFromDOM();
  ensureRealisasiDetailInputListener(tbody);
  const tglRea = document.getElementById("realisasi-tanggal")?.value || getTodayStr();

  tbody.innerHTML = modalRealisasiRows.map((r, idx) => {
    const spInfo = getEmployeeSpAndLockStatus(r.EmployeeNo, tglRea);
    if (spInfo.isOvertimeLocked && String(r.Status_Kerja || "").toUpperCase() === "LEMBUR") {
      r.Status_Kerja = "HK";
      r.Jam_Mulai_Realisasi = "00:00";
      r.Jam_Selesai_Realisasi = "00:00";
      r.Total_Jam_Realisasi = "00:00";
      r.Detail_Realisasi_Pekerjaan = "Batal lembur - Terkunci SP";
    }

    const planSt = String(r.Status_Rencana || r.Status_Kerja || "LEMBUR").toUpperCase();
    const st = String(r.Status_Kerja || "LEMBUR").toUpperCase();
    const isNonLembur = st !== "LEMBUR";
    const isRevised = planSt !== st;
    const isDetailEditable = requiresMandatoryWorkDetail(st, r.Sub_Cuti);
    const safeDesc = escapeHtml(r.Detail_Realisasi_Pekerjaan || "");

    const statusOptionsHtml = STATUS_KERJA_OPTIONS.map(opt => {
      const lockDisabled = (opt.code === "LEMBUR" && spInfo.isOvertimeLocked) ? "disabled" : "";
      const lockSuffix = (opt.code === "LEMBUR" && spInfo.isOvertimeLocked) ? " 🔒" : "";
      return `<option value="${opt.code}" ${st === opt.code ? "selected" : ""} ${lockDisabled}>${opt.label}${lockSuffix}</option>`;
    }).join("");

    r.Sub_Cuti = normalizeSubCutiOption(r.Sub_Cuti || "Cuti Tahunan");
    const subCutiHtml = st === "CT"
      ? `<select style="display:block;width:100%;max-width:210px;margin-top:5px;padding:4px 6px;font-size:0.8rem;" onchange="onRealisasiSubCutiChange(${idx}, this.value)">
          ${CUTI_SUB_OPTIONS.map(c => `<option value="${c}" ${r.Sub_Cuti === c ? "selected" : ""}>${c}</option>`).join("")}
        </select>`
      : "";

    const spBadgeRea = spInfo.isOvertimeLocked
      ? `<div style="font-size:0.69rem;color:#991b1b;font-weight:700;margin-top:3px;">🔒 Kunci ${spInfo.activeLock.spLabel}: sisa ${spInfo.remainingLockDays} hr</div>`
      : (st === "M"
        ? `<div style="font-size:0.69rem;color:#b91c1c;font-weight:700;margin-top:3px;">📄 Wajib ${r.SP_Level || spInfo.nextSpLabelOnRef}</div>`
        : "");

    const revisiBadgeHtml = isRevised
      ? `<div style="font-size:0.72rem;color:#b45309;font-weight:600;margin-top:3px;">Revisi: ${planSt} → ${st}</div>`
      : `<div style="font-size:0.7rem;color:#64748b;margin-top:2px;">Rencana: ${planSt}</div>`;

    return `
      <tr>
      <td><strong>${r.EmployeeNo}</strong></td>
      <td>${r.Nama_Karyawan} <small style="color:#64748b;">(${escapeHtml(getEmployeeMasterPosition(r))})</small>${spBadgeRea}</td>
      <td style="min-width:190px;max-width:220px;vertical-align:top;">
        <select style="display:block;width:100%;max-width:210px;padding:5px 6px;font-size:0.82rem;" onchange="onRealisasiStatusChange(${idx}, this.value)">
          ${statusOptionsHtml}
        </select>
        ${subCutiHtml}
        ${revisiBadgeHtml}
      </td>
        <td>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__"
            value="${isNonLembur ? "00:00" : (r.Jam_Mulai_Realisasi === "00:00" ? "" : r.Jam_Mulai_Realisasi)}"
            ${isNonLembur ? "disabled style='width:82px;text-align:center;background:#e2e8f0;color:#64748b;'" : "style='width:82px;text-align:center;'"}
            onfocus="this.select()"
            oninput="handleQuickTimeMask(this)"
            onblur="finalizeReaQuickTime(this, ${idx}, 'Jam_Mulai_Realisasi')" />
        </td>
        <td>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__"
            value="${isNonLembur ? "00:00" : (r.Jam_Selesai_Realisasi === "00:00" ? "" : r.Jam_Selesai_Realisasi)}"
            ${isNonLembur ? "disabled style='width:82px;text-align:center;background:#e2e8f0;color:#64748b;'" : "style='width:82px;text-align:center;'"}
            onfocus="this.select()"
            oninput="handleQuickTimeMask(this)"
            onblur="finalizeReaQuickTime(this, ${idx}, 'Jam_Selesai_Realisasi')" />
        </td>
        <td><strong>${String(r.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR" ? calculateRealisasiTotal(r) : (r.Total_Jam_Realisasi || "00:00")}</strong></td>
        <td style="min-width:230px;vertical-align:top;">
          ${st === "LEMBUR" ? `
            <button type="button" class="btn btn-sm btn-secondary additional-overtime-toggle" onclick="toggleAdditionalLembur(${idx})">
              <span aria-hidden="true">${r.Additional_Expanded ? "−" : "+"}</span> Additional Lembur <small>(Opsional)</small>
            </button>
            <div class="additional-overtime-fields ${r.Additional_Expanded ? "" : "hidden"}">
              <div class="additional-overtime-grid">
                <label>JAM MULAI
                  <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__" value="${escapeHtml(r.Addtitional_Mulai || "00:00")}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="finalizeReaQuickTime(this, ${idx}, 'Addtitional_Mulai')" />
                </label>
                <label>JAM SELESAI
                  <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__" value="${escapeHtml(r.Addtitional_Selesai || "00:00")}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="finalizeReaQuickTime(this, ${idx}, 'Addtitional_Selesai')" />
                </label>
                <label>TOTAL JAM
                  <strong class="additional-overtime-total">${getAdditionalDuration(r)}</strong>
                </label>
              </div>
            </div>` : `<span class="text-muted">-</span>`}
        </td>
        <td class="realisasi-detail-cell">
          <textarea
            rows="3"
            class="realisasi-detail-textarea realisasi-detail-input"
            ${isDetailEditable ? "required placeholder='Wajib isi detail pekerjaan aktual...'" : "placeholder='Keterangan status / alasan batal...'"}
            ${!isDetailEditable ? "readonly" : ""}
            data-realisasi-detail-idx="${idx}"
            data-realisasi-session="${escapeHtml(modalRealisasiSessionKey)}"
            data-realisasi-employee="${escapeHtml(r.EmployeeNo || "") }"
            data-status-at-render="${escapeHtml(st)}"
            data-subcuti-at-render="${escapeHtml(r.Sub_Cuti || "")}" 
            oninput="onRealisasiDetailInput(${idx}, this.value)"
            onblur="onRealisasiDetailInput(${idx}, this.value)">${safeDesc}</textarea>
        </td>
      </tr>
    `;
  }).join("");
}

window.updateReaTime = function (idx, field, val) {
  const row = modalRealisasiRows[idx];
  if (!row) return;
  row[field] = val;
  row.Total_Jam_Realisasi = calculateRealisasiTotal(row);
  renderRealisasiModalRows();
};

document.getElementById("form-realisasi")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("realisasi.create")) return;
  const idPlan = document.getElementById("realisasi-pilih-rencana").value;
  const plan = allRencana.find(p => p.ID_Rencana === idPlan);
  if (!plan) return;
  if (!requirePermission("realisasi.create", "Anda tidak memiliki izin membuat Realisasi untuk Mill / Department ini.", { mill: plan.Mill_Code, department: plan.Department })) return;

  // Pastikan ketikan terakhir dan semua karyawan tersimpan ke object sebelum submit.
  syncRealisasiDetailsFromDOM();

  const isOlah = isOlahShiftNphDept(plan.Department);
  const hasBdDept = isBreakdownDept(plan.Department);
  const mOlah = document.getElementById("rea-mulai-olah").value;
  const sOlah = document.getElementById("rea-selesai-olah").value;
  const olahTbsParsed = isOlah ? parseOlahTbsKgInput(document.getElementById("rea-olah-tbs")?.value) : { valid: true, value: "-" };
  const mShift = document.getElementById("rea-mulai-shift").value;
  const sShift = document.getElementById("rea-selesai-shift").value;
  const stNph = isOlah ? document.getElementById("rea-status-nph").value : "Tidak Ada NPH";
  const isAdaNph = isOlah && stNph === "Ada NPH";
  const mNph = document.getElementById("rea-mulai-nph").value;
  const sNph = document.getElementById("rea-selesai-nph").value;

  const stBreakdown = hasBdDept ? (document.getElementById("rea-status-breakdown")?.value || "Tidak Ada Break Down") : "Tidak Ada Break Down";
  const isAdaBreakdown = hasBdDept && stBreakdown === "Ada Break Down";
  const mBreakdown = document.getElementById("rea-mulai-breakdown")?.value || "";
  const sBreakdown = document.getElementById("rea-selesai-breakdown")?.value || "";

  if (isOlah) {
    if (!isValidTimeHHMM(mOlah) || !isValidTimeHHMM(sOlah)) {
      alert("Jam Mulai Olah & Jam Selesai Olah wajib diisi valid (format JJ:MM)!");
      return;
    }
    if (!olahTbsParsed.valid) {
      alert("Olah TBS (kg) wajib diisi angka valid >= 0 (contoh: 1300, atau 0 jika tidak olah)!");
      document.getElementById("rea-olah-tbs")?.focus();
      return;
    }
    if (!isValidTimeHHMM(mShift) || !isValidTimeHHMM(sShift)) {
      alert("Jam Mulai Shift & Jam Selesai Shift wajib diisi valid (format JJ:MM)!");
      return;
    }
    if (isAdaNph && (!isValidTimeHHMM(mNph) || !isValidTimeHHMM(sNph))) {
      alert("Jam Mulai NPH & Jam Selesai NPH wajib diisi valid karena Status NPH = Ada NPH!");
      return;
    }
  }

  if (hasBdDept && isAdaBreakdown) {
    if (!isValidTimeHHMM(mBreakdown) || !isValidTimeHHMM(sBreakdown)) {
      alert("Jam Mulai Break Down & Jam Selesai Break Down wajib diisi valid karena Status Jam Break Down = Ada Break Down!");
      return;
    }
  }

  for (const r of modalRealisasiRows) {
    const st = r.Status_Kerja || "LEMBUR";
    if (st === "LEMBUR") {
      const addStart = String(r.Addtitional_Mulai || "00:00").trim() || "00:00";
      const addEnd = String(r.Addtitional_Selesai || "00:00").trim() || "00:00";
      const hasAdditional = addStart !== "00:00" || addEnd !== "00:00";
      if (hasAdditional && (!isValidTimeHHMM(addStart) || !isValidTimeHHMM(addEnd))) {
        alert(`Jam Additional Lembur wajib diisi lengkap dan valid untuk ${r.Nama_Karyawan}.`);
        return;
      }
      r.Addtitional_Mulai = addStart;
      r.Addtitional_Selesai = addEnd;
      r.Total_Jam_Realisasi = calculateRealisasiTotal(r);
    } else {
      r.Addtitional_Mulai = "00:00";
      r.Addtitional_Selesai = "00:00";
      r.Total_Jam_Realisasi = "00:00";
    }
    if (requiresMandatoryWorkDetail(st, r.Sub_Cuti) && !String(r.Detail_Realisasi_Pekerjaan || "").trim()) {
      alert(`Detail Pekerjaan Aktual wajib diisi untuk ${r.Nama_Karyawan} (Status: ${st})!`);
      return;
    }
  }

  const initialStatus = getInitialPendingStatus(plan.Department);
  const idRea = `REA-${plan.Mill_Code}-${plan.Tanggal_Lembur.replaceAll("-", "")}-${Date.now().toString().slice(-4)}`;

  await set(ref(db, `Realisasi_Lembur/${idRea}`), {
    ID_Realisasi: idRea,
    ID_Rencana: plan.ID_Rencana,
    Tanggal_Lembur: plan.Tanggal_Lembur,
    Mill_Code: plan.Mill_Code,
    Department: plan.Department,
    Jam_Mulai_Olah: isOlah ? mOlah : "-",
    Jam_Selesai_Olah: isOlah ? sOlah : "-",
    Jam_Operasional: isOlah ? document.getElementById("rea-jam-operasional").value : "-",
    Olah_TBS_Kg: isOlah ? olahTbsParsed.value : "-",
    Jam_Mulai_Shift: isOlah ? mShift : "-",
    Jam_Selesai_Shift: isOlah ? sShift : "-",
    Status_NPH: stNph,
    Jam_Mulai_NPH: isAdaNph ? mNph : "-",
    Jam_Selesai_NPH: isAdaNph ? sNph : "-",
    Total_Jam_NPH: isAdaNph ? document.getElementById("rea-total-nph").value : "00:00",
    Status_Breakdown: stBreakdown,
    Jam_Mulai_Breakdown: isAdaBreakdown ? mBreakdown : "-",
    Jam_Selesai_Breakdown: isAdaBreakdown ? sBreakdown : "-",
    Total_Jam_Breakdown: isAdaBreakdown ? (document.getElementById("rea-total-breakdown")?.value || calcDurationHHMM(mBreakdown, sBreakdown)) : "00:00",
    Created_By: currentUser.User_ID,
    Created_By_Name: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
    Created_At: new Date().toISOString(),
    Status_Realisasi: initialStatus,
    Details: modalRealisasiRows
  });

  window.closeModal("modal-realisasi");
  await refreshAllData();
  alert(`Realisasi ${idRea} (Tanggal Kerja: ${plan.Tanggal_Lembur}) berhasil dikirim dengan status "${initialStatus}"!`);
});

// =========================================================================
// 9. MODAL DETAIL: APPROVE & REJECT PER NAMA, SINKRON REVISI
// =========================================================================
window.autoFormatJamInput = function (el) {
  let digits = String(el.value || "").replace(/\D/g, "").slice(0, 4);
  if (digits.length >= 3) {
    el.value = digits.slice(0, 2) + ":" + digits.slice(2);
  } else {
    el.value = digits;
  }
};

window.finalizeJamInput = function (el) {
  let digits = String(el.value || "").replace(/\D/g, "");
  if (!digits) {
    el.value = "00:00";
    return;
  }
  digits = digits.padEnd(4, "0").slice(0, 4);
  let hh = Math.min(23, parseInt(digits.slice(0, 2), 10) || 0);
  let mm = Math.min(59, parseInt(digits.slice(2, 4), 10) || 0);
  el.value = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
};
window.toggleRevisiJamOperasional = function (isChecked) {
  const box = document.getElementById("box-revisi-jam-ops");
  if (!box) return;
  if (isChecked) {
    box.classList.remove("hidden");
  } else {
    box.classList.add("hidden");
  }
};

window.saveRevisiJamOperasional = async function (type, docId) {
  const isPlan = type === "RENCANA";
  const list = isPlan ? allRencana : allRealisasi;
  const item = list.find(x => (isPlan ? x.ID_Rencana : x.ID_Realisasi) === docId);
  if (!item) return;
  const moduleKey = isPlan ? "rencana" : "realisasi";
  if (!requirePermission(`${moduleKey}.edit_ops`, "Izin mengubah data operasional belum diberikan.", { mill: item.Mill_Code, department: item.Department })) return;

  const normalizeHHMM = (val) => {
    const clean = String(val || "").replace(/[^0-9:]/g, "").trim();
    if (/^\d{4}$/.test(clean)) return `${clean.slice(0, 2)}:${clean.slice(2, 4)}`;
    if (/^\d{1,2}:\d{2}$/.test(clean)) return clean.padStart(5, "0");
    return "00:00";
  };

  const calcDur = (startStr, endStr) => {
    if (typeof calculateDurationHHMM === "function") return calculateDurationHHMM(startStr, endStr);
    const [sh, sm] = startStr.split(":").map(Number);
    const [eh, em] = endStr.split(":").map(Number);
    if (isNaN(sh) || isNaN(sm) || isNaN(eh) || isNaN(em)) return "00:00";
    let diff = (eh * 60 + em) - (sh * 60 + sm);
    if (diff < 0) diff += 24 * 60;
    return `${String(Math.floor(diff / 60)).padStart(2, "0")}:${String(diff % 60).padStart(2, "0")}`;
  };

  const isOlahDept = isOlahShiftNphDept(item.Department);
  const hasBreakDownDept = isBreakdownDept(item.Department);
  const payload = { Updated_At: new Date().toISOString() };

  if (isOlahDept) {
    const olahMulai = normalizeHHMM(document.getElementById("rev-olah-mulai")?.value);
    const olahSelesai = normalizeHHMM(document.getElementById("rev-olah-selesai")?.value);
    const totalOlah = calcDur(olahMulai, olahSelesai);

    const revTbsInput = document.getElementById("rev-olah-tbs");
    const revTbsParsed = parseOlahTbsKgInput(revTbsInput?.value);
    if (!revTbsParsed.valid) {
      alert("Olah TBS (kg) wajib diisi angka valid >= 0 (contoh: 1300 atau 0)!");
      revTbsInput?.focus();
      return;
    }

    const shiftMulai = normalizeHHMM(document.getElementById("rev-shift-mulai")?.value);
    const shiftSelesai = normalizeHHMM(document.getElementById("rev-shift-selesai")?.value);

    const statusNph = document.getElementById("rev-status-nph")?.value || "Tidak Ada NPH";
    const nphMulai = statusNph === "Ada NPH" ? normalizeHHMM(document.getElementById("rev-nph-mulai")?.value) : "-";
    const nphSelesai = statusNph === "Ada NPH" ? normalizeHHMM(document.getElementById("rev-nph-selesai")?.value) : "-";
    const totalNph = statusNph === "Ada NPH" ? calcDur(nphMulai, nphSelesai) : "00:00";

    payload.Jam_Mulai_Olah = olahMulai;
    payload.Jam_Selesai_Olah = olahSelesai;
    payload.Jam_Operasional = totalOlah;
    payload.Olah_TBS_Kg = revTbsParsed.value;
    payload.Jam_Mulai_Shift = shiftMulai;
    payload.Jam_Selesai_Shift = shiftSelesai;
    payload.Status_NPH = statusNph;
    payload.Jam_Mulai_NPH = nphMulai;
    payload.Jam_Selesai_NPH = nphSelesai;
    payload.Total_Jam_NPH = totalNph;
  }

  if (hasBreakDownDept) {
    const statusBd = document.getElementById("rev-status-bd")?.value || "Tidak Ada Break Down";
    const bdMulai = statusBd === "Ada Break Down" ? normalizeHHMM(document.getElementById("rev-bd-mulai")?.value) : "-";
    const bdSelesai = statusBd === "Ada Break Down" ? normalizeHHMM(document.getElementById("rev-bd-selesai")?.value) : "-";
    const totalBd = statusBd === "Ada Break Down" ? calcDur(bdMulai, bdSelesai) : "00:00";

    payload.Status_Breakdown = statusBd;
    payload.Jam_Mulai_Breakdown = bdMulai;
    payload.Jam_Selesai_Breakdown = bdSelesai;
    payload.Total_Jam_Breakdown = totalBd;
  }

  try {
    const dbPath = isPlan ? `Rencana_Lembur/${docId}` : `Realisasi_Lembur/${docId}`;
    await update(ref(db, dbPath), payload);

    if (isPlan) {
      const linkedRea = allRealisasi.find(r => r.ID_Rencana === docId);
      if (linkedRea) {
        await update(ref(db, `Realisasi_Lembur/${linkedRea.ID_Realisasi}`), payload);
      }
    }

    if (isPlan) {
      const linkedReaObj = allRealisasi.find(r => r.ID_Rencana === docId);
      if (linkedReaObj) Object.assign(linkedReaObj, payload);
    }

    const targetPlanId = isPlan ? docId : (item.ID_Rencana || docId);
    const matchingApproved = allApproved.filter(a => a.ID_Rencana === targetPlanId || a.ID_Realisasi === docId);
    for (const appRow of matchingApproved) {
      await update(ref(db, `Approved_SPPL/${appRow.ID_Approved}`), payload);
      Object.assign(appRow, payload);
    }

    Object.assign(item, payload);
    if (canOpenMainDashboard() && typeof window.renderMainDashboard === "function") {
      window.renderMainDashboard();
    }
    alert(`Jam Operasional berhasil diperbarui oleh ${currentUser?.Nama_Lengkap || currentUser?.User_ID}!`);
    window.openDetailModal(type, docId);
  } catch (err) {
    console.error("Gagal menyimpan revisi jam operasional:", err);
    alert("Gagal menyimpan revisi jam operasional: " + err.message);
  }
};
window.openDetailModal = async function (type, docId) {
  const viewPermission = type === "RENCANA" ? "rencana.view" : "realisasi.view";
  const isPlan = type === "RENCANA";
  const item = isPlan
    ? allRencana.find(x => x.ID_Rencana === docId)
    : allRealisasi.find(x => x.ID_Realisasi === docId);
  if (!item) return;
  if (!requirePermission(viewPermission, "Anda tidak memiliki izin melihat dokumen pada Mill / Department ini.", { mill: item.Mill_Code, department: item.Department })) return;

  const st = isPlan ? item.Status_Rencana : item.Status_Realisasi;
  const role = currentUser.Role;
  const needAsisten = requiresAsistenStep(item.Department);

  const moduleKey = isPlan ? "rencana" : "realisasi";
  const actionScope = { mill: item.Mill_Code, department: item.Department };
  const currentStage = st === "Pending Asisten" ? "asisten" : st === "Pending KTU" ? "ktu" : st === "Pending MM" ? "final" : "";
  const canApproveAsisten = needAsisten && hasPermission(`${moduleKey}.approve_asisten`, actionScope) && st === "Pending Asisten";
  const canApproveKtu = hasPermission(`${moduleKey}.approve_ktu`, actionScope) && st === "Pending KTU";
  const canApproveMmOrAskep = hasPermission(`${moduleKey}.approve_final`, actionScope) && st === "Pending MM";
  const canApproveCurrentStage = canApproveAsisten || canApproveKtu || canApproveMmOrAskep;
  const canRejectCurrentStage = currentStage ? hasPermission(`${moduleKey}.reject_${currentStage}`, actionScope) : false;
  const isApproverAbovePj = canApproveCurrentStage;

  const initialSt = getInitialPendingStatus(item.Department);
  const isOwnDept = canAccessDept(currentUser, item.Department);
  const isUnlockedByPayroll = isPlanRevisionUnlocked(item.ID_Rencana);
  const editPermission = isPlan ? "rencana.edit" : "realisasi.edit";
  const canPjEdit = hasPermission(editPermission, { mill: item.Mill_Code, department: item.Department }) && isOwnDept && st === initialSt;
  const canPayrollUnlockedEdit = isUnlockedByPayroll && hasPermission(editPermission, { mill: item.Mill_Code, department: item.Department });

  const isEditable = canPjEdit || canPayrollUnlockedEdit || isApproverAbovePj;
  const asistenLate = !isUnlockedByPayroll && !isPlan && st === "Pending Asisten" && isPastAsistenDeadline(item.Tanggal_Lembur) && role !== "Admin";

  activeDetailEditRows = JSON.parse(JSON.stringify(item.Details || []));
  activeDetailEditRows.forEach(r => {
    if (!r.Row_Approval) r.Row_Approval = "Pending";
    const rowStatus = String(r.Status_Kerja || "HK").toUpperCase();
    if (isPlan && (rowStatus === "HK" || rowStatus === "LEMBUR") && r.Detail_Rencana_Manual === undefined) {
      r.Detail_Rencana_Manual = String(r.Detail_Rencana_Pekerjaan || "");
    }
    if (!isPlan) {
      if ((rowStatus === "HK" || rowStatus === "LEMBUR") && r.Detail_Realisasi_Manual === undefined) {
        r.Detail_Realisasi_Manual = String(r.Detail_Realisasi_Pekerjaan || r.Detail_Rencana_Manual || r.Detail_Rencana_Pekerjaan || "");
      }
      r.Addtitional_Mulai = r.Addtitional_Mulai || "00:00";
      r.Addtitional_Selesai = r.Addtitional_Selesai || "00:00";
      if (String(r.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR") {
        r.Total_Jam_Realisasi = calculateRealisasiTotal(r);
      }
    }
  });

  document.getElementById("modal-detail-title").innerText = `${type}: ${docId} — Status: ${st}`;

  const renderDetailEditor = () => {
    const startField = isPlan ? "Jam_Mulai_Rencana" : "Jam_Mulai_Realisasi";
    const endField = isPlan ? "Jam_Selesai_Rencana" : "Jam_Selesai_Realisasi";
    const totalField = isPlan ? "Total_Jam_Rencana" : "Total_Jam_Realisasi";
    const descField = isPlan ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";

    const pendingCount = activeDetailEditRows.filter(r => (r.Row_Approval || "Pending") === "Pending").length;

    const rowsHtml = activeDetailEditRows.map((d, i) => {
      const currentDesc = String(d[descField] ?? d.Detail_Rencana_Pekerjaan ?? "");
      d[descField] = currentDesc;
      const safeDesc = escapeHtml(currentDesc);
      const rowStatus = d.Row_Approval || "Pending";

      const rowBadgeStyle = rowStatus === "Approved"
        ? "background:#dcfce7;color:#166534;"
        : rowStatus === "Rejected"
          ? "background:#fee2e2;color:#991b1b;"
          : "background:#fef3c7;color:#92400e;";

      const rowActionCol = (canApproveCurrentStage || canRejectCurrentStage) ? `
        <td class="approval-row-actions-cell" style="white-space:nowrap;">
          <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
            ${canApproveCurrentStage ? `<button type="button" class="btn btn-sm btn-success" onclick="setDetailRowDecision(${i}, 'Approved')">✅ Approve Nama Ini</button>` : ""}
            ${canRejectCurrentStage ? `<button type="button" class="btn btn-sm btn-danger" onclick="setDetailRowDecision(${i}, 'Rejected')">❌ Reject Nama Ini</button>` : ""}
          </div>
          <div style="margin-top:4px;"><span class="role-pill" style="${rowBadgeStyle}">${rowStatus}</span></div>
        </td>
      ` : `<td class="approval-row-actions-cell"><span class="role-pill" style="${rowBadgeStyle}">${rowStatus}</span></td>`;

      const additionalStart = String(d.Addtitional_Mulai || "00:00");
      const additionalEnd = String(d.Addtitional_Selesai || "00:00");
      const isLemburRow = String(d.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR";
      const additionalTimeHtml = isEditable && isLemburRow
        ? `<div class="approval-additional-time-fields">
             <label>Mulai
               <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__" value="${escapeHtml(additionalStart)}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditAdditionalTime(${i}, 'Addtitional_Mulai', this)" />
             </label>
             <label>Selesai
               <input type="text" inputmode="numeric" maxlength="5" placeholder="__:__" value="${escapeHtml(additionalEnd)}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditAdditionalTime(${i}, 'Addtitional_Selesai', this)" />
             </label>
           </div>`
        : (isLemburRow ? `<span>${escapeHtml(additionalStart)} – ${escapeHtml(additionalEnd)}</span>` : `<span class="text-muted">-</span>`);

      return `
        <tr style="${rowStatus === "Rejected" ? "background:#fff1f2;" : (rowStatus === "Pending" && isApproverAbovePj ? "background:#fffbeb;" : "")}">
          <td>${i + 1}</td>
          <td><strong>${d.EmployeeNo}</strong></td>
          <td>${d.Nama_Karyawan} <small style="color:#64748b;">(${escapeHtml(getEmployeeMasterPosition(d))})</small></td>
          <td><span class="role-pill">${d.Status_Kerja || "LEMBUR"}</span></td>
          <td class="approval-time-cell approval-time-start">${isEditable ? `<input type="text" inputmode="numeric" maxlength="5" class="approval-time-input" value="${escapeHtml(d[startField] || "00:00")}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditTime(${i}, '${startField}', '${endField}', '${totalField}', this)" />` : `<span class="approval-time-value">${escapeHtml(d[startField] || "00:00")}</span>`}</td>
          <td class="approval-time-cell approval-time-end">${isEditable ? `<input type="text" inputmode="numeric" maxlength="5" class="approval-time-input" value="${escapeHtml(d[endField] || "00:00")}" onfocus="this.select()" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditTime(${i}, '${endField}', '${endField}', '${totalField}', this)" />` : `<span class="approval-time-value">${escapeHtml(d[endField] || "00:00")}</span>`}</td>
          <td class="approval-total-cell"><strong id="det-tot-${i}">${escapeHtml(d[totalField] || "00:00")}</strong></td>
          ${isPlan ? "" : `<td class="approval-additional-cell">${additionalTimeHtml}</td>`}
          <td class="approval-detail-cell">${isEditable ? `<input type="text" class="detail-edit-desc-input" data-idx="${i}" value="${safeDesc}" oninput="updateDetailEditDesc(${i}, '${descField}', this.value)" />` : `<span class="approval-detail-text">${safeDesc || "-"}</span>`}</td>
          ${rowActionCol}
        </tr>
      `;
    }).join("");

    let olahSummaryHtml = "";
    if (!isPlan && (isOlahShiftNphDept(item.Department) || isBreakdownDept(item.Department))) {
      // Ringkasan jam operasional dipisah menjadi item agar label, rentang jam,
      // dan total tidak saling menempel pada tampilan mobile.
      const partsOp = [];
      const safeOpValue = value => escapeHtml(String(value === undefined || value === null || value === "" ? "-" : value));
      if (isOlahShiftNphDept(item.Department)) {
        const jamOlahMulai = item.Jam_Mulai_Olah || item.Jam_Olah_Mulai || "-";
        const jamOlahSelesai = item.Jam_Selesai_Olah || item.Jam_Olah_Selesai || "-";
        const totalOlah = item.Jam_Operasional || item.Total_Jam_Olah || "-";
        const jamShiftMulai = item.Jam_Mulai_Shift || item.Jam_Shift_Mulai || "-";
        const jamShiftSelesai = item.Jam_Selesai_Shift || item.Jam_Shift_Selesai || "-";
        const statusNph = item.Status_NPH || "Tidak Ada NPH";
        const jamNphMulai = item.Jam_Mulai_NPH || "-";
        const jamNphSelesai = item.Jam_Selesai_NPH || "-";
        const totalNph = item.Total_Jam_NPH || "00:00";
        partsOp.push({ label: "JAM OLAH", value: `${jamOlahMulai} – ${jamOlahSelesai}`, meta: `Total operasional ${totalOlah}` });
        partsOp.push({ label: "OLAH TBS", value: formatOlahTbsDisplay(item.Olah_TBS_Kg), meta: "Kapasitas olah" });
        partsOp.push({ label: "JAM SHIFT", value: `${jamShiftMulai} – ${jamShiftSelesai}`, meta: "Rentang shift" });
        partsOp.push({ label: "STATUS NPH", value: statusNph, meta: statusNph === "Ada NPH" ? `${jamNphMulai} – ${jamNphSelesai} · Total ${totalNph}` : "Tidak ada jam NPH" });
      }
      if (isBreakdownDept(item.Department)) {
        const stBdDisp = item.Status_Breakdown || "Tidak Ada Break Down";
        const bdJamDisp = stBdDisp === "Ada Break Down"
          ? `${item.Jam_Mulai_Breakdown || "00:00"} – ${item.Jam_Selesai_Breakdown || "00:00"}`
          : "Tidak ada jam Breakdown";
        const bdTotalDisp = stBdDisp === "Ada Break Down" ? (item.Total_Jam_Breakdown || "00:00") : "00:00";
        partsOp.push({ label: "STATUS BREAK DOWN", value: stBdDisp, meta: stBdDisp === "Ada Break Down" ? `${bdJamDisp} · Total ${bdTotalDisp}` : bdJamDisp });
      }
      const partsOpHtml = partsOp.map(part => `
        <div class="op-summary-item">
          <span class="op-summary-label">${safeOpValue(part.label)}</span>
          <strong class="op-summary-value">${safeOpValue(part.value)}</strong>
          <small class="op-summary-meta">${safeOpValue(part.meta)}</small>
        </div>
      `).join("");
      const canReviseOps = hasPermission(`${moduleKey}.edit_ops`, actionScope);
    const hasBreakDownDept = ["PROSES 1", "PROSES 2", "KCP", "BENGKEL"].includes(String(item.Department || "").toUpperCase());

    const revisiOpsCheckboxHtml = canReviseOps ? `
      <label style="display:inline-flex;align-items:center;gap:6px;background:#fef3c7;border:1px solid #f59e0b;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;color:#92400e;">
        <input type="checkbox" id="chk-revisi-jam-ops" onchange="toggleRevisiJamOperasional(this.checked)" />
        ✏️ Revisi Jam Operasional
      </label>
    ` : "";

    const isOlahRevDept = isOlahShiftNphDept(item.Department);
    const revOlahMulaiVal = (item.Jam_Mulai_Olah && item.Jam_Mulai_Olah !== "-") ? item.Jam_Mulai_Olah : (item.Jam_Olah_Mulai || "00:00");
    const revOlahSelesaiVal = (item.Jam_Selesai_Olah && item.Jam_Selesai_Olah !== "-") ? item.Jam_Selesai_Olah : (item.Jam_Olah_Selesai || "00:00");
    const revShiftMulaiVal = (item.Jam_Mulai_Shift && item.Jam_Mulai_Shift !== "-") ? item.Jam_Mulai_Shift : (item.Jam_Shift_Mulai || "00:00");
    const revShiftSelesaiVal = (item.Jam_Selesai_Shift && item.Jam_Selesai_Shift !== "-") ? item.Jam_Selesai_Shift : (item.Jam_Shift_Selesai || "00:00");
    const revOlahTbsParsed = parseOlahTbsKgInput(item.Olah_TBS_Kg);
    const revOlahTbsVal = revOlahTbsParsed.valid ? revOlahTbsParsed.value : "";

    const revisiOpsFormHtml = canReviseOps ? `
      <div id="box-revisi-jam-ops" class="hidden" style="margin-top:10px;padding-top:10px;border-top:1px dashed #cbd5e1;">
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;font-size:12px;">
          ${isOlahRevDept ? `
          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">1. Jam Olah &amp; Olah TBS (kg)</strong>
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
              <input type="text" id="rev-olah-mulai" value="${escapeHtml(revOlahMulaiVal)}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-olah-selesai" value="${escapeHtml(revOlahSelesaiVal)}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <label for="rev-olah-tbs" style="font-weight:600;color:#475569;">Olah TBS:</label>
              <input type="number" inputmode="decimal" min="0" step="any" id="rev-olah-tbs" value="${escapeHtml(String(revOlahTbsVal))}" placeholder="Contoh: 1300" style="width:105px;padding:4px;text-align:center;font-weight:700;" />
              <span style="color:#64748b;font-weight:600;">kg</span>
            </div>
          </div>

          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">2. Jam Shift</strong>
            <div style="display:flex;align-items:center;gap:6px;">
              <input type="text" id="rev-shift-mulai" value="${escapeHtml(revShiftMulaiVal)}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-shift-selesai" value="${escapeHtml(revShiftSelesaiVal)}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
          </div>

          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">3. Status &amp; Jam NPH</strong>
            <select id="rev-status-nph" onchange="const dis=this.value!=='Ada NPH';document.getElementById('rev-nph-mulai').disabled=dis;document.getElementById('rev-nph-selesai').disabled=dis;if(dis){document.getElementById('rev-nph-mulai').value='-';document.getElementById('rev-nph-selesai').value='-';}else{document.getElementById('rev-nph-mulai').value='00:00';document.getElementById('rev-nph-selesai').value='00:00';}" style="width:100%;padding:4px;margin-bottom:5px;">
              <option value="Tidak Ada NPH" ${(item.Status_NPH || "Tidak Ada NPH") === "Tidak Ada NPH" ? "selected" : ""}>Tidak Ada NPH</option>
              <option value="Ada NPH" ${item.Status_NPH === "Ada NPH" ? "selected" : ""}>Ada NPH</option>
            </select>
            <div style="display:flex;align-items:center;gap:6px;">
              <input type="text" id="rev-nph-mulai" value="${escapeHtml(item.Status_NPH === "Ada NPH" ? (item.Jam_Mulai_NPH || "00:00") : "-")}" ${item.Status_NPH === "Ada NPH" ? "" : "disabled"} oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-nph-selesai" value="${escapeHtml(item.Status_NPH === "Ada NPH" ? (item.Jam_Selesai_NPH || "00:00") : "-")}" ${item.Status_NPH === "Ada NPH" ? "" : "disabled"} oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
          </div>
          ` : ""}

          ${hasBreakDownDept ? `
          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">4. Status & Jam Break Down</strong>
            <select id="rev-status-bd" onchange="const dis=this.value!=='Ada Break Down';document.getElementById('rev-bd-mulai').disabled=dis;document.getElementById('rev-bd-selesai').disabled=dis;if(dis){document.getElementById('rev-bd-mulai').value='-';document.getElementById('rev-bd-selesai').value='-';}else{document.getElementById('rev-bd-mulai').value='00:00';document.getElementById('rev-bd-selesai').value='00:00';}" style="width:100%;padding:4px;margin-bottom:5px;">
              <option value="Tidak Ada Break Down" ${(item.Status_Breakdown || "Tidak Ada Break Down") === "Tidak Ada Break Down" ? "selected" : ""}>Tidak Ada Break Down</option>
              <option value="Ada Break Down" ${item.Status_Breakdown === "Ada Break Down" ? "selected" : ""}>Ada Break Down</option>
            </select>
            <div style="display:flex;align-items:center;gap:6px;">
              <input type="text" id="rev-bd-mulai" value="${escapeHtml(item.Status_Breakdown === "Ada Break Down" ? (item.Jam_Mulai_Breakdown || "00:00") : "-")}" ${item.Status_Breakdown === "Ada Break Down" ? "" : "disabled"} oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-bd-selesai" value="${escapeHtml(item.Status_Breakdown === "Ada Break Down" ? (item.Jam_Selesai_Breakdown || "00:00") : "-")}" ${item.Status_Breakdown === "Ada Break Down" ? "" : "disabled"} oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
          </div>
          ` : ""}
        </div>

        <div style="margin-top:10px;display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="btn btn-sm btn-primary" onclick="saveRevisiJamOperasional('${type}', '${docId}')">
            💾 Simpan Perubahan Jam Operasional
          </button>
        </div>
      </div>
    ` : "";

    olahSummaryHtml = `
      <div class="panel-box op-summary-panel">
        <div class="op-summary-head">
          <strong>Data Operasional — ${escapeHtml(item.Department || "")}</strong>
          ${revisiOpsCheckboxHtml}
        </div>
        <div class="op-summary-grid">${partsOpHtml}</div>
        ${revisiOpsFormHtml}
      </div>
    `;
  }

    document.getElementById("modal-detail-body").innerHTML = `
      <p style="margin-bottom:8px;"><strong>Mill:</strong> ${item.Mill_Code} | <strong>Department:</strong> ${item.Department} | <strong>Tanggal Lembur:</strong> ${item.Tanggal_Lembur}</p>
      <p style="font-size:12px;color:#475569;margin-bottom:10px;"><strong>Jejak Approval:</strong> ${buildApprovalChainSummary(isPlan ? item : null, isPlan ? null : item)}</p>
      ${asistenLate ? `<div class="alert-error" style="margin-bottom:10px;">⛔ Batas waktu Approval Realisasi oleh Asisten (H+1 Pukul 10:00) telah terlewati!</div>` : ""}
      ${(canApproveCurrentStage || canRejectCurrentStage) ? `
        <div style="background:#eff6ff;border:1px solid #bfdbfe;padding:8px 12px;border-radius:8px;margin-bottom:10px;">
          <span style="font-size:12px;color:#1e3a8a;">✏️ Tentukan <strong>Approve</strong> atau <strong>Reject</strong> pada kartu setiap karyawan. ${pendingCount > 0 ? `<strong style="color:#b91c1c;">Sisa ${pendingCount} nama Pending</strong>` : `<strong style="color:#15803d;">Semua nama sudah diputuskan ✓</strong>`}</span>
        </div>
      ` : ""}
      ${olahSummaryHtml}
      <div class="table-responsive">
        <table class="data-table">
          <thead>
            <tr>
              <th>No</th>
              <th>NIK</th>
              <th>Nama Karyawan</th>
              <th>Status</th>
              <th>Jam Mulai</th>
              <th>Jam Selesai</th>
              <th>Total (JJ:MM)</th>
              ${isPlan ? "" : "<th>Additional Lembur</th>"}
              <th>Detail Pekerjaan</th>
              <th>${isApproverAbovePj ? "Approve / Reject Nama" : "Status Baris"}</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  };

  window.updateDetailEditDesc = (idx, descField, val) => {
    const row = activeDetailEditRows[idx];
    if (!row) return;
    const text = String(val ?? "");
    row[descField] = text;
    if (isPlan) {
      row.Detail_Rencana_Pekerjaan = text;
      const status = String(row.Status_Kerja || "HK").toUpperCase();
      if (status === "HK" || status === "LEMBUR") row.Detail_Rencana_Manual = text;
      else if (status === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") row.Detail_Rencana_CT_Khusus = text;
    } else {
      row.Detail_Realisasi_Pekerjaan = text;
      const status = String(row.Status_Kerja || "").toUpperCase();
      if (status === "HK" || status === "LEMBUR") row.Detail_Realisasi_Manual = text;
      else if (status === "CT" && normalizeSubCutiOption(row.Sub_Cuti) === "Cuti Khusus") row.Detail_Realisasi_CT_Khusus = text;
    }
  };

  window.updateDetailEditTime = (idx, changedField, endField, totalField, inputEl) => {
    const formatted = normalizeQuickTimeStr(inputEl.value) || "00:00";
    inputEl.value = formatted;
    activeDetailEditRows[idx][changedField] = formatted;
    const startField = isPlan ? "Jam_Mulai_Rencana" : "Jam_Mulai_Realisasi";
    const dur = calcDurationHHMM(activeDetailEditRows[idx][startField], activeDetailEditRows[idx][endField]);
    activeDetailEditRows[idx][totalField] = isPlan
      ? dur
      : addDurationHHMM(dur, getAdditionalDuration(activeDetailEditRows[idx]));
    renderDetailEditor();
  };

  // Revisi Additional Lembur dari form Approval (khusus dokumen Realisasi).
  window.updateDetailEditAdditionalTime = (idx, changedField, inputEl) => {
    const row = activeDetailEditRows[idx];
    if (!row || isPlan || !["Addtitional_Mulai", "Addtitional_Selesai"].includes(changedField)) return;

    const formatted = normalizeQuickTimeStr(inputEl.value) || "00:00";
    inputEl.value = formatted;
    row[changedField] = formatted;
    row.Addtitional_Mulai = row.Addtitional_Mulai || "00:00";
    row.Addtitional_Selesai = row.Addtitional_Selesai || "00:00";
    row.Total_Jam_Realisasi = calculateRealisasiTotal(row);
    // Perbarui total tanpa render ulang agar input jam berikutnya tetap bisa difokuskan di HP.
    const totalEl = document.getElementById(`det-tot-${idx}`);
    if (totalEl) totalEl.textContent = row.Total_Jam_Realisasi;
  };

  window.setDetailRowDecision = (idx, decision) => {
    const action = decision === "Rejected" ? `reject_${currentStage}` : `approve_${currentStage}`;
    if (!currentStage || !requirePermission(`${moduleKey}.${action}`, "Izin keputusan baris belum diberikan.", actionScope)) return;
    activeDetailEditRows[idx].Row_Approval = decision;
    if (decision === "Rejected") {
      if (isPlan) {
        activeDetailEditRows[idx].Jam_Mulai_Rencana = "00:00";
        activeDetailEditRows[idx].Jam_Selesai_Rencana = "00:00";
        activeDetailEditRows[idx].Total_Jam_Rencana = "00:00";
      } else {
        activeDetailEditRows[idx].Jam_Mulai_Realisasi = "00:00";
        activeDetailEditRows[idx].Jam_Selesai_Realisasi = "00:00";
        activeDetailEditRows[idx].Total_Jam_Realisasi = "00:00";
        activeDetailEditRows[idx].Batal = true;
      }
    }
    renderDetailEditor();
  };

  renderDetailEditor();

  let actionsHtml = `<button class="btn btn-secondary" onclick="closeModal('modal-detail')">Tutup</button>`;

  if (canPjEdit || canPayrollUnlockedEdit) {
    actionsHtml += `<button class="btn btn-primary" onclick="saveRevisionOnly('${type}', '${docId}')">💾 Simpan Revisi Pengajuan</button>`;
  }
  if (canRejectCurrentStage && !asistenLate) {
    actionsHtml += `<button class="btn btn-danger" onclick="rejectEntireDocument('${type}', '${docId}')">❌ Reject Dokumen Ini</button>`;
  }
  if (canApproveAsisten && !asistenLate) {
    actionsHtml += `<button class="btn btn-primary" onclick="processApproval('${type}', '${docId}', 'Pending KTU', 'ASISTEN')">✅ Approve Asisten</button>`;
  }
  if (canApproveKtu) {
    actionsHtml += `<button class="btn btn-primary" onclick="processApproval('${type}', '${docId}', 'Pending MM', 'KTU')">✅ Approve KTU</button>`;
  }
  if (canApproveMmOrAskep) {
    const finalTarget = isPlan ? "Approved MM" : "Approved Final";
    actionsHtml += `<button class="btn btn-success" onclick="processApproval('${type}', '${docId}', '${finalTarget}', 'MM')">✅ Approve Final (${role})</button>`;
  }

  document.getElementById("modal-detail-actions").innerHTML = actionsHtml;
  document.getElementById("modal-detail")?.classList.remove("hidden");
};

window.rejectEntireDocument = async function (type, docId) {
  const rejectDoc = type === "RENCANA" ? allRencana.find(x => x.ID_Rencana === docId) : allRealisasi.find(x => x.ID_Realisasi === docId);
  if (!rejectDoc) return;
  const moduleKey = type === "RENCANA" ? "rencana" : "realisasi";
  const rejectStage = String(type === "RENCANA" ? rejectDoc.Status_Rencana : rejectDoc.Status_Realisasi);
  const rejectKey = rejectStage === "Pending Asisten" ? `${moduleKey}.reject_asisten`
    : rejectStage === "Pending KTU" ? `${moduleKey}.reject_ktu` : `${moduleKey}.reject_final`;
  if (!requirePermission(rejectKey, "Izin Reject tidak diberikan untuk Mill / tahap ini.", { mill: rejectDoc.Mill_Code, department: rejectDoc.Department })) return;
  const reason = prompt(`Masukkan alasan penolakan dokumen ${docId}:`);
  if (!reason || !reason.trim()) return;

  const colName = type === "RENCANA" ? "Rencana_Lembur" : "Realisasi_Lembur";
  const statusField = type === "RENCANA" ? "Status_Rencana" : "Status_Realisasi";
  const nowIso = new Date().toISOString();

  await update(ref(db, `${colName}/${docId}`), {
    [statusField]: `Rejected (${currentUser.Role})`,
    Reject_Reason: `${reason.trim()} — oleh ${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
    Updated_By: currentUser.User_ID,
    Updated_At: nowIso
  });

  window.closeModal("modal-detail");
  await refreshAllData();
  alert(`Dokumen ${docId} telah ditolak.`);
};

window.saveRevisionOnly = async function (type, docId) {
  const isPlan = type === "RENCANA";
  const item = isPlan ? allRencana.find(x => x.ID_Rencana === docId) : allRealisasi.find(x => x.ID_Realisasi === docId);
  if (!item) return;
  if (!requirePermission(isPlan ? "rencana.edit" : "realisasi.edit", "Izin revisi belum diberikan untuk Mill / Department ini.", { mill: item.Mill_Code, department: item.Department })) return;
  const descField = type === "RENCANA" ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";
  document.querySelectorAll(".detail-edit-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && activeDetailEditRows[i]) {
      const cleanText = inp.value.trim();
      activeDetailEditRows[i][descField] = cleanText;
      if (type === "RENCANA") {
        activeDetailEditRows[i].Detail_Rencana_Pekerjaan = cleanText;
        const st = String(activeDetailEditRows[i].Status_Kerja || "HK").toUpperCase();
        if (st === "HK" || st === "LEMBUR") activeDetailEditRows[i].Detail_Rencana_Manual = cleanText;
        else if (st === "CT" && normalizeSubCutiOption(activeDetailEditRows[i].Sub_Cuti) === "Cuti Khusus") activeDetailEditRows[i].Detail_Rencana_CT_Khusus = cleanText;
      } else {
        activeDetailEditRows[i].Detail_Realisasi_Pekerjaan = cleanText;
        const st = String(activeDetailEditRows[i].Status_Kerja || "").toUpperCase();
        if (st === "HK" || st === "LEMBUR") activeDetailEditRows[i].Detail_Realisasi_Manual = cleanText;
        else if (st === "CT" && normalizeSubCutiOption(activeDetailEditRows[i].Sub_Cuti) === "Cuti Khusus") activeDetailEditRows[i].Detail_Realisasi_CT_Khusus = cleanText;
      }
    }
  });

  if (!isPlan) {
    activeDetailEditRows.forEach(row => {
      row.Addtitional_Mulai = row.Addtitional_Mulai || "00:00";
      row.Addtitional_Selesai = row.Addtitional_Selesai || "00:00";
      if (String(row.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR") {
        row.Total_Jam_Realisasi = calculateRealisasiTotal(row);
      }
    });
  }

  const colName = type === "RENCANA" ? "Rencana_Lembur" : "Realisasi_Lembur";
  await update(ref(db, `${colName}/${docId}`), {
    Details: activeDetailEditRows,
    Updated_By: currentUser.User_ID,
    Updated_At: new Date().toISOString()
  });
  window.closeModal("modal-detail");
  await refreshAllData();
  alert(`Revisi pada ${docId} berhasil disimpan!`);
};

window.processApproval = async function (type, docId, nextStatus, stage) {
  const docForScope = type === "RENCANA" ? allRencana.find(x => x.ID_Rencana === docId) : allRealisasi.find(x => x.ID_Realisasi === docId);
  const permStage = stage === "ASISTEN" ? "approve_asisten" : stage === "KTU" ? "approve_ktu" : "approve_final";
  const moduleKey = type === "RENCANA" ? "rencana" : "realisasi";
  if (!requirePermission(`${moduleKey}.${permStage}`, "Izin approval tidak diberikan untuk Mill ini.", { mill: docForScope?.Mill_Code, department: docForScope?.Department })) return;
  const descField = type === "RENCANA" ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";
  document.querySelectorAll(".detail-edit-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && activeDetailEditRows[i]) {
      const cleanText = inp.value.trim();
      activeDetailEditRows[i][descField] = cleanText;
      if (type === "RENCANA") {
        activeDetailEditRows[i].Detail_Rencana_Pekerjaan = cleanText;
        const st = String(activeDetailEditRows[i].Status_Kerja || "HK").toUpperCase();
        if (st === "HK" || st === "LEMBUR") activeDetailEditRows[i].Detail_Rencana_Manual = cleanText;
        else if (st === "CT" && normalizeSubCutiOption(activeDetailEditRows[i].Sub_Cuti) === "Cuti Khusus") activeDetailEditRows[i].Detail_Rencana_CT_Khusus = cleanText;
      } else {
        activeDetailEditRows[i].Detail_Realisasi_Pekerjaan = cleanText;
        const st = String(activeDetailEditRows[i].Status_Kerja || "").toUpperCase();
        if (st === "HK" || st === "LEMBUR") activeDetailEditRows[i].Detail_Realisasi_Manual = cleanText;
        else if (st === "CT" && normalizeSubCutiOption(activeDetailEditRows[i].Sub_Cuti) === "Cuti Khusus") activeDetailEditRows[i].Detail_Realisasi_CT_Khusus = cleanText;
      }
    }
  });

  const pendingRows = activeDetailEditRows.filter(r => (r.Row_Approval || "Pending") === "Pending");
  if (pendingRows.length > 0) {
    const sampleNames = pendingRows.slice(0, 3).map(r => r.Nama_Karyawan).join(", ");
    alert(`Tidak dapat Approve dokumen! Masih ada ${pendingRows.length} karyawan berstatus "Pending" (${sampleNames}${pendingRows.length > 3 ? ", ..." : ""}).\n\nSilakan klik "Approve Nama Ini" atau "Reject Nama Ini" pada setiap kartu karyawan terlebih dahulu.`);
    return;
  }

  if (!confirm(`Simpan seluruh revisi & setujui dokumen ${docId} menjadi "${nextStatus}"?`)) return;

  const nowObj = new Date();
  const nowIso = nowObj.toISOString();
  const nowReadable = formatRealtimeStamp(nowObj);
  const approverLabel = `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`;

  const isFinalStep = nextStatus === "Approved MM" || nextStatus === "Approved Final";
  const rowsToSave = activeDetailEditRows.map(r => {
    const copy = { ...r };
    if (type === "RENCANA") {
      copy.Detail_Rencana_Pekerjaan = String(copy.Detail_Rencana_Pekerjaan || "").trim();
      copy.Detail_Rencana_Manual = String(copy.Detail_Rencana_Manual ?? ((["HK", "LEMBUR"].includes(String(copy.Status_Kerja || "HK").toUpperCase())) ? copy.Detail_Rencana_Pekerjaan : ""));
      copy.Total_Jam_Rencana = calcDurationHHMM(copy.Jam_Mulai_Rencana, copy.Jam_Selesai_Rencana);
    } else {
      copy.Detail_Realisasi_Pekerjaan = String(copy.Detail_Realisasi_Pekerjaan || "").trim();
      copy.Detail_Realisasi_Manual = String(copy.Detail_Realisasi_Manual ?? copy.Detail_Rencana_Manual ?? "");
      copy.Addtitional_Mulai = copy.Addtitional_Mulai || "00:00";
      copy.Addtitional_Selesai = copy.Addtitional_Selesai || "00:00";
      copy.Total_Jam_Realisasi = calculateRealisasiTotal(copy);
    }
    if (!isFinalStep && copy.Row_Approval === "Approved") {
      copy.Row_Approval = "Pending";
    }
    return copy;
  });

  const extraFields = {
    Details: rowsToSave,
    Updated_By: currentUser.User_ID,
    Updated_At: nowIso
  };
  if (stage === "ASISTEN") {
    extraFields.Approved_Asisten_By = approverLabel;
    extraFields.Approved_Asisten_At = nowReadable;
  }
  if (stage === "KTU") {
    extraFields.Approved_KTU_By = approverLabel;
    extraFields.Approved_KTU_At = nowReadable;
  }
  if (stage === "MM") {
    // Status legacy tetap dipertahankan untuk kompatibilitas laporan lama.
    extraFields.Approved_MM_By = approverLabel;
    extraFields.Approved_MM_At_Time = nowReadable;
    // Identitas approver sebenarnya: MM atau Askep, sesuai akun yang menyetujui lebih dahulu.
    extraFields.Approved_Final_By_Name = currentUser.Nama_Lengkap || currentUser.User_ID;
    extraFields.Approved_Final_By_User_ID = currentUser.User_ID;
    extraFields.Approved_Final_By_Role = currentUser.Role;
    extraFields.Approved_Final_At = nowReadable;
  }

  if (type === "RENCANA") {
    extraFields.Status_Rencana = nextStatus;
    await update(ref(db, `Rencana_Lembur/${docId}`), extraFields);
  } else {
    const rea = allRealisasi.find(x => x.ID_Realisasi === docId);
    const linkedPlan = rea ? allRencana.find(p => p.ID_Rencana === rea.ID_Rencana) : null;
    extraFields.Status_Realisasi = nextStatus;
    await update(ref(db, `Realisasi_Lembur/${docId}`), extraFields);

    if (nextStatus === "Approved Final" && rea) {
      const approvedRows = [];
      const approvedUpdates = {};
      const compactStamp = buildCompactApprovalStamp(linkedPlan, { ...rea, ...extraFields }, nowReadable);

      rowsToSave.forEach((d, idx) => {
        // Baris karyawan yang ditolak tetap tersimpan di dokumen Realisasi sebagai jejak audit,
        // tetapi tidak dibuatkan record Approved_SPPL maupun Dokumen_Sakit_ITD.
        if (String(d.Row_Approval || "").trim().toLowerCase() === "rejected") return;

        const idApp = `APP-${rea.Mill_Code}-${rea.Tanggal_Lembur.replaceAll("-", "")}-${d.EmployeeNo}-${idx + 1}`;
        const planDetailMatch = linkedPlan && Array.isArray(linkedPlan.Details)
          ? linkedPlan.Details.find(pd => String(pd.EmployeeNo) === String(d.EmployeeNo))
          : null;

        const rowData = {
          ID_Approved: idApp,
          ID_Rencana: rea.ID_Rencana,
          ID_Realisasi: rea.ID_Realisasi,
          Tanggal_Lembur: rea.Tanggal_Lembur,
          EmployeeNo: d.EmployeeNo,
          Nama_Karyawan: d.Nama_Karyawan,
          Department: rea.Department,
          Position: d.Position || "-",
          Code: d.Code || "-",
          Mill_Code: rea.Mill_Code,
          Status_Kerja: String(d.Status_Kerja || "LEMBUR").toUpperCase(),
          Sub_Cuti: d.Sub_Cuti || "",
          Jam_Mulai_Rencana: planDetailMatch ? planDetailMatch.Jam_Mulai_Rencana : d.Jam_Mulai_Rencana,
          Jam_Selesai_Rencana: planDetailMatch ? planDetailMatch.Jam_Selesai_Rencana : d.Jam_Selesai_Rencana,
          Detail_Rencana_Pekerjaan: planDetailMatch ? planDetailMatch.Detail_Rencana_Pekerjaan : d.Detail_Rencana_Pekerjaan,
          Total_Jam_Rencana: planDetailMatch ? planDetailMatch.Total_Jam_Rencana : d.Total_Jam_Rencana,
          Jam_Mulai_Realisasi: d.Jam_Mulai_Realisasi || "00:00",
          Jam_Selesai_Realisasi: d.Jam_Selesai_Realisasi || "00:00",
          Addtitional_Mulai: d.Addtitional_Mulai || "00:00",
          Addtitional_Selesai: d.Addtitional_Selesai || "00:00",
          Detail_Realisasi_Pekerjaan: buildDetailRealisasiExcel(d),
          Total_Jam_Realisasi: calculateRealisasiTotal(d),
          Jam_Mulai_Olah: rea.Jam_Mulai_Olah || "-",
          Jam_Selesai_Olah: rea.Jam_Selesai_Olah || "-",
          Jam_Operasional: rea.Jam_Operasional || "-",
          Olah_TBS_Kg: normalizeOlahTbsForStorage(rea.Olah_TBS_Kg),
          Jam_Mulai_Shift: rea.Jam_Mulai_Shift || "-",
          Jam_Selesai_Shift: rea.Jam_Selesai_Shift || "-",
          Status_NPH: rea.Status_NPH || "Tidak Ada NPH",
          Jam_Mulai_NPH: rea.Jam_Mulai_NPH || "-",
          Jam_Selesai_NPH: rea.Jam_Selesai_NPH || "-",
          Total_Jam_NPH: rea.Total_Jam_NPH || "00:00",
          Status_Breakdown: rea.Status_Breakdown || "Tidak Ada Break Down",
          Jam_Mulai_Breakdown: rea.Jam_Mulai_Breakdown || "-",
          Jam_Selesai_Breakdown: rea.Jam_Selesai_Breakdown || "-",
          Total_Jam_Breakdown: rea.Total_Jam_Breakdown || "00:00",
          Approved_MM_At: compactStamp
        };
        approvedUpdates[`Approved_SPPL/${sanitizeKey(idApp)}`] = rowData;
        approvedRows.push(rowData);

        const stKerja = String(d.Status_Kerja || "").toUpperCase();
        if (["S", "ITD", "CT", "P1", "M"].includes(stKerja)) {
          const idSakitDoc = `MED-${rea.Mill_Code}-${rea.Tanggal_Lembur.replaceAll("-", "")}-${sanitizeKey(d.EmployeeNo)}-${stKerja}`;
          const spInfoFinal = stKerja === "M" ? getEmployeeSpAndLockStatus(d.EmployeeNo, rea.Tanggal_Lembur) : null;
          const spLevelFinal = stKerja === "M" ? (d.SP_Level || spInfoFinal?.nextSpLabelOnRef || "SP 1") : "";

          let cleanSubCuti = "";
          if (stKerja === "CT") {
            cleanSubCuti = String(d.Sub_Cuti || "Cuti Tahunan").trim();
          } else if (stKerja === "M") {
            cleanSubCuti = spLevelFinal;
          }

          let cleanKeterangan = String(d.Detail_Realisasi_Pekerjaan || d.Detail_Rencana_Pekerjaan || "").trim();
          // Bersihkan duplikasi "(Cuti Tahunan)" atau prefix "Batal lembur - " agar rapi
          cleanKeterangan = cleanKeterangan.replace(/^Batal lembur\s*-\s*/i, "").trim();
          if (!cleanKeterangan || stKerja !== "CT" || cleanSubCuti !== "Cuti Khusus") {
            cleanKeterangan = getDefaultDescByStatus(stKerja, cleanSubCuti || "Cuti Tahunan", spLevelFinal);
          }

          approvedUpdates[`Dokumen_Sakit_ITD/${idSakitDoc}`] = {
            ID_Dokumen: idSakitDoc,
            ID_Rencana: rea.ID_Rencana,
            ID_Realisasi: rea.ID_Realisasi,
            Tanggal_Lembur: rea.Tanggal_Lembur,
            Mill_Code: rea.Mill_Code,
            Department: rea.Department,
            EmployeeNo: d.EmployeeNo,
            Nama_Karyawan: d.Nama_Karyawan,
            Position: d.Position || "-",
            Status_Kerja: stKerja,
            Sub_Cuti: cleanSubCuti,
            SP_Level: spLevelFinal,
            Keterangan: cleanKeterangan,
            Attachment_Data: "",
            Attachment_Name: "",
            Personalia_Note: "",
            Status_Verifikasi: "Wajib Attachment Dokumen",
            Created_At: nowIso,
            Updated_At: nowIso
          };
        }
      });

      await update(ref(db), approvedUpdates);

      if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
        fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
          method: "POST",
          mode: "no-cors",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body: JSON.stringify({ rows: approvedRows })
        }).catch(err => console.warn("Webhook error:", err));
      }
    }
  }

  window.closeModal("modal-detail");
  await refreshAllData();
  alert(`Dokumen ${docId} berhasil diperbarui menjadi "${nextStatus}"!`);
};

// =========================================================================
// 10. VIEW C: APPROVED SPPL (FINAL), EXPORT EXCEL, PDF & EXPORT TXT HRMS
// =========================================================================
function getApprovedDateRange() {
  return {
    dateFrom: document.getElementById("filter-approved-date-from")?.value || "",
    dateTo: document.getElementById("filter-approved-date-to")?.value || ""
  };
}

function isDateWithinApprovedRange(dateValue, range = getApprovedDateRange()) {
  const date = String(dateValue || "");
  if (!date) return false;
  if (range.dateFrom && date < range.dateFrom) return false;
  if (range.dateTo && date > range.dateTo) return false;
  return true;
}

function validateApprovedDateRange({ requireBoth = false } = {}) {
  const range = getApprovedDateRange();
  if (range.dateFrom && range.dateTo && range.dateFrom > range.dateTo) {
    alert("Tanggal Awal tidak boleh melewati Tanggal Akhir.");
    return null;
  }
  if (requireBoth && (!range.dateFrom || !range.dateTo)) {
    alert("Untuk Export PDF, isi Tanggal Awal dan Tanggal Akhir terlebih dahulu.");
    return null;
  }
  if (Boolean(range.dateFrom) !== Boolean(range.dateTo)) {
    alert("Lengkapi kedua tanggal, atau kosongkan keduanya untuk memilih semua tanggal.");
    return null;
  }
  return range;
}

function getApprovedDateRangeLabel(range = getApprovedDateRange()) {
  if (!range.dateFrom && !range.dateTo) return "ALL";
  return `${range.dateFrom || "AWAL"}_sd_${range.dateTo || "AKHIR"}`;
}

window.clearApprovedDateRange = function () {
  const fromEl = document.getElementById("filter-approved-date-from");
  const toEl = document.getElementById("filter-approved-date-to");
  if (fromEl) { fromEl.value = ""; fromEl.max = ""; }
  if (toEl) { toEl.value = ""; toEl.min = ""; }
  window.renderApprovedTable?.();
};

function getFilteredApprovedRowsForExport() {
  const range = getApprovedDateRange();
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  return allApproved.filter(r => {
    if (!canAccessMill(currentUser, r.Mill_Code)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, r.Department)) return false;
    if (!isDateWithinApprovedRange(r.Tanggal_Lembur, range)) return false;
    if (millFilter !== "ALL" && r.Mill_Code !== millFilter) return false;
    if (deptFilter !== "ALL" && String(r.Department).toUpperCase() !== deptFilter) return false;
    return true;
  });
}

function getBackupCode3Digit() {
  const el = document.getElementById("txt-backup-code");
  const raw = String(el?.value || "999").replace(/\D/g, "").slice(0, 3);
  return raw.padStart(3, "0") || "999";
}

function downloadPlainTextFile(filename, textContent) {
  const blob = new Blob([textContent], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Helper format 1 baris TXT HRMS (Fixed-width 39 karakter: 1 + 16 + 8 + 12 + 3)
function buildHrmsTxtLine(r, mode, code3) {
  const prefix = mode === "RENCANA" ? "8" : "9";
  const empNo = String(r.EmployeeNo || "").trim().padEnd(16, " ");
  const tgl = formatDateDDMMYYYYNoSlash(r.Tanggal_Lembur);

  const detailText = String(
    mode === "RENCANA"
      ? (r.Detail_Rencana_Pekerjaan || "")
      : (r.Detail_Realisasi_Pekerjaan || r.Detail_Rencana_Pekerjaan || "")
  ).toUpperCase();
  const statusText = `${r.Status_Lembur || ""} ${r.Status_Karyawan || ""} ${r.Status || ""} ${detailText}`.toUpperCase();

  // Status tidak bekerja (CT, ITD, S, P1, M) -> 12 spasi blank
  const isNonWork = /\b(CT|ITD|S|P1|M)\b/.test(statusText);
  // Status HK atau jam 00:00 -> 12 digit '0' (000000000000)
  const isHK = /\bHK\b/.test(statusText);

  const rawMulai = mode === "RENCANA" ? r.Jam_Mulai_Rencana : r.Jam_Mulai_Realisasi;
  const rawSelesai = mode === "RENCANA" ? r.Jam_Selesai_Rencana : r.Jam_Selesai_Realisasi;
  const rawTotal = mode === "RENCANA" ? r.Total_Jam_Rencana : r.Total_Jam_Realisasi;

  let blokJam = "";
  if (isNonWork) {
    blokJam = "            "; // 12 spasi blank
  } else if (isHK || !rawTotal || rawTotal === "00:00" || rawTotal === "0:00") {
    blokJam = "000000000000"; // 12 digit nol (0000 mulai + 0000 selesai + 0000 total)
  } else {
    const jamMulai = formatTimeHHMMNoColon(rawMulai).padStart(4, "0");
    const jamSelesai = formatTimeHHMMNoColon(rawSelesai).padStart(4, "0");
    const totalJam = formatTimeHHMMNoColon(rawTotal).padStart(4, "0");
    blokJam = `${jamMulai}${jamSelesai}${totalJam}`;
  }

  return `${prefix}${empNo}${tgl}${blokJam}${code3}`;
}

// =========================================================================
// EXPORT HRMS EXCEL 97-2003 (.XLS) — RENCANA FINAL / REALISASI FINAL / KEDUANYA
// Rencana Final = Status_Rencana "Approved MM"
// Realisasi Final = Status_Realisasi "Approved Final" + Rencana induk "Approved MM"
// Keduanya = hanya karyawan yang ada pada kedua dokumen final.
// Baris Row_Approval "Rejected" tidak ikut diekspor.
// =========================================================================
function getHrmsExportFilters() {
  const range = getApprovedDateRange();
  return {
    dateFrom: range.dateFrom,
    dateTo: range.dateTo,
    mill: document.getElementById("filter-approved-mill")?.value || "ALL",
    dept: document.getElementById("filter-approved-dept")?.value || "ALL"
  };
}

function isHrmsDocumentInScope(doc, filters) {
  if (!doc || !canAccessMill(currentUser, doc.Mill_Code)) return false;
  if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, doc.Department)) return false;
  if (!isDateWithinApprovedRange(doc.Tanggal_Lembur, { dateFrom: filters.dateFrom || "", dateTo: filters.dateTo || "" })) return false;
  if (filters.mill !== "ALL" && String(doc.Mill_Code || "").toUpperCase() !== filters.mill.toUpperCase()) return false;
  if (filters.dept !== "ALL" && String(doc.Department || "").toUpperCase() !== filters.dept.toUpperCase()) return false;
  return true;
}

function isHrmsRejectedDetail(detail) {
  return String(detail?.Row_Approval || "").trim().toLowerCase() === "rejected";
}

function findHrmsDetailByEmployee(details, employeeNo) {
  const key = String(employeeNo || "").trim().toUpperCase();
  if (!key || !Array.isArray(details)) return null;
  return details.find(d => String(d?.EmployeeNo || "").trim().toUpperCase() === key) || null;
}

// Konversi jam HH:MM menjadi angka desimal untuk file HRMS Excel (.XLS) saja.
// Contoh: 18:00 -> 18, 16:30 -> 16.5, 04:15 -> 4.25.
// Nilai kosong tetap kosong; format yang bukan jam dibiarkan apa adanya.
function formatHrmsExcelHourValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number") return value;

  const text = String(value).trim();
  if (!text) return "";

  const timeMatch = text.match(/^(\d{1,3}):([0-5]\d)$/);
  if (timeMatch) {
    const hours = Number(timeMatch[1]);
    const minutes = Number(timeMatch[2]);
    // Enam desimal menjaga akurasi konversi menit ke pecahan jam.
    return Number((hours + minutes / 60).toFixed(6));
  }

  // Jika nilainya sudah berupa angka desimal, pastikan Excel menerima angka.
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return value;
}

function getHrmsFinalPlanDocuments(filters) {
  return allRencana.filter(p =>
    p.Status_Rencana === "Approved MM" && isHrmsDocumentInScope(p, filters)
  );
}

function getHrmsFinalRealizationDocuments(filters) {
  return allRealisasi.filter(r => {
    if (r.Status_Realisasi !== "Approved Final" || !isHrmsDocumentInScope(r, filters)) return false;
    const plan = allRencana.find(p => p.ID_Rencana === r.ID_Rencana);
    return !!plan && plan.Status_Rencana === "Approved MM" && isHrmsDocumentInScope(plan, filters);
  });
}

function buildHrmsPlanExportRows(filters) {
  const rows = [];
  getHrmsFinalPlanDocuments(filters).forEach(plan => {
    (Array.isArray(plan.Details) ? plan.Details : []).forEach(d => {
      if (isHrmsRejectedDetail(d)) return;
      rows.push([
        d.EmployeeNo || "",
        d.Nama_Karyawan || "",
        plan.Mill_Code || "",
        plan.Tanggal_Lembur || "",
        formatHrmsExcelHourValue(d.Jam_Mulai_Rencana || ""),
        formatHrmsExcelHourValue(d.Jam_Selesai_Rencana || ""),
        formatHrmsExcelHourValue(d.Total_Jam_Rencana || ""),
        d.Detail_Rencana_Pekerjaan || ""
      ]);
    });
  });
  return rows;
}

function buildHrmsRealizationExportRows(filters) {
  const rows = [];
  getHrmsFinalRealizationDocuments(filters).forEach(rea => {
    const plan = allRencana.find(p => p.ID_Rencana === rea.ID_Rencana);
    const realizationDetails = Array.isArray(rea.Details) ? rea.Details : [];
    realizationDetails.forEach(d => {
      if (isHrmsRejectedDetail(d)) return;
      const planDetail = findHrmsDetailByEmployee(plan?.Details, d.EmployeeNo);
      if (!planDetail || isHrmsRejectedDetail(planDetail)) return;
      rows.push([
        d.EmployeeNo || "",
        d.Nama_Karyawan || planDetail.Nama_Karyawan || "",
        rea.Department || plan.Department || "",
        d.Position || planDetail.Position || "",
        d.Code || planDetail.Code || "",
        rea.Mill_Code || plan.Mill_Code || "",
        formatHrmsExcelHourValue(planDetail.Jam_Mulai_Rencana || d.Jam_Mulai_Rencana || "00:00"),
        formatHrmsExcelHourValue(planDetail.Jam_Selesai_Rencana || d.Jam_Selesai_Rencana || "00:00"),
        planDetail.Detail_Rencana_Pekerjaan || d.Detail_Rencana_Pekerjaan || "",
        formatHrmsExcelHourValue(planDetail.Total_Jam_Rencana || d.Total_Jam_Rencana || "00:00"),
        formatHrmsExcelHourValue(d.Jam_Mulai_Realisasi || "00:00"),
        formatHrmsExcelHourValue(d.Jam_Selesai_Realisasi || "00:00"),
        formatHrmsExcelHourValue(d.Addtitional_Mulai || "00:00"),
        formatHrmsExcelHourValue(d.Addtitional_Selesai || "00:00"),
        d.Detail_Realisasi_Pekerjaan || "",
        formatHrmsExcelHourValue(calculateRealisasiTotal(d))
      ]);
    });
  });
  return rows;
}

function buildHrmsCombinedExportRows(filters) {
  // Format Realisasi Final/Keduanya sama-sama satu baris per karyawan,
  // dengan data Rencana dan Realisasi serta dua kolom sesi Additional.
  return buildHrmsRealizationExportRows(filters);
}

function downloadHrmsXls(headers, rows, sheetName, fileName, columnWidths) {
  if (typeof XLSX === "undefined") {
    alert("Library Excel (SheetJS) belum tersedia. Periksa koneksi internet atau pemuatan library XLSX pada index.html.");
    return false;
  }
  if (!rows.length) {
    alert("Tidak ada data final yang memenuhi filter untuk diekspor. Pastikan status dokumen sudah final dan tidak ada baris yang ditolak.");
    return false;
  }

  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  ws["!cols"] = columnWidths.map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  // BIFF8 = format Microsoft Excel 97–2003, bukan XLSX yang sekadar diganti ekstensi.
  XLSX.writeFile(wb, fileName, { bookType: "biff8" });
  return true;
}

function runHrmsExport(mode) {
  if (!requirePermission("approved.export_hrms")) {
    alert("Akses Export HRMS belum diberikan.");
    return;
  }
  if (!validateApprovedDateRange()) return;

  const filters = getHrmsExportFilters();
  const dateLabel = getApprovedDateRangeLabel({ dateFrom: filters.dateFrom, dateTo: filters.dateTo });
  const millLabel = filters.mill || "ALL";
  const deptLabel = filters.dept || "ALL";
  const suffix = `${dateLabel}_${millLabel}_${deptLabel}`;

  try {
    if (mode === "rencana") {
      const headers = [
        "NIK", "NAMA", "KODE WILAYAH", "TANGGAL RENCANA",
        "JAM MULAI RENCANA", "JAM SELESAI RENCANA", "TOTAL JAM RENCANA", "DETAIL PEKERJAAN RENCANA"
      ];
      const rows = buildHrmsPlanExportRows(filters);
      downloadHrmsXls(headers, rows, "Rencana Final", `HRMS_Rencana_Final_${suffix}.xls`, [18, 28, 16, 16, 18, 20, 18, 48]);
    } else if (mode === "realisasi") {
      const headers = [
        "EmployeeNo", "Nama_Karyawan", "Department", "Position", "Code", "Mill_Code",
        "Jam_Mulai_Rencana", "Jam_Selesai_Rencana", "Detail_Rencana_Pekerjaan", "Total_Jam_Rencana",
        "Jam_Mulai_Realisasi", "Jam_Selesai_Realisasi", "Addtitional_Mulai", "Addtitional_Selesai",
        "Detail_Realisasi_Pekerjaan", "Total_Jam_Realisasi"
      ];
      const rows = buildHrmsRealizationExportRows(filters);
      downloadHrmsXls(headers, rows, "Realisasi Final", `HRMS_Realisasi_Final_${suffix}.xls`, [20, 28, 16, 18, 12, 12, 18, 18, 42, 18, 20, 20, 18, 18, 42, 18]);
    } else if (mode === "keduanya") {
      const headers = [
        "EmployeeNo", "Nama_Karyawan", "Department", "Position", "Code", "Mill_Code",
        "Jam_Mulai_Rencana", "Jam_Selesai_Rencana", "Detail_Rencana_Pekerjaan", "Total_Jam_Rencana",
        "Jam_Mulai_Realisasi", "Jam_Selesai_Realisasi", "Addtitional_Mulai", "Addtitional_Selesai",
        "Detail_Realisasi_Pekerjaan", "Total_Jam_Realisasi"
      ];
      const rows = buildHrmsCombinedExportRows(filters);
      downloadHrmsXls(headers, rows, "Rencana+Realisasi", `HRMS_Rencana_dan_Realisasi_Final_${suffix}.xls`, [20, 28, 16, 18, 12, 12, 18, 18, 42, 18, 20, 20, 18, 18, 42, 18]);
    }
  } catch (err) {
    console.error("Export HRMS gagal:", err);
    alert(`Export HRMS gagal: ${err?.message || err}`);
  }

  const modal = document.getElementById("hrms-export-modal");
  if (modal) modal.style.display = "none";
}

function initHrmsExportUi() {
  const excelButton = document.getElementById("btn-export-excel");
  let hrmsButton = document.getElementById("btn-export-hrms");
  if (!hrmsButton && excelButton) {
    hrmsButton = document.createElement("button");
    hrmsButton.id = "btn-export-hrms";
    hrmsButton.type = "button";
    hrmsButton.className = "btn btn-sm payroll-admin-txt-only hidden";
    hrmsButton.textContent = "📊 Export HRMS";
    hrmsButton.title = "Ekspor Rencana Final, Realisasi Final, atau keduanya ke format Excel 97–2003 (.xls)";
    hrmsButton.style.cssText = "background:#f59e0b;color:#fff;border:1px solid #d97706;font-weight:700;";
    excelButton.insertAdjacentElement("afterend", hrmsButton);
  }
  if (hrmsButton && !hrmsButton.dataset.hrmsClickBound) {
    hrmsButton.dataset.hrmsClickBound = "true";
    hrmsButton.addEventListener("click", () => {
      const modal = document.getElementById("hrms-export-modal");
      if (modal) modal.style.display = "flex";
    });
  }

  if (!document.getElementById("hrms-export-modal")) {
    const modal = document.createElement("div");
    modal.id = "hrms-export-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "hrms-export-title");
    modal.style.cssText = "display:none;position:fixed;inset:0;z-index:10050;background:rgba(15,23,42,.58);align-items:center;justify-content:center;padding:16px;";
    modal.innerHTML = `
      <div style="width:min(100%,440px);background:#fff;border-radius:14px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.25);">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px;">
          <h3 id="hrms-export-title" style="margin:0;font-size:1.12rem;color:#0f172a;">📊 Export HRMS</h3>
          <button type="button" id="hrms-export-close" aria-label="Tutup" style="border:0;background:#f1f5f9;border-radius:8px;padding:6px 10px;cursor:pointer;font-size:18px;">×</button>
        </div>
        <p style="margin:0 0 14px;color:#475569;font-size:.9rem;">Pilih data final yang akan diekspor ke Microsoft Excel 97–2003 (.xls). Data mengikuti filter tanggal, Mill, dan departemen pada halaman Approved SPPL.</p>
        <div style="display:grid;gap:9px;">
          <button type="button" data-hrms-mode="rencana" class="btn btn-primary" style="width:100%;padding:11px;">Export Rencana Final</button>
          <button type="button" data-hrms-mode="realisasi" class="btn btn-success" style="width:100%;padding:11px;">Export Realisasi Final</button>
          <button type="button" data-hrms-mode="keduanya" class="btn" style="width:100%;padding:11px;background:#f59e0b;color:#fff;border:1px solid #d97706;">Export Keduanya (Hanya yang sama-sama Final)</button>
        </div>
        <p style="font-size:.78rem;color:#64748b;margin:13px 0 0;">Status final: Rencana = Approved MM; Realisasi = Approved Final. Baris karyawan berstatus Rejected tidak disertakan.</p>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", event => {
      if (event.target === modal) modal.style.display = "none";
    });
    modal.querySelector("#hrms-export-close")?.addEventListener("click", () => {
      modal.style.display = "none";
    });
    modal.querySelectorAll("[data-hrms-mode]").forEach(button => {
      button.addEventListener("click", () => runHrmsExport(button.dataset.hrmsMode));
    });
  }
}

// App.js dimuat setelah struktur utama index.html, sehingga tombol bisa dibuat langsung.
initHrmsExportUi();

// Export TXT: satu tombol, pilihan Rencana atau Realisasi.
function runApprovedTxtExport(mode) {
  const permissionKey = mode === "RENCANA" ? "approved.export_txt_rencana" : "approved.export_txt_realisasi";
  if (!requirePermission(permissionKey)) return;
  if (!validateApprovedDateRange()) return;
  const rows = getFilteredApprovedRowsForExport();
  if (rows.length === 0) {
    alert(`Tidak ada data Approved SPPL pada filter ini untuk Export TXT ${mode}.`);
    return;
  }
  const code3 = getBackupCode3Digit();
  const dateVal = getApprovedDateRangeLabel();
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const lines = rows.map(r => buildHrmsTxtLine(r, mode, code3));
  downloadPlainTextFile(`HRMS_${mode === "RENCANA" ? "Rencana" : "Realisasi"}_${dateVal}_${millFilter}.txt`, lines.join("\r\n"));
  window.closeModal("modal-export-txt");
}

document.getElementById("btn-export-txt")?.addEventListener("click", () => {
  if (!(hasPermission("approved.export_txt_rencana") || hasPermission("approved.export_txt_realisasi"))) {
    alert("Akses Export TXT belum diberikan."); return;
  }
  document.getElementById("modal-export-txt")?.classList.remove("hidden");
});
document.getElementById("btn-export-txt-rencana")?.addEventListener("click", () => runApprovedTxtExport("RENCANA"));
document.getElementById("btn-export-txt-realisasi")?.addEventListener("click", () => runApprovedTxtExport("REALISASI"));

window.renderApprovedTable = function () {
  if (!hasPermission("approved.view")) return;
  const dateRange = validateApprovedDateRange();
  if (!dateRange) return;
  const millSel = document.getElementById("filter-approved-mill");
  const deptSel = document.getElementById("filter-approved-dept");

  if (millSel && deptSel) {
    const curMill = millSel.value;
    const curDept = deptSel.value;

    const allowedMills = parseAllowedMills(currentUser.Mill_Code);
    const mills = getUserAllowedMillCodes(currentUser, false);

    const allowedDepartments = parseAllowedDepartments(currentUser.Department);
    const isAllDept = allowedDepartments.includes("ALL") || isPersonaliaUser(currentUser) || ["KTU", "MM", "Askep", "Payroll", "Admin"].includes(currentUser.Role);
    const depts = isAllDept ? ALL_8_DEPARTMENTS : allowedDepartments;

    millSel.innerHTML = (mills.length > 1 ? `<option value="ALL">Semua Mill (${mills.length} Mill)</option>` : "") +
      mills.map(m => `<option value="${m}" ${m === curMill ? "selected" : ""}>${m}</option>`).join("");
    deptSel.innerHTML = (depts.length > 1 ? `<option value="ALL">Semua Departemen</option>` : "") +
      depts.map(d => `<option value="${d}" ${d === curDept ? "selected" : ""}>${d}</option>`).join("");
  }

  const millFilter = millSel?.value || "ALL";
  const deptFilter = deptSel?.value || "ALL";

  const rows = allApproved.filter(r => {
    if (!canAccessMill(currentUser, r.Mill_Code)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, r.Department)) return false;
    if (!isDateWithinApprovedRange(r.Tanggal_Lembur, dateRange)) return false;
    if (millFilter !== "ALL" && r.Mill_Code !== millFilter) return false;
    if (deptFilter !== "ALL" && String(r.Department).toUpperCase() !== deptFilter) return false;
    return true;
  });

  const tbody = document.getElementById("approved-tbody");
  if (!tbody) return;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="23" style="text-align:center;color:#64748b;padding:20px;">Belum ada data Approved SPPL pada filter ini.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map(r => `
    <tr>
      <td><strong>${r.EmployeeNo}</strong></td>
      <td>${r.Nama_Karyawan}</td>
      <td>${r.Department}</td>
      <td>${r.Position}</td>
      <td>${r.Code || "-"}</td>
      <td>${r.Mill_Code}</td>
      <td>${r.Jam_Mulai_Rencana}</td>
      <td>${r.Jam_Selesai_Rencana}</td>
      <td>${r.Total_Jam_Rencana}</td>
      <td>${r.Detail_Rencana_Pekerjaan}</td>
      <td>${r.Jam_Mulai_Realisasi}</td>
      <td>${r.Jam_Selesai_Realisasi}</td>
      <td>${r.Addtitional_Mulai || "00:00"}</td>
      <td>${r.Addtitional_Selesai || "00:00"}</td>
      <td><strong>${r.Total_Jam_Realisasi}</strong></td>
      <td>${r.Detail_Realisasi_Pekerjaan}</td>
      <td>${r.Jam_Mulai_Olah} - ${r.Jam_Selesai_Olah} (<strong>${r.Jam_Operasional}</strong>)</td>
      <td><strong>${formatOlahTbsDisplay(r.Olah_TBS_Kg)}</strong></td>
      <td>${r.Jam_Mulai_Shift} - ${r.Jam_Selesai_Shift}</td>
      <td>${r.Status_NPH} (${r.Jam_Mulai_NPH} - ${r.Jam_Selesai_NPH} | <strong>${r.Total_Jam_NPH}</strong>)</td>
      <td>${r.Status_Breakdown || "Tidak Ada Break Down"} (${r.Jam_Mulai_Breakdown || "-"} - ${r.Jam_Selesai_Breakdown || "-"} | <strong>${r.Total_Jam_Breakdown || "00:00"}</strong>)</td>
      <td><small>${r.Approved_MM_At}</small></td>
      <td>${r.Unlock_Reason ? `<span style="color:#92400e;font-weight:600;">${escapeHtml(r.Unlock_Reason)}</span><br><small style="color:#64748b;">oleh ${escapeHtml(r.Unlocked_By || "Payroll")}</small>` : "-"}</td>
    </tr>
  `).join("");
};

document.getElementById("btn-export-excel")?.addEventListener("click", () => {
  if (!requirePermission("approved.export_excel")) return;
  const dateRange = validateApprovedDateRange();
  if (!dateRange) return;
  if (!canExportApprovedExcel(currentUser)) {
    alert("Akses ditolak! Fitur Export Excel hanya untuk Personalia, KTU, MM, Payroll, dan Admin.");
    return;
  }
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  const rows = getFilteredApprovedRowsForExport();

  if (rows.length === 0) {
    alert("Tidak ada data Approved SPPL untuk diunduh!");
    return;
  }

  const headersOrder = [
    "ID_Approved", "Tanggal_Lembur", "EmployeeNo", "Nama_Karyawan",
    "Department", "Position", "Code", "Mill_Code",
    "Jam_Mulai_Rencana", "Jam_Selesai_Rencana", "Detail_Rencana_Pekerjaan", "Total_Jam_Rencana",
    "Jam_Mulai_Realisasi", "Jam_Selesai_Realisasi", "Addtitional_Mulai", "Addtitional_Selesai", "Detail_Realisasi_Pekerjaan", "Total_Jam_Realisasi",
    "Jam_Mulai_Olah", "Jam_Selesai_Olah", "Jam_Operasional", "Olah_TBS_Kg",
    "Jam_Mulai_Shift", "Jam_Selesai_Shift",
    "Status_NPH", "Jam_Mulai_NPH", "Jam_Selesai_NPH", "Total_Jam_NPH",
    "Status_Breakdown", "Jam_Mulai_Breakdown", "Jam_Selesai_Breakdown", "Total_Jam_Breakdown",
    "Approved_MM_At"
  ];

  const exportRows = rows.map(r => {
    let enrichedRow = { ...r };
    if (!enrichedRow.Status_Kerja) {
      const reaDoc = allRealisasi.find(x => x.Mill_Code === r.Mill_Code && x.Department === r.Department && x.Tanggal_Lembur === r.Tanggal_Lembur);
      const reaEmp = reaDoc?.Details ? reaDoc.Details.find(e => e.EmployeeNo === r.EmployeeNo) : null;
      if (reaEmp) {
        enrichedRow.Status_Kerja = reaEmp.Status_Kerja;
        enrichedRow.Sub_Cuti = reaEmp.Sub_Cuti || "";
      }
    }

    const detailRealisasiFinal = buildDetailRealisasiExcel(enrichedRow);

    return {
      ID_Approved: r.ID_Approved || "-",
      Tanggal_Lembur: r.Tanggal_Lembur || "-",
      EmployeeNo: r.EmployeeNo,
      Nama_Karyawan: r.Nama_Karyawan,
      Department: r.Department,
      Position: r.Position,
      Code: r.Code || "-",
      Mill_Code: r.Mill_Code,
      Jam_Mulai_Rencana: r.Jam_Mulai_Rencana,
      Jam_Selesai_Rencana: r.Jam_Selesai_Rencana,
      Detail_Rencana_Pekerjaan: r.Detail_Rencana_Pekerjaan || "-",
      Total_Jam_Rencana: r.Total_Jam_Rencana,
      Jam_Mulai_Realisasi: r.Jam_Mulai_Realisasi,
      Jam_Selesai_Realisasi: r.Jam_Selesai_Realisasi,
      Addtitional_Mulai: r.Addtitional_Mulai || "00:00",
      Addtitional_Selesai: r.Addtitional_Selesai || "00:00",
      Detail_Realisasi_Pekerjaan: detailRealisasiFinal,
      Total_Jam_Realisasi: String(enrichedRow.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR" ? calculateRealisasiTotal(enrichedRow) : (r.Total_Jam_Realisasi || "00:00"),
      Jam_Mulai_Olah: r.Jam_Mulai_Olah,
      Jam_Selesai_Olah: r.Jam_Selesai_Olah,
      Jam_Operasional: r.Jam_Operasional,
      Olah_TBS_Kg: normalizeOlahTbsForExcel(r.Olah_TBS_Kg),
      Jam_Mulai_Shift: r.Jam_Mulai_Shift,
      Jam_Selesai_Shift: r.Jam_Selesai_Shift,
      Status_NPH: r.Status_NPH,
      Jam_Mulai_NPH: r.Jam_Mulai_NPH,
      Jam_Selesai_NPH: r.Jam_Selesai_NPH,
      Total_Jam_NPH: r.Total_Jam_NPH,
      Status_Breakdown: r.Status_Breakdown || "Tidak Ada Break Down",
      Jam_Mulai_Breakdown: r.Jam_Mulai_Breakdown || "-",
      Jam_Selesai_Breakdown: r.Jam_Selesai_Breakdown || "-",
      Total_Jam_Breakdown: r.Total_Jam_Breakdown || "00:00",
      Approved_MM_At: r.Approved_MM_At
    };
  });

  const ws = XLSX.utils.json_to_sheet(exportRows, { header: headersOrder });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Approved_SPPL");
  XLSX.writeFile(wb, `Approved_SPPL_${getApprovedDateRangeLabel(dateRange)}_${millFilter}_${deptFilter}.xlsx`);
});

// =========================================================================
// 10A. EXPORT PDF PER TANGGAL + DEPARTMENT (MAKSIMAL 20 ORANG PER HALAMAN)
// =========================================================================
document.getElementById("btn-export-pdf")?.addEventListener("click", () => {
  if (!requirePermission("approved.export_pdf")) {
    alert("Akses Export PDF belum diberikan.");
    return;
  }

  const dateRange = validateApprovedDateRange({ requireBoth: true });
  if (!dateRange) return;
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  if (millFilter === "ALL") {
    alert("Pilih satu Mill spesifik sebelum Export PDF.");
    return;
  }
  // Department ALL diperbolehkan: setiap Department akan dibuat sebagai kelompok/halaman
  // tersendiri. Jika memilih satu Department, hanya Department tersebut yang dicetak.
  const matchesPdfDepartment = department =>
    deptFilter === "ALL" || String(department || "").toUpperCase() === deptFilter.toUpperCase();

  const inRangeForPdf = date => isDateWithinApprovedRange(date, dateRange);
  const plansOnScope = allRencana.filter(p =>
    inRangeForPdf(p.Tanggal_Lembur) &&
    String(p.Mill_Code || "").toUpperCase() === millFilter.toUpperCase() &&
    matchesPdfDepartment(p.Department) &&
    canAccessMill(currentUser, p.Mill_Code) &&
    (isPersonaliaUser(currentUser) || canAccessDept(currentUser, p.Department))
  );

  if (plansOnScope.length === 0) {
    alert("Tidak ditemukan Rencana Lembur pada rentang tanggal dan pilihan Mill/Department tersebut.");
    return;
  }

  const unapprovedPlans = plansOnScope.filter(p => p.Status_Rencana !== "Approved MM");
  if (unapprovedPlans.length > 0) {
    const detail = unapprovedPlans.slice(0, 8).map(x => `${x.ID_Rencana}: ${x.Status_Rencana}`).join("\n");
    alert(`PDF belum dapat dibuat karena terdapat Rencana yang belum Approved Final:\n${detail}${unapprovedPlans.length > 8 ? "\n..." : ""}`);
    return;
  }

  const realizationByPlan = new Map();
  for (const plan of plansOnScope) {
    const linkedRea = allRealisasi.find(r =>
      r.ID_Rencana === plan.ID_Rencana &&
      !String(r.Status_Realisasi || "").startsWith("Rejected")
    );
    if (!linkedRea) {
      alert(`Rencana ${plan.ID_Rencana} belum memiliki pengajuan Realisasi Lembur.`);
      return;
    }
    if (linkedRea.Status_Realisasi !== "Approved Final") {
      alert(`Realisasi ${linkedRea.ID_Realisasi || "-"} untuk ${plan.ID_Rencana} belum Approved Final (status: ${linkedRea.Status_Realisasi || "-"}).`);
      return;
    }
    realizationByPlan.set(plan.ID_Rencana, linkedRea);
  }

  const approvedRows = allApproved.filter(r =>
    inRangeForPdf(r.Tanggal_Lembur) &&
    String(r.Mill_Code || "").toUpperCase() === millFilter.toUpperCase() &&
    matchesPdfDepartment(r.Department) &&
    canAccessMill(currentUser, r.Mill_Code) &&
    (isPersonaliaUser(currentUser) || canAccessDept(currentUser, r.Department))
  );
  if (approvedRows.length === 0) {
    alert("Tidak ada data Approved SPPL Final pada rentang tanggal yang dipilih.");
    return;
  }

  // Bentuk kelompok berdasarkan tanggal DAN Department. Ini memastikan Department
  // tidak pernah tercampur pada halaman yang sama, termasuk saat filter Department = ALL.
  const groupKeys = [...new Set(plansOnScope.map(p => JSON.stringify([
    String(p.Tanggal_Lembur || ""), String(p.Department || "")
  ])))].sort((a, b) => {
    const [dateA, deptA] = JSON.parse(a);
    const [dateB, deptB] = JSON.parse(b);
    return dateA.localeCompare(dateB) || deptA.localeCompare(deptB, "id");
  });
  const dateGroups = [];
  for (const groupKey of groupKeys) {
    const [dateVal, departmentVal] = JSON.parse(groupKey);
    const rows = approvedRows
      .filter(r => String(r.Tanggal_Lembur || "") === dateVal &&
        String(r.Department || "") === departmentVal)
      .sort((a, b) => String(a.Nama_Karyawan || "").localeCompare(String(b.Nama_Karyawan || ""), "id"));
    if (rows.length === 0) {
      alert(`Data Approved SPPL tanggal ${formatDateDDMMYYYY(dateVal)} Department ${departmentVal} tidak ditemukan. PDF dibatalkan agar tidak ada data yang terlewat.`);
      return;
    }
    const plansForDateDepartment = plansOnScope.filter(p =>
      String(p.Tanggal_Lembur || "") === dateVal && String(p.Department || "") === departmentVal
    );
    dateGroups.push({ dateVal, department: departmentVal, rows, plans: plansForDateDepartment });
  }

  // Cap digital dipertahankan dari format PDF asli.
  const escapeHTML = str => String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
  const cleanSignerName = labelStr => {
    const raw = String(labelStr || "").trim();
    if (!raw) return "..........................";
    return escapeHTML(raw.replace(/\s*\([^)]*\)\s*$/, ""));
  };
  const formatStampDateTime = tsStr => {
    const raw = String(tsStr || "").trim();
    if (!raw) return "";
    if (raw.includes("/")) return escapeHTML(raw.replace(/\s+/, " • "));
    const d = new Date(raw);
    if (isNaN(d.getTime())) return escapeHTML(raw);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${dd}/${mm}/${yyyy} • ${hh}:${min}`;
  };
  const buildDigitalStamp = (nameVal, timeVal, alignClass = "") => {
    const rawName = String(nameVal || "").trim();
    if (!rawName) return `<td class="${alignClass}" style="height:44px;"></td>`;
    const cleanName = cleanSignerName(rawName);
    const stampTime = formatStampDateTime(timeVal);
    const alignStyle = alignClass === "s-left" ? "margin-right:auto;" : alignClass === "s-right" ? "margin-left:auto;" : "margin:0 auto;";
    return `<td class="${alignClass}" style="vertical-align:middle;padding:3px 0;">
      <div style="display:inline-block;${alignStyle}border:2px double #0284c7;border-radius:4px;padding:2px 6px;color:#0284c7;background:#f0f9ff;text-align:center;line-height:1.15;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
        <div style="font-size:6.5px;font-weight:800;letter-spacing:0.3px;">✔ DIGITAL APPROVED</div>
        <div style="font-size:7px;font-weight:700;margin-top:1px;">${cleanName}</div>
        ${stampTime ? `<div style="font-size:6px;font-weight:600;margin-top:1px;">${stampTime}</div>` : ""}
      </div>
    </td>`;
  };

  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const waktuCetak = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const pageSections = [];
  const PDF_ROWS_PER_PAGE = 20;

  for (const group of dateGroups) {
    const { dateVal, department, rows, plans } = group;
    const departmentVal = department || deptFilter;
    const chunks = [];
    for (let i = 0; i < rows.length; i += PDF_ROWS_PER_PAGE) {
      chunks.push(rows.slice(i, i + PDF_ROWS_PER_PAGE));
    }

    const primaryPlan = plans[0];
    const primaryRea = realizationByPlan.get(primaryPlan.ID_Rencana) || {};
    const firstRow = rows[0];
    const isOlahDept = isOlahShiftNphDept(departmentVal);
    const hasBreakdownDept = isBreakdownDept(departmentVal);
    const jamMulaiOlah = isOlahDept ? (primaryRea.Jam_Mulai_Olah || firstRow.Jam_Mulai_Olah || "00:00") : "-";
    const jamSelesaiOlah = isOlahDept ? (primaryRea.Jam_Selesai_Olah || firstRow.Jam_Selesai_Olah || "00:00") : "-";
    const olahTbsPdfVal = isOlahDept ? (parseOlahTbsKgInput(primaryRea.Olah_TBS_Kg).valid ? primaryRea.Olah_TBS_Kg : firstRow.Olah_TBS_Kg) : "-";
    const olahTbsPdfDisplay = isOlahDept ? formatOlahTbsDisplay(olahTbsPdfVal) : "-";
    const statusNphRaw = isOlahDept ? (primaryRea.Status_NPH || firstRow.Status_NPH || "Tidak Ada NPH") : "Tidak";
    const statusNphShort = statusNphRaw === "Ada NPH" ? "Ada" : "Tidak";
    const jamMulaiNph = (isOlahDept && statusNphRaw === "Ada NPH") ? (primaryRea.Jam_Mulai_NPH || firstRow.Jam_Mulai_NPH || "00:00") : "00:00";
    const jamSelesaiNph = (isOlahDept && statusNphRaw === "Ada NPH") ? (primaryRea.Jam_Selesai_NPH || firstRow.Jam_Selesai_NPH || "00:00") : "00:00";
    const jamMulaiShift = isOlahDept ? (primaryRea.Jam_Mulai_Shift || firstRow.Jam_Mulai_Shift || "00:00") : "-";
    const jamSelesaiShift = isOlahDept ? (primaryRea.Jam_Selesai_Shift || firstRow.Jam_Selesai_Shift || "00:00") : "-";
    const statusBreakdownRaw = hasBreakdownDept ? (primaryRea.Status_Breakdown || firstRow.Status_Breakdown || "Tidak Ada Break Down") : "Tidak";
    const statusBreakdownShort = statusBreakdownRaw === "Ada Break Down" ? "Ada" : "Tidak";
    const jamMulaiBreakdown = (hasBreakdownDept && statusBreakdownRaw === "Ada Break Down") ? (primaryRea.Jam_Mulai_Breakdown || firstRow.Jam_Mulai_Breakdown || "00:00") : "00:00";
    const jamSelesaiBreakdown = (hasBreakdownDept && statusBreakdownRaw === "Ada Break Down") ? (primaryRea.Jam_Selesai_Breakdown || firstRow.Jam_Selesai_Breakdown || "00:00") : "00:00";

    // Approval PDF dipisahkan sesuai alur yang benar: PJ > Asisten Proses > KTU > MM/Askep.
    // Department tanpa tahap Asisten tetap menggunakan tiga kolom approval.
    const needAsistenSignature = requiresAsistenStep(departmentVal);
    const buildSignatureCell = record => {
      const finalRole = record.Approved_Final_By_Role || "MM/Askep";
      const signers = [
        {
          label: "Dibuat Oleh",
          name: record.Created_By_Name || record.Created_By,
          time: record.Created_At,
          align: "s-left"
        }
      ];
      if (needAsistenSignature) {
        signers.push({
          label: "Diperiksa Oleh Asisten Proses",
          name: record.Approved_Asisten_By,
          time: record.Approved_Asisten_At,
          align: ""
        });
      }
      signers.push(
        {
          label: "Diperiksa Oleh KTU",
          name: record.Approved_KTU_By,
          time: record.Approved_KTU_At,
          align: ""
        },
        {
          label: `Disetujui Oleh (${finalRole})`,
          name: record.Approved_MM_By || record.Approved_Final_By_Name,
          time: record.Approved_Final_At || record.Approved_MM_At_Time || record.Approved_MM_At,
          align: "s-right"
        }
      );

      const signClass = signers.length === 4 ? "sign-four" : "sign-three";
      const labelsHtml = signers.map(s => `<td class="${s.align}">${escapeHTML(s.label)}</td>`).join("");
      const stampsHtml = signers.map(s => buildDigitalStamp(s.name, s.time, s.align)).join("");
      const namesHtml = signers.map(s => `<td class="${s.align}"><span class="sign-name">${cleanSignerName(s.name)}</span></td>`).join("");
      return `<td class="sign-half"><table class="sign-inner ${signClass}"><tr>${labelsHtml}</tr><tr>${stampsHtml}</tr><tr>${namesHtml}</tr></table></td>`;
    };

    const metaHtml = isOlahDept ? `
      <table class="meta-grid">
        <tr><td style="width:13%;"></td><td class="meta-label" style="width:12%;">Tanggal Lembur</td><td class="meta-val" style="width:11%;">${formatDateDDMMYYYY(dateVal)}</td><td style="width:12%;"></td><td style="width:15.5%;"></td><td style="width:13%;"></td><td style="width:12%;"></td><td style="width:11.5%;"></td></tr>
        <tr><td></td><td class="meta-label">Jam Mulai Olah</td><td class="meta-val">${escapeHTML(jamMulaiOlah)}</td><td></td><td></td><td></td><td></td><td></td></tr>
        <tr><td></td><td class="meta-label">Jam Selesai Olah</td><td class="meta-val">${escapeHTML(jamSelesaiOlah)}</td><td></td><td></td><td></td><td></td><td></td></tr>
        <tr><td></td><td class="meta-label">Olah TBS (kg)</td><td class="meta-val">${escapeHTML(olahTbsPdfDisplay)}</td><td></td><td></td><td></td><td></td><td></td></tr>
        <tr><td colspan="8" style="height:4px;"></td></tr>
        <tr><td class="meta-label">Khusus Proses1 &gt;</td><td class="meta-label">Jam NPH</td><td class="meta-val">${escapeHTML(statusNphShort)}</td><td class="meta-label">Jam Break Down</td><td class="meta-val">${escapeHTML(statusBreakdownShort)}</td><td></td><td></td><td></td></tr>
        <tr><td class="meta-label">Proses2, &amp; KCP</td><td class="meta-label">Jam Mulai</td><td class="meta-val">${escapeHTML(jamMulaiNph)}</td><td class="meta-label">Jam Mulai</td><td class="meta-val">${escapeHTML(jamMulaiBreakdown)}</td><td></td><td class="meta-label">Jam Mulai Shift</td><td class="meta-val">${escapeHTML(jamMulaiShift)}</td></tr>
        <tr><td></td><td class="meta-label">Jam Selesai</td><td class="meta-val">${escapeHTML(jamSelesaiNph)}</td><td class="meta-label">Jam Selesai</td><td class="meta-val">${escapeHTML(jamSelesaiBreakdown)}</td><td></td><td class="meta-label">Jam Selesai Shift</td><td class="meta-val">${escapeHTML(jamSelesaiShift)}</td></tr>
        <tr><td colspan="6"></td><td class="meta-label">Department</td><td class="meta-val">${escapeHTML(departmentVal)}</td></tr>
      </table>` : hasBreakdownDept ? `
      <table class="meta-grid">
        <tr><td class="meta-label" style="width:14%;">Tanggal Lembur</td><td class="meta-val" style="width:22%;">${formatDateDDMMYYYY(dateVal)}</td><td class="meta-label" style="width:14%;">Jam Break Down</td><td class="meta-val" style="width:26%;">${escapeHTML(statusBreakdownShort)}</td><td style="width:10%;"></td><td style="width:14%;"></td></tr>
        <tr><td></td><td></td><td class="meta-label">Jam Mulai</td><td class="meta-val">${escapeHTML(jamMulaiBreakdown)}</td><td></td><td></td></tr>
        <tr><td></td><td></td><td class="meta-label">Jam Selesai</td><td class="meta-val">${escapeHTML(jamSelesaiBreakdown)}</td><td class="meta-label">Department</td><td class="meta-val">${escapeHTML(departmentVal)}</td></tr>
      </table>` : `
      <table class="meta-grid"><tr><td class="meta-label" style="width:14%;">Tanggal Lembur</td><td class="meta-val" style="width:62%;">${formatDateDDMMYYYY(dateVal)}</td><td class="meta-label" style="width:10%;">Department</td><td class="meta-val" style="width:14%;">${escapeHTML(departmentVal)}</td></tr></table>`;

    chunks.forEach((chunkRows, chunkIndex) => {
      const isLastPageForDate = chunkIndex === chunks.length - 1;
      const tableRowsHtml = chunkRows.map((r, idx) => `
        <tr>
          <td class="c-center">${chunkIndex * PDF_ROWS_PER_PAGE + idx + 1}</td>
          <td class="c-center">${escapeHTML(r.EmployeeNo)}</td>
          <td class="c-left">${escapeHTML(r.Nama_Karyawan)}</td>
          <td class="c-left">${escapeHTML(r.Detail_Rencana_Pekerjaan || "-")}</td>
          <td class="c-center">${escapeHTML(r.Jam_Mulai_Rencana || "00:00")}</td>
          <td class="c-center">${escapeHTML(r.Jam_Selesai_Rencana || "00:00")}</td>
          <td class="c-center">${escapeHTML(r.Total_Jam_Rencana || "00:00")}</td>
          <td class="c-left">${escapeHTML(buildDetailRealisasiExcel(r))}</td>
          <td class="c-center pdf-session-cell"><div>${escapeHTML(r.Jam_Mulai_Realisasi || "00:00")}</div>${(r.Addtitional_Mulai && (r.Addtitional_Mulai !== "00:00" || (r.Addtitional_Selesai && r.Addtitional_Selesai !== "00:00"))) ? `<div class="pdf-additional-time">${escapeHTML(r.Addtitional_Mulai)}</div>` : ""}</td>
          <td class="c-center pdf-session-cell"><div>${escapeHTML(r.Jam_Selesai_Realisasi || "00:00")}</div>${(r.Addtitional_Mulai && (r.Addtitional_Mulai !== "00:00" || (r.Addtitional_Selesai && r.Addtitional_Selesai !== "00:00"))) ? `<div class="pdf-additional-time">${escapeHTML(r.Addtitional_Selesai || "00:00")}</div>` : ""}</td>
          <td class="c-center pdf-total-cell">${escapeHTML(String(r.Status_Kerja || "LEMBUR").toUpperCase() === "LEMBUR" ? calculateRealisasiTotal(r) : (r.Total_Jam_Realisasi || "00:00"))}</td>
        </tr>`).join("");

      const signaturesHtml = isLastPageForDate ? `
        <table class="sign-table">
          <tr>
            ${buildSignatureCell(primaryPlan)}
            ${buildSignatureCell(primaryRea).replace('class="sign-half"', 'class="sign-half right-half"')}
          </tr>
        </table>` : "";

      pageSections.push(`
        <section class="pdf-page">
          <div class="sheet-wrap">
            <div class="doc-title">SURAT PERINTAH PENUGASAN LEMBUR</div>
            ${metaHtml}
            <table class="sppl-table">
              <colgroup>
                <col class="col-no"/><col class="col-nik"/><col class="col-nama"/><col class="col-det-r"/><col class="col-jm-r"/><col class="col-js-r"/><col class="col-tot-r"/><col class="col-det-a"/><col class="col-jm-a"/><col class="col-js-a"/><col class="col-tot-a"/>
              </colgroup>
              <thead>
                <tr><th colspan="3" style="border-top:none;border-left:none;"></th><th colspan="4" class="group-header divider-col">Rencana</th><th colspan="4" class="group-header divider-col">Realisasi</th></tr>
                <tr><th>No</th><th>Employee No</th><th>Nama Lengkap</th><th class="divider-col">Detail Pekerjaan</th><th>Jam Mulai Lembur</th><th>Jam Selesai Lembur</th><th>Total Jam</th><th class="divider-col">Detail Pekerjaan</th><th>Jam Mulai Lembur</th><th>Jam Selesai Lembur</th><th>Total Jam</th></tr>
              </thead>
              <tbody>${tableRowsHtml}</tbody>
            </table>
            ${signaturesHtml}
            <div class="print-meta">Dicetak pada: ${waktuCetak} · ${formatDateDDMMYYYY(dateVal)} · ${escapeHTML(departmentVal)} · Halaman ${chunkIndex + 1}/${chunks.length}</div>
          </div>
        </section>`);
    });
  }

  const printWin = window.open("", "_blank", "width=1200,height=820");
  if (!printWin) {
    alert("Pop-up diblokir browser. Izinkan pop-up agar PDF dapat dibuat.");
    return;
  }

  const htmlDoc = `<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8"/><title>SPPL ${millFilter} ${deptFilter}</title>
<style>
  @page { size: A4 landscape; margin: 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; }
  html, body { background: #fff; color: #000; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-size: 8.8px; line-height: 1.2; }
  .pdf-page { width: 297mm; min-height: 210mm; padding: 7mm 8mm; page-break-after: always; break-after: page; page-break-inside: avoid; break-inside: avoid; position: relative; background: #fff; }
  .pdf-page:last-child { page-break-after: auto; break-after: auto; }
  .sheet-wrap { width: 100%; max-width: 100%; margin: 0 auto; }
  .doc-title { width: 100%; text-align: center; font-weight: 700; font-size: 13px; margin-bottom: 10px; }
  .meta-grid { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
  .meta-grid td { padding: 1.5px 4px; vertical-align: top; font-size: 8.8px; }
  .meta-label { white-space: nowrap; }
  .meta-val { font-weight: 600; white-space: nowrap; }
  .sppl-table { width: 100%; border-collapse: collapse; table-layout: fixed; border: 1.5px solid #000; }
  .sppl-table th, .sppl-table td { border: 1px solid #000; padding: 2px 4px; font-size: 8.8px; word-wrap: break-word; overflow-wrap: break-word; }
  .sppl-table thead th { font-weight: 700; text-align: center; background: #fff; }
  .sppl-table tr { page-break-inside: avoid; break-inside: avoid; }
  .pdf-session-cell { vertical-align: middle; line-height: 1.45; }
  .pdf-additional-time { border-top: 1px dotted #777; margin-top: 2px; padding-top: 2px; }
  .pdf-total-cell { vertical-align: middle !important; font-weight: 700; }
  .group-header { font-size: 9.3px; border-bottom: 1.5px solid #000 !important; }
  .divider-col { border-left: 1.5px solid #000 !important; }
  .c-center { text-align: center; } .c-left { text-align: left; }
  col.col-no { width: 3%; } col.col-nik { width: 11%; } col.col-nama { width: 13%; } col.col-det-r { width: 19%; }
  col.col-jm-r { width: 6.5%; } col.col-js-r { width: 6.5%; } col.col-tot-r { width: 4.5%; }
  col.col-det-a { width: 19%; } col.col-jm-a { width: 6.5%; } col.col-js-a { width: 6.5%; } col.col-tot-a { width: 4.5%; }
  .sign-table { width: 100%; border-collapse: collapse; border-left: 1.5px solid #000; border-right: 1.5px solid #000; border-bottom: 1.5px solid #000; margin-top: 0; page-break-inside: avoid; break-inside: avoid; }
  .sign-half { width: 50%; vertical-align: top; padding: 5px 10px 6px; }
  .sign-half.right-half { border-left: 1.5px solid #000; }
  .sign-inner { width: 100%; border-collapse: collapse; }
  .sign-inner td { width: 33.33%; text-align: center; vertical-align: top; font-size: 8.2px; overflow-wrap: anywhere; }
  .sign-inner.sign-four td { width: 25%; }
  .sign-inner.sign-three td { width: 33.33%; }
  .sign-inner tr:first-child td { padding: 0 2px 2px; font-weight: 700; line-height: 1.2; }
  .sign-inner tr:nth-child(2) td { padding: 2px 1px; }
  .sign-inner tr:last-child td { padding: 1px 2px 0; }
  .sign-inner td.s-left { text-align: left; } .sign-inner td.s-right { text-align: right; }
  .sign-name { font-weight: 600; text-decoration: underline; }
  .print-meta { margin-top: 6px; font-size: 8px; color: #475569; text-align: left; }
  @media screen { body { background: #e2e8f0; padding: 12px; } .pdf-page { margin: 0 auto 12px; box-shadow: 0 2px 12px rgba(0,0,0,.15); } }
  @media print { .pdf-page { margin: 0; } }
</style></head><body>
${pageSections.join("\n")}
<script>window.onload=function(){setTimeout(function(){window.focus();window.print();},350);};</script>
</body></html>`;

  printWin.document.open();
  printWin.document.write(htmlDoc);
  printWin.document.close();
});

// =========================================================================
// SPPL PERIOD MANAGEMENT & APPROVAL MONITORING
// Payroll: refresh dan monitoring update Final per Wilayah/Department/tanggal.
// Kerani Personalia: melihat progres final untuk satu Mill yang menjadi tanggung jawabnya.
// Admin/Super Admin: pindah periode global setelah transaksi seluruh Mill final.
// Menu ini tidak menjalankan payroll dan tidak memerlukan ekspor Excel Personalia.
// =========================================================================
const CLOSING_TRACKING_ROOT = "Active_Sessions/__SYSTEM_CLOSING__";
const ACTIVE_CLOSING_PERIOD_PATH = `${CLOSING_TRACKING_ROOT}/Active_Period`;
const MAX_SAKIT_ATTACHMENT_BYTES = 2.5 * 1024 * 1024;
let activeClosingPeriod = null;
let closingPeriodUnsubscribe = null;
let closingMonitorData = { plans: [], realizations: [], approvedRows: [], masterRows: [] };
let closingModalMill = "";
let closingLastRefreshedAt = null;
let closingModalScrollLockState = null;

function getCurrentCalendarMonthRange() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const toIso = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  return { from: toIso(start), to: toIso(end) };
}

function getClosingPeriodInputs() {
  const fallback = getCurrentCalendarMonthRange();
  return {
    from: activeClosingPeriod?.Period_Start || fallback.from,
    to: activeClosingPeriod?.Period_End || fallback.to
  };
}

function getClosingPeriodKey(from, to) {
  return `${String(from || "").replace(/-/g, "")}_${String(to || "").replace(/-/g, "")}`;
}

function getClosingStatusPath(type, periodKey, key = "") {
  const base = `${CLOSING_TRACKING_ROOT}/${type}/${periodKey}`;
  return key ? `${base}/${sanitizeKey(key)}` : base;
}


function validateFullCalendarMonthRange(from, to, showMessage = true) {
  const fail = message => { if (showMessage) alert(message); return false; };
  if (!from || !to) return fail("Periode aktif belum tersedia. Hubungi Admin untuk menginisialisasi periode.");
  if (to < from) return fail("Tanggal akhir tidak boleh lebih awal dari tanggal awal.");
  const a = new Date(`${from}T00:00:00`);
  const b = new Date(`${to}T00:00:00`);
  const first = new Date(a.getFullYear(), a.getMonth(), 1);
  const last = new Date(a.getFullYear(), a.getMonth() + 1, 0);
  const fmt = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  if (fmt(a) !== fmt(first) || fmt(b) !== fmt(last) || a.getMonth() !== b.getMonth() || a.getFullYear() !== b.getFullYear()) {
    return fail("Periode harus menggunakan satu bulan kalender penuh: tanggal 1 sampai tanggal terakhir bulan yang sama.");
  }
  return true;
}

function dateInClosingRange(value, from, to) {
  const v = String(value || "");
  return Boolean(v && v >= from && v <= to);
}

function getUserMillsForClosing(user) {
  if (!user) return [];
  const role = String(user.Role || "").trim().toUpperCase();
  const mills = parseAllowedMills(user.Mill_Code || "");
  // Admin/Super Admin mengelola seluruh wilayah terdaftar; Payroll mengikuti daftar wilayahnya.
  if (isSuperAdmin(user) || role === "ADMIN") return getKnownMillCodes(true);
  if (mills.includes("ALL")) return role === "PAYROLL" ? getKnownMillCodes(true) : [];
  return mills.filter(mill => isKnownMillCode(mill, true));
}

function stopGlobalClosingPeriodListener() {
  if (typeof closingPeriodUnsubscribe === "function") {
    try { closingPeriodUnsubscribe(); } catch (_) {}
  }
  closingPeriodUnsubscribe = null;
}

function applyGlobalClosingPeriod(period) {
  if (!period?.Period_Start || !period?.Period_End) return;
  activeClosingPeriod = {
    Period_Start: String(period.Period_Start),
    Period_End: String(period.Period_End),
    Period_Key: period.Period_Key || getClosingPeriodKey(period.Period_Start, period.Period_End),
    Updated_By: period.Updated_By || "",
    Updated_At: period.Updated_At || ""
  };
  const range = getClosingPeriodInputs();
  const label = `${formatDateDDMMYYYY(range.from)} – ${formatDateDDMMYYYY(range.to)}`;
  const labelEl = document.getElementById("closing-period-label");
  if (labelEl) labelEl.textContent = label;
  const fromEl = document.getElementById("closing-date-from");
  const toEl = document.getElementById("closing-date-to");
  if (fromEl) fromEl.value = range.from;
  if (toEl) toEl.value = range.to;
  ["sakit-bulk-date-from"].forEach(id => {
    const el = document.getElementById(id);
    if (el && (!el.value || el.dataset.globalPeriodValue === "true")) {
      el.value = range.from;
      el.dataset.globalPeriodValue = "true";
    }
  });
  ["sakit-bulk-date-to"].forEach(id => {
    const el = document.getElementById(id);
    if (el && (!el.value || el.dataset.globalPeriodValue === "true")) {
      el.value = range.to;
      el.dataset.globalPeriodValue = "true";
    }
  });
}

async function initializeGlobalClosingPeriod() {
  stopGlobalClosingPeriodListener();
  const periodRef = ref(db, ACTIVE_CLOSING_PERIOD_PATH);
  try {
    const snap = await get(periodRef);
    if (snap.exists() && snap.val()?.Period_Start && snap.val()?.Period_End) {
      applyGlobalClosingPeriod(snap.val());
    } else {
      // Periode awal global memakai bulan kalender saat ini. Setelah tersimpan,
      // seluruh akun selalu membaca nilai yang sama dari Firebase.
      const fallback = getCurrentCalendarMonthRange();
      applyGlobalClosingPeriod({ ...fallback, Period_Start: fallback.from, Period_End: fallback.to });
      if (canManageGlobalClosingPeriod()) {
        const now = new Date().toISOString();
        const initial = {
          Period_Start: fallback.from,
          Period_End: fallback.to,
          Period_Key: getClosingPeriodKey(fallback.from, fallback.to),
          Updated_By: currentUser?.User_ID || "",
          Updated_Name: currentUser?.Nama_Lengkap || "",
          Updated_At: now,
          Initialized: true
        };
        await set(periodRef, initial);
        applyGlobalClosingPeriod(initial);
      }
    }
  } catch (err) {
    console.warn("Gagal membaca periode global SPPL:", err);
    if (!activeClosingPeriod) {
      const fallback = getCurrentCalendarMonthRange();
      applyGlobalClosingPeriod({ Period_Start: fallback.from, Period_End: fallback.to });
    }
  }
  closingPeriodUnsubscribe = onValue(periodRef, snapshot => {
    if (!snapshot.exists()) return;
    const next = snapshot.val();
    const oldKey = activeClosingPeriod?.Period_Key || "";
    applyGlobalClosingPeriod(next);
    if (oldKey && oldKey !== activeClosingPeriod?.Period_Key) {
      renderPeriodClosingPanel();
    }
  }, error => console.warn("Listener periode global gagal:", error));
}

function getClosingDataRows(data, key) {
  return Array.isArray(data?.[key]) ? data[key] : [];
}

function getLatestClosingTimestamp(row) {
  return String(row?.Updated_At || row?.Created_At || row?.Approved_MM_At_Time || row?.Approved_Final_At || "");
}

function getPeriodAuditForMills(mills, from, to, data = closingMonitorData) {
  const millSet = new Set((mills || []).map(m => String(m).toUpperCase()));
  const plans = getClosingDataRows(data, "plans").filter(p =>
    millSet.has(String(p.Mill_Code || "").toUpperCase()) && dateInClosingRange(p.Tanggal_Lembur, from, to));
  const realizations = getClosingDataRows(data, "realizations").filter(r =>
    millSet.has(String(r.Mill_Code || "").toUpperCase()) && dateInClosingRange(r.Tanggal_Lembur, from, to));
  const approvedRows = getClosingDataRows(data, "approvedRows").filter(r =>
    millSet.has(String(r.Mill_Code || "").toUpperCase()) && dateInClosingRange(r.Tanggal_Lembur, from, to));
  const allPlans = getClosingDataRows(data, "plans");
  const problems = [];
  const latestRealizationByPlan = new Map();

  realizations.forEach(r => {
    const key = String(r.ID_Rencana || "");
    if (!key) return;
    const previous = latestRealizationByPlan.get(key);
    if (!previous || getLatestClosingTimestamp(r) >= getLatestClosingTimestamp(previous)) {
      latestRealizationByPlan.set(key, r);
    }
  });

  plans.forEach(p => {
    if (String(p.Status_Rencana || "") !== "Approved MM") {
      problems.push(`${p.ID_Rencana || "Rencana tanpa ID"} (${p.Mill_Code}/${p.Department}): belum Approved MM [${p.Status_Rencana || "tanpa status"}]`);
    }
    const rea = latestRealizationByPlan.get(String(p.ID_Rencana || ""));
    if (!rea) {
      problems.push(`${p.ID_Rencana || "Rencana"} (${p.Mill_Code}/${p.Department}): belum memiliki Realisasi`);
    } else {
      const sameParent = String(rea.Mill_Code || "").toUpperCase() === String(p.Mill_Code || "").toUpperCase() &&
        String(rea.Department || "").toUpperCase() === String(p.Department || "").toUpperCase() &&
        String(rea.Tanggal_Lembur || "") === String(p.Tanggal_Lembur || "");
      if (!sameParent) problems.push(`${rea.ID_Realisasi || "Realisasi"}: Mill/Department/tanggal tidak cocok dengan Rencana ${p.ID_Rencana}`);
      if (String(rea.Status_Realisasi || "") !== "Approved Final") {
        problems.push(`${rea.ID_Realisasi || p.ID_Rencana}: Realisasi belum Approved Final [${rea.Status_Realisasi || "tanpa status"}]`);
      }
    }
  });

  realizations.forEach(r => {
    if (String(r.Status_Realisasi || "") !== "Approved Final") {
      problems.push(`${r.ID_Realisasi || "Realisasi"} (${r.Mill_Code}/${r.Department}): belum Approved Final [${r.Status_Realisasi || "tanpa status"}]`);
    }
    const parent = allPlans.find(p => String(p.ID_Rencana || "") === String(r.ID_Rencana || ""));
    if (!parent || !dateInClosingRange(parent.Tanggal_Lembur, from, to) ||
      String(parent.Mill_Code || "").toUpperCase() !== String(r.Mill_Code || "").toUpperCase() ||
      String(parent.Department || "").toUpperCase() !== String(r.Department || "").toUpperCase()) {
      problems.push(`${r.ID_Realisasi || "Realisasi"}: Rencana induk tidak ditemukan atau tidak sesuai periode/wilayah`);
    }
  });

  const uniqueProblems = [...new Set(problems)];
  const finalPlans = plans.filter(p => String(p.Status_Rencana || "") === "Approved MM");
  const finalRealisations = realizations.filter(r => String(r.Status_Realisasi || "") === "Approved Final");
  return {
    mills: [...millSet], plans, realizations, approvedRows, finalPlans, finalRealisations,
    problems: uniqueProblems,
    complete: uniqueProblems.length === 0,
    empty: plans.length === 0 && realizations.length === 0
  };
}

function getClosingAuditForDepartment(mill, department, from, to, data = closingMonitorData) {
  const dept = String(department || "").trim().toUpperCase();
  const deptData = {
    plans: getClosingDataRows(data, "plans").filter(p => String(p.Mill_Code || "").toUpperCase() === mill && String(p.Department || "").toUpperCase() === dept),
    realizations: getClosingDataRows(data, "realizations").filter(r => String(r.Mill_Code || "").toUpperCase() === mill && String(r.Department || "").toUpperCase() === dept),
    approvedRows: getClosingDataRows(data, "approvedRows").filter(r => String(r.Mill_Code || "").toUpperCase() === mill && String(r.Department || "").toUpperCase() === dept),
    masterRows: getClosingDataRows(data, "masterRows").filter(r => String(r.Mill_Code || "").toUpperCase() === mill && String(r.Department || "").toUpperCase() === dept)
  };
  return getPeriodAuditForMills([mill], from, to, deptData);
}

function getClosingDepartmentsForMill(mill, data = closingMonitorData) {
  const names = new Set();
  ["masterRows", "plans", "realizations", "approvedRows"].forEach(key => {
    getClosingDataRows(data, key).forEach(row => {
      if (String(row.Mill_Code || "").toUpperCase() !== String(mill).toUpperCase()) return;
      const dept = String(row.Department || "").trim().toUpperCase();
      if (ALL_8_DEPARTMENTS.includes(dept)) names.add(dept);
    });
  });
  return ALL_8_DEPARTMENTS.filter(dept => names.has(dept));
}

function getClosingCalendarDates(range) {
  const startDate = new Date(`${range?.from || ""}T00:00:00`);
  const endDate = new Date(`${range?.to || ""}T00:00:00`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate > endDate) return [];

  const dates = [];
  for (const cursor = new Date(startDate); cursor <= endDate; cursor.setDate(cursor.getDate() + 1)) {
    dates.push(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(cursor.getDate()).padStart(2, "0")}`);
  }
  return dates;
}

function getDepartmentProgress(mill, department, range, data = closingMonitorData) {
  const audit = getClosingAuditForDepartment(mill, department, range.from, range.to, data);
  const dates = getClosingCalendarDates(range);
  const millCode = String(mill || "").toUpperCase();
  const departmentCode = String(department || "").trim().toUpperCase();
  const latestRealizationByPlan = new Map();

  audit.realizations.forEach(realization => {
    const key = String(realization.ID_Rencana || "");
    if (!key) return;
    const previous = latestRealizationByPlan.get(key);
    if (!previous || getLatestClosingTimestamp(realization) >= getLatestClosingTimestamp(previous)) {
      latestRealizationByPlan.set(key, realization);
    }
  });

  const planFinalDates = [];
  const realizationFinalDates = [];
  dates.forEach(date => {
    const dayPlans = audit.plans.filter(plan => String(plan.Tanggal_Lembur || "") === date);
    const dayRealizations = audit.realizations.filter(realization => String(realization.Tanggal_Lembur || "") === date);

    // Satu tanggal dihitung satu kali. Semua Rencana pada tanggal itu harus Approved MM.
    const plansCompleteForDay = dayPlans.length > 0 && dayPlans.every(plan =>
      String(plan.Status_Rencana || "") === "Approved MM"
    );
    if (plansCompleteForDay) planFinalDates.push(date);

    // Realisasi tanggal dianggap Final bila setiap Rencana pada tanggal itu memiliki
    // Realisasi terbaru yang Final dan pasangan Mill/Department/tanggalnya cocok.
    const allPlansHaveFinalRealization = dayPlans.length > 0 && dayPlans.every(plan => {
      const planId = String(plan.ID_Rencana || "");
      const realization = latestRealizationByPlan.get(planId);
      return Boolean(planId && realization &&
        String(realization.Status_Realisasi || "") === "Approved Final" &&
        String(realization.Mill_Code || "").toUpperCase() === millCode &&
        String(realization.Department || "").toUpperCase() === departmentCode &&
        String(realization.Tanggal_Lembur || "") === date);
    });
    const allRealizationRowsValid = dayRealizations.every(realization =>
      String(realization.Status_Realisasi || "") === "Approved Final" &&
      dayPlans.some(plan => String(plan.ID_Rencana || "") === String(realization.ID_Rencana || ""))
    );
    if (allPlansHaveFinalRealization && allRealizationRowsValid) realizationFinalDates.push(date);
  });

  return {
    ...audit,
    // Angka kartu adalah hitungan tanggal kalender, bukan hitungan baris transaksi.
    planTotal: dates.length,
    planFinal: planFinalDates.length,
    realizationTotal: dates.length,
    realizationFinal: realizationFinalDates.length,
    planFinalDates,
    realizationFinalDates,
    recordPlanTotal: audit.plans.length,
    recordPlanFinal: audit.finalPlans.length,
    recordRealizationTotal: audit.realizations.length,
    recordRealizationFinal: audit.finalRealisations.length
  };
}

function getMillDepartmentDayProgress(mill, range, data = closingMonitorData) {
  const departments = getClosingDepartmentsForMill(mill, data);
  const departmentProgress = departments.map(department => ({
    department,
    progress: getDepartmentProgress(mill, department, range, data)
  }));
  const planTotal = departmentProgress.reduce((sum, item) => sum + item.progress.planTotal, 0);
  const planFinal = departmentProgress.reduce((sum, item) => sum + item.progress.planFinal, 0);
  const realizationTotal = departmentProgress.reduce((sum, item) => sum + item.progress.realizationTotal, 0);
  const realizationFinal = departmentProgress.reduce((sum, item) => sum + item.progress.realizationFinal, 0);
  const departmentReady = departmentProgress.filter(item =>
    !item.progress.empty &&
    item.progress.planTotal > 0 &&
    item.progress.planFinal === item.progress.planTotal &&
    item.progress.realizationFinal === item.progress.realizationTotal
  ).length;
  const empty = departmentProgress.length === 0 || departmentProgress.every(item => item.progress.empty);

  return {
    departments,
    departmentProgress,
    planTotal,
    planFinal,
    realizationTotal,
    realizationFinal,
    departmentReady,
    empty,
    complete: departmentProgress.length > 0 && departmentReady === departmentProgress.length
  };
}

async function getClosingRowsForMills(nodeName, mills, allScope = false) {
  if (allScope) {
    const snap = await get(ref(db, nodeName));
    return snap.exists() ? Object.values(snap.val()) : [];
  }
  const validMillSet = new Set(getKnownMillCodes(true));
  const validMills = (mills || []).filter(m => validMillSet.has(normalizeMillCode(m)));
  if (!validMills.length) return [];
  const snaps = await Promise.all(validMills.map(mill =>
    get(query(ref(db, nodeName), orderByChild("Mill_Code"), equalTo(mill)))
  ));
  const combined = {};
  snaps.forEach(snap => { if (snap.exists()) Object.assign(combined, snap.val()); });
  return Object.values(combined);
}

async function loadClosingDataForScope(mills, allScope = false) {
  const [plans, realizations, approvedRows, masterRows] = await Promise.all([
    getClosingRowsForMills("Rencana_Lembur", mills, allScope),
    getClosingRowsForMills("Realisasi_Lembur", mills, allScope),
    getClosingRowsForMills("Approved_SPPL", mills, allScope),
    getClosingRowsForMills("Data_Master", mills, allScope)
  ]);
  const normalizedMasterRows = masterRows.map(row => ({
    ...row,
    Department: resolveDepartmentFromCode(row.Code, row.Department)
  }));
  return { plans, realizations, approvedRows, masterRows: normalizedMasterRows };
}

function renderClosingProgressBar(done, total) {
  const pct = total > 0 ? Math.max(0, Math.min(100, done / total * 100)) : 0;
  return `<div class="closing-progress-track"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

function renderClosingMillCard(mill, audit, range, data = closingMonitorData) {
  const dayProgress = getMillDepartmentDayProgress(mill, range, data);
  const totalPlan = dayProgress.planTotal;
  const totalRea = dayProgress.realizationTotal;
  const planFinal = dayProgress.planFinal;
  const reaFinal = dayProgress.realizationFinal;
  const noData = audit.empty || dayProgress.empty;
  const complete = dayProgress.complete && !noData;
  const badge = noData
    ? `<span class="closing-status-pill none">Belum ada transaksi</span>`
    : complete
      ? `<span class="closing-status-pill done">Semua Final</span>`
      : `<span class="closing-status-pill wait">Perlu Update</span>`;
  const key = encodeURIComponent(mill);
  return `<button type="button" class="closing-mill-card" onclick="window.openClosingMillModal(decodeURIComponent('${key}'))">
    <span class="closing-mill-card-head"><strong>${escapeHtml(mill)}</strong>${badge}</span>
    <span class="closing-mill-metric"><span>Rencana Final (Dept × hari)</span><strong>${planFinal}/${totalPlan}</strong></span>
    ${renderClosingProgressBar(planFinal, totalPlan)}
    <span class="closing-mill-metric"><span>Realisasi Final (Dept × hari)</span><strong>${reaFinal}/${totalRea}</strong></span>
    ${renderClosingProgressBar(reaFinal, totalRea)}
    <span class="closing-mill-open">Lihat Department <span aria-hidden="true">›</span></span>
  </button>`;
}

function renderClosingDepartmentCards(mill, data, range) {
  const departments = getClosingDepartmentsForMill(mill, data);
  if (!departments.length) return `<div class="closing-empty-state">Belum ada Department yang dapat dikenali dari Data Master atau transaksi pada ${escapeHtml(mill)}.</div>`;
  return departments.map(dept => {
    const audit = getDepartmentProgress(mill, dept, range, data);
    const noData = audit.empty;
    const complete = !noData && audit.planTotal > 0 &&
      audit.planFinal === audit.planTotal &&
      audit.realizationFinal === audit.realizationTotal;
    const badge = noData
      ? `<span class="closing-status-pill none">Belum ada transaksi</span>`
      : complete
        ? `<span class="closing-status-pill done">Semua Final</span>`
        : `<span class="closing-status-pill wait">Perlu Update</span>`;
    const keyMill = encodeURIComponent(mill);
    const keyDept = encodeURIComponent(dept);
    return `<button type="button" class="closing-dept-card" onclick="window.openClosingDepartmentDates(decodeURIComponent('${keyMill}'),decodeURIComponent('${keyDept}'))">
      <span class="closing-dept-card-head"><strong>${escapeHtml(dept)}</strong>${badge}</span>
      <span class="closing-mill-metric"><span>Rencana Final</span><strong>${audit.planFinal}/${audit.planTotal}</strong></span>
      <span class="closing-mill-metric"><span>Realisasi Final</span><strong>${audit.realizationFinal}/${audit.realizationTotal}</strong></span>
      <span class="closing-dept-card-foot">Lihat detail tanggal <span aria-hidden="true">›</span></span>
    </button>`;
  }).join("");
}

function getLatestFinalUpdateLabel(datePlans, dateReas) {
  const values = [
    ...datePlans.filter(p => p.Status_Rencana === "Approved MM").map(p => p.Approved_MM_At_Time || p.Approved_MM_At || p.Updated_At || p.Created_At),
    ...dateReas.filter(r => r.Status_Realisasi === "Approved Final").map(r => r.Approved_Final_At || r.Approved_MM_At_Time || r.Updated_At || r.Created_At)
  ].filter(Boolean);
  const timestamps = values.map(value => new Date(value)).filter(date => !Number.isNaN(date.getTime()));
  if (!timestamps.length) return "";
  const latest = new Date(Math.max(...timestamps.map(date => date.getTime())));
  return latest.toLocaleString("id-ID", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  });
}

function renderClosingDepartmentDates(mill, department, data, range) {
  const dept = String(department || "").toUpperCase();
  const plans = getClosingDataRows(data, "plans").filter(p =>
    String(p.Mill_Code || "").toUpperCase() === mill && String(p.Department || "").toUpperCase() === dept && dateInClosingRange(p.Tanggal_Lembur, range.from, range.to));
  const realizations = getClosingDataRows(data, "realizations").filter(r =>
    String(r.Mill_Code || "").toUpperCase() === mill && String(r.Department || "").toUpperCase() === dept && dateInClosingRange(r.Tanggal_Lembur, range.from, range.to));
  const startDate = new Date(`${range.from}T00:00:00`);
  const endDate = new Date(`${range.to}T00:00:00`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return `<div class="closing-empty-state">Rentang tanggal periode tidak valid.</div>`;
  }
  const dates = [];
  for (const cursor = new Date(startDate); cursor <= endDate; cursor.setDate(cursor.getDate() + 1)) {
    dates.push(`${cursor.getFullYear()}-${String(cursor.getMonth()+1).padStart(2,"0")}-${String(cursor.getDate()).padStart(2,"0")}`);
  }
  if (!dates.length) return `<div class="closing-empty-state">Tidak ada tanggal pada periode ini.</div>`;
  return dates.map(date => {
    const datePlans = plans.filter(p => p.Tanggal_Lembur === date);
    const dateReas = realizations.filter(r => r.Tanggal_Lembur === date);
    const plansDone = datePlans.filter(p => p.Status_Rencana === "Approved MM").length;
    const reasDone = dateReas.filter(r => r.Status_Realisasi === "Approved Final").length;
    const missingPlan = datePlans.length - plansDone;
    const missingRea = dateReas.length - reasDone;
    const allPlansHaveFinalRea = datePlans.length > 0 && datePlans.every(p =>
      dateReas.some(r => String(r.ID_Rencana || "") === String(p.ID_Rencana || "") && r.Status_Realisasi === "Approved Final"));
    const noActivity = datePlans.length === 0 && dateReas.length === 0;
    const ok = !noActivity && missingPlan === 0 && missingRea === 0 && allPlansHaveFinalRea;
    const status = noActivity
      ? `<span class="closing-status-pill wait">Belum ada pengajuan</span>`
      : ok
        ? `<span class="closing-status-pill done">Final</span>`
        : `<span class="closing-status-pill wait">Perlu Update</span>`;
    const warning = noActivity
      ? `Tidak ada transaksi tercatat. Belum dianggap Nihil; perlu mengikuti prosedur konfirmasi Nihil yang ditetapkan.`
      : [
          missingPlan ? `${missingPlan} Rencana belum Approved MM.` : "",
          missingRea ? `${missingRea} Realisasi belum Approved Final.` : "",
          !allPlansHaveFinalRea ? "Ada Rencana yang belum memiliki Realisasi Final terkait." : ""
        ].filter(Boolean).join(" ");
    const latestUpdate = getLatestFinalUpdateLabel(datePlans, dateReas);
    return `<div class="closing-date-card"><div class="closing-date-card-head"><strong>${formatDateDDMMYYYY(date)}</strong>${status}</div>
      <div class="closing-mill-metric"><span>Rencana Final (Approved MM)</span><strong>${plansDone}/${datePlans.length}</strong></div>
      <div class="closing-mill-metric"><span>Realisasi Final (Approved Final)</span><strong>${reasDone}/${dateReas.length}</strong></div>
      ${latestUpdate ? `<small class="closing-date-updated">Update Final terakhir: ${escapeHtml(latestUpdate)}</small>` : ""}
      ${warning ? `<small class="closing-date-warning">${escapeHtml(warning)}</small>` : ""}
    </div>`;
  }).join("");
}

function lockClosingModalBackground() {
  if (closingModalScrollLockState) return;
  const html = document.documentElement;
  const body = document.body;
  closingModalScrollLockState = {
    htmlOverflow: html.style.overflow,
    bodyOverflow: body.style.overflow,
    htmlOverscroll: html.style.overscrollBehavior,
    bodyOverscroll: body.style.overscrollBehavior
  };
  html.classList.add("closing-modal-open");
  body.classList.add("closing-modal-open");
  html.style.overflow = "hidden";
  body.style.overflow = "hidden";
  html.style.overscrollBehavior = "none";
  body.style.overscrollBehavior = "none";
}

function unlockClosingModalBackground() {
  if (!closingModalScrollLockState) return;
  const html = document.documentElement;
  const body = document.body;
  html.style.overflow = closingModalScrollLockState.htmlOverflow;
  body.style.overflow = closingModalScrollLockState.bodyOverflow;
  html.style.overscrollBehavior = closingModalScrollLockState.htmlOverscroll;
  body.style.overscrollBehavior = closingModalScrollLockState.bodyOverscroll;
  html.classList.remove("closing-modal-open");
  body.classList.remove("closing-modal-open");
  closingModalScrollLockState = null;
}

function resetClosingModalBodyScroll() {
  const body = document.getElementById("closing-mill-modal-body");
  if (body) body.scrollTop = 0;
}

window.openClosingMillModal = function (mill) {
  if (!canAccessPeriodClosingPanel()) return;
  const target = String(mill || "").trim().toUpperCase();
  if (!getUserMillsForClosing(currentUser).includes(target)) return alert("Mill tersebut tidak termasuk wilayah akses akun Anda.");
  closingModalMill = target;
  const range = getClosingPeriodInputs();
  const title = document.getElementById("closing-mill-modal-title");
  const body = document.getElementById("closing-mill-modal-body");
  const back = document.getElementById("closing-modal-back");
  if (title) title.textContent = `Monitoring Mill ${target}`;
  if (back) back.classList.add("hidden");
  if (body) body.innerHTML = `<p class="closing-modal-subtitle">Periode ${formatDateDDMMYYYY(range.from)} – ${formatDateDDMMYYYY(range.to)}. Pilih Department untuk melihat tanggal Rencana dan Realisasi yang sudah Final.</p><div class="closing-dept-grid">${renderClosingDepartmentCards(target, closingMonitorData, range)}</div>`;
  lockClosingModalBackground();
  document.getElementById("closing-mill-modal")?.classList.remove("hidden");
  resetClosingModalBodyScroll();
};

window.openClosingDepartmentDates = function (mill, department) {
  const targetMill = String(mill || "").toUpperCase();
  if (!canAccessPeriodClosingPanel() || !getUserMillsForClosing(currentUser).includes(targetMill)) return;
  if (!closingModalMill) closingModalMill = targetMill;
  if (targetMill !== closingModalMill) return;
  const targetDept = String(department || "").toUpperCase();
  const range = getClosingPeriodInputs();
  const title = document.getElementById("closing-mill-modal-title");
  const body = document.getElementById("closing-mill-modal-body");
  const back = document.getElementById("closing-modal-back");
  if (title) title.textContent = `${targetDept} — ${closingModalMill}`;
  if (back) back.classList.remove("hidden");
  if (body) body.innerHTML = `<p class="closing-modal-subtitle">Pantauan Update Final Personalia pada setiap tanggal periode ${formatDateDDMMYYYY(range.from)} – ${formatDateDDMMYYYY(range.to)}.</p><div class="closing-date-list">${renderClosingDepartmentDates(closingModalMill, targetDept, closingMonitorData, range)}</div>`;
  document.getElementById("closing-mill-modal")?.classList.remove("hidden");
  resetClosingModalBodyScroll();
};

window.backClosingDepartmentList = function () {
  if (!closingModalMill) return;
  window.openClosingMillModal(closingModalMill);
};

window.closeClosingMillModal = function () {
  document.getElementById("closing-mill-modal")?.classList.add("hidden");
  closingModalMill = "";
  unlockClosingModalBackground();
};

function updateClosingRefreshStatus() {
  const status = document.getElementById("closing-refresh-status");
  if (!status) return;
  if (!closingLastRefreshedAt) {
    status.textContent = "Data belum diperbarui.";
    return;
  }
  status.textContent = `Data terakhir diperbarui ${closingLastRefreshedAt.toLocaleString("id-ID", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit"
  })}`;
}

window.refreshPeriodClosingData = async function () {
  if (!canAccessPeriodClosingPanel()) return;
  const button = document.getElementById("btn-closing-refresh");
  if (button?.disabled) return;
  const originalText = button?.textContent || "🔄 Refresh Data";
  if (button) {
    button.disabled = true;
    button.textContent = "⏳ Memuat Data...";
  }
  try {
    await renderPeriodClosingPanel();
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalText.includes("Refresh Data") ? originalText : "🔄 Refresh Data";
    }
  }
};

async function renderPeriodClosingPanel() {
  const panel = document.getElementById("period-closing-panel");
  if (!panel) return;
  const allowed = canAccessPeriodClosingPanel();
  panel.classList.toggle("hidden", !allowed);
  if (!allowed) return;
  const range = getClosingPeriodInputs();
  if (!validateFullCalendarMonthRange(range.from, range.to, false)) return;
  const role = String(currentUser?.Role || "").trim().toUpperCase();
  const isAdminViewer = canManageGlobalClosingPeriod();
  const isPayrollViewer = role === "PAYROLL";
  const isPersonaliaViewer = canAccessPersonaliaClosingMonitor();
  const ownSummary = document.getElementById("closing-own-summary");
  const payrollArea = document.getElementById("closing-payroll-monitoring");
  const personaliaArea = document.getElementById("closing-personalia-monitoring");
  const adminArea = document.getElementById("closing-admin-monitoring");
  const switchBtn = document.getElementById("btn-global-period-switch");
  payrollArea?.classList.toggle("hidden", !isPayrollViewer);
  personaliaArea?.classList.toggle("hidden", !isPersonaliaViewer);
  adminArea?.classList.toggle("hidden", !isAdminViewer);
  switchBtn?.classList.toggle("hidden", !isAdminViewer);

  try {
    const globalMills = getKnownMillCodes(false);
    const mills = isAdminViewer ? globalMills : getUserMillsForClosing(currentUser);
    closingMonitorData = await loadClosingDataForScope(mills, isAdminViewer);
    closingLastRefreshedAt = new Date();
    updateClosingRefreshStatus();

    if (isPayrollViewer) {
      const cards = document.getElementById("closing-payroll-mill-grid");
      const allowedMills = getUserMillsForClosing(currentUser);
      const audits = allowedMills.map(mill => ({
        mill,
        audit: getPeriodAuditForMills([mill], range.from, range.to, closingMonitorData),
        dayProgress: getMillDepartmentDayProgress(mill, range, closingMonitorData)
      }));
      const readyCount = audits.filter(x => x.dayProgress.complete && !x.dayProgress.empty).length;
      const pendingCount = audits.length - readyCount;
      if (ownSummary) ownSummary.innerHTML = `<strong>Calculate to Payroll — Periode ${formatDateDDMMYYYY(range.from)} – ${formatDateDDMMYYYY(range.to)}</strong><br>Wilayah dalam tanggung jawab Anda: ${allowedMills.length}. ${readyCount} wilayah sudah menyelesaikan seluruh transaksi hingga Final${pendingCount ? `; ${pendingCount} wilayah masih memerlukan update.` : "."} Pilih kartu wilayah untuk melihat progres Final per Department dan tanggal kalender.`;
      if (cards) cards.innerHTML = audits.length
        ? audits.map(x => renderClosingMillCard(x.mill, x.audit, range, closingMonitorData)).join("")
        : `<div class="closing-empty-state">Tidak ada Mill yang terdaftar pada cakupan akun Payroll ini.</div>`;
    }

    if (isPersonaliaViewer) {
      const mill = getSinglePersonaliaMill(currentUser);
      const audit = getPeriodAuditForMills([mill], range.from, range.to, closingMonitorData);
      const dayProgress = getMillDepartmentDayProgress(mill, range, closingMonitorData);
      const departments = dayProgress.departments;
      const deptReady = dayProgress.departmentReady;
      const allDaysFinal = dayProgress.complete && !dayProgress.empty;
      const summaryEl = document.getElementById("closing-personalia-summary");
      const deptEl = document.getElementById("closing-personalia-dept-grid");
      if (summaryEl) {
        summaryEl.innerHTML = `<div class="closing-personalia-head"><div><strong>Monitoring Update Wilayah ${escapeHtml(mill)}</strong><span>Perhitungan berdasarkan tanggal kalender pada setiap Department dalam periode aktif.</span></div><span class="closing-status-pill ${allDaysFinal ? "done" : "wait"}">${allDaysFinal ? "Semua Final" : "Perlu Update"}</span></div>
          <div class="closing-personalia-stats"><div><strong>${dayProgress.planFinal}/${dayProgress.planTotal}</strong><small>Rencana Final (Dept × hari)</small></div><div><strong>${dayProgress.realizationFinal}/${dayProgress.realizationTotal}</strong><small>Realisasi Final (Dept × hari)</small></div><div><strong>${deptReady}/${departments.length}</strong><small>Department sudah Final</small></div></div>
          ${audit.empty ? `<p class="closing-date-warning">Belum ada transaksi pada Mill ini di periode aktif. Setiap Department dihitung berdasarkan ${getClosingCalendarDates(range).length} hari kalender.</p>` : allDaysFinal ? `<p class="closing-success-note">Seluruh Department sudah menyelesaikan Rencana dan Realisasi Final untuk setiap tanggal periode ini.</p>` : `<p class="closing-date-warning">Masih ada ${Math.max(0, dayProgress.planTotal - dayProgress.planFinal) + Math.max(0, dayProgress.realizationTotal - dayProgress.realizationFinal)} bagian Department/hari yang memerlukan update.</p>`}`;
      }
      if (deptEl) deptEl.innerHTML = `<div class="closing-dept-grid">${renderClosingDepartmentCards(mill, closingMonitorData, range)}</div>`;
    }

    if (isAdminViewer) {
      const millAudits = globalMills.map(mill => ({
        mill,
        audit: getPeriodAuditForMills([mill], range.from, range.to, closingMonitorData)
      }));
      const auditReadyCount = millAudits.filter(x => x.audit.complete && !x.audit.empty).length;
      const pending = millAudits.filter(x => !x.audit.complete || x.audit.empty);
      const canSwitch = pending.length === 0;
      const departmentAudits = millAudits.flatMap(item => getClosingDepartmentsForMill(item.mill, closingMonitorData).map(dept => ({
        mill: item.mill,
        department: dept,
        audit: getDepartmentProgress(item.mill, dept, range, closingMonitorData)
      })));
      const finalDepartmentCount = departmentAudits.filter(x => x.audit.complete && !x.audit.empty).length;
      const grid = document.getElementById("closing-admin-mill-grid");
      if (grid) grid.innerHTML = millAudits.map(x => renderClosingMillCard(x.mill, x.audit, range, closingMonitorData)).join("");
      const stats = document.getElementById("closing-admin-stats");
      if (stats) stats.innerHTML = `<div><strong>${auditReadyCount}/${globalMills.length}</strong><small>Wilayah dengan seluruh transaksi Final</small></div><div><strong>${finalDepartmentCount}/${departmentAudits.length}</strong><small>Department sudah Final</small></div><div><strong>${pending.length}</strong><small>Wilayah masih perlu update</small></div>`;
      if (ownSummary) {
        const next = getNextCalendarMonthRange(range.from, range.to);
        ownSummary.innerHTML = `<strong>Monitoring Global Admin — Periode ${formatDateDDMMYYYY(range.from)} – ${formatDateDDMMYYYY(range.to)}</strong><br>${auditReadyCount} dari ${globalMills.length} Wilayah sudah Final. ${finalDepartmentCount} dari ${departmentAudits.length} Department sudah Final.${pending.length ? `<br><span class="closing-date-warning">Pindah periode masih terkunci karena ${pending.length} Wilayah belum menyelesaikan transaksi. Periksa Department dan tanggal pada kartu wilayah.</span>` : `<br><span class="closing-success-note">Seluruh Wilayah telah memenuhi status Final. Periode berikutnya: ${formatDateDDMMYYYY(next.from)} – ${formatDateDDMMYYYY(next.to)}.</span>`}`;
      }
      if (switchBtn) {
        switchBtn.disabled = !canSwitch;
        switchBtn.textContent = `Pindah ke Periode ${new Date(`${getNextCalendarMonthRange(range.from, range.to).from}T00:00:00`).toLocaleDateString("id-ID", { month: "long", year: "numeric" })}`;
      }
    }
  } catch (err) {
    console.error("Gagal memuat Calculate to Payroll SPPL:", err);
    const refreshStatus = document.getElementById("closing-refresh-status");
    if (refreshStatus) refreshStatus.textContent = `Gagal memperbarui data (${new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" })}). Periksa koneksi.`;
    if (ownSummary) ownSummary.textContent = "Monitoring gagal diperbarui. Periksa koneksi Firebase dan hak akses wilayah.";
    if (switchBtn) switchBtn.disabled = true;
  }
}

function getNextCalendarMonthRange(from, to) {
  const base = new Date(`${from}T00:00:00`);
  if (Number.isNaN(base.getTime())) throw new Error("Periode aktif tidak valid.");
  const first = new Date(base.getFullYear(), base.getMonth() + 1, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { from: iso(first), to: iso(last) };
}

async function switchGlobalClosingPeriod() {
  if (!canManageGlobalClosingPeriod()) return alert("Hanya Admin/Super Admin yang dapat memindahkan periode global.");
  const currentRange = getClosingPeriodInputs();
  if (!validateFullCalendarMonthRange(currentRange.from, currentRange.to)) return;
  const periodKey = getClosingPeriodKey(currentRange.from, currentRange.to);
  const switchBtn = document.getElementById("btn-global-period-switch");
  if (switchBtn) switchBtn.disabled = true;
  try {
    const [activeSnap, freshData] = await Promise.all([
      get(ref(db, ACTIVE_CLOSING_PERIOD_PATH)),
      loadClosingDataForScope(getKnownMillCodes(false), true)
    ]);
    const active = activeSnap.exists() ? activeSnap.val() : null;
    if (!active || getClosingPeriodKey(active.Period_Start, active.Period_End) !== periodKey) {
      throw new Error("Periode global sudah berubah dari perangkat Admin lain. Segarkan dashboard sebelum melanjutkan.");
    }
    const problems = [];
    getKnownMillCodes(false).forEach(mill => {
      const audit = getPeriodAuditForMills([mill], currentRange.from, currentRange.to, freshData);
      if (audit.empty) problems.push(`${mill}: belum ada transaksi pada periode ini; pastikan status kegiatan/Nihil telah dikonfirmasi sesuai prosedur.`);
      audit.problems.slice(0, 4).forEach(problem => problems.push(`${mill}: ${problem}`));
    });
    if (problems.length) {
      closingMonitorData = freshData;
      await renderPeriodClosingPanel();
      const sample = problems.slice(0, 15).map(problem => `• ${problem}`).join("\n");
      throw new Error(`Periode belum boleh dipindahkan. Ditemukan ${problems.length} kendala:
${sample}${problems.length > 15 ? `\n…dan ${problems.length - 15} kendala lainnya.` : ""}`);
    }
    const nextRange = getNextCalendarMonthRange(currentRange.from, currentRange.to);
    const nextPeriod = {
      Period_Start: nextRange.from, Period_End: nextRange.to,
      Period_Key: getClosingPeriodKey(nextRange.from, nextRange.to),
      Updated_By: currentUser.User_ID || "", Updated_Name: currentUser.Nama_Lengkap || "",
      Updated_At: new Date().toISOString(), Previous_Period_Key: periodKey
    };
    const proceed = confirm(
      `Anda akan memindahkan PERIODE GLOBAL seluruh akun SPPL dari ${formatDateDDMMYYYY(currentRange.from)} – ${formatDateDDMMYYYY(currentRange.to)} ke ${formatDateDDMMYYYY(nextRange.from)} – ${formatDateDDMMYYYY(nextRange.to)}.\n\nSemua transaksi pada seluruh Mill telah memenuhi status Final. Data periode lama tidak dihapus. Lanjutkan?`
    );
    if (!proceed) return;
    const historyKey = `${Date.now()}_${sanitizeKey(currentUser.User_ID || "ADMIN")}`;
    const historyRecord = {
      From_Period: currentRange, To_Period: nextRange,
      Actor_User_ID: currentUser.User_ID || "", Actor_Name: currentUser.Nama_Lengkap || "",
      Actor_Role: currentUser.Role || "", Action: "GLOBAL_PERIOD_SWITCH",
      Approved_Rencana_Count: freshData.plans.filter(p => dateInClosingRange(p.Tanggal_Lembur, currentRange.from, currentRange.to) && p.Status_Rencana === "Approved MM").length,
      Approved_Realisasi_Count: freshData.realizations.filter(r => dateInClosingRange(r.Tanggal_Lembur, currentRange.from, currentRange.to) && r.Status_Realisasi === "Approved Final").length,
      Created_At: new Date().toISOString()
    };
    await update(ref(db), {
      [ACTIVE_CLOSING_PERIOD_PATH]: nextPeriod,
      [`${CLOSING_TRACKING_ROOT}/Period_History/${historyKey}`]: historyRecord
    });
    applyGlobalClosingPeriod(nextPeriod);
    alert(`Periode global berhasil dipindahkan ke ${formatDateDDMMYYYY(nextRange.from)} – ${formatDateDDMMYYYY(nextRange.to)}. Semua akun akan mengikuti periode baru. Data transaksi periode sebelumnya tetap tersimpan dan tidak dihapus.`);
    await renderPeriodClosingPanel();
  } catch (err) {
    console.error("Pindah periode global gagal:", err);
    alert(err.message || `Pindah periode gagal: ${err}`);
    await renderPeriodClosingPanel();
  } finally {
    if (switchBtn && canManageGlobalClosingPeriod()) switchBtn.disabled = false;
  }
}
window.switchGlobalClosingPeriod = switchGlobalClosingPeriod;

// Pindah Periode Paksa: hanya Admin/Super Admin, melewati pemeriksaan Final seluruh Mill.
// Tetap menggunakan Active_Period global sehingga semua akun menerima periode yang sama
// melalui listener realtime initializeGlobalClosingPeriod(). Data transaksi lama tidak dihapus.
window.adminForceSwitchGlobalPeriod = async function () {
  if (!canManageGlobalClosingPeriod()) {
    alert("Hanya Admin/Super Admin yang dapat melakukan Pindah Periode Paksa.");
    return;
  }

  const currentRange = getClosingPeriodInputs();
  if (!validateFullCalendarMonthRange(currentRange.from, currentRange.to, false)) {
    alert("Periode global saat ini tidak valid. Periksa pengaturan periode terlebih dahulu.");
    return;
  }

  let nextRange;
  try {
    nextRange = getNextCalendarMonthRange(currentRange.from, currentRange.to);
  } catch (err) {
    alert(err.message || "Periode berikutnya tidak dapat dihitung.");
    return;
  }

  const currentLabel = `${formatDateDDMMYYYY(currentRange.from)} – ${formatDateDDMMYYYY(currentRange.to)}`;
  const nextLabel = `${formatDateDDMMYYYY(nextRange.from)} – ${formatDateDDMMYYYY(nextRange.to)}`;
  const proceed = confirm(
    `PERINGATAN — PINDAH PERIODE PAKSA\n\n` +
    `Periode global seluruh pengguna akan dipindahkan:\n${currentLabel}\nmenjadi\n${nextLabel}.\n\n` +
    `Pemeriksaan status Final seluruh Mill akan dilewati. Department yang belum Final tetap tersimpan sebagai pekerjaan tertunda.\n` +
    `Data Rencana, Realisasi, Approved SPPL, dan transaksi lainnya TIDAK dihapus.\n\n` +
    `Semua pengguna SPPL MILL akan mengikuti periode baru melalui sinkronisasi Firebase realtime.\n\nLanjutkan?`
  );
  if (!proceed) return;

  const confirmation = prompt(`Untuk mengonfirmasi, ketik persis: PINDAH PERIODE PAKSA\n\nTujuan: ${nextLabel}`);
  if (confirmation !== "PINDAH PERIODE PAKSA") {
    alert("Konfirmasi tidak sesuai. Pindah periode paksa dibatalkan.");
    return;
  }

  const button = document.getElementById("btn-force-global-period-switch");
  if (button) button.disabled = true;

  const currentPeriodKey = getClosingPeriodKey(currentRange.from, currentRange.to);
  const nextPeriodKey = getClosingPeriodKey(nextRange.from, nextRange.to);
  const nowIso = new Date().toISOString();
  const actorId = String(currentUser?.User_ID || "ADMIN");
  const historyKey = `${Date.now()}_${sanitizeKey(actorId)}`;
  const nextPeriod = {
    Period_Start: nextRange.from,
    Period_End: nextRange.to,
    Period_Key: nextPeriodKey,
    Updated_By: actorId,
    Updated_Name: currentUser?.Nama_Lengkap || "",
    Updated_At: nowIso,
    Previous_Period_Key: currentPeriodKey,
    Update_Mode: "FORCED",
    Force_Reason: "Perpindahan periode paksa oleh Admin; pemeriksaan Final seluruh Mill dilewati."
  };

  try {
    // Transaksi mencegah dua Admin memindahkan periode yang sama secara bersamaan.
    const activePeriodRef = ref(db, ACTIVE_CLOSING_PERIOD_PATH);
    const transactionResult = await runTransaction(activePeriodRef, current => {
      if (!current?.Period_Start || !current?.Period_End) return;
      const latestKey = current.Period_Key || getClosingPeriodKey(current.Period_Start, current.Period_End);
      if (latestKey !== currentPeriodKey) return;
      return nextPeriod;
    }, { applyLocally: false });

    if (!transactionResult.committed) {
      throw new Error("Periode global sudah berubah dari perangkat Admin lain. Refresh data lalu periksa periode terbaru.");
    }

    // Simpan jejak audit terpisah setelah perubahan periode berhasil dikomit.
    const historyRecord = {
      From_Period: currentRange,
      To_Period: nextRange,
      Actor_User_ID: actorId,
      Actor_Name: currentUser?.Nama_Lengkap || "",
      Actor_Role: currentUser?.Role || "",
      Action: "FORCED_GLOBAL_PERIOD_SWITCH",
      Bypassed_Final_Check: true,
      Reason: "Periode dipindahkan paksa karena proses operasional belum selesai saat pergantian bulan.",
      Data_Deleted: false,
      Created_At: nowIso
    };

    let historySaved = true;
    try {
      await set(ref(db, `${CLOSING_TRACKING_ROOT}/Period_History/${historyKey}`), historyRecord);
    } catch (historyError) {
      historySaved = false;
      console.error("Periode berhasil dipindahkan, tetapi riwayat audit gagal disimpan:", historyError);
    }

    const committedPeriod = transactionResult.snapshot?.val() || nextPeriod;
    applyGlobalClosingPeriod(committedPeriod);
    await renderPeriodClosingPanel();

    if (historySaved) {
      alert(`Periode global seluruh pengguna berhasil dipindahkan secara paksa ke ${nextLabel}.\n\nSemua akun yang terhubung akan menerima periode baru melalui Firebase. Data transaksi lama tetap tersimpan dan tidak dihapus. Riwayat perpindahan berhasil dicatat.`);
    } else {
      alert(`Periode global seluruh pengguna berhasil dipindahkan ke ${nextLabel}, tetapi penyimpanan riwayat audit gagal. Segera periksa koneksi Firebase. Data transaksi lama tetap tersimpan.`);
    }
  } catch (err) {
    console.error("Pindah Periode Paksa gagal:", err);
    alert(err.message || `Pindah Periode Paksa gagal: ${err}`);
    await renderPeriodClosingPanel();
  } finally {
    if (button && canManageGlobalClosingPeriod()) button.disabled = false;
  }
};

async function downloadSakitAttachmentsBulk() {
  if (!isKeraniPersonalia(currentUser) || !requirePermission("sakit.download_bulk")) {
    return alert("Download massal lampiran hanya diizinkan untuk akun Kerani Personalia/KR-Personalia.");
  }
  if (typeof JSZip === "undefined") return alert("Library ZIP belum berhasil dimuat. Periksa koneksi internet lalu muat ulang aplikasi.");
  const from = document.getElementById("sakit-bulk-date-from")?.value || "";
  const to = document.getElementById("sakit-bulk-date-to")?.value || "";
  if (!validateFullCalendarMonthRange(from, to)) return;
  const docs = allSakitItd.filter(d => canAccessMill(currentUser, d.Mill_Code) && dateInClosingRange(d.Tanggal_Lembur, from, to) && Boolean(d.Attachment_Data));
  if (!docs.length) return alert("Tidak ada lampiran pada periode dan wilayah Anda. Dokumen tanpa lampiran tidak dimasukkan ke ZIP.");

  const button = document.getElementById("btn-sakit-bulk-download");
  const statusEl = document.getElementById("sakit-bulk-download-status");
  if (button) { button.disabled = true; button.textContent = "Menyiapkan ZIP..."; }
  try {
    const zip = new JSZip();
    const manifest = [];
    docs.forEach((doc, index) => {
      const dataUrl = String(doc.Attachment_Data || "");
      const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
      const originalName = String(doc.Attachment_Name || `Lampiran_${index+1}`).replace(/[\\/:*?"<>|]/g, "_");
      const mill = String(doc.Mill_Code || "MILL").replace(/[^A-Za-z0-9_-]/g, "_");
      const dept = String(doc.Department || "DEPT").replace(/[^A-Za-z0-9_-]/g, "_");
      const nik = String(doc.EmployeeNo || "NIK").replace(/[^A-Za-z0-9_-]/g, "_");
      const date = String(doc.Tanggal_Lembur || "TANPA_TANGGAL");
      zip.file(`${mill}/${dept}/${date}_${nik}_${originalName}`, base64, { base64: true });
      manifest.push({ Tanggal: date, Mill: mill, Department: dept, EmployeeNo: doc.EmployeeNo || "", Nama: doc.Nama_Karyawan || "", File: originalName, ID_Dokumen: doc.ID_Dokumen || "" });
    });
    const manifestText = ["Tanggal,Mill,Department,NIK,Nama,File,ID_Dokumen", ...manifest.map(x => [x.Tanggal,x.Mill,x.Department,x.EmployeeNo,x.Nama,x.File,x.ID_Dokumen].map(v => `"${String(v).replace(/"/g,'""')}"`).join(","))].join("\r\n");
    zip.file("MANIFEST_LAMPIRAN.csv", manifestText);
    const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 5 } });
    const zipName = `Lampiran_Sakit_ITD_${from}_${to}_${currentUser.User_ID}.zip`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = zipName; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (statusEl) statusEl.textContent = `${docs.length} lampiran dikemas. Pastikan file ZIP tersimpan di perangkat sebelum mengonfirmasi. Dokumen yang belum memiliki lampiran tidak ikut diunduh.`;
    const confirmed = confirm(`ZIP ${zipName} berisi ${docs.length} lampiran. Apakah file sudah tersimpan dengan benar?`);
    if (!confirmed) return;
    const periodKey = getClosingPeriodKey(from, to);
    const mills = [...new Set(docs.map(d => String(d.Mill_Code || "").toUpperCase()))];
    for (const mill of mills) {
      const millDocs = docs.filter(d => String(d.Mill_Code || "").toUpperCase() === mill);
      await set(ref(db, getClosingStatusPath("Personalia", periodKey, mill)), {
        Period_Key: periodKey, Period_Start: from, Period_End: to, Mill_Code: mill,
        Personalia_User_ID: currentUser.User_ID, Personalia_Name: currentUser.Nama_Lengkap || "",
        Status: "DOWNLOADED_CONFIRMED", File_Name: zipName, File_Count: millDocs.length,
        Confirmed_At: new Date().toISOString()
      });
    }
    if (statusEl) statusEl.textContent = `Selesai: ${docs.length} lampiran untuk ${mills.join(", ")} sudah dikonfirmasi terunduh. Dokumen yang belum memiliki lampiran tetap berada di daftar Belum Ada Lampiran.`;
  } catch (err) {
    console.error("Download massal lampiran gagal", err);
    alert(`Gagal menyiapkan ZIP lampiran: ${err.message || err}`);
  } finally {
    if (button) { button.disabled = false; button.textContent = "⬇️ Download Semua Lampiran (ZIP)"; }
  }
}

window.renderPeriodClosingPanel = renderPeriodClosingPanel;
window.downloadSakitAttachmentsBulk = downloadSakitAttachmentsBulk;

// =========================================================================
// 10B. VIEW C2: DASHBOARD VERIFIKASI SURAT SAKIT (S), ITD & CUTI (CT)
// =========================================================================
window.clearSakitDateRange = function () {
  const fromEl = document.getElementById("filter-sakit-date-from");
  const toEl = document.getElementById("filter-sakit-date-to");
  if (fromEl) fromEl.value = "";
  if (toEl) toEl.value = "";
  if (toEl) toEl.min = "";
  if (fromEl) fromEl.max = "";
  window.renderSakitItdDashboard();
};

window.renderSakitItdDashboard = function () {
  if (!hasPermission("sakit.view")) return;
  const missingTbody = document.getElementById("sakit-itd-missing-tbody");
  const attachedTbody = document.getElementById("sakit-itd-attached-tbody");
  const kpiEl = document.getElementById("sakit-itd-kpi");
  const navBadge = document.getElementById("badge-sakit-itd-nav");
  if (!missingTbody || !attachedTbody) return;

  const dateFromVal = document.getElementById("filter-sakit-date-from")?.value || "";
  const dateToVal = document.getElementById("filter-sakit-date-to")?.value || "";
  const jenisVal = document.getElementById("filter-sakit-jenis")?.value || "ALL";
  const stVal = document.getElementById("filter-sakit-status")?.value || "ALL";
  if (dateFromVal && dateToVal && dateFromVal > dateToVal) {
    alert("Tanggal Awal tidak boleh melebihi Tanggal Akhir.");
    return;
  }
  const millScoped = allSakitItd.filter(s => canAccessMill(currentUser, s.Mill_Code));
  const pendingActionCount = millScoped.filter(s =>
    s.Status_Verifikasi === "Wajib Attachment Dokumen" ||
    s.Status_Verifikasi === "Pending Approval KTU" ||
    s.Status_Verifikasi === "Rejected KTU"
  ).length;
  if (navBadge) {
    navBadge.innerText = pendingActionCount;
    navBadge.classList.toggle("hidden", pendingActionCount === 0);
  }

  const filtered = millScoped.filter(s => {
    const workDate = String(s.Tanggal_Lembur || "").slice(0, 10);
    if (dateFromVal && (!workDate || workDate < dateFromVal)) return false;
    if (dateToVal && (!workDate || workDate > dateToVal)) return false;
    if (jenisVal !== "ALL" && s.Status_Kerja !== jenisVal) return false;
    if (stVal !== "ALL" && s.Status_Verifikasi !== stVal) return false;
    return true;
  }).sort((a, b) => String(b.Updated_At || b.Created_At || "").localeCompare(String(a.Updated_At || a.Created_At || "")));

  const missingDocs = filtered.filter(x => !x.Attachment_Data);
  const attachedDocs = filtered.filter(x => Boolean(x.Attachment_Data));
  const missingCountEl = document.getElementById("sakit-missing-count");
  const attachedCountEl = document.getElementById("sakit-attached-count");
  if (missingCountEl) missingCountEl.textContent = `${missingDocs.length} dokumen`;
  if (attachedCountEl) attachedCountEl.textContent = `${attachedDocs.length} dokumen`;
  const bulkPanel = document.getElementById("sakit-bulk-download-panel");
  if (bulkPanel) bulkPanel.classList.toggle("hidden", !(isKeraniPersonalia(currentUser) && hasPermission("sakit.download_bulk")));

  if (kpiEl) {
    const waitKtu = filtered.filter(x => x.Status_Verifikasi === "Pending Approval KTU").length;
    const doneKtu = filtered.filter(x => x.Status_Verifikasi === "Approved KTU").length;
    kpiEl.innerHTML = `
      <span class="role-pill" style="background:#fee2e2;color:#991b1b;">Belum Lampiran: ${missingDocs.length}</span>
      <span class="role-pill" style="background:#dcfce7;color:#166534;">Sudah Lampiran: ${attachedDocs.length}</span>
      <span class="role-pill" style="background:#fef3c7;color:#92400e;">Pending KTU: ${waitKtu}</span>
      <span class="role-pill" style="background:#dcfce7;color:#166534;">Approved KTU: ${doneKtu}</span>
    `;
  }

  const canUploadSakit = hasPermission("sakit.upload");
  const canApproveSakit = hasPermission("sakit.approve_ktu");
  const canRejectSakit = hasPermission("sakit.reject");

  const renderDocRows = (items, target, emptyText, hasAttachment) => {
    if (!items.length) {
      target.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:18px;">${emptyText}</td></tr>`;
      return;
    }
    target.innerHTML = items.map(s => {
      const st = String(s.Status_Kerja || "").toUpperCase();
      const rawSub = String(s.Sub_Cuti || "").trim();
      let jenisBadgeStyle = "background:#e0e7ff;color:#3730a3;";
      let kategoriDisplay = st;
      let keteranganDisplay = String(s.Keterangan || "").trim();
      if (st === "S") { jenisBadgeStyle = "background:#fce7f3;color:#9d174d;"; kategoriDisplay = "S - Sakit"; keteranganDisplay = "S - Sakit (Wajib Surat Dokter)"; }
      else if (st === "ITD") { jenisBadgeStyle = "background:#e0f2fe;color:#0369a1;"; kategoriDisplay = "ITD - Izin Tidak Dibayar"; keteranganDisplay = "ITD - Izin Tidak Dibayar"; }
      else if (st === "P1") { jenisBadgeStyle = "background:#f3e8ff;color:#6b21a8;"; kategoriDisplay = "P1 - Izin Dibayar"; keteranganDisplay = "P1 - Izin Dibayar"; }
      else if (st === "CT") {
        jenisBadgeStyle = "background:#fef3c7;color:#92400e;";
        if (rawSub === "Cuti Khusus") {
          kategoriDisplay = "Cuti Khusus (UU)";
          keteranganDisplay = keteranganDisplay.replace(/^Batal lembur\s*-\s*/i, "").replace(/\s*\(Cuti Tahunan\)\s*$/i, "").trim() || "Cuti Khusus (UU)";
        } else if (rawSub && rawSub !== "Cuti Tahunan") { kategoriDisplay = `Cuti Khusus (${rawSub})`; keteranganDisplay = `CT - ${rawSub}`; }
        else { kategoriDisplay = "CT - Cuti Tahunan"; keteranganDisplay = "CT - Cuti Tahunan"; }
      } else if (st === "M") {
        jenisBadgeStyle = "background:#fee2e2;color:#991b1b;";
        const spInfo = getEmployeeSpAndLockStatus(s.EmployeeNo, s.Tanggal_Lembur);
        const spTag = s.SP_Level || (rawSub.startsWith("SP") ? rawSub : spInfo.nextSpLabelOnRef);
        kategoriDisplay = `M - Mangkir (${spTag})`; keteranganDisplay = `M - Mangkir (Wajib Lampiran ${spTag})`;
      }

      let statusBadgeStyle = "background:#fee2e2;color:#991b1b;";
      if (s.Status_Verifikasi === "Pending Approval KTU") statusBadgeStyle = "background:#fef3c7;color:#92400e;";
      if (s.Status_Verifikasi === "Approved KTU") statusBadgeStyle = "background:#dcfce7;color:#166534;";
      const fileHtml = hasAttachment
        ? `<button type="button" class="btn btn-sm btn-secondary" onclick="bukaModalPreviewLampiran('${escapeHtml(s.ID_Dokumen)}')">👁️ Lihat Lampiran (${escapeHtml(s.Attachment_Name || "File")})</button>${s.Personalia_Note ? `<div style="font-size:.75rem;color:#475569;margin-top:3px;">Catatan: ${escapeHtml(s.Personalia_Note)}</div>` : ""}`
        : `<span style="color:#dc2626;font-weight:600;font-size:.8rem;">⚠️ Belum ada lampiran</span>`;

      const actions = [];
      if (canUploadSakit && s.Status_Verifikasi !== "Approved KTU") actions.push(`<button type="button" class="btn btn-sm btn-primary" onclick="openUploadSakitModal('${escapeHtml(s.ID_Dokumen)}')">📎 ${hasAttachment ? "Ganti File" : "Upload File"}</button>`);
      if (hasAttachment && s.Status_Verifikasi === "Pending Approval KTU") {
        if (canApproveSakit) actions.push(`<button type="button" class="btn btn-sm btn-success" onclick="approveSakitItdByKtu('${escapeHtml(s.ID_Dokumen)}', true)">✅ Approve KTU</button>`);
        if (canRejectSakit) actions.push(`<button type="button" class="btn btn-sm btn-danger" onclick="approveSakitItdByKtu('${escapeHtml(s.ID_Dokumen)}', false)">❌ Reject</button>`);
      }

      let closingDueHtml = "";
      if (!hasAttachment && s.Closing_Pending_Attachment) {
        const due = String(s.Attachment_Due_Date || "");
        const today = getTodayStr();
        const overdue = due && today > due;
        closingDueHtml = `<div class="sakit-closing-due ${overdue ? "sakit-closing-overdue" : ""}">Wajib lampiran H+2 setelah Closing${due ? ` · Batas ${formatDateDDMMYYYY(due)}` : ""}${overdue ? " · Terlambat" : ""}</div>`;
      }
      return `<tr>
        <td data-label="Tanggal">${escapeHtml(s.Tanggal_Lembur || "-")}</td>
        <td data-label="Mill & Dept"><strong>${escapeHtml(s.Mill_Code || "-")}</strong> — ${escapeHtml(s.Department || "-")}</td>
        <td data-label="NIK & Nama"><div style="text-align:right;line-height:1.35;"><strong>${escapeHtml(s.EmployeeNo || "-")}</strong><div style="font-weight:600;color:#0f172a;margin-top:2px;">${escapeHtml(s.Nama_Karyawan || "-")}</div></div></td>
        <td data-label="Kategori"><span class="role-pill" style="${jenisBadgeStyle}">${escapeHtml(kategoriDisplay)}</span></td>
        <td data-label="Keterangan">${escapeHtml(keteranganDisplay)}</td>
        <td data-label="${hasAttachment ? "Lampiran Bukti" : "Status Lampiran"}">${fileHtml}${closingDueHtml}</td>
        <td data-label="Status KTU"><span class="role-pill" style="${statusBadgeStyle}">${escapeHtml(s.Status_Verifikasi || "-")}</span>${s.Approved_KTU_By ? `<div style="font-size:.72rem;color:#166534;margin-top:3px;">Oleh ${escapeHtml(s.Approved_KTU_By)} (${escapeHtml(s.Approved_KTU_At || "-")})</div>` : ""}</td>
        <td data-label="Aksi"><div style="display:flex;gap:6px;flex-wrap:wrap;">${actions.length ? actions.join("") : "<span style='color:#94a3b8;'>—</span>"}</div></td>
      </tr>`;
    }).join("");
  };

  renderDocRows(missingDocs, missingTbody, "Tidak ada dokumen tanpa lampiran pada filter ini.", false);
  renderDocRows(attachedDocs, attachedTbody, "Belum ada dokumen dengan lampiran pada filter ini.", true);
};

let currentPreviewBlobUrl = null;

window.bukaModalPreviewLampiran = function (idDokumen) {
    const item = allSakitItd.find(x => x.ID_Dokumen === idDokumen);
    if (!item || !item.Attachment_Data) {
        alert("Data lampiran tidak ditemukan.");
        return;
    }

    const rawUrl = item.Attachment_Data;
    const fileName = item.Attachment_Name || "Lampiran_Bukti";
    const modal = document.getElementById("modalPreviewLampiran");
    const titleEl = document.getElementById("previewLampiranTitle");
    const imgEl = document.getElementById("previewImageElement");
    const pdfEl = document.getElementById("previewPdfElement");
    const fallbackEl = document.getElementById("previewFallback");
    const downloadBtn = document.getElementById("btnDownloadLampiranModal");

    if (currentPreviewBlobUrl) {
        URL.revokeObjectURL(currentPreviewBlobUrl);
        currentPreviewBlobUrl = null;
    }

    titleEl.textContent = `👁️ ${fileName}`;
    imgEl.classList.add("hidden");
    pdfEl.classList.add("hidden");
    fallbackEl.classList.add("hidden");
    imgEl.src = "";
    pdfEl.src = "";

    downloadBtn.href = rawUrl;
    downloadBtn.setAttribute("download", fileName);

    const lowerName = fileName.toLowerCase();
    const isPdf = rawUrl.startsWith("data:application/pdf") || lowerName.endsWith(".pdf");
    const isImage = rawUrl.startsWith("data:image/") || /\.(jpg|jpeg|png|webp|gif)$/i.test(lowerName);

    if (isImage) {
        imgEl.src = rawUrl;
        imgEl.classList.remove("hidden");
    } else if (isPdf) {
        if (rawUrl.startsWith("data:application/pdf")) {
            try {
                const base64Part = rawUrl.split(",")[1];
                const binaryStr = atob(base64Part);
                const bytes = new Uint8Array(binaryStr.length);
                for (let i = 0; i < binaryStr.length; i++) {
                    bytes[i] = binaryStr.charCodeAt(i);
                }
                const blob = new Blob([bytes], { type: "application/pdf" });
                currentPreviewBlobUrl = URL.createObjectURL(blob);
                pdfEl.src = currentPreviewBlobUrl;
                downloadBtn.href = currentPreviewBlobUrl;
            } catch (e) {
                pdfEl.src = rawUrl;
            }
        } else {
            pdfEl.src = rawUrl;
        }
        pdfEl.classList.remove("hidden");
    } else {
        fallbackEl.classList.remove("hidden");
    }

    modal.classList.remove("hidden");
};

window.tutupModalPreviewLampiran = function () {
    const modal = document.getElementById("modalPreviewLampiran");
    const imgEl = document.getElementById("previewImageElement");
    const pdfEl = document.getElementById("previewPdfElement");

    modal.classList.add("hidden");
    imgEl.src = "";
    pdfEl.src = "";

    if (currentPreviewBlobUrl) {
        URL.revokeObjectURL(currentPreviewBlobUrl);
        currentPreviewBlobUrl = null;
    }
};


window.openUploadSakitModal = function (idDokumen) {
  if (!requirePermission("sakit.upload")) return;
  const doc = allSakitItd.find(x => x.ID_Dokumen === idDokumen);
  if (!doc) return;
  document.getElementById("upload-sakit-doc-id").value = idDokumen;
  document.getElementById("upload-sakit-file").value = "";
  document.getElementById("upload-sakit-note").value = doc.Personalia_Note || "";

  const st = String(doc.Status_Kerja || "").toUpperCase();
  const rawSub = String(doc.Sub_Cuti || "").trim();
  let kategoriLabel = "Form Izin Tidak Dibayar (ITD)";
  let filePromptLabel = "Pilih File Bukti Dokumen (Gambar JPG/PNG atau PDF) *";

  if (st === "S") {
    kategoriLabel = "S - Sakit (Wajib Surat Keterangan Dokter)";
    filePromptLabel = "Pilih File Surat Keterangan Dokter (JPG/PNG atau PDF) *";
  } else if (st === "CT") {
    kategoriLabel = rawSub && rawSub !== "Cuti Tahunan"
      ? `Cuti Khusus — ${escapeHtml(rawSub)}`
      : "CT - Cuti Tahunan (Form Pengajuan Cuti)";
    filePromptLabel = "Pilih File Form Pengajuan Cuti (JPG/PNG atau PDF) *";
  } else if (st === "M") {
    const spInfo = getEmployeeSpAndLockStatus(doc.EmployeeNo, doc.Tanggal_Lembur);
    const spTag = doc.SP_Level || (rawSub.startsWith("SP") ? rawSub : spInfo.nextSpLabelOnRef);
    kategoriLabel = `M - Mangkir (Wajib Lampiran ${spTag})`;
    filePromptLabel = `Pilih File Scan Surat Peringatan ${spTag} (JPG/PNG atau PDF) *`;
  } else if (st === "P1") {
    kategoriLabel = "P1 - Izin Dibayar";
  }

  const lblEl = document.getElementById("upload-sakit-file-label");
  if (lblEl) lblEl.innerText = filePromptLabel;

  document.getElementById("upload-sakit-info").innerHTML = `
    <strong>Karyawan:</strong> ${doc.EmployeeNo} — ${escapeHtml(doc.Nama_Karyawan)}<br>
    <strong>Wilayah &amp; Tanggal:</strong> ${doc.Mill_Code} (${doc.Department}) • ${doc.Tanggal_Lembur}<br>
    <strong>Kategori Wajib Lampiran:</strong> ${kategoriLabel}
  `;
  document.getElementById("modal-upload-sakit")?.classList.remove("hidden");
};
document.getElementById("form-upload-sakit")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("sakit.upload")) return;
  const docId = document.getElementById("upload-sakit-doc-id").value;
  const fileInp = document.getElementById("upload-sakit-file");
  const noteVal = document.getElementById("upload-sakit-note").value.trim();
  const file = fileInp.files[0];
  if (!file) return;

  if (file.size > MAX_SAKIT_ATTACHMENT_BYTES) {
    alert(`Ukuran file ${(file.size / (1024 * 1024)).toFixed(2)} MB melebihi batas maksimal 2,5 MB. Silakan kompres atau pilih file yang lebih kecil.`);
    return;
  }

  const reader = new FileReader();
  reader.onload = async (evt) => {
    const nowIso = new Date().toISOString();
    await update(ref(db, `Dokumen_Sakit_ITD/${docId}`), {
      Attachment_Data: evt.target.result,
      Attachment_Name: file.name,
      Personalia_Note: noteVal,
      Uploaded_By: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
      Uploaded_At: formatRealtimeStamp(new Date()),
      Status_Verifikasi: "Pending Approval KTU",
      Closing_Pending_Attachment: null,
      Attachment_Due_Date: null,
      Closing_Period_Key: null,
      Updated_At: nowIso
    });

    window.closeModal("modal-upload-sakit");
    await refreshAllData();
    alert("Lampiran berhasil diunggah dan dikirim untuk Approval KTU!");
  };
  reader.readAsDataURL(file);
});

window.approveSakitItdByKtu = async function (docId, isApprove) {
  if (!requirePermission(isApprove ? "sakit.approve_ktu" : "sakit.reject")) return;
  const doc = allSakitItd.find(x => x.ID_Dokumen === docId);
  if (!doc) return;

  if (isApprove) {
    if (!confirm(`Setujui lampiran ${doc.Status_Kerja} milik ${doc.Nama_Karyawan} untuk diteruskan ke Payroll?`)) return;
    const nowObj = new Date();
    await update(ref(db, `Dokumen_Sakit_ITD/${docId}`), {
      Status_Verifikasi: "Approved KTU",
      Approved_KTU_By: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
      Approved_KTU_At: formatRealtimeStamp(nowObj),
      Updated_At: nowObj.toISOString()
    });
    await refreshAllData();
    alert("Dokumen berhasil di-Approve KTU dan siap diproses Payroll!");
  } else {
    const reason = prompt("Masukkan alasan penolakan lampiran agar Personalia mengunggah ulang:");
    if (!reason || !reason.trim()) return;
    await update(ref(db, `Dokumen_Sakit_ITD/${docId}`), {
      Status_Verifikasi: "Rejected KTU",
      Personalia_Note: `Ditolak KTU: ${reason.trim()}`,
      Updated_At: new Date().toISOString()
    });
    await refreshAllData();
    alert("Lampiran ditolak. Personalia akan diminta mengunggah ulang.");
  }
};

// =========================================================================
// 11. VIEW D: KELOLA DATA MASTER KARYAWAN & OTOMATISASI NIK
// =========================================================================
function populateNewEmployeePositionsDatalist() {
  const dataListEl = document.getElementById("emp-new-pos-list");
  if (!dataListEl) return;

  const posSet = new Set();
  masterEmployees.forEach(emp => {
    const p = String(emp.Position || "").trim().toUpperCase();
    if (p) posSet.add(p);
  });

  const sortedPositions = Array.from(posSet).sort();
  dataListEl.innerHTML = sortedPositions
    .map(p => `<option value="${p}"></option>`)
    .join("");
}

function initMasterKaryawanForm() {
  if (!hasPermission("master.add")) return;
  const millSel = document.getElementById("emp-new-mill");
  if (!millSel) return;
  const mills = getUserAllowedMillCodes(currentUser, false);
  millSel.innerHTML = mills.map(m => `<option value="${m}">${m}</option>`).join("");
  millSel.disabled = mills.length === 1;
  populateNewEmployeePositionsDatalist();
  window.generateAutoNikKaryawan();
}

window.syncDeptFromSelectedCode = function () {
  const code = document.getElementById("emp-new-code").value;
  document.getElementById("emp-new-dept").value = resolveDepartmentFromCode(code, "");
};

document.getElementById("form-add-karyawan")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("master.add")) return;
  const tmk = document.getElementById("emp-new-tmk")?.value.trim() || "";
  const tglLahir = document.getElementById("emp-new-tgllahir")?.value.trim() || "";
  const nik = window.generateAutoNikKaryawan();

  if (!nik || nik.length < 16) {
    alert("Tanggal Masuk Kerja dan Tanggal Lahir wajib diisi lengkap agar NIK otomatis terbentuk (16 karakter)!");
    return;
  }

  if (masterEmployees.some(x => String(x.EmployeeNo).toUpperCase() === nik)) {
    alert(`NIK ${nik} sudah terdaftar di Data_Master! Periksa kembali data karyawan.`);
    return;
  }

  const absen = document.getElementById("emp-new-absen")?.value.trim() || "";
  const nama = document.getElementById("emp-new-nama")?.value.trim().toUpperCase() || "";
  const mill = document.getElementById("emp-new-mill")?.value.trim().toUpperCase() || "";
  const code = document.getElementById("emp-new-code")?.value.trim().toUpperCase() || "";
  const dept = resolveDepartmentFromCode(code, "");
  if (!requirePermission("master.add", "Anda tidak memiliki izin menambah karyawan pada Mill / Department ini.", { mill, department: dept })) return;
  const pos = document.getElementById("emp-new-pos")?.value.trim().toUpperCase() || "";
  const status = document.getElementById("emp-new-status")?.value.trim() || "";

  if (!mill || !tmk || !tglLahir || !nik || !absen || !nama || !code || !dept || !pos || !status) {
    alert("⚠️ Semua kolom wajib diisi! Pastikan Mill, TMK, Tanggal Lahir, No. Absen, Nama Karyawan, Code, Position, dan Status sudah terisi lengkap.");
    return;
  }

  if (masterEmployees.some(x => String(x.Absen || "").trim() === absen)) {
    alert(`⚠️ No. Absen ${absen} sudah terdaftar di Data_Master! Gunakan No. Absen lain.`);
    return;
  }

  const newEmpData = {
    EmployeeNo: nik,
    Absen: absen,
    Nama_Karyawan: nama,
    Mill_Code: mill,
    Department: dept,
    Position: pos,
    Tanggal_Lahir: tglLahir,
    TMK: tmk,
    Tanggal_Masuk: tmk,
    Status_Karyawan: status,
    Code: code,
    Created_At: new Date().toISOString()
  };

  await set(ref(db, `Data_Master/${sanitizeKey(nik)}`), newEmpData);

  if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ action: "upsertMaster", employee: newEmpData })
    }).catch(err => console.warn("Sync karyawan baru ke Sheets:", err));
  }

  document.getElementById("form-add-karyawan").reset();
  initMasterKaryawanForm();
  window.syncDeptFromSelectedCode();
  await loadMasterEmployees();
  alert(`Karyawan ${nik} — ${nama} berhasil ditambahkan ke Data_Master!`);
});

// =========================================================================
// FITUR MUTASI KARYAWAN LINTAS MILL (NIK TETAP + APPROVAL PAYROLL/ADMIN)
// =========================================================================
function getMutasiRequesterMill() {
  if (!currentUser) return "";
  const allowedMills = parseAllowedMills(currentUser.Mill_Code);
  // Mutasi diajukan menuju satu wilayah yang melekat pada akun pengaju.
  if (allowedMills.length !== 1 || allowedMills[0] === "ALL") return "";
  const mill = String(allowedMills[0] || "").trim().toUpperCase();
  return isKnownMillCode(mill, true) ? mill : "";
}

function setMutasiSearchStatus(message, isError = false) {
  const el = document.getElementById("mutasi-search-status");
  if (!el) return;
  el.textContent = message;
  el.style.color = isError ? "#b91c1c" : "";
}

function resetMutasiSearchResults(message = "Masukkan minimal 2 karakter untuk mencari.") {
  const nikSel = document.getElementById("mutasi-select-nik");
  if (nikSel) nikSel.innerHTML = `<option value="">-- Ketik nama karyawan dahulu --</option>`;
  setMutasiSearchStatus(message);
}

// Membaca direktori Data_Master per Mill hanya ketika fitur Mutasi dipakai.
// Query dibatasi per Mill, mengikuti pola query Data_Master yang digunakan aplikasi.
// Hasil pencarian pada UI hanya menampilkan Nama, NIK, dan Jabatan.
async function loadMutasiSearchDirectory() {
  if (!hasPermission("master.mutasi_request")) {
    throw new Error("Akun ini tidak memiliki izin Mengajukan Mutasi Karyawan.");
  }
  if (mutasiSearchDirectoryLoaded) return mutasiSearchDirectory;
  if (mutasiSearchDirectoryPromise) return mutasiSearchDirectoryPromise;

  mutasiSearchDirectoryPromise = (async () => {
    const snapshots = await Promise.all(getKnownMillCodes(false).map(mill =>
      get(query(ref(db, "Data_Master"), orderByChild("Mill_Code"), equalTo(mill)))
    ));

    const byNik = new Map();
    snapshots.forEach(snapshot => {
      if (!snapshot.exists()) return;
      const records = snapshot.val() || {};
      Object.values(records).forEach(data => {
        const nik = String(data?.EmployeeNo || "").trim().toUpperCase();
        const name = String(data?.Nama_Karyawan || "").trim();
        if (!nik || !name) return;

        // Properti wilayah/department asal tetap di memori untuk validasi
        // dan approval, tetapi tidak dimasukkan ke elemen hasil pencarian.
        byNik.set(nik, {
          EmployeeNo: nik,
          Nama_Karyawan: name,
          Position: String(data.Position || "").trim(),
          Mill_Code: String(data.Mill_Code || "").trim().toUpperCase(),
          Department: resolveDepartmentFromCode(data.Code, data.Department),
          Code: String(data.Code || "").trim().toUpperCase(),
          Absen: String(data.Absen || "").trim(),
          TMK: String(data.TMK || data.Tanggal_Masuk || "").trim(),
          Tanggal_Masuk: String(data.TMK || data.Tanggal_Masuk || "").trim(),
          Tanggal_Lahir: String(data.Tanggal_Lahir || "").trim(),
          Status_Karyawan: String(data.Status_Karyawan || "").trim()
        });
      });
    });

    mutasiSearchDirectory = Array.from(byNik.values()).sort((a, b) =>
      a.Nama_Karyawan.localeCompare(b.Nama_Karyawan, "id", { sensitivity: "base" })
    );
    mutasiSearchDirectoryLoaded = true;
    return mutasiSearchDirectory;
  })();

  try {
    return await mutasiSearchDirectoryPromise;
  } catch (error) {
    mutasiSearchDirectoryPromise = null;
    mutasiSearchDirectoryLoaded = false;
    throw error;
  }
}

function populateMutasiDepartmentsDropdown(selectedDept = "") {
  const deptInput = document.getElementById("mutasi-dept-tujuan");
  if (!deptInput) return;
  deptInput.value = String(selectedDept || "").trim().toUpperCase();
}

window.syncMutasiDeptFromCode = function () {
  const code = document.getElementById("mutasi-code-tujuan")?.value || "";
  const resolvedDept = code ? resolveDepartmentFromCode(code, "") : "";
  populateMutasiDepartmentsDropdown(resolvedDept);
};

function populateMutasiPositionsDropdown(selectedPos = "") {
  const posSel = document.getElementById("mutasi-pos-tujuan");
  if (!posSel) return;

  const posSet = new Set();
  // Jabatan yang ditawarkan berasal dari data wilayah tujuan (akun pengaju),
  // bukan dari wilayah tempat karyawan yang dicari saat ini tercatat.
  masterEmployees.forEach(emp => {
    const p = String(emp.Position || "").trim().toUpperCase();
    if (p) posSet.add(p);
  });

  const sortedPositions = Array.from(posSet).sort();
  posSel.innerHTML =
    `<option value="">-- Pilih Jabatan Baru --</option>` +
    sortedPositions.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("") +
    `<option value="__CUSTOM__">+ Ketik Jabatan Baru Manual...</option>`;

  if (selectedPos && posSet.has(String(selectedPos).trim().toUpperCase())) {
    posSel.value = String(selectedPos).trim().toUpperCase();
  }
}

document.getElementById("mutasi-pos-tujuan")?.addEventListener("change", (e) => {
  if (e.target.value === "__CUSTOM__") {
    const manualPos = prompt("Ketik nama jabatan baru:");
    if (manualPos && manualPos.trim()) {
      const normalized = manualPos.trim().toUpperCase();
      const exists = Array.from(e.target.options).some(option => option.value === normalized);
      if (!exists) {
        const option = document.createElement("option");
        option.value = normalized;
        option.textContent = normalized;
        e.target.add(option);
      }
      e.target.value = normalized;
    } else {
      e.target.value = "";
    }
  }
});

function initMutasiKaryawanForm() {
  const millInput = document.getElementById("mutasi-mill-tujuan");
  const codeSel = document.getElementById("mutasi-code-tujuan");
  const submitBtn = document.getElementById("btn-submit-mutasi");
  if (!millInput || !currentUser) return;

  const requesterMill = getMutasiRequesterMill();
  millInput.value = requesterMill;
  millInput.readOnly = true;
  if (submitBtn) submitBtn.disabled = !requesterMill;

  if (!requesterMill) {
    millInput.placeholder = "Wilayah akun tidak tunggal / belum diatur";
    setMutasiSearchStatus("Fitur pengajuan memerlukan akun dengan satu Wilayah yang valid.", true);
  } else {
    setMutasiSearchStatus("Masukkan minimal 2 karakter untuk mencari karyawan dari seluruh Mill.");
  }

  if (codeSel) codeSel.value = "";
  window.syncMutasiDeptFromCode();
  populateMutasiPositionsDropdown();
  resetMutasiSearchResults(requesterMill
    ? "Masukkan minimal 2 karakter untuk mencari."
    : "Akun belum memiliki satu Wilayah tujuan yang valid.");
}

function renderMutasiSearchMatches(keyword, requestToken) {
  if (requestToken !== mutasiSearchRequestToken) return;
  const nikSel = document.getElementById("mutasi-select-nik");
  if (!nikSel) return;

  const normalized = String(keyword || "").trim().toLocaleLowerCase("id");
  const matches = mutasiSearchDirectory.filter(emp =>
    emp.Nama_Karyawan.toLocaleLowerCase("id").includes(normalized) ||
    emp.EmployeeNo.toLocaleLowerCase("id").includes(normalized)
  );

  if (!matches.length) {
    nikSel.innerHTML = `<option value="">-- Karyawan tidak ditemukan --</option>`;
    setMutasiSearchStatus("Tidak ditemukan karyawan yang cocok.");
    return;
  }

  // Satu pengajuan hanya dapat memilih satu karyawan.
  nikSel.innerHTML =
    `<option value="">-- Pilih satu karyawan --</option>` +
    matches.map(emp => {
      const label = `${emp.Nama_Karyawan} • NIK ${emp.EmployeeNo} • ${emp.Position || "Jabatan belum diisi"}`;
      return `<option value="${escapeHtml(emp.EmployeeNo)}">${escapeHtml(label)}</option>`;
    }).join("");
  setMutasiSearchStatus(`${matches.length} karyawan ditemukan. Pilih satu karyawan untuk diajukan.`);
}

document.getElementById("mutasi-search-nama")?.addEventListener("input", (e) => {
  const keyword = String(e.target.value || "").trim();
  const requestToken = ++mutasiSearchRequestToken;
  const nikSel = document.getElementById("mutasi-select-nik");
  if (nikSel) nikSel.innerHTML = `<option value="">-- Memproses pencarian... --</option>`;

  if (mutasiSearchDebounceTimer) clearTimeout(mutasiSearchDebounceTimer);
  if (keyword.length < 2) {
    resetMutasiSearchResults("Masukkan minimal 2 karakter untuk mencari.");
    return;
  }

  setMutasiSearchStatus("Memuat direktori karyawan seluruh Mill...");
  mutasiSearchDebounceTimer = setTimeout(async () => {
    try {
      await loadMutasiSearchDirectory();
      renderMutasiSearchMatches(keyword, requestToken);
    } catch (error) {
      console.error("Pencarian karyawan lintas Mill gagal:", error);
      if (requestToken !== mutasiSearchRequestToken) return;
      if (nikSel) nikSel.innerHTML = `<option value="">-- Pencarian lintas Mill gagal --</option>`;
      setMutasiSearchStatus(
        "Pencarian lintas Mill ditolak oleh akses Firebase atau gagal dimuat. Database Rules / layanan pencarian server perlu mengizinkan lookup khusus mutasi.",
        true
      );
    }
  }, 300);
});

document.getElementById("mutasi-select-nik")?.addEventListener("change", (e) => {
  const nik = String(e.target.value || "").trim().toUpperCase();
  const selectedEmployee = mutasiSearchDirectory.find(x => x.EmployeeNo === nik);
  if (!selectedEmployee) return;

  // Jangan menyalin Code/Department/Jabatan asal ke tujuan secara otomatis.
  // Destination fields tetap ditentukan berdasarkan akun pengaju.
  const codeSel = document.getElementById("mutasi-code-tujuan");
  if (codeSel) codeSel.value = "";
  window.syncMutasiDeptFromCode();
  populateMutasiPositionsDropdown();
});

document.getElementById("form-mutasi-karyawan")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("master.mutasi_request")) return;

  const nik = String(document.getElementById("mutasi-select-nik")?.value || "").trim().toUpperCase();
  if (!nik) return alert("Pilih satu karyawan terlebih dahulu!");
  if (!mutasiSearchDirectoryLoaded) return alert("Direktori karyawan belum berhasil dimuat. Silakan ulangi pencarian.");

  const empAsal = mutasiSearchDirectory.find(x => x.EmployeeNo === nik);
  if (!empAsal) return alert("Karyawan tidak ditemukan dalam hasil pencarian mutasi. Silakan cari ulang.");

  const millTujuan = getMutasiRequesterMill();
  if (!millTujuan) return alert("Pengajuan mutasi memerlukan akun dengan satu Wilayah tujuan yang valid.");

  const codeTujuan = String(document.getElementById("mutasi-code-tujuan")?.value || "").trim().toUpperCase();
  const deptTujuan = resolveDepartmentFromCode(codeTujuan, "");
  const deptField = String(document.getElementById("mutasi-dept-tujuan")?.value || "").trim().toUpperCase();
  const posTujuan = String(document.getElementById("mutasi-pos-tujuan")?.value || "").trim().toUpperCase();
  const validCodes = new Set(["PR001", "PR002", "KC001", "LB001", "LB002", "KM001", "MT001", "KT001"]);

  if (!validCodes.has(codeTujuan) || !deptTujuan || deptField !== deptTujuan) {
    return alert("Pilih Code Department tujuan yang valid. Department akan mengikuti Code yang dipilih.");
  }
  if (!posTujuan || posTujuan === "__CUSTOM__") return alert("Pilih atau isi Jabatan Baru terlebih dahulu!");

  // Baca ulang profil karyawan yang dipilih untuk menghindari pengajuan memakai cache lama.
  let latestEmployee = empAsal;
  try {
    const latestSnap = await get(ref(db, `Data_Master/${sanitizeKey(nik)}`));
    if (latestSnap.exists()) {
      const data = latestSnap.val() || {};
      latestEmployee = {
        EmployeeNo: String(data.EmployeeNo || nik).trim().toUpperCase(),
        Nama_Karyawan: String(data.Nama_Karyawan || empAsal.Nama_Karyawan).trim(),
        Position: String(data.Position || empAsal.Position || "").trim(),
        Mill_Code: String(data.Mill_Code || empAsal.Mill_Code || "").trim().toUpperCase(),
        Department: resolveDepartmentFromCode(data.Code, data.Department || empAsal.Department),
        Code: String(data.Code || empAsal.Code || "").trim().toUpperCase(),
        Absen: String(data.Absen || empAsal.Absen || "").trim(),
        TMK: String(data.TMK || data.Tanggal_Masuk || empAsal.TMK || "").trim(),
        Tanggal_Masuk: String(data.TMK || data.Tanggal_Masuk || empAsal.Tanggal_Masuk || "").trim(),
        Tanggal_Lahir: String(data.Tanggal_Lahir || empAsal.Tanggal_Lahir || "").trim(),
        Status_Karyawan: String(data.Status_Karyawan || empAsal.Status_Karyawan || "").trim()
      };
    } else {
      return alert("Data karyawan sudah tidak tersedia. Silakan cari ulang.");
    }
  } catch (error) {
    console.error("Validasi ulang karyawan mutasi gagal:", error);
    return alert("Tidak dapat memvalidasi data karyawan terbaru. Pengajuan dibatalkan agar data tidak keliru.");
  }

  const roleUpper = String(currentUser?.Role || "").trim().toUpperCase();
  const isCrossRegionByPersonalia = isPersonaliaUser(currentUser) &&
    !["ADMIN", "PAYROLL"].includes(roleUpper) &&
    String(latestEmployee.Mill_Code || "").trim().toUpperCase() !== millTujuan;

  if (isCrossRegionByPersonalia) {
    const konfirmasiReq = confirm(
      `Konfirmasi Pengajuan Mutasi Karyawan:\n` +
      `Nama : ${latestEmployee.Nama_Karyawan}\n` +
      `NIK  : ${nik}\n` +
      `Jabatan saat ini : ${latestEmployee.Position || "-"}\n` +
      `Tujuan baru : ${millTujuan} — ${deptTujuan} — ${posTujuan}\n\n` +
      `Pengajuan akan dikirim ke Payroll / Admin untuk approval. Lanjutkan?`
    );
    if (!konfirmasiReq) return;

    const idMutasi = `MUT-${millTujuan}-${Date.now().toString().slice(-6)}`;
    await set(ref(db, `Mutasi_Requests/${idMutasi}`), {
      ID_Mutasi: idMutasi,
      EmployeeNo: nik,
      Nama_Karyawan: latestEmployee.Nama_Karyawan,
      // Data asal disimpan internal untuk validasi dan approval; tidak tampil di form pengaju.
      Mill_Asal: latestEmployee.Mill_Code,
      Department_Asal: latestEmployee.Department,
      Position_Asal: latestEmployee.Position || "-",
      Code_Asal: latestEmployee.Code || "-",
      Mill_Tujuan: millTujuan,
      Department_Tujuan: deptTujuan,
      Position_Tujuan: posTujuan,
      Code_Tujuan: codeTujuan,
      Absen: latestEmployee.Absen || "",
      TMK: latestEmployee.TMK || latestEmployee.Tanggal_Masuk || "",
      Tanggal_Masuk: latestEmployee.TMK || latestEmployee.Tanggal_Masuk || "",
      Tanggal_Lahir: latestEmployee.Tanggal_Lahir || "",
      Requested_By: currentUser.User_ID,
      Requested_By_Name: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
      Status_Mutasi: "Pending Payroll/Admin",
      Created_At: new Date().toISOString()
    });

    document.getElementById("form-mutasi-karyawan").reset();
    resetMutasiSearchResults();
    document.getElementById("mutasi-search-nama").value = "";
    mutasiSearchDirectoryLoaded = false;
    mutasiSearchDirectory = [];
    mutasiSearchDirectoryPromise = null;
    initMutasiKaryawanForm();
    await refreshAllData();
    alert(`Pengajuan Mutasi ${idMutasi} berhasil dikirim! Menunggu persetujuan Payroll / Admin.`);
    return;
  }

  const konfirmasi = confirm(
    `Konfirmasi Mutasi Karyawan (NIK tetap dipertahankan):\n` +
    `Nama : ${latestEmployee.Nama_Karyawan}\n` +
    `NIK  : ${nik}\n` +
    `Jabatan saat ini : ${latestEmployee.Position || "-"}\n` +
    `Tujuan baru : ${millTujuan} — ${deptTujuan} — ${posTujuan}\n\nLanjutkan proses mutasi?`
  );
  if (!konfirmasi) return;

  const tmkAsal = latestEmployee.TMK || latestEmployee.Tanggal_Masuk || "";
  const updatedEmp = {
    EmployeeNo: nik,
    Absen: latestEmployee.Absen || "",
    Nama_Karyawan: latestEmployee.Nama_Karyawan,
    Mill_Code: millTujuan,
    Department: deptTujuan,
    Position: posTujuan,
    Tanggal_Lahir: latestEmployee.Tanggal_Lahir || "",
    TMK: tmkAsal,
    Tanggal_Masuk: tmkAsal,
    Status_Karyawan: "Aktif",
    Code: codeTujuan,
    Updated_At: new Date().toISOString()
  };

  await set(ref(db, `Data_Master/${sanitizeKey(nik)}`), updatedEmp);

  if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ action: "upsertMaster", employee: updatedEmp })
    }).catch(err => console.warn("Sync mutasi karyawan ke Sheets:", err));
  }

  document.getElementById("form-mutasi-karyawan").reset();
  resetMutasiSearchResults();
  document.getElementById("mutasi-search-nama").value = "";
  mutasiSearchDirectoryLoaded = false;
  mutasiSearchDirectory = [];
  mutasiSearchDirectoryPromise = null;
  initMutasiKaryawanForm();
  await loadMasterEmployees();
  alert(`Mutasi berhasil! ${latestEmployee.Nama_Karyawan} (${nik}) kini ditempatkan di ${millTujuan} — ${deptTujuan}.`);
});

const MASTER_SORTABLE_FIELDS = new Set([
  "EmployeeNo", "Absen", "Nama_Karyawan", "Mill_Code", "Department",
  "Position", "Tanggal_Lahir", "TMK", "Status_Karyawan", "Code"
]);

function getVisibleMasterEmployeesForCurrentUser() {
  return masterEmployees.filter(e => {
    if (!canAccessMill(currentUser, e.Mill_Code)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, e.Department)) return false;
    return true;
  });
}

function escapeMasterFilterValue(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

function refreshMasterEmployeeFilterOptions() {
  const visible = getVisibleMasterEmployeesForCurrentUser();
  const filters = [
    {
      element: document.getElementById("filter-emp-mill"),
      field: "Mill_Code",
      allLabel: "Semua Mill Code"
    },
    {
      element: document.getElementById("filter-emp-department"),
      field: "Department",
      allLabel: "Semua Department"
    }
  ];

  filters.forEach(({ element, field, allLabel }) => {
    if (!element) return;
    const previous = element.value || "ALL";
    const values = [...new Set(visible
      .map(row => String(row[field] || "").trim())
      .filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "id", { numeric: true, sensitivity: "base" }));

    element.innerHTML = `<option value="ALL">${allLabel}</option>` + values.map(value =>
      `<option value="${escapeMasterFilterValue(value)}">${escapeMasterFilterValue(value)}</option>`
    ).join("");
    element.value = values.includes(previous) ? previous : "ALL";
  });
}

function getMasterSortValue(row, key) {
  const raw = row?.[key];
  if (raw === null || raw === undefined || raw === "") return "";
  if (key === "Tanggal_Lahir" || key === "TMK" || key === "Created_At") {
    const parsed = parseIsoDateLocal(String(raw)) || new Date(raw);
    return Number.isNaN(parsed.getTime()) ? String(raw).toLocaleLowerCase("id") : parsed.getTime();
  }
  if (key === "Absen") {
    const digits = String(raw).replace(/[^0-9.-]/g, "");
    return digits && Number.isFinite(Number(digits)) ? Number(digits) : String(raw).toLocaleLowerCase("id");
  }
  return String(raw).trim().toLocaleLowerCase("id");
}

function getMasterSortIndicator(key) {
  if (masterSortState.key !== key) return "↕";
  return masterSortState.direction === "asc" ? "↑" : "↓";
}

window.sortMasterKaryawanTable = function (key) {
  if (!MASTER_SORTABLE_FIELDS.has(key)) return;
  if (masterSortState.key === key) {
    masterSortState.direction = masterSortState.direction === "asc" ? "desc" : "asc";
  } else {
    masterSortState = { key, direction: "asc" };
  }
  window.renderMasterKaryawanTable();
};

window.renderMasterKaryawanTable = function () {
  if (!hasPermission("master.view")) return;
  const tbody = document.getElementById("master-karyawan-tbody");
  if (!tbody) return;

  refreshMasterEmployeeFilterOptions();
  const search = (document.getElementById("filter-emp-search")?.value || "").trim().toLocaleLowerCase("id");
  const stFilter = document.getElementById("filter-emp-status")?.value || "ALL";
  const millFilter = document.getElementById("filter-emp-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-emp-department")?.value || "ALL";

  const list = getVisibleMasterEmployeesForCurrentUser()
    .filter(e => {
      if (stFilter !== "ALL" && String(e.Status_Karyawan || "") !== stFilter) return false;
      if (millFilter !== "ALL" && String(e.Mill_Code || "").trim() !== millFilter) return false;
      if (deptFilter !== "ALL" && String(e.Department || "").trim() !== deptFilter) return false;
      if (search) {
        const hay = `${e.EmployeeNo} ${e.Absen} ${e.Nama_Karyawan} ${e.Mill_Code} ${e.Department} ${e.Position} ${e.Code}`.toLocaleLowerCase("id");
        if (!hay.includes(search)) return false;
      }
      return true;
    });

  const sortKey = masterSortState.key;
  const direction = masterSortState.direction === "desc" ? -1 : 1;
  list.sort((a, b) => {
    const av = getMasterSortValue(a, sortKey);
    const bv = getMasterSortValue(b, sortKey);
    let comparison;
    if (typeof av === "number" && typeof bv === "number") comparison = av - bv;
    else comparison = String(av).localeCompare(String(bv), "id", { numeric: true, sensitivity: "base" });
    if (comparison === 0) {
      comparison = String(a.Nama_Karyawan || "").localeCompare(String(b.Nama_Karyawan || ""), "id", { sensitivity: "base" });
    }
    return comparison * direction;
  });

  // Perbarui indikator arah urut di setiap header.
  document.querySelectorAll("#view-master-karyawan [data-master-sort]").forEach(button => {
    const key = button.dataset.masterSort;
    const active = masterSortState.key === key;
    button.classList.toggle("is-sorted", active);
    button.setAttribute("aria-label", `Urutkan ${button.dataset.label || key} ${active && masterSortState.direction === "asc" ? "Z ke A" : "A ke Z"}`);
    const indicator = button.querySelector(".master-sort-indicator");
    if (indicator) indicator.textContent = getMasterSortIndicator(key);
  });

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align:center;color:#64748b;padding:24px;">Tidak ada data karyawan sesuai filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(e => {
    const isAktif = e.Status_Karyawan === "Aktif";
    const nextStatus = isAktif ? "Tidak Aktif" : "Aktif";
    const tmkVal = e.TMK || e.Tanggal_Masuk || "-";
    const lahirVal = e.Tanggal_Lahir || "-";
    const q = getEmployeeLeaveQuotaSummary(e);
    const ctStyle = (!q.eligibleCt || q.ctRemaining <= 0) ? "color:#dc2626;font-weight:700;" : "color:#15803d;font-weight:700;";
    const itdStyle = q.itdRemaining <= 0 ? "color:#dc2626;font-weight:700;" : "color:#0369a1;font-weight:700;";

    return `
      <tr>
        <td><strong>${e.EmployeeNo}</strong></td>
        <td>${e.Absen || "-"}</td>
        <td>${e.Nama_Karyawan}</td>
        <td>${e.Mill_Code}</td>
        <td>${e.Department}</td>
        <td>${e.Position || "-"}</td>
        <td>${lahirVal}</td>
        <td><strong>${tmkVal}</strong></td>
        <td>
          <span class="role-pill" style="${isAktif ? "background:#dcfce7;color:#166534;" : "background:#fee2e2;color:#991b1b;"}">
            ${e.Status_Karyawan}
          </span>
        </td>
        <td><code>${e.Code || "-"}</code></td>
        <td style="font-size:0.78rem;white-space:nowrap;">
          <span style="${ctStyle}">CT: ${q.ctRemaining}/${q.ctBudget}</span> |
          <span style="${itdStyle}">ITD: ${q.itdRemaining}/${q.itdBudget}</span>
          <div style="font-size:0.68rem;color:#64748b;">${q.periodLabel}</div>
        </td>
        <td>
          ${hasPermission("master.edit") ? `<button type="button" class="btn btn-sm ${isAktif ? "btn-danger" : "btn-success"}" onclick="toggleKaryawanStatus('${e.EmployeeNo}', '${nextStatus}')">${isAktif ? "Nonaktifkan" : "Aktifkan Kembali"}</button>` : `<span class="text-muted">Lihat saja</span>`}
        </td>
      </tr>
    `;
  }).join("");
};

window.toggleKaryawanStatus = async function (empNo, newStatus) {
  const empScope = masterEmployees.find(x => String(x.EmployeeNo) === String(empNo));
  if (!empScope) return;
  if (!requirePermission("master.edit", "Izin mengubah Data Master belum diberikan untuk Mill / Department ini.", { mill: empScope.Mill_Code, department: empScope.Department })) return;
  if (!confirm(`Ubah status karyawan ${empNo} menjadi "${newStatus}"?`)) return;
  await update(ref(db, `Data_Master/${sanitizeKey(empNo)}`), {
    Status_Karyawan: newStatus
  });

  const emp = masterEmployees.find(x => x.EmployeeNo === empNo);
  if (emp && GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ action: "upsertMaster", employee: { ...emp, Status_Karyawan: newStatus } })
    }).catch(err => console.warn(err));
  }

  await loadMasterEmployees();
  alert(`Status karyawan ${empNo} berhasil diubah menjadi ${newStatus}!`);
};

// =========================================================================
// 12. VIEW E: ADMIN & PAYROLL APPROVAL MUTASI, MONITOR USER & KICK SESI
// =========================================================================
window.renderMutasiApprovalTable = function () {
  if (!hasPermission("mutasi.view")) return;
  const tbody = document.getElementById("mutasi-approval-tbody");
  if (!tbody) return;

  const relevant = allMutasiRequests
    .filter(m => canAccessMill(currentUser, m.Mill_Tujuan) || canAccessMill(currentUser, m.Mill_Asal))
    .sort((a, b) => String(b.Created_At || "").localeCompare(String(a.Created_At || "")));

  if (relevant.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#64748b;">Tidak ada pengajuan mutasi lintas wilayah.</td></tr>`;
    return;
  }

  tbody.innerHTML = relevant.map(m => {
    const isPending = m.Status_Mutasi === "Pending Payroll/Admin";
    const badgeStyle = m.Status_Mutasi === "Approved"
      ? "background:#dcfce7;color:#166534;"
      : m.Status_Mutasi === "Rejected"
        ? "background:#fee2e2;color:#991b1b;"
        : "background:#fef3c7;color:#92400e;";

    return `
      <tr>
        <td><strong>${m.ID_Mutasi}</strong><br><small>${formatRealtimeStamp(m.Created_At)}</small></td>
        <td><strong>${m.EmployeeNo}</strong><br>${escapeHtml(m.Nama_Karyawan)}</td>
        <td>${m.Mill_Asal} • ${m.Department_Asal}<br><small>${m.Position_Asal}</small></td>
        <td><strong>${m.Mill_Tujuan}</strong> • ${m.Department_Tujuan}<br><small>${m.Position_Tujuan}</small></td>
        <td>${escapeHtml(m.Requested_By_Name || m.Requested_By)}</td>
        <td><span class="role-pill" style="${badgeStyle}">${m.Status_Mutasi}</span></td>
        <td>
          ${isPending && hasPermission("mutasi.approve") ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-sm btn-success" onclick="processMutasiApproval('${m.ID_Mutasi}', true)">✅ Approve</button>
              <button type="button" class="btn btn-sm btn-danger" onclick="processMutasiApproval('${m.ID_Mutasi}', false)">❌ Reject</button>
            </div>
          ` : `<small>${escapeHtml(m.Processed_By || "-")}</small>`}
        </td>
      </tr>
    `;
  }).join("");
};

window.processMutasiApproval = async function (idMutasi, isApprove) {
  const role = currentUser?.Role;
  if (!requirePermission("mutasi.approve")) {
    alert("Akses ditolak! Hanya Payroll atau Admin yang dapat menyetujui mutasi lintas wilayah.");
    return;
  }

  const reqData = allMutasiRequests.find(x => x.ID_Mutasi === idMutasi);
  if (!reqData) return;

  const actorLabel = `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`;
  const nowIso = new Date().toISOString();

  if (isApprove) {
    if (!confirm(`Setujui Mutasi ${reqData.Nama_Karyawan} (${reqData.EmployeeNo}) dari ${reqData.Mill_Asal} ke ${reqData.Mill_Tujuan} (${reqData.Department_Tujuan})?`)) return;

    const tmkReq = reqData.TMK || reqData.Tanggal_Masuk || "";
    const updatedEmp = {
      EmployeeNo: reqData.EmployeeNo,
      Absen: reqData.Absen || "",
      Nama_Karyawan: reqData.Nama_Karyawan,
      Mill_Code: reqData.Mill_Tujuan,
      Department: reqData.Department_Tujuan,
      Position: reqData.Position_Tujuan,
      Tanggal_Lahir: reqData.Tanggal_Lahir || "",
      TMK: tmkReq,
      Tanggal_Masuk: tmkReq,
      Status_Karyawan: "Aktif",
      Code: reqData.Code_Tujuan,
      Updated_At: nowIso
    };

    await set(ref(db, `Data_Master/${sanitizeKey(reqData.EmployeeNo)}`), updatedEmp);
    await update(ref(db, `Mutasi_Requests/${idMutasi}`), {
      Status_Mutasi: "Approved",
      Processed_By: actorLabel,
      Processed_At: nowIso
    });

    if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
      fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ action: "upsertMaster", employee: updatedEmp })
      }).catch(err => console.warn("Sync mutasi approved ke Sheets:", err));
    }

    await loadMasterEmployees();
    await refreshAllData();
    alert(`Mutasi ${reqData.Nama_Karyawan} (${reqData.EmployeeNo}) berhasil disetujui dan diperbarui di Data_Master!`);
  } else {
    const reason = prompt("Masukkan alasan penolakan mutasi:");
    if (!reason || !reason.trim()) return;
    await update(ref(db, `Mutasi_Requests/${idMutasi}`), {
      Status_Mutasi: "Rejected",
      Reject_Reason: reason.trim(),
      Processed_By: `${actorLabel} — Alasan: ${reason.trim()}`,
      Processed_At: nowIso
    });
    await refreshAllData();
    alert(`Pengajuan mutasi ${idMutasi} telah ditolak.`);
  }
};

window.adminPurgeAllTrialData = async function () {
  if (!requirePermission("admin.trial.purge")) {
    alert("Hanya Admin yang dapat menghapus data trial!");
    return;
  }
  const check = prompt('Ketik "HAPUS TRIAL" untuk menghapus SELURUH data Rencana_Lembur, Realisasi_Lembur, Approved_SPPL, Dokumen_Sakit_ITD, dan Mutasi_Requests:');
  if (check !== "HAPUS TRIAL") {
    alert("Penghapusan dibatalkan.");
    return;
  }

  await Promise.all([
    remove(ref(db, "Rencana_Lembur")),
    remove(ref(db, "Realisasi_Lembur")),
    remove(ref(db, "Approved_SPPL")),
    remove(ref(db, "Dokumen_Sakit_ITD")),
    remove(ref(db, "Mutasi_Requests"))
  ]);

  await refreshAllData();
  alert("Seluruh data transaksi trial berhasil dikosongkan!");
};

async function loadAdminUsersAndSessions() {
  const tbody = document.getElementById("admin-users-monitor-tbody");
  if (!tbody) return;

  // Role lain tidak boleh memuat node Users maupun melihat tabel monitor.
  if (!canAccessAccountMonitor() || !hasPermission("admin.sessions.view")) {
    tbody.replaceChildren();
    stopAdminSessionMonitor();
    return;
  }
  const optAdmin = document.getElementById("opt-role-admin");
  if (optAdmin) optAdmin.style.display = isSuperAdmin() ? "" : "none";

  const millListEl = document.getElementById("list-wilayah-mill");
  const deptListEl = document.getElementById("list-wilayah-dept");
  if (millListEl) {
    populateAdminMillDatalist();
  }
  if (deptListEl && Array.isArray(masterEmployees)) {
    const uniqDepts = [...new Set(masterEmployees.map(e => String(e.Department || "").trim().toUpperCase()).filter(Boolean))].sort();
    deptListEl.innerHTML = `<option value="ALL">Semua Department (ALL)</option>` +
      uniqDepts.map(d => `<option value="${d}">${d}</option>`).join("") +
      `<option value="PROSES 1,KCP">Asisten Proses 1 + KCP</option>` +
      `<option value="PROSES 2,KCP">Asisten Proses 2 + KCP</option>`;
  }

  const usersSnap = await get(ref(db, "Users"));
  adminMonitorUsersCache = usersSnap.exists() ? Object.values(usersSnap.val()) : [];
  adminMonitorSessionsCache = {};
  adminMonitorConnectionsCache = {};
  stopAdminSessionMonitor();
  // stopAdminSessionMonitor mereset cache; pulihkan daftar akun setelah unsubscribe lama.
  adminMonitorUsersCache = usersSnap.exists() ? Object.values(usersSnap.val()) : [];

  adminSessionMonitorUnsubscribers = [
    onValue(ref(db, "Users"), snapshot => {
      adminMonitorUsersCache = snapshot.exists() ? Object.values(snapshot.val()) : [];
      renderAdminUsersAndSessions();
    }, error => console.warn("Monitor Users / Login terakhir gagal:", error)),
    onValue(ref(db, "Active_Sessions"), snapshot => {
      adminMonitorSessionsCache = snapshot.exists() ? snapshot.val() : {};
      renderAdminUsersAndSessions();
    }, error => console.warn("Monitor Active_Sessions gagal:", error)),
    onValue(ref(db, "Connection_Sessions"), snapshot => {
      adminMonitorConnectionsCache = snapshot.exists() ? snapshot.val() : {};
      renderAdminUsersAndSessions();
    }, error => console.warn("Monitor Connection_Sessions gagal:", error))
  ];
}

function formatMonitorLastActivity(session, presence) {
  const raw = presence?.Last_Activity_At || session?.Last_Activity_At || "";
  const epoch = Number(presence?.Last_Activity_Epoch || session?.Last_Activity_Epoch || 0) || Date.parse(raw || "");
  if (!Number.isFinite(epoch) || epoch <= 0) return "Aktivitas belum tercatat";
  const dateLabel = new Date(epoch).toLocaleString("id-ID", { dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Jakarta" });
  const minutes = Math.max(0, Math.floor((Date.now() - epoch) / 60000));
  return `Aktif terakhir: ${dateLabel} WIB • ${minutes} menit lalu`;
}

function formatMonitorLastLogin(user, session) {
  // Last_Login_At berasal dari serverTimestamp Firebase. Field client dan
  // Login_At lama hanya menjadi fallback untuk akun yang belum punya metadata.
  const rawServer = user?.Last_Login_At;
  const serverEpoch = typeof rawServer === "number" ? rawServer : (Number(rawServer) || Date.parse(String(rawServer || "")) || 0);
  const fallbackEpoch = Number(user?.Last_Login_At_Client || 0) || Date.parse(String(session?.Login_At || "")) || 0;
  const epoch = serverEpoch > 0 ? serverEpoch : fallbackEpoch;
  if (!Number.isFinite(epoch) || epoch <= 0) return "Login terakhir: Belum tercatat";

  const date = new Date(epoch);
  if (Number.isNaN(date.getTime())) return "Login terakhir: Belum tercatat";
  const dateLabel = date.toLocaleDateString("id-ID", {
    day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Jakarta"
  });
  const timeLabel = date.toLocaleTimeString("id-ID", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23", timeZone: "Asia/Jakarta"
  });
  return `Login terakhir: ${dateLabel} • ${timeLabel} WIB`;
}

function renderAdminUsersAndSessions() {
  const tbody = document.getElementById("admin-users-monitor-tbody");
  if (!tbody || !currentUser || !canAccessAccountMonitor() || !hasPermission("admin.sessions.view")) return;

  const activeMap = adminMonitorSessionsCache || {};
  const connectionMap = adminMonitorConnectionsCache || {};
  const users = [...(adminMonitorUsersCache || [])];
  let liveCount = 0;
  let staleCount = 0;

  users.sort((a, b) => {
    const aSession = activeMap[sanitizeKey(a.User_ID)];
    const bSession = activeMap[sanitizeKey(b.User_ID)];
    const aOnline = aSession && aSession.Session_ID && connectionMap[sanitizeKey(a.User_ID)]?.[aSession.Session_ID] ? 0 : 1;
    const bOnline = bSession && bSession.Session_ID && connectionMap[sanitizeKey(b.User_ID)]?.[bSession.Session_ID] ? 0 : 1;
    if (aOnline !== bOnline) return aOnline - bOnline;
    return String(a.User_ID).localeCompare(String(b.User_ID));
  });

  tbody.innerHTML = users.map(u => {
    const uid = String(u.User_ID || "");
    const encodedUid = encodeURIComponent(uid);
    const safeUid = sanitizeKey(uid);
    const sess = activeMap[safeUid];
    const presence = sess?.Session_ID ? connectionMap[safeUid]?.[sess.Session_ID] : null;
    const isConnected = Boolean(sess && presence && presence.Status === "CONNECTED");
    if (isConnected) liveCount++;
    else if (sess) staleCount++;

    const accountStatus = String(u.Status_Aktif || "Aktif").trim() === "Aktif" ? "Aktif" : "Tidak Aktif";
    let connectionHtml = `<span style="color:#64748b;">⚪ Offline</span>`;
    if (isConnected) {
      connectionHtml = `<span style="color:#16a34a;font-weight:bold;">🟢 Online / Terhubung</span><br><small><code>${escapeHtml(sess.Device_ID || "-")}</code><br>${escapeHtml(formatMonitorLastActivity(sess, presence))}</small>`;
    } else if (sess) {
      const legacy = !sess.Session_ID;
      connectionHtml = `<span style="color:#b45309;font-weight:bold;">${legacy ? "🟡 Sesi lama (belum dipantau)" : "🟠 Sesi tertinggal / terputus"}</span><br><small><code>${escapeHtml(sess.Device_ID || "-")}</code><br>${escapeHtml(formatMonitorLastActivity(sess, presence))}</small>`;
    }
    const lastLoginHtml = `<br><small class="monitor-last-login"><strong>${escapeHtml(formatMonitorLastLogin(u, sess))}</strong></small>`;
    const statusHtml = `${connectionHtml}${lastLoginHtml}<br><span class="monitor-account-status ${accountStatus === "Aktif" ? "is-active" : "is-inactive"}">${accountStatus === "Aktif" ? "AKUN AKTIF" : "AKUN NONAKTIF"}</span>`;

    const canReveal = canRevealMonitoredPassword(u);
    const canStatus = canChangeAccountStatus(u);
    const statusButton = canStatus
      ? (accountStatus === "Aktif"
        ? `<button class="btn btn-sm btn-warning" onclick="adminSetAccountStatus('${encodedUid}','Tidak Aktif')">⛔ Nonaktifkan</button>`
        : `<button class="btn btn-sm btn-success" onclick="adminSetAccountStatus('${encodedUid}','Aktif')">✅ Aktifkan</button>`)
      : "";
    const sessionButton = sess && hasPermission("admin.sessions.kick")
      ? `<button class="btn btn-sm btn-danger" onclick="resetSession('${encodedUid}','${encodeURIComponent(String(sess.Session_ID || ""))}')">${isConnected ? "⛔ Force Disconnect" : "🧹 Bersihkan Sesi"}</button>`
      : "";

    return `
      <tr data-monitor-search="${escapeHtml([uid, u.Nama_Lengkap, u.Role, u.Jabatan_Spesifik, u.Mill_Code, u.Department, sess?.Device_ID || "", accountStatus, isConnected ? "online terhubung" : "offline"].join(" ").toLowerCase())}">
        <td><strong>${escapeHtml(uid)}</strong></td>
        <td>${escapeHtml(u.Nama_Lengkap || "-")}</td>
        <td>${escapeHtml(u.Role || "-")}<br><small>${escapeHtml(u.Jabatan_Spesifik || "-")}</small></td>
        <td><strong>${escapeHtml(u.Mill_Code || "-")}</strong> • ${escapeHtml(u.Department || "-")}</td>
        <td>${canReveal
          ? `<span id="monitor-pass-${sanitizeKey(uid)}" class="monitor-password-value">••••••</span> <button type="button" class="btn btn-sm btn-secondary" onclick="toggleMonitoredPassword('${encodedUid}', this)">👁 Tampilkan</button>`
          : `<span style="color:#94a3b8;">•••••• (tidak dapat dilihat)</span>`}</td>
        <td>${statusHtml}</td>
        <td><div class="monitor-action-buttons">
          ${canResetUserPassword(u) ? `<button class="btn btn-sm btn-primary" onclick="adminResetPassword('${escapeHtml(uid)}')">🔑 Reset Pass</button>` : ""}
          ${sessionButton}
          ${statusButton}
          ${!canResetUserPassword(u) && !sessionButton && !statusButton ? `<span style="color:#94a3b8;font-size:0.78rem;">${sess ? "Sesi tercatat" : "Tidak login"}</span>` : ""}
        </div></td>
      </tr>
    `;
  }).join("");

  const summary = document.getElementById("connection-monitor-summary");
  if (summary) {
    summary.innerHTML = `
      <div class="connection-summary-card"><strong>${users.length}</strong><span>Total akun</span></div>
      <div class="connection-summary-card is-online"><strong>${liveCount}</strong><span>Perangkat terhubung</span></div>
      <div class="connection-summary-card is-stale"><strong>${staleCount}</strong><span>Sesi terputus / tertinggal</span></div>
    `;
  }
  window.filterAdminUsersMonitor();
}

window.filterAdminUsersMonitor = function () {
  const input = document.getElementById("admin-users-monitor-search");
  const term = String(input?.value || "").trim().toLowerCase();
  const rows = document.querySelectorAll("#admin-users-monitor-tbody tr");
  rows.forEach(row => {
    const haystack = String(row.dataset.monitorSearch || row.textContent || "").toLowerCase();
    row.style.display = !term || haystack.includes(term) ? "" : "none";
  });
};

window.toggleMonitoredPassword = async function (encodedUserId, button) {
  if (!canAccessAccountMonitor() || !requirePermission("admin.sessions.view", "Akses Monitor Sesi Login belum diberikan kepada akun ini oleh Super Admin.")) return;
  let userId = "";
  try { userId = decodeURIComponent(String(encodedUserId || "")); } catch (_) { return; }
  const targetSnap = await get(ref(db, `Users/${sanitizeKey(userId)}`));
  if (!targetSnap.exists()) return alert(`Akun ${userId} tidak ditemukan.`);
  const targetUser = targetSnap.val();
  if (!canRevealMonitoredPassword(targetUser)) {
    return alert("Anda tidak memiliki izin untuk melihat password akun ini.");
  }
  const display = document.getElementById(`monitor-pass-${sanitizeKey(userId)}`);
  if (!display || !button) return;
  if (display.dataset.shown === "true") {
    display.textContent = "••••••";
    display.dataset.shown = "false";
    button.textContent = "👁 Tampilkan";
  } else {
    display.textContent = String(targetUser.Password ?? "(password kosong)");
    display.dataset.shown = "true";
    button.textContent = "🙈 Sembunyikan";
  }
};

window.adminSetAccountStatus = async function (encodedUserId, desiredStatus) {
  if (!canAccessAccountMonitor() || !requirePermission("admin.sessions.view", "Akses Monitor Sesi Login belum diberikan kepada akun ini oleh Super Admin.")) return;
  let userId = "";
  try { userId = decodeURIComponent(String(encodedUserId || "")); } catch (_) { return; }
  const targetSnap = await get(ref(db, `Users/${sanitizeKey(userId)}`));
  if (!targetSnap.exists()) return alert(`Akun ${userId} tidak ditemukan.`);
  const targetUser = targetSnap.val();
  if (!canChangeAccountStatus(targetUser)) {
    return alert("Anda tidak memiliki kewenangan untuk mengubah status akun ini. Anda tidak dapat menonaktifkan akun sendiri atau akun Super Admin.");
  }
  const status = desiredStatus === "Aktif" ? "Aktif" : "Tidak Aktif";
  const message = status === "Aktif"
    ? `Aktifkan kembali akun ${userId}? Pengguna dapat login lagi menggunakan password terakhirnya.`
    : `Nonaktifkan akun ${userId}? Pengguna tidak dapat login lagi dan sesi aktifnya akan dikeluarkan.`;
  if (!confirm(message)) return;
  try {
    await updateUserStatusEverywhere(userId, status);
    if (status === "Tidak Aktif") {
      const uidKey = sanitizeKey(userId);
      const activeSnap = await get(ref(db, `Active_Sessions/${uidKey}`));
      const activeSession = activeSnap.exists() ? activeSnap.val() : null;
      await remove(ref(db, `Active_Sessions/${uidKey}`));
      if (activeSession?.Session_ID) {
        await remove(ref(db, `Connection_Sessions/${uidKey}/${activeSession.Session_ID}`));
      }
    }
    await loadAdminUsersAndSessions();
    alert(status === "Aktif"
      ? `Akun ${userId} berhasil diaktifkan kembali.`
      : `Akun ${userId} berhasil dinonaktifkan dan sesi aktifnya dicabut.`);
  } catch (err) {
    alert("Gagal mengubah status akun: " + err.message);
  }
};


window.setAllUserAccountsStatus = async function (desiredStatus) {
  if (!canRunBulkAccountAction() || !requirePermission("admin.sessions.view", "Tindakan massal memerlukan izin admin.sessions.view dan admin.sessions.kick.")) return;
  const status = desiredStatus === "Aktif" ? "Aktif" : "Tidak Aktif";
  let usersSnap;
  try {
    usersSnap = await get(ref(db, "Users"));
  } catch (readError) {
    console.error("Tidak dapat membaca daftar akun untuk tindakan massal:", readError);
    alert(`Gagal membaca daftar akun: ${readError?.message || readError}`);
    return;
  }
  if (!usersSnap.exists()) return alert("Data Users tidak ditemukan di Firebase.");
  const usersObj = usersSnap.val() || {};
  const eligible = Object.entries(usersObj).filter(([key, user]) => {
    const normalized = { ...user, User_ID: user?.User_ID || key };
    return !isProtectedBulkAccount(normalized);
  });
  if (!eligible.length) return alert("Tidak ada akun pengguna biasa yang memenuhi tindakan massal.");

  const countAlready = eligible.filter(([, user]) => String(user.Status_Aktif || "Aktif") === status).length;
  const countChange = eligible.length - countAlready;
  const actionText = status === "Aktif" ? "mengaktifkan kembali" : "menonaktifkan";
  const confirmText = status === "Aktif"
    ? `Aktifkan kembali SEMUA ${eligible.length} akun pengguna biasa? Akun yang sebelumnya dinonaktifkan secara individual juga akan aktif kembali. Payroll, Admin, dan Super Admin tetap tidak berubah.`
    : `Nonaktifkan SEMUA ${eligible.length} akun pengguna biasa? Seluruh perangkat yang masih login akan dikeluarkan. Payroll, Admin, dan Super Admin tetap dapat mengakses aplikasi.`;
  if (!confirm(confirmText)) return;

  try {
    const now = new Date().toISOString();
    const updates = {};
    eligible.forEach(([key, user]) => {
      const uidKey = sanitizeKey(user?.User_ID || key);
      updates[`Users/${uidKey}/Status_Aktif`] = status;
      updates[`Users/${uidKey}/Status_Updated_At`] = now;
      updates[`Users/${uidKey}/Status_Updated_By`] = currentUser?.User_ID || "";
      if (status === "Tidak Aktif") {
        updates[`Active_Sessions/${uidKey}`] = null;
        updates[`Connection_Sessions/${uidKey}`] = null;
      }
    });
    await update(ref(db), updates);

    // Cerminkan status untuk seluruh akun di Sheet Users melalui satu aksi backend.
    if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
      await fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          action: "updateAllUserStatuses", status,
          actorUserId: currentUser?.User_ID || "",
          actorName: currentUser?.Nama_Lengkap || currentUser?.User_ID || "",
          updatedAt: now
        })
      });
    }

    await loadAdminUsersAndSessions();
    alert(`${eligible.length} akun pengguna biasa berhasil ${actionText}.\nBerubah status: ${countChange}.\nTidak berubah karena status sudah sama: ${countAlready}.\n\nPayroll, Admin, dan Super Admin tidak diubah.`);
  } catch (err) {
    console.error("Tindakan massal akun gagal:", err);
    alert(`Tindakan massal di Firebase mungkin sudah diterapkan, tetapi sinkronisasi/penyegaran gagal: ${err?.message || err}. Periksa kembali Firebase dan Google Sheets.`);
    try { await loadAdminUsersAndSessions(); } catch (_) {}
  }
};

function isElevatedPasswordTarget(user) {
  const role = String(user?.Role || "").trim().toUpperCase();
  const uid = String(user?.User_ID || "").trim().toUpperCase();
  return role === "ADMIN" || uid.startsWith("ADM");
}

function canResetUserPassword(targetUser) {
  if (!currentUser || !targetUser) return false;
  if (isSuperAdmin()) return true;
  const actorRole = String(currentUser.Role || "").trim().toUpperCase();
  if (actorRole === "ADMIN") return !isSuperAdmin(targetUser) && hasPermission("admin.users.reset_password");
  if (actorRole === "PAYROLL") return !isElevatedPasswordTarget(targetUser) && hasPermission("admin.users.reset_password");
  return false;
}

window.adminResetPassword = async function (targetUserId) {
  const targetSnap = await get(ref(db, `Users/${sanitizeKey(targetUserId)}`));
  if (!targetSnap.exists()) return alert(`Akun ${targetUserId} tidak ditemukan.`);
  const targetUser = targetSnap.val();
  if (!canResetUserPassword(targetUser)) {
    return alert("Akses reset ditolak. Payroll hanya dapat mereset akun operasional biasa, bukan Admin atau Super Admin.");
  }
  const newPass = prompt(`Masukkan password baru untuk user ${targetUserId} (minimal 8 karakter):`);
  if (!newPass || newPass.trim().length < 8) return alert("Password baru minimal 8 karakter. Tidak ada perubahan yang disimpan.");
  if (!confirm(`Simpan password baru untuk ${targetUserId}? Password lama tidak dapat dilihat kembali.`)) return;
  try {
    await updatePasswordEverywhere(targetUserId, newPass.trim());
    await loadAdminUsersAndSessions();
    alert(`Password untuk ${targetUserId} berhasil di-reset. Password baru hanya diketahui dari input yang baru saja Anda berikan.`);
  } catch (err) {
    alert("Reset password gagal: " + err.message);
  }
};

window.resetSession = async function (encodedUserId, encodedSessionId = "") {
  if (!requirePermission("admin.sessions.kick")) {
    alert("Akses ditolak! Hanya Admin atau Payroll yang memiliki izin Force Disconnect.");
    return;
  }
  let userId = "";
  let expectedSessionId = "";
  try {
    userId = decodeURIComponent(String(encodedUserId || ""));
    expectedSessionId = decodeURIComponent(String(encodedSessionId || ""));
  } catch (_) {
    alert("Identitas perangkat tidak valid. Segarkan monitor lalu coba kembali.");
    return;
  }
  const safeUid = sanitizeKey(userId);
  const sessionRef = ref(db, `Active_Sessions/${safeUid}`);
  const latestSnap = await get(sessionRef);
  if (!latestSnap.exists()) {
    await loadAdminUsersAndSessions();
    return alert(`Sesi untuk ${userId} sudah tidak aktif.`);
  }
  const latestSession = latestSnap.val();
  if (expectedSessionId && latestSession.Session_ID !== expectedSessionId) {
    await loadAdminUsersAndSessions();
    return alert("Sesi perangkat telah berubah. Monitor diperbarui; pastikan perangkat yang dipilih benar.");
  }
  const deviceLabel = latestSession.Device_ID || "perangkat tidak diketahui";
  if (!confirm(`Force Disconnect perangkat ${deviceLabel} untuk akun ${userId}? Perangkat akan keluar dari aplikasi dan harus login kembali.`)) return;

  // Hapus sesi pusat terlebih dahulu agar listener pada perangkat target langsung memaksanya logout.
  await remove(sessionRef);
  if (latestSession.Session_ID) {
    await remove(ref(db, `Connection_Sessions/${safeUid}/${latestSession.Session_ID}`));
  }
  alert(`Perangkat ${deviceLabel} untuk akun ${userId} telah diputus.`);
};
document.getElementById("form-create-user")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requirePermission("admin.users.create")) {
    return;
  }

  const userId = document.getElementById("new-user-id").value.trim().toUpperCase();
  const namaLengkap = document.getElementById("new-user-nama").value.trim();
  const password = document.getElementById("new-user-pass").value.trim();
  const role = document.getElementById("new-user-role").value.trim();
  const jabatanSpesifik = document.getElementById("new-user-jabatan").value.trim();
  const millCode = document.getElementById("new-user-mill").value.trim().toUpperCase();
  const department = document.getElementById("new-user-dept").value.trim().toUpperCase() || "ALL";

  if (!userId || !namaLengkap || !password || !role || !jabatanSpesifik || !millCode) {
    alert("Harap lengkapi seluruh kolom wajib!");
    return;
  }
  if (role === "Admin" && !isSuperAdmin()) {
    alert("Hanya Super Admin yang dapat membuat akun dengan Role Admin.");
    return;
  }
  if (password.length < 3) {
    alert("Password minimal 3 karakter!");
    return;
  }

  const jabatanNorm = jabatanSpesifik.toLowerCase().replace(/\s+/g, " ").trim();
  const deptNorm = department.toUpperCase();
  const assistantDepartments = ["PROSES 1", "PROSES 2", "KCP", "SORTASI", "BENGKEL"];
  if (role === "PJ" && (!deptNorm || deptNorm === "ALL")) {
    alert("Role PJ harus terikat pada satu Department. Untuk Kerani Personalia / KR-Personalia gunakan Department KANTOR.");
    return;
  }
  if (role === "Asisten" && !assistantDepartments.includes(deptNorm)) {
    alert("Role Asisten hanya digunakan untuk PROSES 1, PROSES 2, KCP, SORTASI, dan BENGKEL. Department KANTOR, KEAMANAN, dan LABORATORIUM langsung menuju KTU.");
    return;
  }
  const expectedDeptByJob = [
    [/^mandor proses 1$/, "PROSES 1"], [/^mandor proses 2$/, "PROSES 2"],
    [/^mandor kcp$/, "KCP"], [/^mandor bengkel$/, "BENGKEL"],
    [/^sortasi$/, "SORTASI"], [/^danru$/, "KEAMANAN"],
    [/^ka[- ]?lab$/, "LABORATORIUM"], [/^(kerani personalia|kr-personalia|kerani personalia \/ kr-personalia)$/, "KANTOR"],
    [/^asisten proses 1$/, "PROSES 1"], [/^asisten proses 2$/, "PROSES 2"],
    [/^asisten kcp$/, "KCP"], [/^asisten sortasi$/, "SORTASI"], [/^asisten bengkel$/, "BENGKEL"]
  ];
  const jobMapping = expectedDeptByJob.find(([pattern]) => pattern.test(jabatanNorm));
  if ((role === "PJ" || role === "Asisten") && jobMapping && deptNorm !== jobMapping[1]) {
    alert(`Jabatan ${jabatanSpesifik} seharusnya ditempatkan pada Department ${jobMapping[1]}. Periksa kembali Department akun.`);
    return;
  }

  const btn = document.getElementById("btn-create-user");
  btn.disabled = true;
  btn.innerText = "Menyimpan...";

  try {
    const safeUid = sanitizeKey(userId);
    const existingSnap = await get(ref(db, `Users/${safeUid}`));
    if (existingSnap.exists()) {
      alert(`User ID "${userId}" sudah terdaftar! Gunakan User ID lain.`);
      return;
    }

    const newUserObj = {
      User_ID: userId,
      Password: String(password),
      Nama_Lengkap: namaLengkap,
      Role: role,
      Jabatan_Spesifik: jabatanSpesifik,
      Mill_Code: millCode,
      Department: department,
      Status_Aktif: "Aktif"
    };

    // 1. Simpan ke Firebase Realtime Database
    await set(ref(db, `Users/${safeUid}`), newUserObj);
    const pendingPermissionRecord = {
      User_ID: userId, Role: role, Jabatan_Spesifik: jabatanSpesifik,
      Mill_Code: millCode, Department: department, Permissions: {},
      Access_Status: "PENDING", Source: "NEW_ACCOUNT_DEFAULT_DENY",
      Updated_By: currentUser.User_ID, Updated_At: new Date().toISOString()
    };
    const pendingPermissionSaved = await mirrorAccessToGoogleSheets({ action: "upsertUserPermission", data: pendingPermissionRecord });
    if (!pendingPermissionSaved) throw new Error("Akun tersimpan di Firebase tetapi catatan izin awal gagal dikirim ke Google Sheets. Hubungi Super Admin sebelum akun digunakan.");
    await fetchAccessControlData();
    const pendingVerified = accessPermissionRecordsCache[normalizeAccessUserKey(userId)];
    if (!pendingVerified || pendingVerified.Access_Status !== "PENDING") {
      throw new Error("Akun sudah dibuat, tetapi status hak akses awal belum terverifikasi. Akun akan tetap tanpa izin sampai Super Admin memeriksa dan menyimpannya.");
    }

    // 2. Kirim ke Google Sheets via Webhook GAS (Kode.gs)
    if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
      fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          action: "addUser",
          data: newUserObj
        })
      }).catch(err => console.warn("Gagal kirim user baru ke Google Sheets:", err));
    }

    document.getElementById("form-create-user").reset();
    document.getElementById("new-user-dept").value = "ALL";
    await loadAdminUsersAndSessions();
    if (isSuperAdmin()) await loadAccessManagementData();
    alert(`Akun "${userId}" (${namaLengkap}) berhasil dibuat. Izin awal berstatus PENDING sampai diberikan Super Admin.`);
  } catch (err) {
    console.error(err);
    alert("Gagal membuat akun baru: " + err.message);
  } finally {
    btn.disabled = false;
    btn.innerText = "💾 Simpan Akun Baru";
  }
});

// Pembuatan akun awal 20 Mill dilakukan melalui fungsi Apps Script pemilik spreadsheet.
// Tidak ada endpoint pembuatan massal publik dari browser.

// =========================================================================
// IMPORT MANUAL USERS & DATA_MASTER — EXCEL XLSX SAJA
// Template dibuat langsung dari struktur resmi tab Google Sheets.
// Import melakukan upsert ke Firebase dan tidak menghapus akun/data lain.
// =========================================================================
const MANUAL_IMPORT_SCHEMAS = {
  Users: {
    title: "Template Import Users SPPL MILL",
    sheetName: "Users",
    keyCol: "User_ID",
    headers: ["User_ID", "Nama_Lengkap", "Password", "Role", "Jabatan_Spesifik", "Mill_Code", "Department", "Status_Aktif"],
    required: ["User_ID", "Nama_Lengkap", "Role", "Jabatan_Spesifik", "Mill_Code", "Department", "Status_Aktif"],
    descriptions: {
      User_ID: ["Ya", "ID akun unik. Gunakan format teks, contoh K05_ASP1."],
      Nama_Lengkap: ["Ya", "Nama yang ditampilkan pada aplikasi."],
      Password: ["Untuk akun baru", "Password akun. Jika kosong pada akun yang sudah ada, password lama dipertahankan."],
      Role: ["Ya", "Role yang sudah ditetapkan pada Google Sheets Users."],
      Jabatan_Spesifik: ["Ya", "Nama jabatan spesifik akun."],
      Mill_Code: ["Ya", "Kode wilayah, contoh K05."],
      Department: ["Ya", "Department sesuai akun."],
      Status_Aktif: ["Ya", "Gunakan Aktif atau Tidak Aktif."]
    }
  },
  Data_Master: {
    title: "Template Import Data Master SPPL MILL",
    sheetName: "Data_Master",
    keyCol: "EmployeeNo",
    headers: ["EmployeeNo", "Absen", "Nama_Karyawan", "Mill_Code", "Department", "Position", "Tanggal_Lahir", "TMK", "Status_Karyawan", "Code"],
    required: ["EmployeeNo", "Nama_Karyawan", "Mill_Code"],
    descriptions: {
      EmployeeNo: ["Ya", "NIK/EmployeeNo unik. Formatkan sebagai Text agar angka panjang tidak berubah."],
      Absen: ["Tidak", "Nomor absen karyawan."],
      Nama_Karyawan: ["Ya", "Nama lengkap karyawan."],
      Mill_Code: ["Ya", "Kode wilayah, contoh K05."],
      Department: ["Department atau Code", "Department karyawan. Jika kosong, aplikasi mencoba menentukan dari Code."],
      Position: ["Tidak", "Jabatan/posisi karyawan."],
      Tanggal_Lahir: ["Tidak", "Gunakan format tanggal YYYY-MM-DD."],
      TMK: ["Tidak", "Tanggal masuk karyawan, format YYYY-MM-DD."],
      Status_Karyawan: ["Tidak", "Contoh Aktif atau Tidak Aktif."],
      Code: ["Department atau Code", "Kode jabatan. Digunakan sebagai bantuan pemetaan Department."]
    }
  }
};

function manualImportHeaderKey(value) {
  return String(value ?? "").trim().replace(/\s+/g, "_").toLowerCase();
}

function manualImportCellText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

window.downloadManualImportTemplate = function (nodeName) {
  const schema = MANUAL_IMPORT_SCHEMAS[nodeName];
  if (!schema) {
    alert("Jenis template import tidak dikenal.");
    return;
  }
  const permission = nodeName === "Users" ? "admin.import.users" : "admin.import.master";
  if (!requirePermission(permission)) return;
  if (typeof XLSX === "undefined") {
    alert("Library Excel belum berhasil dimuat. Periksa koneksi internet lalu muat ulang aplikasi.");
    return;
  }

  const wb = XLSX.utils.book_new();
  const dataSheet = XLSX.utils.aoa_to_sheet([schema.headers]);
  dataSheet["!cols"] = schema.headers.map((header) => ({ wch: Math.max(16, Math.min(28, header.length + 5)) }));
  dataSheet["!autofilter"] = { ref: `A1:${XLSX.utils.encode_col(schema.headers.length - 1)}1` };
  XLSX.utils.book_append_sheet(wb, dataSheet, schema.sheetName);

  const instructions = [
    [schema.title],
    ["Petunjuk", "Isi data pada sheet " + schema.sheetName + ". Jangan mengganti nama kolom/header."],
    ["Kunci pencocokan", schema.keyCol],
    ["Cara kerja", "Import memperbarui/menambahkan data berdasarkan kolom kunci. Data lain yang tidak ada di file tidak dihapus."],
    ["Catatan", "Untuk ID/NIK dan kode, gunakan format Text agar angka panjang atau kode tidak berubah."],
    [],
    ["Nama Kolom", "Wajib", "Keterangan"]
  ];
  schema.headers.forEach((header) => {
    const desc = schema.descriptions[header] || [schema.required.includes(header) ? "Ya" : "Tidak", ""];
    instructions.push([header, desc[0], desc[1]]);
  });
  if (nodeName === "Users") {
    instructions.push([]);
    instructions.push(["Keamanan", "File ini memuat kolom Password. Simpan dan kirimkan hanya melalui jalur yang aman."]);
  }
  instructions.push([]);
  instructions.push(["Catatan sumber data", "Import manual ini memperbarui Firebase. Untuk menjaga Google Sheets sebagai sumber utama, lakukan perubahan yang sama pada sheet terkait lalu jalankan Refresh Semua Data."]);

  const guideSheet = XLSX.utils.aoa_to_sheet(instructions);
  guideSheet["!cols"] = [{ wch: 26 }, { wch: 24 }, { wch: 88 }];
  XLSX.utils.book_append_sheet(wb, guideSheet, "Petunjuk");

  XLSX.writeFile(wb, `${nodeName}_Template_Import_SPPL_MILL.xlsx`, { bookType: "xlsx" });
};

function importExcelToRTDB(file, nodeName) {
  const schema = MANUAL_IMPORT_SCHEMAS[nodeName];
  if (!schema) {
    alert("Jenis import tidak dikenal.");
    return;
  }
  const importPermission = nodeName === "Users" ? "admin.import.users" : "admin.import.master";
  if (!requirePermission(importPermission)) return;
  if (!file) return;
  if (!/\.xlsx$/i.test(file.name || "")) {
    alert("Import hanya menerima file Excel .xlsx. File CSV dan format lainnya tidak didukung pada menu ini.");
    return;
  }
  if (typeof XLSX === "undefined") {
    alert("Library Excel belum berhasil dimuat. Periksa koneksi internet lalu muat ulang aplikasi.");
    return;
  }

  const reader = new FileReader();
  reader.onerror = () => alert("File Excel tidak dapat dibaca. Coba simpan ulang file sebagai .xlsx.");
  reader.onload = async (evt) => {
    try {
      const wb = XLSX.read(evt.target.result, { type: "array", cellDates: false });
      if (!wb.SheetNames || !wb.SheetNames.length) throw new Error("Workbook tidak memiliki sheet.");
      const worksheet = wb.Sheets[wb.SheetNames[0]];
      if (!worksheet) throw new Error("Sheet data pertama tidak ditemukan.");

      const matrix = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: false, blankrows: false, defval: "" });
      const headerRow = matrix[0] || [];
      const headerIndex = new Map();
      headerRow.forEach((header, index) => {
        const key = manualImportHeaderKey(header);
        if (key && !headerIndex.has(key)) headerIndex.set(key, index);
      });
      const missingHeaders = schema.headers.filter((header) => !headerIndex.has(manualImportHeaderKey(header)));
      if (missingHeaders.length) {
        throw new Error(`Header template tidak sesuai. Kolom yang belum ada: ${missingHeaders.join(", ")}. Gunakan tombol Download Template ${nodeName}.`);
      }

      const dataRows = matrix.slice(1);
      const prepared = [];
      const seenIds = new Set();
      let blankRows = 0;
      for (let i = 0; i < dataRows.length; i++) {
        const row = dataRows[i] || [];
        const values = {};
        schema.headers.forEach((header) => {
          values[header] = manualImportCellText(row[headerIndex.get(manualImportHeaderKey(header))]);
        });
        const hasAnyValue = schema.headers.some((header) => values[header] !== "");
        if (!hasAnyValue) {
          blankRows++;
          continue;
        }

        const id = values[schema.keyCol];
        if (!id) throw new Error(`Baris Excel ${i + 2}: kolom ${schema.keyCol} wajib diisi.`);
        const duplicateKey = id.toUpperCase();
        if (seenIds.has(duplicateKey)) throw new Error(`NIK/User_ID ${id} muncul lebih dari sekali pada file (baris Excel ${i + 2}). Perbaiki duplikat sebelum import.`);
        seenIds.add(duplicateKey);

        const missingValues = schema.required.filter((header) => !values[header]);
        if (missingValues.length) throw new Error(`Baris Excel ${i + 2}: kolom wajib belum diisi: ${missingValues.join(", ")}.`);
        if (nodeName === "Data_Master" && !values.Department && !values.Code) {
          throw new Error(`Baris Excel ${i + 2}: isi Department atau Code agar Department karyawan dapat dikenali.`);
        }
        prepared.push({ id, values, excelRow: i + 2 });
      }

      if (!prepared.length) throw new Error("Tidak ada baris data yang dapat diimport. Isi data pada sheet pertama setelah baris header.");

      let existingNode = {};
      if (nodeName === "Users") {
        const existingSnap = await get(ref(db, "Users"));
        existingNode = existingSnap.exists() ? (existingSnap.val() || {}) : {};
        const newWithoutPassword = prepared.find((item) => !item.values.Password && !existingNode[sanitizeKey(item.id)]);
        if (newWithoutPassword) {
          throw new Error(`Password wajib diisi untuk akun baru ${newWithoutPassword.id} (baris Excel ${newWithoutPassword.excelRow}). Untuk akun yang sudah ada, Password boleh dikosongkan agar password lama tetap dipertahankan.`);
        }
      }

      // Gunakan path per-field agar metadata login/perangkat dan properti lain
      // di record Firebase yang sama tidak terhapus ketika import dijalankan.
      const updates = {};
      prepared.forEach(({ id, values }) => {
        const safeKey = sanitizeKey(id);
        if (nodeName === "Users") {
          schema.headers.forEach((header) => {
            const value = values[header];
            if (header === "Password" && !value) return;
            const finalValue = header === "Mill_Code" ? value.toUpperCase() : value;
            updates[`${safeKey}/${header}`] = finalValue;
          });
        } else {
          const code = values.Code.toUpperCase();
          const department = resolveDepartmentFromCode(code, values.Department);
          const tmk = values.TMK;
          const normalized = {
            EmployeeNo: id,
            Absen: values.Absen,
            Nama_Karyawan: values.Nama_Karyawan,
            Mill_Code: values.Mill_Code.toUpperCase(),
            Department: department,
            Position: values.Position.toUpperCase(),
            Tanggal_Lahir: values.Tanggal_Lahir,
            TMK: tmk,
            Tanggal_Masuk: tmk,
            Status_Karyawan: values.Status_Karyawan || "Aktif",
            Code: code
          };
          Object.entries(normalized).forEach(([field, value]) => {
            updates[`${safeKey}/${field}`] = value;
          });
        }
      });

      await update(ref(db, nodeName), updates);
      if (nodeName === "Data_Master") await loadMasterEmployees();
      if (nodeName === "Users" && hasPermission("admin.sessions.view")) await loadAdminUsersAndSessions();

      alert(`Import Excel ${nodeName} berhasil.\n• ${prepared.length} baris ditambahkan/diperbarui\n• ${blankRows} baris kosong dilewati\n\nData lain yang tidak ada di file tidak dihapus.`);
    } catch (err) {
      console.error(`Import Excel ${nodeName} gagal:`, err);
      alert(`Import Excel ${nodeName} gagal:\n${err.message || err}`);
    }
  };
  reader.readAsArrayBuffer(file);
}

function bindManualExcelImportInputs() {
  const bindings = [
    { id: "import-users-file", nodeName: "Users" },
    { id: "import-karyawan-file", nodeName: "Data_Master" }
  ];
  bindings.forEach(({ id, nodeName }) => {
    const input = document.getElementById(id);
    if (!input || input.dataset.excelImportBound === "true") return;
    input.dataset.excelImportBound = "true";
    input.addEventListener("change", (event) => {
      const file = event.target.files && event.target.files[0];
      if (file) importExcelToRTDB(file, nodeName);
      event.target.value = "";
    });
  });
}

// app.js adalah module yang dimuat di akhir body, sehingga elemen input sudah tersedia.
bindManualExcelImportInputs();


// =========================================================================
// DASHBOARD UTAMA — TREN JUMLAH LEMBUR PER DEPARTMENT (SVG INTERAKTIF)
// =========================================================================
let dashState = {
  quickRange: "30D",
  metric: "hours",
  initializedRange: false,
  autoExpandedAll: false,
  listenersBound: false
};

function dashFormatISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dashShortDateLabel(iso) {
  const parts = String(iso || "").split("-");
  if (parts.length !== 3) return iso || "-";
  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const mIdx = Math.max(0, Math.min(11, parseInt(parts[1], 10) - 1));
  return `${parseInt(parts[2], 10)} ${months[mIdx]}`;
}

function dashTimeToMinutes(val) {
  const s = String(val || "").trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return 0;
  return (parseInt(m[1], 10) || 0) * 60 + (parseInt(m[2], 10) || 0);
}

function dashMinutesToHours(min) {
  return Math.round((min / 60) * 100) / 100;
}

function dashFormatHoursID(hours) {
  return Number(hours || 0).toLocaleString("id-ID", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function dashGetAccessibleDepts() {
  if (!currentUser) return [];
  const role = String(currentUser.Role || "").trim().toUpperCase();
  const allowed = parseAllowedDepartments(currentUser.Department);
  if (isSuperAdmin(currentUser) || isPersonaliaUser(currentUser) || ["KTU", "MM", "ASKEP", "PAYROLL", "ADMIN"].includes(role)) {
    return [...ALL_8_DEPARTMENTS];
  }
  return allowed.filter(d => d && d !== "ALL");
}

function dashGetAvailableSources() {
  const sources = [];
  if (hasPermission("approved.view")) sources.push({ id: "APPROVED", label: "Approved SPPL (Final)" });
  if (hasPermission("realisasi.view")) sources.push({ id: "REALISASI", label: "Realisasi Lembur" });
  if (hasPermission("rencana.view")) sources.push({ id: "RENCANA", label: "Rencana Lembur" });
  return sources;
}

function dashResolveActiveSource() {
  const avail = dashGetAvailableSources();
  if (!avail.length) return null;
  const selVal = document.getElementById("dash-data-source")?.value || "AUTO";
  if (selVal !== "AUTO" && avail.some(s => s.id === selVal)) return selVal;
  if (avail.some(s => s.id === "APPROVED") && allApproved.length > 0) return "APPROVED";
  if (avail.some(s => s.id === "REALISASI") && allRealisasi.length > 0) return "REALISASI";
  if (avail.some(s => s.id === "RENCANA") && allRencana.length > 0) return "RENCANA";
  return avail[0].id;
}

function dashExtractNormalizedRows(sourceId) {
  const rows = [];
  const filterScope = (mill, dept) => {
    if (!canAccessMill(currentUser, mill)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, dept)) return false;
    return true;
  };

  if (sourceId === "APPROVED") {
    allApproved.forEach(r => {
      const dept = String(r.Department || "").trim().toUpperCase();
      const mill = String(r.Mill_Code || "").trim().toUpperCase();
      const tanggal = String(r.Tanggal_Lembur || "").trim();
      if (!tanggal || !filterScope(mill, dept)) return;
      const st = String(r.Status_Kerja || "LEMBUR").trim().toUpperCase();
      const minRen = dashTimeToMinutes(r.Total_Jam_Rencana);
      const minRea = st === "LEMBUR" ? dashTimeToMinutes(r.Total_Jam_Realisasi) : 0;
      const tbsParsed = parseOlahTbsKgInput(r.Olah_TBS_Kg);
      rows.push({
        tanggal, mill, dept,
        employeeNo: String(r.EmployeeNo || ""),
        statusKerja: st,
        minRencana: minRen,
        minRealisasi: minRea,
        minMain: minRea,
        olahTbsKg: tbsParsed.valid ? tbsParsed.value : null,
        isOlahDept: isOlahShiftNphDept(dept)
      });
    });
  } else if (sourceId === "REALISASI") {
    allRealisasi.forEach(doc => {
      const statusDoc = String(doc.Status_Realisasi || "");
      if (statusDoc.startsWith("Rejected")) return;
      const dept = String(doc.Department || "").trim().toUpperCase();
      const mill = String(doc.Mill_Code || "").trim().toUpperCase();
      const tanggal = String(doc.Tanggal_Lembur || "").trim();
      if (!tanggal || !filterScope(mill, dept)) return;
      const tbsParsed = parseOlahTbsKgInput(doc.Olah_TBS_Kg);
      const details = Array.isArray(doc.Details) ? doc.Details : Object.values(doc.Details || {});
      details.forEach(d => {
        if (!d) return;
        const rowSt = String(d.Status_Kerja || "LEMBUR").trim().toUpperCase();
        const rowRej = String(d.Status_Row || d.Row_Status || "").startsWith("Rejected");
        if (rowRej) return;
        const minRen = dashTimeToMinutes(d.Total_Jam_Rencana);
        const minRea = rowSt === "LEMBUR" ? dashTimeToMinutes(typeof calculateRealisasiTotal === "function" ? calculateRealisasiTotal(d) : d.Total_Jam_Realisasi) : 0;
        rows.push({
          tanggal, mill, dept,
          employeeNo: String(d.EmployeeNo || ""),
          statusKerja: rowSt,
          minRencana: minRen,
          minRealisasi: minRea,
          minMain: minRea,
          olahTbsKg: tbsParsed.valid ? tbsParsed.value : null,
          isOlahDept: isOlahShiftNphDept(dept)
        });
      });
    });
  } else if (sourceId === "RENCANA") {
    allRencana.forEach(doc => {
      const statusDoc = String(doc.Status_Rencana || "");
      if (statusDoc.startsWith("Rejected")) return;
      const dept = String(doc.Department || "").trim().toUpperCase();
      const mill = String(doc.Mill_Code || "").trim().toUpperCase();
      const tanggal = String(doc.Tanggal_Lembur || "").trim();
      if (!tanggal || !filterScope(mill, dept)) return;
      const details = Array.isArray(doc.Details) ? doc.Details : Object.values(doc.Details || {});
      details.forEach(d => {
        if (!d) return;
        const rowRej = String(d.Status_Row || d.Row_Status || "").startsWith("Rejected");
        if (rowRej) return;
        const minRen = dashTimeToMinutes(d.Total_Jam_Rencana);
        rows.push({
          tanggal, mill, dept,
          employeeNo: String(d.EmployeeNo || ""),
          statusKerja: String(d.Status_Kerja || "LEMBUR").trim().toUpperCase(),
          minRencana: minRen,
          minRealisasi: 0,
          minMain: minRen,
          olahTbsKg: null,
          isOlahDept: isOlahShiftNphDept(dept)
        });
      });
    });
  }
  return rows;
}

function dashApplyQuickRangeInputs(rangeKey) {
  const fromEl = document.getElementById("dash-date-from");
  const toEl = document.getElementById("dash-date-to");
  if (!fromEl || !toEl) return;

  const today = new Date();
  if (rangeKey === "PERIOD" && typeof activeClosingPeriod === "object" && activeClosingPeriod?.Period_Start && activeClosingPeriod?.Period_End) {
    fromEl.value = activeClosingPeriod.Period_Start;
    toEl.value = activeClosingPeriod.Period_End;
  } else if (rangeKey === "14D") {
    const start = new Date(today);
    start.setDate(start.getDate() - 13);
    fromEl.value = dashFormatISODate(start);
    toEl.value = dashFormatISODate(today);
  } else if (rangeKey === "30D") {
    const start = new Date(today);
    start.setDate(start.getDate() - 29);
    fromEl.value = dashFormatISODate(start);
    toEl.value = dashFormatISODate(today);
  } else {
    fromEl.value = "";
    toEl.value = "";
  }
}

function dashSyncQuickRangeButtons() {
  document.querySelectorAll("#dash-quick-ranges .dash-pill").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.range === dashState.quickRange);
  });
}

function dashShowTooltip(ev, html) {
  const tip = document.getElementById("dash-tooltip");
  if (!tip) return;
  tip.innerHTML = html;
  tip.classList.remove("hidden");
  const pad = 14;
  const x = Math.min(window.innerWidth - tip.offsetWidth - pad, (ev.clientX || 120) + 14);
  const y = Math.max(pad, (ev.clientY || 120) - tip.offsetHeight - 14);
  tip.style.left = `${Math.max(pad, x)}px`;
  tip.style.top = `${y}px`;
}

function dashHideTooltip() {
  document.getElementById("dash-tooltip")?.classList.add("hidden");
}

window.setDashQuickRange = function (rangeKey) {
  dashState.quickRange = rangeKey;
  dashState.initializedRange = true;
  dashState.autoExpandedAll = true;
  dashApplyQuickRangeInputs(rangeKey);
  dashSyncQuickRangeButtons();
  window.renderMainDashboard(false);
};

window.setDashChartMetric = function (metric) {
  dashState.metric = metric;
  document.querySelectorAll("#dash-metric-pills .dash-metric-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.metric === metric);
  });
  window.renderMainDashboard(false);
};

window.filterDashByDept = function (dept) {
  const deptSel = document.getElementById("dash-filter-dept");
  if (!deptSel) return;
  const nextVal = (deptSel.value === dept && deptSel.querySelector('option[value="ALL"]')) ? "ALL" : dept;
  deptSel.value = nextVal;
  window.renderMainDashboard(false);
};

window.resetDashFilters = function () {
  const millSel = document.getElementById("dash-filter-mill");
  const deptSel = document.getElementById("dash-filter-dept");
  const srcSel = document.getElementById("dash-data-source");
  if (millSel && millSel.querySelector('option[value="ALL"]')) millSel.value = "ALL";
  if (deptSel && deptSel.querySelector('option[value="ALL"]')) deptSel.value = "ALL";
  if (srcSel) srcSel.value = "AUTO";
  dashState.quickRange = "30D";
  dashState.autoExpandedAll = true;
  dashApplyQuickRangeInputs("30D");
  dashSyncQuickRangeButtons();
  window.renderMainDashboard(false);
};

function dashBuildTrendSvg(dailyPoints, metricKey) {
  const wrap = document.getElementById("dash-trend-chart-wrap");
  if (!wrap) return;
  if (!dailyPoints.length) {
    wrap.innerHTML = `<div class="dash-empty-state">Belum ada data lembur pada filter tanggal, Mill, atau Department ini.</div>`;
    return;
  }

  const getValue = p => metricKey === "headcount" ? p.headcount : (metricKey === "tbs" ? p.tbsKg : dashMinutesToHours(p.mainMinutes));
  const unitLabel = metricKey === "headcount" ? "orang" : (metricKey === "tbs" ? "kg" : "jam");
  const isOrange = metricKey === "tbs";
  const strokeColor = isOrange ? "#f97316" : "#10b981";
  const accentColor = isOrange ? "#10b981" : "#f97316";
  const gradId = isOrange ? "dashAreaOrange" : "dashAreaGreen";
  const glowId = isOrange ? "dashGlowOrange" : "dashGlowGreen";

  const W = 740, H = 265;
  const padL = 52, padR = 20, padT = 22, padB = 42;
  const chartW = W - padL - padR;
  const chartH = H - padT - padB;

  const vals = dailyPoints.map(getValue);
  const rawMax = Math.max(...vals, 1);
  const yMax = Math.ceil(rawMax * 1.18 * 10) / 10;
  const avgVal = vals.reduce((a, b) => a + b, 0) / vals.length;
  const peakIdx = vals.reduce((best, v, idx) => v > vals[best] ? idx : best, 0);

  const xOf = idx => dailyPoints.length === 1 ? padL + chartW / 2 : padL + (idx / (dailyPoints.length - 1)) * chartW;
  const yOf = v => padT + chartH - (Math.max(0, v) / yMax) * chartH;

  const pts = dailyPoints.map((p, i) => ({ x: xOf(i), y: yOf(getValue(p)), v: getValue(p), p, i }));
  const linePath = pts.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${(padT + chartH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + chartH).toFixed(1)} Z`;

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map(frac => {
    const val = yMax * frac;
    const y = yOf(val);
    const lbl = metricKey === "hours" ? val.toFixed(val >= 10 ? 0 : 1) : Math.round(val).toLocaleString("id-ID");
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.28)" stroke-dasharray="${frac === 0 ? "none" : "4,4"}" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#64748b" font-weight="600">${lbl}</text>
    `;
  }).join("");

  const labelStep = Math.max(1, Math.ceil(dailyPoints.length / 8));
  const xLabels = pts.map((pt, i) => {
    if (i !== 0 && i !== pts.length - 1 && i % labelStep !== 0) return "";
    return `<text x="${pt.x.toFixed(1)}" y="${H - 14}" text-anchor="middle" font-size="10.5" fill="#64748b" font-weight="600">${escapeHtml(dashShortDateLabel(pt.p.tanggal))}</text>`;
  }).join("");

  const avgY = yOf(avgVal);
  const avgLbl = metricKey === "hours" ? `${dashFormatHoursID(avgVal)} jam` : `${Math.round(avgVal).toLocaleString("id-ID")} ${unitLabel}`;

  const dots = pts.map(pt => {
    const isPeak = pt.i === peakIdx && pt.v > 0;
    const r = dailyPoints.length > 24 ? (isPeak ? 5.5 : 3.5) : (isPeak ? 6.5 : 4.5);
    const fill = isPeak ? accentColor : "#ffffff";
    const stroke = isPeak ? accentColor : strokeColor;
    const dispVal = metricKey === "hours" ? `${dashFormatHoursID(pt.v)} jam` : `${pt.v.toLocaleString("id-ID", { maximumFractionDigits: 2 })} ${unitLabel}`;
    const tipPayload = escapeHtml(JSON.stringify({
      date: pt.p.tanggal,
      val: dispVal,
      ren: `${dashFormatHoursID(dashMinutesToHours(pt.p.renMinutes))} jam`,
      rea: `${dashFormatHoursID(dashMinutesToHours(pt.p.reaMinutes))} jam`,
      hc: pt.p.headcount,
      tbs: pt.p.hasTbs ? `${pt.p.tbsKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg` : ""
    }));
    return `<circle class="dash-chart-point" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2.5" data-tip="${tipPayload}" />`;
  }).join("");

  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" class="dash-svg-chart" role="img" aria-label="Grafik tren harian">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.34" />
          <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.02" />
        </linearGradient>
        <filter id="${glowId}" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="3.2" result="blur" />
          <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      ${gridLines}
      <line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" stroke="${accentColor}" stroke-opacity="0.55" stroke-width="1.3" stroke-dasharray="5,5" />
      <text x="${W - padR}" y="${Math.max(12, avgY - 5).toFixed(1)}" text-anchor="end" font-size="10" fill="${accentColor}" font-weight="700">Rata-rata: ${escapeHtml(avgLbl)}</text>
      <path d="${areaPath}" fill="url(#${gradId})" />
      <path d="${linePath}" fill="none" stroke="${strokeColor}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" filter="url(#${glowId})" />
      ${xLabels}
      ${dots}
    </svg>
  `;

  wrap.querySelectorAll(".dash-chart-point").forEach(circle => {
    const show = (ev) => {
      ev.stopPropagation();
      try {
        const d = JSON.parse(circle.getAttribute("data-tip") || "{}");
        const lines = [
          `<strong>${escapeHtml(dashShortDateLabel(d.date))} (${escapeHtml(d.date)})</strong>`,
          `Fokus: <b>${escapeHtml(d.val)}</b>`,
          `Rencana: ${escapeHtml(d.ren)} | Realisasi: ${escapeHtml(d.rea)}`,
          `Personil/Baris: <b>${escapeHtml(String(d.hc))}</b>`
        ];
        if (d.tbs) lines.push(`Olah TBS: <b>${escapeHtml(d.tbs)}</b>`);
        dashShowTooltip(ev, lines.join("<br>"));
      } catch (_) {}
    };
    circle.addEventListener("mouseenter", show);
    circle.addEventListener("mousemove", show);
    circle.addEventListener("click", show);
    circle.addEventListener("mouseleave", dashHideTooltip);
  });
}

window.renderMainDashboard = function (allowAutoExpand = true) {
  if (!currentUser || !canOpenMainDashboard()) return;
  const view = document.getElementById("view-dashboard");
  if (!view) return;

  const availSources = dashGetAvailableSources();
  const srcSel = document.getElementById("dash-data-source");
  if (srcSel) {
    const curSrc = srcSel.value || "AUTO";
    srcSel.innerHTML = `<option value="AUTO">Sumber: Otomatis</option>` +
      availSources.map(s => `<option value="${s.id}" ${s.id === curSrc ? "selected" : ""}>Sumber: ${escapeHtml(s.label)}</option>`).join("");
  }

  const millSel = document.getElementById("dash-filter-mill");
  const deptSel = document.getElementById("dash-filter-dept");
  const allowedMills = parseAllowedMills(currentUser.Mill_Code);
  const mills = (allowedMills.includes("ALL") || isSuperAdmin()) ? getKnownMillCodes(false) : getUserAllowedMillCodes(currentUser, false);
  const accessibleDepts = dashGetAccessibleDepts();
  const isSingleDeptAccount = accessibleDepts.length === 1;

  if (millSel) {
    const curMill = millSel.value || "ALL";
    millSel.innerHTML = (mills.length > 1 ? `<option value="ALL">Semua Mill (${mills.length})</option>` : "") +
      mills.map(m => `<option value="${m}" ${m === curMill ? "selected" : ""}>${escapeHtml(m)}</option>`).join("");
    if (mills.length === 1) millSel.value = mills[0];
  }
  if (deptSel) {
    const curDept = deptSel.value || (isSingleDeptAccount ? accessibleDepts[0] : "ALL");
    deptSel.innerHTML = (accessibleDepts.length > 1 ? `<option value="ALL">Semua Department</option>` : "") +
      accessibleDepts.map(d => `<option value="${d}" ${d === curDept ? "selected" : ""}>${escapeHtml(d)}</option>`).join("");
    if (isSingleDeptAccount) deptSel.value = accessibleDepts[0];
  }

  if (!dashState.initializedRange) {
    dashState.initializedRange = true;
    dashApplyQuickRangeInputs(dashState.quickRange);
    dashSyncQuickRangeButtons();
  }

  if (!dashState.listenersBound) {
    dashState.listenersBound = true;
    ["dash-filter-mill", "dash-filter-dept", "dash-data-source"].forEach(id => {
      document.getElementById(id)?.addEventListener("change", () => window.renderMainDashboard(false));
    });
    document.addEventListener("click", dashHideTooltip);
  }

  const activeSourceId = dashResolveActiveSource();
  const sourceLabel = availSources.find(s => s.id === activeSourceId)?.label || "-";
  const rawRows = activeSourceId ? dashExtractNormalizedRows(activeSourceId) : [];

  const fromEl = document.getElementById("dash-date-from");
  const toEl = document.getElementById("dash-date-to");
  const millVal = millSel?.value || "ALL";
  const deptVal = deptSel?.value || "ALL";

  const scopedRows = rawRows.filter(r => {
    if (millVal !== "ALL" && r.mill !== millVal) return false;
    if (deptVal !== "ALL" && r.dept !== deptVal) return false;
    return true;
  });

  let filtered = scopedRows.filter(r => {
    if (fromEl?.value && r.tanggal < fromEl.value) return false;
    if (toEl?.value && r.tanggal > toEl.value) return false;
    return true;
  });

  if (allowAutoExpand && !dashState.autoExpandedAll && filtered.length === 0 && scopedRows.length > 0 && dashState.quickRange === "30D") {
    dashState.autoExpandedAll = true;
    dashState.quickRange = "ALL";
    dashApplyQuickRangeInputs("ALL");
    dashSyncQuickRangeButtons();
    filtered = scopedRows.slice();
  }

  const subtitleEl = document.getElementById("dash-scope-subtitle");
  const badgeEl = document.getElementById("dash-active-scope-badge");
  const millLabel = millVal === "ALL" ? (mills.length === 1 ? mills[0] : `${mills.length} Mill`) : millVal;
  const deptLabel = isSingleDeptAccount ? accessibleDepts[0] : (deptVal === "ALL" ? "Semua Department" : deptVal);
  if (subtitleEl) {
    subtitleEl.textContent = isSingleDeptAccount
      ? `Menampilkan tren jumlah lembur khusus department ${accessibleDepts[0]} pada akun Anda.`
      : `Menampilkan tren gabungan dan perbandingan jumlah lembur per Department sesuai hak akses Anda.`;
  }
  if (badgeEl) badgeEl.textContent = `📍 ${millLabel} • ${deptLabel}`;

  const noteEl = document.getElementById("dash-source-note");
  if (noteEl) {
    noteEl.classList.remove("hidden");
    const rangeTxt = (fromEl?.value || toEl?.value)
      ? `${fromEl?.value || "Awal"} s/d ${toEl?.value || "Akhir"}`
      : "Semua Tanggal";
    noteEl.textContent = `📊 Sumber aktif: ${sourceLabel} • Rentang: ${rangeTxt} • ${filtered.length.toLocaleString("id-ID")} baris data karyawan (selain status Rejected).`;
  }

  const dailyMap = new Map();
  const tbsDedup = new Map();
  const deptMap = new Map();
  let totalRenMin = 0, totalReaMin = 0, totalMainMin = 0;

  filtered.forEach(r => {
    totalRenMin += r.minRencana;
    totalReaMin += r.minRealisasi;
    totalMainMin += r.minMain;

    if (r.olahTbsKg !== null) {
      tbsDedup.set(`${r.tanggal}|${r.mill}|${r.dept}`, { tanggal: r.tanggal, kg: r.olahTbsKg });
    }

    let d = dailyMap.get(r.tanggal);
    if (!d) {
      d = {
        tanggal: r.tanggal,
        depts: new Set(),
        headcount: 0,
        renMinutes: 0,
        reaMinutes: 0,
        mainMinutes: 0,
        overtimeMinutes: 0,
        overtimePersonCount: 0,
        tbsKg: 0,
        hasTbs: false
      };
      dailyMap.set(r.tanggal, d);
    }
    d.depts.add(r.dept);
    d.headcount += 1;
    d.renMinutes += r.minRencana;
    d.reaMinutes += r.minRealisasi;
    d.mainMinutes += r.minMain;

    // Rata-rata harian dihitung hanya dari karyawan yang benar-benar memiliki jam lembur.
    // Total mainMinutes tetap dijumlahkan untuk KPI total, grafik tren, dan rekap department.
    const rowOvertimeMinutes = Math.max(0, Number(r.minMain) || 0);
    if (rowOvertimeMinutes > 0) {
      d.overtimeMinutes += rowOvertimeMinutes;
      d.overtimePersonCount += 1;
    }

    let dm = deptMap.get(r.dept);
    if (!dm) {
      dm = { dept: r.dept, days: new Set(), headcount: 0, renMinutes: 0, reaMinutes: 0, mainMinutes: 0, tbsKg: 0 };
      deptMap.set(r.dept, dm);
    }
    dm.days.add(r.tanggal);
    dm.headcount += 1;
    dm.renMinutes += r.minRencana;
    dm.reaMinutes += r.minRealisasi;
    dm.mainMinutes += r.minMain;
  });

  let totalTbsKg = 0;
  let hasAnyTbs = false;
  tbsDedup.forEach((val, key) => {
    hasAnyTbs = true;
    totalTbsKg += val.kg;
    const dObj = dailyMap.get(val.tanggal);
    if (dObj) { dObj.tbsKg += val.kg; dObj.hasTbs = true; }
    const deptKey = key.split("|")[2];
    const dmObj = deptMap.get(deptKey);
    if (dmObj) dmObj.tbsKg += val.kg;
  });

  const tbsMetricBtn = document.getElementById("dash-metric-tbs-btn");
  if (tbsMetricBtn) tbsMetricBtn.classList.toggle("hidden", !hasAnyTbs);
  if (!hasAnyTbs && dashState.metric === "tbs") {
    dashState.metric = "hours";
    document.querySelectorAll("#dash-metric-pills .dash-metric-btn").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.metric === "hours");
    });
  }
  document.querySelectorAll(".dash-col-tbs").forEach(el => el.classList.toggle("hidden", !hasAnyTbs));

  const dailyPoints = Array.from(dailyMap.values()).sort((a, b) => a.tanggal.localeCompare(b.tanggal));
  const activeDays = dailyPoints.length;
  const totalMainHours = dashMinutesToHours(totalMainMin);
  const totalRenHours = dashMinutesToHours(totalRenMin);
  const totalReaHours = dashMinutesToHours(totalReaMin);

  // Rata-rata / Hari = rata-rata durasi lembur per catatan karyawan yang benar-benar lembur
  // pada seluruh rentang filter. Setiap catatan karyawan-hari menjadi satu nilai rata-rata.
  // Puncak tetap memakai rata-rata per karyawan pada hari dengan nilai tertinggi.
  const overtimeDays = dailyPoints.filter(point => point.overtimePersonCount > 0);
  overtimeDays.forEach(point => {
    point.averageOvertimeMinutes = point.overtimeMinutes / point.overtimePersonCount;
  });
  const overtimePersonDayCount = overtimeDays.reduce((sum, point) => sum + point.overtimePersonCount, 0);
  const overtimeMinutesTotal = overtimeDays.reduce((sum, point) => sum + point.overtimeMinutes, 0);
  const avgPerDay = overtimePersonDayCount ? overtimeMinutesTotal / overtimePersonDayCount / 60 : 0;
  const peakAveragePerDay = overtimeDays.length
    ? Math.max(...overtimeDays.map(point => point.averageOvertimeMinutes)) / 60
    : 0;
  const formatAverageHours = value => Number(value || 0).toLocaleString("id-ID", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2
  });

  const deltaHours = activeSourceId === "RENCANA" ? 0 : (totalReaHours - totalRenHours);
  const deltaStr = `${deltaHours >= 0 ? "+" : ""}${dashFormatHoursID(deltaHours)} jam`;

  const kpiGrid = document.getElementById("dash-kpi-grid");
  if (kpiGrid) {
    const kpis = [
      {
        label: activeSourceId === "RENCANA" ? "Total Jam Rencana" : "Total Jam Lembur",
        value: `${dashFormatHoursID(totalMainHours)} jam`,
        meta: `${activeDays} hari aktif • ${sourceLabel}`,
        icon: "⏱️", cls: ""
      },
      {
        label: "Rata-Rata / Hari",
        value: `${formatAverageHours(avgPerDay)} jam/orang`,
        meta: overtimeDays.length
          ? `Puncak rata-rata harian: ${formatAverageHours(peakAveragePerDay)} jam/orang`
          : "Belum ada karyawan dengan jam lembur",
        icon: "📈", cls: "accent-orange"
      },
      {
        label: "Total Personil / Baris",
        value: filtered.length.toLocaleString("id-ID"),
        meta: activeDays ? `Rata-rata ${(filtered.length / activeDays).toFixed(1)} orang/hari` : "0 orang/hari",
        icon: "👥", cls: "accent-dual"
      }
    ];
    if (activeSourceId !== "RENCANA") {
      kpis.push({
        label: "Realisasi vs Rencana",
        value: deltaStr,
        meta: `Rencana: ${dashFormatHoursID(totalRenHours)} jam`,
        icon: "⚖️", cls: deltaHours > 0 ? "accent-orange" : ""
      });
    }
    if (hasAnyTbs) {
      kpis.push({
        label: "Total Olah TBS",
        value: `${totalTbsKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg`,
        meta: tbsDedup.size ? `Rata-rata ${(totalTbsKg / tbsDedup.size).toLocaleString("id-ID", { maximumFractionDigits: 0 })} kg / log olah` : "-",
        icon: "🌴", cls: "accent-orange"
      });
    }
    kpiGrid.innerHTML = kpis.map(k => `
      <div class="dash-kpi-card ${k.cls}">
        <div class="dash-kpi-top">
          <span class="dash-kpi-label">${escapeHtml(k.label)}</span>
          <span class="dash-kpi-icon">${k.icon}</span>
        </div>
        <div class="dash-kpi-value">${escapeHtml(k.value)}</div>
        <div class="dash-kpi-meta">${escapeHtml(k.meta)}</div>
      </div>
    `).join("");
  }

  const trendTitle = document.getElementById("dash-trend-title");
  if (trendTitle) {
    const metricTitle = dashState.metric === "headcount" ? "Personil Lembur" : (dashState.metric === "tbs" ? "Olah TBS (kg)" : "Jumlah Jam Lembur");
    trendTitle.textContent = `Tren Harian ${metricTitle} — ${deptLabel}`;
  }
  dashBuildTrendSvg(dailyPoints, dashState.metric);

  const sideTitle = document.getElementById("dash-side-title");
  const sideSub = document.getElementById("dash-side-sub");
  const sideWrap = document.getElementById("dash-side-chart-wrap");
  if (sideWrap) {
    if (!filtered.length) {
      sideWrap.innerHTML = `<div class="dash-empty-state">Belum ada data pada filter ini.</div>`;
    } else if (isSingleDeptAccount || deptVal !== "ALL") {
      const targetDept = isSingleDeptAccount ? accessibleDepts[0] : deptVal;
      if (sideTitle) sideTitle.textContent = `Rincian Department ${targetDept}`;
      if (sideSub) sideSub.textContent = "Perbandingan Rencana vs Realisasi & hari lembur tertinggi";
      const maxPair = Math.max(totalRenHours, totalReaHours, 1);
      const topDays = [...dailyPoints].sort((a, b) => b.mainMinutes - a.mainMinutes).slice(0, 5);
      const maxDayMin = Math.max(...topDays.map(d => d.mainMinutes), 1);
      const bars = [];
      bars.push(`
        <div class="dash-dept-bar-row" style="cursor:default;">
          <div class="dash-dept-bar-head"><strong>Jam Rencana</strong><span>${dashFormatHoursID(totalRenHours)} jam</span></div>
          <div class="dash-bar-track"><div class="dash-bar-fill" style="width:${Math.round((totalRenHours / maxPair) * 100)}%"></div></div>
        </div>
      `);
      if (activeSourceId !== "RENCANA") {
        bars.push(`
          <div class="dash-dept-bar-row" style="cursor:default;">
            <div class="dash-dept-bar-head"><strong>Jam Realisasi</strong><span>${dashFormatHoursID(totalReaHours)} jam</span></div>
            <div class="dash-bar-track"><div class="dash-bar-fill fill-orange" style="width:${Math.round((totalReaHours / maxPair) * 100)}%"></div></div>
          </div>
        `);
      }
      topDays.forEach(d => {
        const hrs = dashMinutesToHours(d.mainMinutes);
        bars.push(`
          <div class="dash-dept-bar-row" style="cursor:default;">
            <div class="dash-dept-bar-head"><strong>📅 ${escapeHtml(dashShortDateLabel(d.tanggal))}</strong><span>${dashFormatHoursID(hrs)} jam</span></div>
            <div class="dash-bar-track"><div class="dash-bar-fill" style="width:${Math.round((d.mainMinutes / maxDayMin) * 100)}%"></div></div>
            <div class="dash-dept-bar-sub"><span>${d.headcount} personil</span><span>${d.hasTbs ? `${d.tbsKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg TBS` : ""}</span></div>
          </div>
        `);
      });
      sideWrap.innerHTML = bars.join("");
    } else {
      if (sideTitle) sideTitle.textContent = "Perbandingan Per Department";
      if (sideSub) sideSub.textContent = "Klik baris department untuk menyaring grafik tren";
      const deptRows = Array.from(deptMap.values()).sort((a, b) => b.mainMinutes - a.mainMinutes);
      const maxDeptMin = Math.max(...deptRows.map(d => d.mainMinutes), 1);
      sideWrap.innerHTML = deptRows.map(dm => {
        const hrs = dashMinutesToHours(dm.mainMinutes);
        const share = totalMainMin ? Math.round((dm.mainMinutes / totalMainMin) * 100) : 0;
        const pct = Math.max(4, Math.round((dm.mainMinutes / maxDeptMin) * 100));
        const selectedClass = deptVal === dm.dept ? "is-selected" : "";
        return `
          <div class="dash-dept-bar-row ${selectedClass}" onclick="filterDashByDept('${escapeHtml(dm.dept)}')">
            <div class="dash-dept-bar-head">
              <strong>${escapeHtml(dm.dept)}</strong>
              <span>${dashFormatHoursID(hrs)} jam (${share}%)</span>
            </div>
            <div class="dash-bar-track"><div class="dash-bar-fill ${share >= 35 ? "fill-orange" : ""}" style="width:${pct}%"></div></div>
            <div class="dash-dept-bar-sub">
              <span>${dm.days.size} hari • ${dm.headcount} baris</span>
              <span>${dm.tbsKg > 0 ? `TBS: ${dm.tbsKg.toLocaleString("id-ID", { maximumFractionDigits: 0 })} kg` : `Rencana: ${dashFormatHoursID(dashMinutesToHours(dm.renMinutes))} jam`}</span>
            </div>
          </div>
        `;
      }).join("");
    }
  }

  const tbody = document.getElementById("dash-summary-tbody");
  if (tbody) {
    const colSpan = hasAnyTbs ? 7 : 6;
    if (!dailyPoints.length) {
      tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center;color:#64748b;padding:22px;">Belum ada data tren lembur pada filter aktif.</td></tr>`;
    } else {
      const latest = [...dailyPoints].reverse().slice(0, 31);
      tbody.innerHTML = latest.map(d => {
        const renH = dashMinutesToHours(d.renMinutes);
        const reaH = dashMinutesToHours(d.reaMinutes);
        const diff = activeSourceId === "RENCANA" ? 0 : (reaH - renH);
        const diffCls = diff > 0 ? "dash-delta-pos" : (diff < 0 ? "dash-delta-neg" : "dash-delta-zero");
        const diffTxt = activeSourceId === "RENCANA" ? "-" : `${diff >= 0 ? "+" : ""}${dashFormatHoursID(diff)} jam`;
        const deptList = Array.from(d.depts).sort().join(", ");
        return `
          <tr>
            <td><strong>${escapeHtml(d.tanggal)}</strong></td>
            <td>${escapeHtml(deptList)}</td>
            <td>${d.headcount.toLocaleString("id-ID")}</td>
            <td>${dashFormatHoursID(renH)} jam</td>
            <td><strong>${activeSourceId === "RENCANA" ? "-" : `${dashFormatHoursID(reaH)} jam`}</strong></td>
            <td class="${diffCls}">${diffTxt}</td>
            ${hasAnyTbs ? `<td><strong>${d.hasTbs ? `${d.tbsKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg` : "-"}</strong></td>` : ""}
          </tr>
        `;
      }).join("");
    }
  }
};

// === SPPL_DASHBOARD_DETAIL_ENGINE_V7 ===
const SPPL_DD_TOLERANSI_JAM = 0.25; // 15 menit toleransi pembulatan

function spplDdParseMenit(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === "-") return null;
  if (s.includes(":")) {
    const p = s.split(":");
    const h = parseInt(p[0], 10);
    const m = parseInt(p[1], 10);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
  }
  const num = parseFloat(s.replace(",", "."));
  return isNaN(num) ? null : Math.round(num * 60);
}

function spplDdParseJam(val) {
  const m = spplDdParseMenit(val);
  return m === null ? 0 : m / 60;
}

function spplDdDurasiLintasMalamJam(mulaiStr, selesaiStr) {
  const m1 = spplDdParseMenit(mulaiStr);
  const m2 = spplDdParseMenit(selesaiStr);
  if (m1 === null || m2 === null) return null;
  if (m1 === 0 && m2 === 0) return 0;
  return ((m2 - m1 + 1440) % 1440) / 60;
}

// Aturan Istirahat: PROSES & KCP Non-Bengkel = 0 jam; lainnya (BENGKEL, KANTOR, KEAMANAN, SORTASI, LAB, MEKANIK-KCP) = 2 jam
function spplDdGetJamIstirahat(dept, position) {
  const d = String(dept || "").toUpperCase();
  const p = String(position || "").toUpperCase();
  const dp = `${d} ${p}`;
  if (d.includes("PROSES")) return 0;
  if ((d.includes("KCP") || p.includes("KCP")) && !(dp.includes("MEKANIK") || dp.includes("BENGKEL"))) return 0;
  return 2;
}

// Shift Normal: Sen-Jum = 7 jam | Sabtu = 5 jam | Minggu / Libur = 0 jam
function spplDdGetJamShiftNormal(tanggalStr, isLibur = false) {
  if (isLibur) return 0;
  const parts = String(tanggalStr || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return 7;
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  const day = dt.getDay();
  if (day === 0) return 0;
  if (day === 6) return 5;
  return 7;
}

function spplDdIsNonHadir(detailReal) {
  const t = String(detailReal || "").toUpperCase().trim();
  return ["CT ", "CT-", "S ", "S-", "ITD", "P1", "P2", "CUTI", "SAKIT", "ALPA", "OFF", "LIBUR"]
    .some(prefix => t.startsWith(prefix));
}

function spplDdIsBengkelRole(dept, position) {
  const d = String(dept || "").toUpperCase();
  const p = String(position || "").toUpperCase();
  return `${d} ${p}`.includes("BENGKEL") || p.includes("MEKANIK");
}

window.canViewDashboardDetail = function () {
  return hasPermission("dashboard_detail.view");
};

window.canExportDashboardDetail = function () {
  return hasPermission("dashboard_detail.export");
};

window.spplDdHitungBaris = function (r) {
  const dept = r.Department || "";
  const pos = r.Position || "";
  const tgl = r.Tanggal_Lembur || "";
  const detail = r.Detail_Realisasi_Pekerjaan || "";
  const isLibur = ["YA", "YES", "TRUE", "1"].includes(String(r.Status_Hari_Libur || "").trim().toUpperCase());

  const statusKerja = String(r.Status_Kerja || "LEMBUR").trim().toUpperCase();
  let lemburAktual = statusKerja === "LEMBUR" ? spplDdParseJam(r.Total_Jam_Realisasi) : 0;
  const totalRealisasiRaw = String(r.Total_Jam_Realisasi ?? "").trim();
  if (statusKerja === "LEMBUR" && (!totalRealisasiRaw || ["-", "00:00", "0:00", "0"].includes(totalRealisasiRaw))) {
    const baseFallback = spplDdDurasiLintasMalamJam(r.Jam_Mulai_Realisasi, r.Jam_Selesai_Realisasi);
    const additionalFallback = spplDdDurasiLintasMalamJam(r.Addtitional_Mulai, r.Addtitional_Selesai);
    if (baseFallback !== null) lemburAktual = baseFallback + (additionalFallback || 0);
  }
  const nphJam = spplDdParseJam(r.Total_Jam_NPH);
  const bdJam = spplDdParseJam(r.Total_Jam_Breakdown);
  const istJam = spplDdGetJamIstirahat(dept, pos);
  const shiftNormal = spplDdGetJamShiftNormal(tgl, isLibur);
  const tbsKg = parseFloat(String(r.Olah_TBS_Kg || r.TBS_Olah_Kg || "0").replace(/[^0-9.]/g, "")) || 0;

  const isOlah = dept.toUpperCase().includes("PROSES") || (dept.toUpperCase().includes("KCP") && !spplDdIsBengkelRole(dept, pos));
  let spanRaw = spplDdDurasiLintasMalamJam(r.Jam_Mulai_Olah, r.Jam_Selesai_Olah);
  if ((!spanRaw || spanRaw === 0) && !isOlah) {
    spanRaw = spplDdDurasiLintasMalamJam(r.Jam_Mulai_Shift, r.Jam_Selesai_Shift);
  }

  const nonHadir = spplDdIsNonHadir(detail);
  const isHKTidakLembur = !nonHadir && lemburAktual === 0 && detail.toUpperCase().startsWith("HK");

  let spanKerja = null, olahEff = null, stdGross = null, stdNetto = null, selNetto = null, selGross = null;
  let note = "OK - SESUAI";
  let badgeClass = "badge-ok";

  if (nonHadir && lemburAktual > 0) {
    note = "HOLD - STATUS CUTI/SAKIT/IZIN TAPI ADA LEMBUR"; badgeClass = "badge-alert";
  } else if (nonHadir && lemburAktual === 0) {
    note = "NON-HADIR (CUTI/SAKIT/IZIN)"; badgeClass = "badge-muted";
  } else if (isHKTidakLembur) {
    note = "HK - TIDAK LEMBUR"; badgeClass = "badge-muted";
  } else if (spanRaw === null || spanRaw === 0) {
    note = "HOLD - DATA JAM KOSONG"; badgeClass = "badge-muted";
  } else {
    spanKerja = Math.max(0, spanRaw - istJam);
    olahEff = Math.max(0, spanKerja - nphJam - bdJam);
    stdGross = Math.max(0, spanKerja - shiftNormal);
    stdNetto = Math.max(0, olahEff - shiftNormal);
    selNetto = +(lemburAktual - stdNetto).toFixed(2);
    selGross = +(lemburAktual - stdGross).toFixed(2);

    const isBengkel = spplDdIsBengkelRole(dept, pos);
    if (lemburAktual > 15) {
      note = "ALERT - > 15 JAM"; badgeClass = "badge-alert-dark";
    } else if (isBengkel) {
      note = selGross > SPPL_DD_TOLERANSI_JAM ? "ALERT - MELEBIHI JAM KERJA" : "OK - BENGKEL/PERBAIKAN";
      badgeClass = selGross > SPPL_DD_TOLERANSI_JAM ? "badge-alert" : "badge-ok";
    } else if (selGross > SPPL_DD_TOLERANSI_JAM) {
      note = "ALERT - MELEBIHI JAM OLAH"; badgeClass = "badge-alert";
    } else if (selNetto > SPPL_DD_TOLERANSI_JAM && nphJam > 0 && bdJam > 0) {
      note = "CEK - NPH & BD"; badgeClass = "badge-warn-dark";
    } else if (selNetto > SPPL_DD_TOLERANSI_JAM && nphJam > 0) {
      note = "CEK - ADA NPH"; badgeClass = "badge-warn";
    } else if (selNetto > SPPL_DD_TOLERANSI_JAM && bdJam > 0) {
      note = "CEK - BREAKDOWN"; badgeClass = "badge-warn-dark";
    } else if (selNetto < -SPPL_DD_TOLERANSI_JAM) {
      note = "INFO - KURANG DARI OLAH"; badgeClass = "badge-info";
    }
  }

  return {
    ...r,
    _istJam: istJam,
    _shiftNormal: shiftNormal,
    _spanKerja: spanKerja,
    _nphJam: nphJam,
    _bdJam: bdJam,
    _olahEff: olahEff,
    _stdGross: stdGross,
    _stdNetto: stdNetto,
    _lemburAktual: lemburAktual,
    _selNetto: selNetto,
    _selGross: selGross,
    _note: note,
    _badgeClass: badgeClass,
    _nonHadir: nonHadir,
    _tbsKg: tbsKg
  };
};

window.spplDdRekapKPI = function (rowsCalc) {
  let totalManHours = 0;
  const manDaysHadir = new Set();
  const manDaysLembur = new Set();
  const uniqueHC = new Set();
  const tbsByMillDate = new Map();
  const downtimeByDeptDate = new Map();

  rowsCalc.forEach(r => {
    const keyEmpDay = `${r.Tanggal_Lembur}|${r.EmployeeNo}`;
    if (!r._nonHadir) manDaysHadir.add(keyEmpDay);
    if (r._lemburAktual > 0) {
      manDaysLembur.add(keyEmpDay);
      uniqueHC.add(r.EmployeeNo);
    }
    totalManHours += r._lemburAktual;

    const kTbs = `${r.Tanggal_Lembur}|${r.Mill_Code}`;
    const prevTbs = tbsByMillDate.get(kTbs) || 0;
    if (r._tbsKg > prevTbs) tbsByMillDate.set(kTbs, r._tbsKg);

    const kDt = `${r.Tanggal_Lembur}|${r.Mill_Code}|${r.Department}`;
    if (!downtimeByDeptDate.has(kDt) && r._spanKerja !== null) {
      downtimeByDeptDate.set(kDt, { span: r._spanKerja, eff: r._olahEff || 0, down: r._nphJam + r._bdJam });
    }
  });

  let totalTbsKg = 0;
  tbsByMillDate.forEach(v => { totalTbsKg += v; });

  let totalSpan = 0, totalEff = 0, totalDown = 0;
  downtimeByDeptDate.forEach(v => {
    totalSpan += v.span;
    totalEff += v.eff;
    totalDown += v.down;
  });

  return {
    totalManHours,
    totalManDaysHadir: manDaysHadir.size,
    totalManDaysLembur: manDaysLembur.size,
    uniqueHCLembur: uniqueHC.size,
    avgPerHCLembur: manDaysLembur.size ? totalManHours / manDaysLembur.size : 0,
    avgPerHCHadir: manDaysHadir.size ? totalManHours / manDaysHadir.size : 0,
    totalTbsKg,
    throughputTonJam: totalEff > 0 ? (totalTbsKg / 1000) / totalEff : 0,
    downtimePct: totalSpan > 0 ? (totalDown / totalSpan) * 100 : 0
  };
};
// === SPPL_DD_UI_RENDERER_V7 ===
window._ddLastRowsCalc = [];

function spplDdFindRawArrayBySource(activeSourceId) {
  // allApproved/allRealisasi/allRencana adalah state module (let), bukan window.*.
  // Ambil langsung dari state agar perhitungan tidak kehilangan baris aktual.
  const source = String(activeSourceId || "").toUpperCase();
  if (source === "APPROVED") {
    return Array.isArray(allApproved) ? allApproved.filter(Boolean).map(row => ({ ...row })) : [];
  }

  const docs = source === "REALISASI"
    ? (Array.isArray(allRealisasi) ? allRealisasi : [])
    : source === "RENCANA"
      ? (Array.isArray(allRencana) ? allRencana : [])
      : [];

  const operationalFields = [
    "Jam_Mulai_Olah", "Jam_Selesai_Olah", "Jam_Operasional", "Olah_TBS_Kg",
    "Jam_Mulai_Shift", "Jam_Selesai_Shift", "Status_NPH", "Jam_Mulai_NPH",
    "Jam_Selesai_NPH", "Total_Jam_NPH", "Status_Breakdown",
    "Jam_Mulai_Breakdown", "Jam_Selesai_Breakdown", "Total_Jam_Breakdown"
  ];
  const rows = [];

  docs.forEach(doc => {
    if (!doc || typeof doc !== "object") return;
    const documentStatus = String(source === "REALISASI" ? doc.Status_Realisasi : doc.Status_Rencana || "");
    if (documentStatus.startsWith("Rejected")) return;

    const details = Array.isArray(doc.Details)
      ? doc.Details
      : Object.values(doc.Details || {});

    details.forEach(detail => {
      if (!detail || typeof detail !== "object") return;
      const rowStatus = String(detail.Row_Approval || detail.Status_Row || detail.Row_Status || "");
      if (rowStatus.startsWith("Rejected")) return;

      const row = { ...doc, ...detail };
      row.Tanggal_Lembur = doc.Tanggal_Lembur || detail.Tanggal_Lembur || "";
      row.Mill_Code = doc.Mill_Code || detail.Mill_Code || "";
      row.Department = doc.Department || detail.Department || "";
      row.ID_Rencana = doc.ID_Rencana || detail.ID_Rencana || "";
      row.ID_Realisasi = doc.ID_Realisasi || detail.ID_Realisasi || "";
      operationalFields.forEach(field => {
        if (doc[field] !== undefined && doc[field] !== null && doc[field] !== "") row[field] = doc[field];
      });
      rows.push(row);
    });
  });
  return rows;
}
function spplDdCollectSourceRows() {
  const from = document.getElementById("dash-date-from")?.value || "";
  const to = document.getElementById("dash-date-to")?.value || "";
  const mill = document.getElementById("dash-filter-mill")?.value || "ALL";
  const dept = document.getElementById("dash-filter-dept")?.value || "ALL";
  const activeSourceId = typeof dashResolveActiveSource === "function" ? dashResolveActiveSource() : "";
  const normRows = (activeSourceId && typeof dashExtractNormalizedRows === "function")
    ? dashExtractNormalizedRows(activeSourceId)
    : [];
  const rawPool = spplDdFindRawArrayBySource(activeSourceId);

  const normalize = value => String(value || "").trim().toUpperCase();
  const matchFilter = (tgl, rowMill, rowDept) => {
    if (from && (!tgl || String(tgl) < from)) return false;
    if (to && (!tgl || String(tgl) > to)) return false;
    if (mill && mill !== "ALL" && normalize(rowMill) !== normalize(mill)) return false;
    if (dept && dept !== "ALL" && normalize(rowDept) !== normalize(dept)) return false;
    if (!canAccessMill(currentUser, rowMill)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, rowDept)) return false;
    return true;
  };

  const rawMatched = rawPool.filter(row => matchFilter(row.Tanggal_Lembur, row.Mill_Code, row.Department));
  if (rawMatched.length > 0) return rawMatched;

  // Field normalisasi menggunakan minRealisasi/minRencana dalam MENIT, bukan reaMinutes.
  return normRows
    .filter(row => matchFilter(row.tanggal, row.mill, row.dept))
    .map((row, index) => ({
      Tanggal_Lembur: row.tanggal || "-",
      Mill_Code: row.mill || "-",
      Department: row.dept || "-",
      Position: row.position || "",
      EmployeeNo: row.employeeNo || `HC-${index + 1}`,
      Nama_Karyawan: row.employeeName || `Personil (${row.headcount || 1})`,
      Status_Kerja: row.statusKerja || "LEMBUR",
      Total_Jam_Realisasi: (Number(row.minRealisasi ?? row.minMain ?? 0) || 0) / 60,
      Total_Jam_Rencana: (Number(row.minRencana || 0) || 0) / 60,
      Olah_TBS_Kg: row.olahTbsKg ?? row.tbsKg ?? 0,
      Jam_Mulai_Olah: row.jamMulaiOlah || "",
      Jam_Selesai_Olah: row.jamSelesaiOlah || "",
      Jam_Mulai_Shift: row.jamMulaiShift || "",
      Jam_Selesai_Shift: row.jamSelesaiShift || "",
      Total_Jam_NPH: row.nphJam || 0,
      Total_Jam_Breakdown: row.bdJam || 0,
      Detail_Realisasi_Pekerjaan: row.detail || "",
      _headcountFallback: row.headcount || 1,
      _reaMinutesFallback: Number(row.minRealisasi ?? row.minMain ?? 0) || 0
    }));
}
window.renderDashboardDetailTable = function () {
  const panel = document.getElementById("dash-detail-panel");
  if (!panel) return;
  const canView = typeof window.canViewDashboardDetail === "function" && window.canViewDashboardDetail();
  panel.classList.toggle("hidden", !canView);
  if (!canView) return;

  const btnExport = (document.getElementById("btn-dd-export-excel") || document.getElementById("btn-dd-export-csv"));
  if (btnExport) {
    const canExport = typeof window.canExportDashboardDetail === "function" && window.canExportDashboardDetail();
    btnExport.classList.toggle("hidden", !canExport);
  }

  const rawRows = spplDdCollectSourceRows();
  const rowsCalc = rawRows.map(r => window.spplDdHitungBaris(r));
  window._ddLastRowsCalc = rowsCalc;

  const kpi = window.spplDdRekapKPI(rowsCalc);
  // Jika sumber hanya agregat harian (tanpa EmployeeNo per orang), hitung rata-rata per orang dari total jam / HC unik
  const activeSourceId = typeof dashResolveActiveSource === "function" ? dashResolveActiveSource() : "";
  const normRows = (activeSourceId && typeof dashExtractNormalizedRows === "function")
    ? dashExtractNormalizedRows(activeSourceId)
    : [];
  const hasRealEmployeeNo = rawRows.some(r => r.EmployeeNo && !String(r.EmployeeNo).startsWith("HC-"));
  let avgPerOrang = kpi.avgPerHCLembur;
  let hcLabel = kpi.totalManDaysLembur;
  if (!hasRealEmployeeNo && normRows.length > 0) {
    const from = document.getElementById("dash-date-from")?.value || "";
    const to = document.getElementById("dash-date-to")?.value || "";
    const mill = document.getElementById("dash-filter-mill")?.value || "ALL";
    const dept = document.getElementById("dash-filter-dept")?.value || "ALL";
    const scopedNorm = normRows.filter(r => {
      if (from && r.tanggal && r.tanggal < from) return false;
      if (to && r.tanggal && r.tanggal > to) return false;
      if (mill && mill !== "ALL" && String(r.mill || "") !== mill) return false;
      if (dept && dept !== "ALL" && String(r.dept || "") !== dept) return false;
      return true;
    });
    const overtimeRows = scopedNorm.filter(r => Number(r.minRealisasi ?? r.minMain ?? 0) > 0);
    const uniqueEmployeeDays = new Set(overtimeRows.map(r => `${r.tanggal}|${r.employeeNo || r.employeeName || ""}`));
    const totalHc = uniqueEmployeeDays.size || scopedNorm.reduce((acc, r) => acc + (Number(r.headcount) || 0), 0);
    const totalMin = scopedNorm.reduce((acc, r) => acc + (Number(r.minRealisasi ?? r.minMain ?? 0) || 0), 0);
    if (totalHc > 0) {
      hcLabel = totalHc;
      avgPerOrang = (totalMin / 60) / totalHc;
    }
  }

  const kpiEl = document.getElementById("dd-kpi-summary");
  if (kpiEl) {
    kpiEl.innerHTML = `
      <div class="dash-kpi-card" style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="font-size:11px;color:#64748b;">Total Man-Hours</div>
        <div style="font-size:18px;font-weight:800;color:#0f172a;">${kpi.totalManHours.toFixed(2)} j</div>
      </div>
      <div class="dash-kpi-card" style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="font-size:11px;color:#64748b;">Man-Days Lembur (Unik)</div>
        <div style="font-size:18px;font-weight:800;color:#0f172a;">${hcLabel}</div>
      </div>
      <div class="dash-kpi-card" style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="font-size:11px;color:#64748b;">Rata-rata / Orang (Man-Day)</div>
        <div style="font-size:18px;font-weight:800;color:#0369a1;">${avgPerOrang.toFixed(2)} j/org</div>
      </div>
      <div class="dash-kpi-card" style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="font-size:11px;color:#64748b;">TBS Olah (Anti-Dobel)</div>
        <div style="font-size:18px;font-weight:800;color:#166534;">${(kpi.totalTbsKg / 1000).toLocaleString("id-ID", { maximumFractionDigits: 2 })} ton</div>
      </div>
      <div class="dash-kpi-card" style="padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">
        <div style="font-size:11px;color:#64748b;">Downtime (NPH+BD)</div>
        <div style="font-size:18px;font-weight:800;color:#b45309;">${kpi.downtimePct.toFixed(1)}%</div>
      </div>
    `;
  }

  const noteFilter = document.getElementById("dd-filter-note")?.value || "ALL";
  const filtered = rowsCalc.filter(r => {
    if (noteFilter === "ALL") return true;
    if (noteFilter === "ALERT") return r._note.startsWith("ALERT") || r._note.startsWith("HOLD");
    return r._note.startsWith(noteFilter);
  });

  const tbody = document.getElementById("dd-detail-tbody");
  if (!tbody) return;
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="14" style="text-align:center;color:#64748b;padding:18px;">Tidak ada data perhitungan detail pada filter aktif.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.slice(0, 300).map(r => {
    const f = v => (v === null || v === undefined ? "-" : Number(v).toFixed(2));
    return `
      <tr>
        <td data-label="Tanggal">${escapeHtml(r.Tanggal_Lembur || "-")}</td>
        <td data-label="Mill">${escapeHtml(r.Mill_Code || "-")}</td>
        <td data-label="Department / Posisi"><strong>${escapeHtml(r.Department || "-")}</strong><br><small style="color:#64748b;">${escapeHtml(r.Position || "")}</small></td>
        <td data-label="Employee No / Nama">${escapeHtml(r.EmployeeNo || "-")}<br><small style="color:#64748b;">${escapeHtml(r.Nama_Karyawan || r.EmployeeName || "")}</small></td>
        <td data-label="Istirahat (jam)">${f(r._istJam)}</td>
        <td data-label="Shift Normal (jam)">${f(r._shiftNormal)}</td>
        <td data-label="Span Kerja (jam)">${f(r._spanKerja)}</td>
        <td data-label="NPH (jam)">${f(r._nphJam)}</td>
        <td data-label="Breakdown (jam)">${f(r._bdJam)}</td>
        <td data-label="Olah Efektif (jam)">${f(r._olahEff)}</td>
        <td data-label="Standar Netto (jam)">${f(r._stdNetto)}</td>
        <td data-label="Aktual Lembur (jam)"><strong>${f(r._lemburAktual)}</strong></td>
        <td data-label="Selisih Netto (jam)" style="font-weight:700;color:${r._selNetto > 0.25 ? '#991b1b' : (r._selNetto < -0.25 ? '#1e40af' : '#166534')};">${r._selNetto === null ? "-" : (r._selNetto >= 0 ? "+" : "") + f(r._selNetto)}</td>
        <td data-label="Note / Status"><span class="dd-badge ${r._badgeClass}">${escapeHtml(r._note)}</span></td>
      </tr>
    `;
  }).join("");
};

window.exportDashboardDetailExcel = function () {
  if (!(typeof window.canExportDashboardDetail === "function" && window.canExportDashboardDetail())) {
    alert("Akses ditolak. Anda tidak memiliki izin dashboard_detail.export.");
    return;
  }
  if (typeof XLSX === "undefined") {
    alert("Library Excel (SheetJS) belum tersedia. Periksa koneksi internet atau pemuatan library XLSX pada index.html.");
    return;
  }

  const allRows = Array.isArray(window._ddLastRowsCalc) ? window._ddLastRowsCalc : [];
  if (!allRows.length) {
    alert("Tidak ada data untuk diexport.");
    return;
  }

  const noteFilter = document.getElementById("dd-filter-note")?.value || "ALL";
  const rows = allRows.filter(r => {
    const note = String(r._note || "");
    if (noteFilter === "ALL") return true;
    if (noteFilter === "ALERT") return note.startsWith("ALERT") || note.startsWith("HOLD");
    return note.startsWith(noteFilter);
  });

  if (!rows.length) {
    alert(`Tidak ada data pada filter status/note "${noteFilter}" untuk diexport.`);
    return;
  }

  const getKategori = (note) => {
    const s = String(note || "").toUpperCase();
    if (s.startsWith("OK")) return "OK";
    if (s.startsWith("CEK")) return "CEK";
    if (s.startsWith("ALERT") || s.startsWith("HOLD")) return "ALERT";
    if (s.startsWith("INFO")) return "INFO";
    return "LAINNYA";
  };

  const toNum = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
  };

  const dateFrom = document.getElementById("dash-date-from")?.value || "-";
  const dateTo = document.getElementById("dash-date-to")?.value || "-";
  const millFilter = document.getElementById("dash-filter-mill")?.value || "ALL";
  const deptFilter = document.getElementById("dash-filter-dept")?.value || "ALL";
  const sourceId = typeof dashResolveActiveSource === "function" ? (dashResolveActiveSource() || "-") : "-";
  const nowStr = new Date().toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });

  // ================= SHEET 2: DETAIL VALIDASI =================
  const headers = [
    "Tanggal", "Mill", "Department", "Posisi", "Emp No", "Nama Karyawan",
    "Istirahat (j)", "Shift Normal (j)", "Span Kerja (j)", "NPH (j)",
    "Breakdown (j)", "Olah Efektif (j)", "Std Netto (j)", "Aktual Lembur (j)",
    "Selisih Netto (j)", "Kategori", "Note / Status"
  ];

  const startDataRow = 5;
  const endDataRow = startDataRow + rows.length - 1;
  let totalLembur = 0;
  let totalSelisih = 0;
  const catCount = { OK: 0, CEK: 0, ALERT: 0, INFO: 0, LAINNYA: 0 };

  const detailData = rows.map(r => {
    const note = String(r._note || "");
    const kat = getKategori(note);
    catCount[kat] = (catCount[kat] || 0) + 1;

    const aktual = toNum(r._lemburAktual) ?? 0;
    const sel = toNum(r._selNetto);
    totalLembur += aktual;
    if (sel !== null) totalSelisih += sel;

    return [
      String(r.Tanggal_Lembur || "-"),
      String(r.Mill_Code || "-"),
      String(r.Department || "-"),
      String(r.Position || ""),
      String(r.EmployeeNo || "-"),
      String(r.Nama_Karyawan || r.EmployeeName || ""),
      toNum(r._istJam),
      toNum(r._shiftNormal),
      toNum(r._spanKerja),
      toNum(r._nphJam),
      toNum(r._bdJam),
      toNum(r._olahEff),
      toNum(r._stdNetto),
      aktual,
      sel,
      kat,
      note
    ];
  });

  const totalRow = new Array(headers.length).fill("");
  totalRow[0] = "TOTAL (Filter Excel)";
  totalRow[5] = `${rows.length} baris`;
  totalRow[13] = { t: "n", f: `SUBTOTAL(109,N${startDataRow}:N${endDataRow})`, v: Number(totalLembur.toFixed(2)), z: "0.00" };
  totalRow[14] = { t: "n", f: `SUBTOTAL(109,O${startDataRow}:O${endDataRow})`, v: Number(totalSelisih.toFixed(2)), z: "+0.00;-0.00;0.00" };
  totalRow[16] = "Kolom G-M tidak dijumlahkan (anti-dobel per hari)";

  const detailAoa = [
    ["PERHITUNGAN DETAIL JAM LEMBUR & VALIDASI — SPPL MILL"],
    [`Tanggal: ${dateFrom} s/d ${dateTo} | Mill: ${millFilter} | Dept: ${deptFilter} | Status/Note: ${noteFilter} | Sumber: ${sourceId} | Export: ${nowStr}`],
    [],
    headers,
    ...detailData,
    totalRow
  ];

  const wsDetail = XLSX.utils.aoa_to_sheet(detailAoa);
  wsDetail["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: headers.length - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: headers.length - 1 } }
  ];
  wsDetail["!autofilter"] = { ref: `A4:Q${endDataRow}` };
  wsDetail["!cols"] = [
    { wch: 12 }, { wch: 7 }, { wch: 14 }, { wch: 22 }, { wch: 19 }, { wch: 26 },
    { wch: 11 }, { wch: 13 }, { wch: 12 }, { wch: 9 }, { wch: 12 }, { wch: 13 },
    { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 28 }
  ];

  for (let i = 0; i < rows.length; i++) {
    const excelRowIdx = startDataRow - 1 + i; // 0-based
    const empCell = wsDetail[XLSX.utils.encode_cell({ r: excelRowIdx, c: 4 })];
    if (empCell) { empCell.t = "s"; empCell.z = "@"; }

    for (let c = 6; c <= 13; c++) {
      const cell = wsDetail[XLSX.utils.encode_cell({ r: excelRowIdx, c })];
      if (cell && cell.t === "n") cell.z = "0.00";
    }
    const selCell = wsDetail[XLSX.utils.encode_cell({ r: excelRowIdx, c: 14 })];
    if (selCell && selCell.t === "n") selCell.z = "+0.00;-0.00;0.00";
  }

  // ================= SHEET 1: RINGKASAN KPI =================
  const kpi = typeof window.spplDdRekapKPI === "function"
    ? window.spplDdRekapKPI(rows)
    : {
        totalManHours: totalLembur,
        totalManDaysHadir: 0,
        totalManDaysLembur: 0,
        uniqueHCLembur: 0,
        avgPerHCLembur: 0,
        totalTbsKg: 0,
        throughputTonJam: 0,
        downtimePct: 0
      };

  const kpiAoa = [
    ["RINGKASAN KPI — PERHITUNGAN DETAIL JAM LEMBUR & VALIDASI"],
    [`Tanggal Export: ${nowStr}`],
    [],
    ["PARAMETER FILTER", "NILAI", "KETERANGAN"],
    ["Rentang Tanggal", `${dateFrom} s/d ${dateTo}`, "Mengikuti filter Dashboard"],
    ["Mill", millFilter, "ALL = semua mill yang diizinkan"],
    ["Department", deptFilter, "ALL = semua department"],
    ["Filter Status / Note", noteFilter, "Mengikuti dropdown pada panel detail"],
    ["Sumber Data", sourceId, "Sumber aktif Dashboard"],
    ["Baris Diekspor", rows.length, `Dari total ${allRows.length} baris sebelum filter status/note`],
    [],
    ["KPI UTAMA (ANTI-DOBEL)", "NILAI", "SATUAN / CATATAN"]
  ];

  const rowManHours = kpiAoa.length + 1;
  kpiAoa.push([
    "Total Man-Hours",
    { t: "n", f: `SUM('Detail Validasi'!N${startDataRow}:N${endDataRow})`, v: Number(kpi.totalManHours.toFixed(2)), z: "0.00" },
    "jam"
  ]);
  const rowMdLembur = kpiAoa.length + 1;
  kpiAoa.push([
    "Man-Days Lembur (Unik)",
    { t: "n", v: kpi.totalManDaysLembur, z: "#,##0" },
    "orang-hari (unik per Tanggal + Emp No)"
  ]);
  kpiAoa.push([
    "Rata-rata / Orang (Man-Day Lembur)",
    { t: "n", f: `IF(B${rowMdLembur}>0,B${rowManHours}/B${rowMdLembur},0)`, v: Number((kpi.avgPerHCLembur || 0).toFixed(2)), z: "0.00" },
    "jam/org"
  ]);
  kpiAoa.push([
    "Man-Days Hadir (Unik)",
    { t: "n", v: kpi.totalManDaysHadir, z: "#,##0" },
    "orang-hari"
  ]);
  kpiAoa.push([
    "Karyawan Lembur (Unik HC)",
    { t: "n", v: kpi.uniqueHCLembur, z: "#,##0" },
    "orang"
  ]);
  kpiAoa.push([
    "TBS Olah (Anti-Dobel)",
    { t: "n", v: Number((kpi.totalTbsKg / 1000).toFixed(2)), z: "#,##0.00" },
    "ton (maksimum per Tanggal + Mill)"
  ]);
  kpiAoa.push([
    "Throughput Efektif",
    { t: "n", v: Number((kpi.throughputTonJam || 0).toFixed(2)), z: "#,##0.00" },
    "ton/jam olah efektif"
  ]);
  kpiAoa.push([
    "Downtime (NPH + BD)",
    { t: "n", v: Number(((kpi.downtimePct || 0) / 100).toFixed(4)), z: "0.0%" },
    "% dari Span Kerja (anti-dobel per Dept/Hari)"
  ]);

  kpiAoa.push([]);
  kpiAoa.push(["REKAP STATUS / NOTE", "JUMLAH BARIS", "PORSI (%)"]);
  const catStartRow = kpiAoa.length + 1;
  const catList = ["OK", "CEK", "ALERT", "INFO", "LAINNYA"];
  const catTotalRow = catStartRow + catList.length;

  catList.forEach(kat => {
    const curRow = kpiAoa.length + 1;
    kpiAoa.push([
      kat,
      { t: "n", f: `COUNTIF('Detail Validasi'!P${startDataRow}:P${endDataRow},"${kat}")`, v: catCount[kat] || 0, z: "#,##0" },
      { t: "n", f: `IF(B${catTotalRow}>0,B${curRow}/B${catTotalRow},0)`, v: rows.length ? (catCount[kat] || 0) / rows.length : 0, z: "0.0%" }
    ]);
  });
  kpiAoa.push([
    "TOTAL",
    { t: "n", f: `SUM(B${catStartRow}:B${catTotalRow - 1})`, v: rows.length, z: "#,##0" },
    { t: "n", f: `SUM(C${catStartRow}:C${catTotalRow - 1})`, v: 1, z: "0.0%" }
  ]);

  // Rekap per Mill & Department
  const groupMap = new Map();
  rows.forEach(r => {
    const mill = String(r.Mill_Code || "-");
    const dept = String(r.Department || "-");
    const key = `${mill}|${dept}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, { mill, dept, baris: 0, mdLembur: new Set(), jam: 0, OK: 0, CEK: 0, ALERT: 0, INFO: 0 });
    }
    const g = groupMap.get(key);
    g.baris += 1;
    const jam = toNum(r._lemburAktual) ?? 0;
    g.jam += jam;
    if (jam > 0) g.mdLembur.add(`${r.Tanggal_Lembur}|${r.EmployeeNo}`);
    const kat = getKategori(r._note);
    if (g[kat] !== undefined) g[kat] += 1;
  });

  const groups = [...groupMap.values()].sort((a, b) => (a.mill + a.dept).localeCompare(b.mill + b.dept));
  kpiAoa.push([]);
  kpiAoa.push(["REKAP PER MILL & DEPARTMENT"]);
  kpiAoa.push(["Mill", "Department", "Jumlah Baris", "Man-Days Lembur", "Total Jam Lembur", "Rata-rata / MD", "OK", "CEK", "ALERT", "INFO"]);
  groups.forEach(g => {
    const md = g.mdLembur.size;
    const avg = md > 0 ? g.jam / md : 0;
    kpiAoa.push([
      g.mill,
      g.dept,
      { t: "n", v: g.baris, z: "#,##0" },
      { t: "n", v: md, z: "#,##0" },
      { t: "n", v: Number(g.jam.toFixed(2)), z: "0.00" },
      { t: "n", v: Number(avg.toFixed(2)), z: "0.00" },
      { t: "n", v: g.OK, z: "#,##0" },
      { t: "n", v: g.CEK, z: "#,##0" },
      { t: "n", v: g.ALERT, z: "#,##0" },
      { t: "n", v: g.INFO, z: "#,##0" }
    ]);
  });

  const wsKpi = XLSX.utils.aoa_to_sheet(kpiAoa);
  wsKpi["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 9 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 9 } }
  ];
  wsKpi["!cols"] = [
    { wch: 30 }, { wch: 22 }, { wch: 26 }, { wch: 16 }, { wch: 16 },
    { wch: 15 }, { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 8 }
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsKpi, "Ringkasan KPI");
  XLSX.utils.book_append_sheet(wb, wsDetail, "Detail Validasi");

  const safeTag = (s) => String(s || "ALL").replace(/[^a-zA-Z0-9_-]/g, "");
  const dateTag = (dateFrom !== "-" && dateTo !== "-") ? `${dateFrom}_sd_${dateTo}` : new Date().toISOString().slice(0, 10);
  const fileName = `SPPL_Dashboard_Detail_${safeTag(dateTag)}_${safeTag(millFilter)}_${safeTag(deptFilter)}_${safeTag(noteFilter)}.xlsx`;
  XLSX.writeFile(wb, fileName, { bookType: "xlsx" });
};
window.exportDashboardDetailCsv = window.exportDashboardDetailExcel;

// Kaitkan otomatis ke renderMainDashboard tanpa mengubah isi fungsi aslinya
(function () {
  const origRender = window.renderMainDashboard;
  if (typeof origRender === "function" && !origRender._ddWrapped) {
    const wrapped = function (...args) {
      const res = origRender.apply(this, args);
      try { window.renderDashboardDetailTable(); } catch (e) { console.warn("DD render error:", e); }
      return res;
    };
    wrapped._ddWrapped = true;
    window.renderMainDashboard = wrapped;
  }
})();


// =====================================================================
// DASHBOARD ANALITIK BUILD — BRIDGE AMAN KE DATA SPPL YANG SUDAH DIIZINKAN
// Hanya mengekspos ID karyawan, Mill, Department, tanggal dan Olah TBS.
// Tidak melakukan query Firebase baru dan tidak mengubah modul operasional lain.
// =====================================================================
window.getSpplDashboardContext = function () {
  if (!currentUser) return null;
  const allowedMills = getUserAllowedMillCodes(currentUser, true)
    .filter(code => canAccessMill(currentUser, code));
  const allowedDepartments = ALL_8_DEPARTMENTS.filter(dept =>
    isPersonaliaUser(currentUser) || canAccessDept(currentUser, dept)
  );
  const canUseApproved = hasPermission("approved.view");
  const canUseRealisasi = hasPermission("realisasi.view");
  const canUseMaster = hasPermission("master.view");
  const deptAllowedForApproved = row => isPersonaliaUser(currentUser) || canAccessDept(currentUser, row.Department);
  const deptAllowed = row => canAccessDept(currentUser, row.Department);

  const employees = canUseMaster ? masterEmployees
    .filter(row => canAccessMill(currentUser, row.Mill_Code) && (isPersonaliaUser(currentUser) || canAccessDept(currentUser, row.Department)))
    .map(row => ({ EmployeeNo: String(row.EmployeeNo || ""), Mill_Code: String(row.Mill_Code || ""), Department: String(row.Department || "") }))
    : [];

  const approvedRows = canUseApproved ? allApproved
    .filter(row => canAccessMill(currentUser, row.Mill_Code) && deptAllowedForApproved(row))
    .map(row => ({
      EmployeeNo: String(row.EmployeeNo || ""), Mill_Code: String(row.Mill_Code || ""),
      Department: String(row.Department || ""), Tanggal_Lembur: String(row.Tanggal_Lembur || "").slice(0, 10),
      Olah_TBS_Kg: parseOlahTbsKgInput(row.Olah_TBS_Kg).valid ? parseOlahTbsKgInput(row.Olah_TBS_Kg).value : null,
      ID_Realisasi: String(row.ID_Realisasi || "")
    })) : [];

  const realisasiRows = canUseRealisasi ? allRealisasi
    .filter(row => canAccessMill(currentUser, row.Mill_Code) && deptAllowed(row) && !String(row.Status_Realisasi || "").toLowerCase().startsWith("rejected"))
    .map(row => ({
      Mill_Code: String(row.Mill_Code || ""), Department: String(row.Department || ""),
      Tanggal_Lembur: String(row.Tanggal_Lembur || "").slice(0, 10),
      Olah_TBS_Kg: parseOlahTbsKgInput(row.Olah_TBS_Kg).valid ? parseOlahTbsKgInput(row.Olah_TBS_Kg).value : null,
      ID_Realisasi: String(row.ID_Realisasi || ""), Status_Realisasi: String(row.Status_Realisasi || ""),
      Details: (Array.isArray(row.Details) ? row.Details : Object.values(row.Details || {}))
        .filter(detail => detail && typeof detail === "object")
        .map(detail => ({ EmployeeNo: String(detail.EmployeeNo || "") }))
    })) : [];

  return {
    userId: String(currentUser.User_ID || ""),
    allowedMills,
    allowedDepartments,
    scopeValid: allowedMills.length > 0 && allowedDepartments.length > 0,
    allDepartmentsAllowed: allowedDepartments.length === ALL_8_DEPARTMENTS.length,
    employees,
    approvedRows,
    realisasiRows,
    sourceFlags: { canUseApproved, canUseRealisasi, canUseMaster }
  };
};

// Seluruh akses ke Dashboard hanya melalui izin dashboard.chart.view.
// Perhitungan Detail lama sudah tidak dirender pada index Dashboard yang baru.
window.renderMainDashboard = function () {
  if (!currentUser || !canOpenMainDashboard()) {
    window.deactivateSpplBudgetDashboard?.();
    return false;
  }
  const context = window.getSpplDashboardContext?.();
  return window.activateSpplBudgetDashboard?.(currentUser.User_ID, context);
};
