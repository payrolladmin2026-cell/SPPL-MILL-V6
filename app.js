import { db } from "./firebase-config.js";
import {
  ref, get, set, update, remove
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";

// =========================================================================
// 0. KONFIGURASI URL APPS SCRIPT (/exec) & DAFTAR 20 MILL + 8 DEPARTMENT
// =========================================================================
const GOOGLE_SHEETS_WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbw288M-HUuvSMLFe0D2OK_kK3peOLQ-xwhMj2i2LwiN3nk5BsdcAi72PJeMsRpEWigJ/exec";

const ALL_20_MILLS = [
  "K05", "K06", "K07", "K09", "K10", "K11", "K12", "K13", "K14", "K15",
  "K18", "K19", "K21", "K23", "K24", "K25", "K26", "K27", "K28", "K29"
];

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
  "Cuti Menikah (3 Hari)",
  "Cuti Menikahkan/Khitan/Baptis Anak (2 Hari)",
  "Cuti Istri Melahirkan/Keguguran (2 Hari)",
  "Cuti Keluarga Inti Meninggal (2 Hari)",
  "Cuti Anggota Serumah Meninggal (1 Hari)",
  "Cuti Melahirkan (90 Hari)",
  "Cuti Haid (2 Hari)",
  "Cuti Khusus"
];

const CUTI_KHUSUS_QUOTA_MAP = {
  "Cuti Menikah (3 Hari)": 3,
  "Cuti Menikahkan/Khitan/Baptis Anak (2 Hari)": 2,
  "Cuti Istri Melahirkan/Keguguran (2 Hari)": 2,
  "Cuti Keluarga Inti Meninggal (2 Hari)": 2,
  "Cuti Anggota Serumah Meninggal (1 Hari)": 1,
  "Cuti Melahirkan (90 Hari)": 90,
  "Cuti Haid (2 Hari)": 2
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
      const sub = String(subCuti || "Cuti Tahunan").trim();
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
    case "CT": return subCuti === "Cuti Khusus" ? "" : `CT - ${subCuti}`;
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
let allRencana = [];
let allRealisasi = [];
let allApproved = [];
let allSakitItd = [];
let allMutasiRequests = [];
let modalRencanaRows = [];
let modalRealisasiRows = [];
let activeDetailEditRows = [];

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

function parseAllowedMills(millCodeStr) {
  if (!millCodeStr || String(millCodeStr).toUpperCase() === "ALL") return ["ALL"];
  return String(millCodeStr).split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
}

function canAccessMill(user, targetMill) {
  const allowed = parseAllowedMills(user.Mill_Code);
  if (allowed.includes("ALL")) return true;
  return allowed.includes(String(targetMill).toUpperCase());
}

function canAccessDept(user, targetDept) {
  if (!user.Department || String(user.Department).toUpperCase() === "ALL") {
    if (isPersonaliaUser(user) && String(user.Role || "").toLowerCase() !== "admin" && String(user.Role || "").toLowerCase() !== "payroll") {
      return String(targetDept || "").trim().toUpperCase() === "KANTOR";
    }
    return true;
  }
  if (user.Role === "KTU" || user.Role === "MM" || user.Role === "Askep" || user.Role === "Payroll") return true;
  return String(user.Department).toUpperCase() === String(targetDept).toUpperCase();
}

function isPersonaliaUser(user) {
  if (!user) return false;
  const role = String(user.Role || "").trim().toLowerCase();
  const jab = String(user.Jabatan_Spesifik || "").trim().toLowerCase();
  const pos = String(user.Position || "").trim().toLowerCase();
  if (role === "admin" || role === "payroll") return true;
  return (
    role.includes("personalia") ||
    jab.includes("personalia") ||
    pos.includes("personalia") ||
    (role === "pj" && String(user.Department || "").trim().toUpperCase() === "KANTOR")
  );
}

function canAccessSakitItd(user) {
  if (!user) return false;
  return isPersonaliaUser(user) || user.Role === "KTU" || user.Role === "Admin" || user.Role === "Payroll";
}

function canExportApprovedPdf(user) {
  return !!user;
}

function canExportApprovedExcel(user) {
  if (!user) return false;
  return ["Admin", "Payroll", "KTU", "MM"].includes(user.Role) || isPersonaliaUser(user);
}
function canExportHrmsTxt(user) {
  if (!user) return false;
  return user.Role === "Admin" || user.Role === "Payroll";
}

// =========================================================================
// 4. SINKRONISASI OTOMATIS DATA_MASTER & USERS KE REALTIME DATABASE
// =========================================================================
window.syncFromGoogleSheets = async function (showAlert = false) {
  if (!GOOGLE_SHEETS_WEBHOOK_URL || !GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    if (showAlert) alert("URL Google Apps Script (/exec) belum diisi!");
    return false;
  }

  try {
    const res = await fetch(`${GOOGLE_SHEETS_WEBHOOK_URL}?action=all`);
    const json = await res.json();

    if (json.status === "OK") {
      const usersObj = {};
      const masterObj = {};
      let countUsers = 0;
      let countMaster = 0;

      if (Array.isArray(json.Users)) {
        json.Users.forEach(u => {
          const uid = String(u.User_ID || "").trim();
          if (uid) {
            usersObj[sanitizeKey(uid)] = {
              User_ID: uid,
              Nama_Lengkap: String(u.Nama_Lengkap || "").trim(),
              Password: String(u.Password || "123").trim(),
              Role: String(u.Role || "").trim(),
              Jabatan_Spesifik: String(u.Jabatan_Spesifik || "").trim(),
              Mill_Code: String(u.Mill_Code || "").trim().toUpperCase(),
              Department: String(u.Department || "").trim().toUpperCase(),
              Status_Aktif: String(u.Status_Aktif || "Aktif").trim()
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

      if (countUsers > 0) await set(ref(db, "Users"), usersObj);
      if (countMaster > 0) await set(ref(db, "Data_Master"), masterObj);

      await loadMasterEmployees();
      if (isPersonaliaUser(currentUser)) renderMasterKaryawanTable();
      if (currentUser?.Role === "Admin" || currentUser?.Role === "Payroll") {
        await loadAdminUsersAndSessions();
      }

      if (showAlert) {
        alert(`Sinkronisasi Google Sheets Berhasil!\n• ${countUsers} Akun Users diperbarui\n• ${countMaster} Karyawan Data_Master diperbarui`);
      }
      return true;
    }
  } catch (err) {
    console.warn("Gagal sinkronisasi dari Google Sheets:", err);
    if (showAlert) alert("Gagal menarik data dari Google Sheets: " + err.message);
  }
  return false;
};


// ============================================================
// 5. LOGIN, AUTO-RESTORE SAAT REFRESH, & UBAH PASSWORD SENDIRI
// ============================================================
async function restoreSession() {
  const saved = localStorage.getItem("sppl_v6_user");
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.User_ID) {
        const sessRef = ref(db, `Active_Sessions/${sanitizeKey(parsed.User_ID)}`);
        const sessSnap = await get(sessRef);

        if (sessSnap.exists()) {
          const sessData = sessSnap.val();
          if (sessData.Device_ID && sessData.Device_ID !== DEVICE_ID) {
            localStorage.removeItem("sppl_v6_user");
            alert("Sesi Anda telah diambil alih oleh perangkat lain atau di-reset oleh Admin / Payroll.");
          } else {
            currentUser = parsed;
            await initDashboard();
            return;
          }
        } else {
          localStorage.removeItem("sppl_v6_user");
        }
      }
    } catch (e) {
      console.warn("Gagal memulihkan sesi:", e);
    }
  }

  currentUser = null;
  document.getElementById("login-screen")?.classList.remove("hidden");
  document.getElementById("app-shell")?.classList.add("hidden");
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", restoreSession);
} else {
  restoreSession();
}

document.getElementById("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const userId = document.getElementById("login-userid").value.trim();
  const password = document.getElementById("login-password").value.trim();
  const btn = document.getElementById("btn-login");
  const errBox = document.getElementById("login-error");
  if (errBox) errBox.classList.add("hidden");

  btn.disabled = true;
  btn.innerText = "Menyinkronkan & Verifikasi...";

  try {
    const safeUid = sanitizeKey(userId);
    let userSnap = await get(ref(db, `Users/${safeUid}`));

    if (!userSnap.exists()) {
      await window.syncFromGoogleSheets(false);
      userSnap = await get(ref(db, `Users/${safeUid}`));
    }

    if (!userSnap.exists()) {
      showLoginError(`User ID "${userId}" tidak ditemukan! Periksa kembali penulisan User ID Anda.`);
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
    if (sessionSnap.exists()) {
      const sVal = sessionSnap.val();
    
      if (sVal.Device_ID && sVal.Device_ID !== DEVICE_ID) {
        showLoginError(`Akun ${userId} sedang aktif di perangkat lain (${sVal.Device_ID}). Hubungi Admin atau Payroll untuk Kick Sesi.`);
        return;
      }
    }

    await set(sessionRef, {
      User_ID: userId,
      Nama_Lengkap: userData.Nama_Lengkap,
      Device_ID: DEVICE_ID,
      Status: "ACTIVE",
      Login_At: new Date().toISOString()
    });

    currentUser = { User_ID: userId, ...userData };
    localStorage.setItem("sppl_v6_user", JSON.stringify(currentUser));
    await initDashboard();
  } catch (err) {
    console.error(err);
    showLoginError("Gagal terhubung ke server: " + err.message);
  } finally {
    btn.disabled = false;
    btn.innerText = "Masuk ke Portal";
  }
});

async function performLogout() {
  if (currentUser) {
    try {
      await remove(ref(db, `Active_Sessions/${sanitizeKey(currentUser.User_ID)}`));
    } catch (e) {
      console.warn(e);
    }
  }
  localStorage.removeItem("sppl_v6_user");
  currentUser = null;
  document.getElementById("app-shell")?.classList.add("hidden");
  document.getElementById("login-screen")?.classList.remove("hidden");
}

document.getElementById("btn-logout")?.addEventListener("click", performLogout);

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
  localStorage.setItem("sppl_v6_user", JSON.stringify(currentUser));

  window.closeModal("modal-change-password");
  alert("Password Anda berhasil diubah dan otomatis diperbarui di Google Sheets!");
});

async function updatePasswordEverywhere(targetUserId, newPassword) {
  await update(ref(db, `Users/${sanitizeKey(targetUserId)}`), {
    Password: String(newPassword)
  });

  if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "updatePassword",
        userId: targetUserId,
        newPassword: String(newPassword)
      })
    }).catch(err => console.warn("Gagal update password ke Sheets:", err));
  }
}

// =========================================================================
// 6. INISIALISASI DASHBOARD SESUAI ROLE & WILAYAH
// =========================================================================
async function initDashboard() {
  document.getElementById("login-screen")?.classList.add("hidden");
  document.getElementById("app-shell")?.classList.remove("hidden");

  const setText = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
  setText("user-display-name", currentUser.Nama_Lengkap);
  setText("user-display-wilayah", `${currentUser.Mill_Code} • ${currentUser.Department}`);
  setText("user-badge-role", currentUser.Role);
  setText("user-display-jabatan", `${currentUser.User_ID} — ${currentUser.Jabatan_Spesifik || currentUser.Role}`);

  const isAdmin = currentUser.Role === "Admin";
  const isPayroll = currentUser.Role === "Payroll";
  const isAdminOrPayroll = isAdmin || isPayroll;
  const isPersonalia = isPersonaliaUser(currentUser);
  const canSakitItd = canAccessSakitItd(currentUser);
  const canCreate = ["PJ", "Admin"].includes(currentUser.Role);
  const canPdf = canExportApprovedPdf(currentUser);
  const canExcel = canExportApprovedExcel(currentUser);
  const canTxt = canExportHrmsTxt(currentUser);

  document.querySelectorAll(".admin-only").forEach(el => el.classList.toggle("hidden", !isAdmin));
  document.querySelectorAll(".admin-or-payroll-only").forEach(el => el.classList.toggle("hidden", !isAdminOrPayroll));
  document.querySelectorAll(".personalia-only").forEach(el => el.classList.toggle("hidden", !isPersonalia));
  document.querySelectorAll(".sakit-itd-only").forEach(el => el.classList.toggle("hidden", !canSakitItd));
  document.querySelectorAll(".payroll-admin-txt-only").forEach(el => el.classList.toggle("hidden", !canTxt));

  document.querySelector('[data-view="view-rencana"]')?.classList.remove("hidden");
  document.querySelector('[data-view="view-realisasi"]')?.classList.toggle("hidden", isPayroll);
  document.querySelector('[data-view="view-approved"]')?.classList.remove("hidden");

  document.getElementById("btn-open-rencana")?.classList.toggle("hidden", !canCreate);
  document.getElementById("btn-open-realisasi")?.classList.toggle("hidden", !canCreate);
  document.getElementById("btn-export-pdf")?.classList.toggle("hidden", !canPdf);
  document.getElementById("btn-export-excel")?.classList.toggle("hidden", !canExcel);

  window.switchView("view-rencana");

  const today = getTodayStr();
  ["filter-rencana-date", "filter-realisasi-date", "filter-approved-date", "filter-sakit-date"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = today;
  });

  if (isPersonalia) {
    initMasterKaryawanForm();
    initMutasiKaryawanForm();
  }

  await loadMasterEmployees();
  if (masterEmployees.length === 0) {
    await window.syncFromGoogleSheets(false);
  }
  await refreshAllData();
}

async function loadMasterEmployees() {
  const snap = await get(ref(db, "Data_Master"));
  masterEmployees = [];
  if (snap.exists()) {
    const val = snap.val();
    Object.keys(val).forEach(k => {
      const data = val[k];
      const resolvedDept = resolveDepartmentFromCode(data.Code, data.Department);
      masterEmployees.push({ id: k, ...data, Department: resolvedDept });
    });
  }
  if (isPersonaliaUser(currentUser)) {
    renderMasterKaryawanTable();
    populateMutasiPositionsDropdown();
    populateNewEmployeePositionsDatalist();
  }
}

window.refreshAllData = async function () {
  const [planSnap, reaSnap, appSnap, sakitSnap, mutasiSnap] = await Promise.all([
    get(ref(db, "Rencana_Lembur")),
    get(ref(db, "Realisasi_Lembur")),
    get(ref(db, "Approved_SPPL")),
    get(ref(db, "Dokumen_Sakit_ITD")),
    get(ref(db, "Mutasi_Requests"))
  ]);

  allRencana = planSnap.exists() ? Object.values(planSnap.val()) : [];
  allRealisasi = reaSnap.exists() ? Object.values(reaSnap.val()) : [];
  allApproved = appSnap.exists() ? Object.values(appSnap.val()) : [];
  allSakitItd = sakitSnap.exists() ? Object.values(sakitSnap.val()) : [];
  allMutasiRequests = mutasiSnap.exists() ? Object.values(mutasiSnap.val()) : [];

  updateNotifPanel();
  window.renderRencanaList();
  window.renderRealisasiList();
  window.renderApprovedTable();
  window.renderSakitItdDashboard();
  window.renderMutasiApprovalTable();

  if (currentUser?.Role === "Admin" || currentUser?.Role === "Payroll") {
    await loadAdminUsersAndSessions();
  }
};

// =========================================================================
// 6B. PANEL NOTIFIKASI LONCENG (TERBARU DI ATAS, TERMASUK MUTASI LINTAS WILAYAH)
// =========================================================================
function updateNotifPanel() {
  const role = currentUser.Role;
  const notifItems = [];

  const isMyActionTurn = (st) => {
    if (role === "Asisten" && st === "Pending Asisten") return true;
    if (role === "KTU" && st === "Pending KTU") return true;
    if ((role === "MM" || role === "Askep") && st === "Pending MM") return true;
    if (role === "Admin" && String(st).startsWith("Pending")) return true;
    return false;
  };

  // 1. Notifikasi Rencana Lembur
  allRencana.forEach(r => {
    if (!canAccessMill(currentUser, r.Mill_Code) || !canAccessDept(currentUser, r.Department)) return;
    const sortTime = r.Updated_At || r.Created_At || "";

    if (role === "PJ") {
      if (r.Created_By === currentUser.User_ID) {
        const hasRealisasi = allRealisasi.some(rea => rea.ID_Rencana === r.ID_Rencana && !String(rea.Status_Realisasi || "").startsWith("Rejected"));
        if (r.Status_Rencana === "Approved MM" && !hasRealisasi) {
          notifItems.push({
            sortTime,
            type: "RENCANA",
            id: r.ID_Rencana,
            final: false,
            title: `✅ Rencana Siap Realisasi (${r.ID_Rencana})`,
            desc: `${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur} • Segera input Realisasi`
          });
        } else if (String(r.Status_Rencana || "").startsWith("Rejected")) {
          notifItems.push({
            sortTime,
            type: "RENCANA",
            id: r.ID_Rencana,
            final: false,
            title: `❌ Rencana Ditolak (${r.ID_Rencana})`,
            desc: `${r.Reject_Reason || "Perlu perbaikan pengajuan"}`
          });
        }
      }
    } else if (isMyActionTurn(r.Status_Rencana)) {
      notifItems.push({
        sortTime,
        type: "RENCANA",
        id: r.ID_Rencana,
        final: false,
        title: `📋 Rencana Menunggu Approval (${r.Status_Rencana})`,
        desc: `Dari ${r.Created_By_Name || r.Created_By} • ${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur}`
      });
    }
  });

  // 2. Notifikasi Realisasi Lembur
  allRealisasi.forEach(r => {
    if (!canAccessMill(currentUser, r.Mill_Code) || !canAccessDept(currentUser, r.Department)) return;
    const sortTime = r.Updated_At || r.Created_At || "";

    if (role === "PJ") {
      if (r.Created_By === currentUser.User_ID && String(r.Status_Realisasi || "").startsWith("Rejected")) {
        notifItems.push({
          sortTime,
          type: "REALISASI",
          id: r.ID_Realisasi,
          final: false,
          title: `❌ Realisasi Ditolak (${r.ID_Realisasi})`,
          desc: `${r.Reject_Reason || "Perlu input ulang Realisasi"}`
        });
      }
    } else if (isMyActionTurn(r.Status_Realisasi)) {
      notifItems.push({
        sortTime,
        type: "REALISASI",
        id: r.ID_Realisasi,
        final: false,
        title: `⏱️ Realisasi Menunggu Approval (${r.Status_Realisasi})`,
        desc: `Ref ${r.ID_Rencana} • ${r.Mill_Code} (${r.Department}) • Tgl ${r.Tanggal_Lembur}`
      });
    }
  });

  // 3. Notifikasi Sakit, ITD & Cuti (Untuk Personalia & KTU)
  allSakitItd.forEach(s => {
    if (!canAccessMill(currentUser, s.Mill_Code)) return;
    const sortTime = s.Updated_At || s.Created_At || "";
    if (isPersonaliaUser(currentUser) && (s.Status_Verifikasi === "Wajib Attachment Dokumen" || s.Status_Verifikasi === "Rejected KTU")) {
      notifItems.push({
        sortTime,
        type: "SAKIT_ITD",
        id: s.ID_Dokumen,
        final: false,
        title: `🏥 Wajib Upload Bukti ${s.Status_Kerja} — ${s.Nama_Karyawan}`,
        desc: `${s.Mill_Code} (${s.Department}) • Tgl ${s.Tanggal_Lembur} • Status: ${s.Status_Verifikasi}`
      });
    } else if ((role === "KTU" || role === "Admin") && s.Status_Verifikasi === "Pending Approval KTU") {
      notifItems.push({
        sortTime,
        type: "SAKIT_ITD",
        id: s.ID_Dokumen,
        final: false,
        title: `🏥 Approval Surat ${s.Status_Kerja} Menunggu KTU — ${s.Nama_Karyawan}`,
        desc: `${s.Mill_Code} (${s.Department}) • Tgl ${s.Tanggal_Lembur}`
      });
    }
  });

  // 4. Notifikasi Pengajuan Mutasi Lintas Wilayah (Untuk Payroll & Admin)
  if (role === "Payroll" || role === "Admin") {
    allMutasiRequests.forEach(m => {
      if (m.Status_Mutasi !== "Pending Payroll/Admin") return;
      if (!canAccessMill(currentUser, m.Mill_Tujuan) && !canAccessMill(currentUser, m.Mill_Asal)) return;
      notifItems.push({
        sortTime: m.Created_At || "",
        type: "MUTASI",
        id: m.ID_Mutasi,
        final: false,
        title: `🔄 Permintaan Approval Mutasi (${m.Nama_Karyawan})`,
        desc: `${m.EmployeeNo} • ${m.Mill_Asal} → ${m.Mill_Tujuan} (${m.Department_Tujuan}) • Oleh ${m.Requested_By_Name || m.Requested_By}`
      });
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
    if (n.type === "SAKIT_ITD") {
      clickAction = `document.getElementById('notif-dropdown').classList.add('hidden'); switchView('view-sakit-itd');`;
    } else if (n.type === "MUTASI") {
      clickAction = `document.getElementById('notif-dropdown').classList.add('hidden'); switchView('view-admin');`;
    }
    return `
      <div class="notif-item ${n.final ? "notif-item-final" : ""}" onclick="${clickAction}">
        <div class="notif-item-title">${n.title}</div>
        <div class="notif-item-desc">${n.desc}</div>
      </div>
    `;
  }).join("");
}

function buildApprovalChainSummary(plan, rea) {
  const parts = [];
  const src = rea || plan;
  if (!src) return "-";
  parts.push(`Diajukan (PJ): ${src.Created_By || "-"}`);
  if (src.Approved_Asisten_By) parts.push(`Asisten: ${src.Approved_Asisten_By}`);
  if (src.Approved_KTU_By) parts.push(`KTU: ${src.Approved_KTU_By}`);
  if (src.Approved_MM_By) parts.push(`MM/Askep: ${src.Approved_MM_By}`);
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
    const canDeleteId = currentUser.Role === "Admin" ||
      (currentUser.Role === "PJ" && item.Created_By === currentUser.User_ID && item.Status_Rencana === initialSt && !linkedRea);

    const isPayrollOrAdmin = currentUser.Role === "Payroll" || currentUser.Role === "Admin";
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
  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  if (!plan) return;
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
  const role = String(currentUser?.Role || "").trim();
  if (role !== "Payroll" && role !== "Admin") {
    alert("Akses ditolak. Hanya akun Payroll atau Admin yang dapat membuka atau mengunci Lock Revisi.");
    return;
  }

  const plan = allRencana.find(x => x.ID_Rencana === idRencana);
  if (!plan) return;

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
    stepMmDone ? `Disetujui oleh ${plan.Approved_MM_By || "MM/Askep"} (${plan.Approved_MM_At_Time || "-"}) — Siap Realisasi` : "Menunggu persetujuan MM / Askep"
  );

  stepsHtml += renderLine(reaDone);
  stepsHtml += renderNode(
    reaDone,
    "Realisasi & Final Approved SPPL",
    linkedRea
      ? `${linkedRea.ID_Realisasi} — Status: ${linkedRea.Status_Realisasi}${linkedRea.Approved_MM_By ? ` (Final oleh ${linkedRea.Approved_MM_By})` : ""}`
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
  const availableMills = allowedMills.includes("ALL") ? ALL_20_MILLS : allowedMills;

  millSel.innerHTML = availableMills.map(m => `<option value="${m}">${m}</option>`).join("");
  millSel.disabled = availableMills.length === 1;

  window.onRencanaWilayahChange = function () {
    const isPersonaliaNonAdmin = isPersonaliaUser(currentUser) && String(currentUser.Role || "").toLowerCase() !== "admin";
    const isAllDept = !isPersonaliaNonAdmin && String(currentUser.Department || "").toUpperCase() === "ALL";
    const availableDepts = isPersonaliaNonAdmin
      ? ["KANTOR"]
      : (isAllDept ? ALL_8_DEPARTMENTS : [String(currentUser.Department || "KANTOR").toUpperCase()]);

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
      Detail_Rencana_Pekerjaan: ""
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
  const row = modalRencanaRows[idx];
  if (!row) return;

  const tglRef = document.getElementById("rencana-tanggal")?.value || getTodayStr();
  const spInfo = getEmployeeSpAndLockStatus(row.EmployeeNo, tglRef);

  if (newStatus === "LEMBUR" && spInfo.isOvertimeLocked) {
    alert(
      `⛔ AKSES LEMBUR TERKUNCI!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Status Sanksi: ${spInfo.activeLock.spLabel} (Kejadian Mangkir: ${formatDateDDMMYYYY(spInfo.activeLock.eventIso)})\n` +
      `Masa Kunci Lembur: ${formatDateDDMMYYYY(spInfo.activeLock.lockStartIso)} s/d ${formatDateDDMMYYYY(spInfo.activeLock.lockEndIso)}\n` +
      `Sisa Waktu Kunci: ${spInfo.remainingLockDays} hari lagi.\n\n` +
      `Karyawan hanya dapat dipilih HK atau status ketidakhadiran lainnya.`
    );
    row.Status_Kerja = "HK";
    renderRencanaModalRows();
    return;
  }

  row.Status_Kerja = newStatus;

  const q = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRef);
  if (newStatus === "CT") {
    if (!q.hasTmk) {
      alert(`⚠️ PERINGATAN: Data TMK ${row.Nama_Karyawan} (${row.EmployeeNo}) belum terisi di Data_Master!`);
    } else if (!q.eligibleCt) {
      alert(`⚠️ PERINGATAN: ${row.Nama_Karyawan} belum genap masa kerja 1 tahun (TMK: ${q.tmkStr}). Kuota Cuti Tahunan masih 0 hari!`);
    } else if (q.ctRemaining <= 0) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota Cuti Tahunan (CT) ${row.Nama_Karyawan} sudah 0 hari (Terpakai ${q.ctUsed}/${q.ctBudget} hari pada periode ${q.periodLabel})!`);
    }
  } else if (newStatus === "ITD") {
    if (q.itdRemaining <= 0) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota ITD ${row.Nama_Karyawan} sudah 0 hari (Terpakai ${q.itdUsed}/${q.itdBudget} hari pada periode ${q.periodLabel})!`);
    }
  } else if (newStatus === "M") {
    const spLevel = spInfo.nextSpLabelOnRef;
    row.SP_Level = spLevel;
    const prevNote = spInfo.activeSp6Months
      ? `\nRiwayat Aktif: ${spInfo.activeSp6Months.spLabel} tgl ${formatDateDDMMYYYY(spInfo.activeSp6Months.eventIso)} (masih berlaku 6 bln s/d ${formatDateDDMMYYYY(spInfo.activeSp6Months.validUntilIso)}).`
      : "";
    alert(
      `⚠️ PERINGATAN MANGKIR (M) — WAJIB LAMPIRKAN ${spLevel}!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})${prevNote}\n` +
      `Sanksi Otomatis: Kunci lembur selama ${spInfo.nextSpLevelOnRef} bulan setelah disetujui.`
    );
  }

  if (newStatus === "LEMBUR") {
    row.Jam_Mulai_Rencana = "";
    row.Jam_Selesai_Rencana = "";
    row.Total_Jam_Rencana = "00:00";
    row.SP_Level = "";
    if (["CT -", "S -", "ITD -", "P1 -", "M -"].some(pref => String(row.Detail_Rencana_Pekerjaan || "").startsWith(pref))) {
      row.Detail_Rencana_Pekerjaan = "";
    }
  } else {
    row.Jam_Mulai_Rencana = "00:00";
    row.Jam_Selesai_Rencana = "00:00";
    row.Total_Jam_Rencana = "00:00";
    if (newStatus === "CT" && !row.Sub_Cuti) row.Sub_Cuti = "Cuti Tahunan";
    if (newStatus !== "M") row.SP_Level = "";
    if (newStatus !== "HK") {
      row.Detail_Rencana_Pekerjaan = getDefaultDescByStatus(newStatus, row.Sub_Cuti, row.SP_Level || spInfo.nextSpLabelOnRef);
    } else if (["CT -", "S -", "ITD -", "P1 -", "M -"].some(pref => String(row.Detail_Rencana_Pekerjaan || "").startsWith(pref))) {
      row.Detail_Rencana_Pekerjaan = "";
    }
  }
  renderRencanaModalRows();
};

window.changeRencanaSubCuti = function (idx, subVal) {
  const row = modalRencanaRows[idx];
  if (!row) return;
  row.Sub_Cuti = subVal;
  if (subVal === "Cuti Tahunan") {
    const tglRef = document.getElementById("rencana-tanggal")?.value || getTodayStr();
    const q = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRef);
    if (!q.eligibleCt || q.ctRemaining <= 0) {
      alert(`⚠️ PERINGATAN: Sisa kuota Cuti Tahunan ${row.Nama_Karyawan} adalah ${q.ctRemaining} hari (TMK: ${q.tmkStr}).`);
    }
  }
  row.Detail_Rencana_Pekerjaan = getDefaultDescByStatus("CT", subVal);
  renderRencanaModalRows();
};

// UPDATE DETAIL PEKERJAAN RENCANA
// Agar input HTML dapat mengakses data dalam module app.js
window.updateRencanaDetail = function (idx, value) {
  const row = modalRencanaRows[Number(idx)];

  if (!row) return;

  row.Detail_Rencana_Pekerjaan = value;
};

function renderRencanaModalRows() {
  const tbody = document.getElementById("rencana-detail-tbody");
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

const subCutiOptionsHtml = CUTI_SUB_OPTIONS.map(c =>
  `<option value="${c}" ${c === row.Sub_Cuti ? "selected" : ""}>${c}</option>`
).join("");

const subCutiDesktopHtml = isCuti ? `
  <select class="rencana-subcuti-desktop"
    style="width:100%;background:#fef3c7;border-color:#f59e0b;font-weight:600;color:#78350f;font-size:0.78rem;"
    onchange="changeRencanaSubCuti(${idx}, this.value)">
    ${subCutiOptionsHtml}
  </select>
` : "";

const subCutiMobileHtml = isCuti ? `
  <div class="rencana-subcuti-mobile-wrap">
    <span>JENIS CUTI</span>
    <select class="rencana-subcuti-mobile"
      onchange="changeRencanaSubCuti(${idx}, this.value)">
      ${subCutiOptionsHtml}
    </select>
  </div>
` : "";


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
  <td class="rencana-quota-desktop"
      style="background:${isCuti ? "#fffbeb" : (isItd && q.itdRemaining <= 0 ? "#fef2f2" : "transparent")};">

    ${quotaBadgeHtml}
    ${subCutiDesktopHtml}
    ${warnBannerHtml}
    ${mangkirBanner}

  </td>
`;



    let descPlaceholder = "Wajib isi keterangan kerja...";
    if (row.Status_Kerja === "LEMBUR") descPlaceholder = "Wajib isi uraian pekerjaan lembur...";
    else if (isCuti && row.Sub_Cuti === "Cuti Khusus") descPlaceholder = "Wajib isi alasan Cuti Khusus...";

    
const keteranganCellHtml = isDetailEditable
  ? `<input
       type="text"
       class="rencana-desc-input"
       data-idx="${idx}"
       style="min-width:250px;"
       placeholder="${descPlaceholder}"
       value="${safeDesc}"
       oninput="window.updateRencanaDetail(${idx}, this.value)"
     />`
  : `<input
       type="text"
       class="rencana-desc-input"
       data-idx="${idx}"
       style="min-width:250px;background:#f1f5f9;font-weight:600;color:#334155;"
       value="${safeDesc}"
       readonly
     />`;

    return `
      <tr style="${isLembur ? "background:#eff6ff;" : (isCuti ? "background:#fffdf5;" : (isMangkir ? "background:#fff1f2;" : ""))}">
        <td>${idx + 1}</td>
        <td class="rencana-employee-nik">
  <strong>${row.EmployeeNo}</strong>
  <div class="rencana-quota-mobile">
    ${quotaBadgeHtml}
  </div>
</td>
        <td><strong>${row.Nama_Karyawan}</strong><br><small style="color:#64748b;">${row.Position}</small>${spCountdownBanner}</td>
        
<td class="rencana-status-cell">

  <div class="rencana-status-mobile-wrap ${isCuti ? "has-subcuti" : ""}">

    <div class="rencana-status-field">
      <span class="rencana-mobile-field-label">
        STATUS KEHADIRAN
      </span>

      <select
        style="width:100%;font-weight:600;"
        onchange="changeRencanaStatusKerja(${idx}, this.value)">
        ${statusOpts}
      </select>
    </div>

    ${subCutiMobileHtml}

  </div>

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
  if (modalRencanaRows.length === 0) {
    alert("Tidak ada karyawan aktif pada departemen ini!");
    return;
  }

  document.querySelectorAll(".rencana-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && modalRencanaRows[i]) {
      modalRencanaRows[i].Detail_Rencana_Pekerjaan = inp.value.trim();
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
  if (currentUser?.Role !== "Payroll" && currentUser?.Role !== "Admin") {
    alert("Hanya Payroll atau Admin yang dapat membuka kunci Realisasi terlambat.");
    return;
  }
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

  const canView = ["PJ", "Payroll", "Admin"].includes(currentUser.Role);
  if (!canView) {
    sec.classList.add("hidden");
    return;
  }

  const isAllDept = String(currentUser.Department || "").toUpperCase() === "ALL" || currentUser.Role === "Payroll";
  const readyPlans = allRencana
    .filter(p =>
      p.Status_Rencana === "Approved MM" &&
      canAccessMill(currentUser, p.Mill_Code) &&
      (isAllDept || String(p.Department).toUpperCase() === String(currentUser.Department || "").toUpperCase()) &&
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
    const isLockedForPj = isLate && !isUnlocked && currentUser.Role === "PJ";
    const canUnlockBtn = isLate && !isUnlocked && (currentUser.Role === "Payroll" || currentUser.Role === "Admin");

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
  const sel = document.getElementById("realisasi-pilih-rencana");
  const isAllDept = String(currentUser.Department || "").toUpperCase() === "ALL";
  const eligible = allRencana.filter(p =>
    p.Status_Rencana === "Approved MM" &&
    canAccessMill(currentUser, p.Mill_Code) &&
    (isAllDept || String(p.Department).toUpperCase() === String(currentUser.Department || "KANTOR").toUpperCase())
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
      ${isOlahShiftNphDept(item.Department) ? `<p style="margin:4px 0;font-size:12px;color:#0369a1;"><strong>Olah:</strong> ${item.Jam_Mulai_Olah}-${item.Jam_Selesai_Olah} (${item.Jam_Operasional}) | <strong>Shift:</strong> ${item.Jam_Mulai_Shift}-${item.Jam_Selesai_Shift} | <strong>NPH:</strong> ${item.Status_NPH} (${item.Total_Jam_NPH})</p>` : ""}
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

  if (latePj && !isUnlocked && currentUser.Role !== "Admin" && currentUser.Role !== "Payroll") {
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

  modalRealisasiRows = (plan.Details || []).map(d => {
    const st = d.Status_Kerja || "LEMBUR";
    const isRejected = d.Row_Approval === "Rejected";
    const isNonLembur = st !== "LEMBUR" || isRejected;
    const latestDesc = String(d.Detail_Rencana_Pekerjaan || getDefaultDescByStatus(st)).trim();
    return {
      ...d,
      Status_Rencana: st,
      Status_Kerja: st,
      Detail_Rencana_Pekerjaan: latestDesc,
      Jam_Mulai_Realisasi: isNonLembur ? "00:00" : d.Jam_Mulai_Rencana,
      Jam_Selesai_Realisasi: isNonLembur ? "00:00" : d.Jam_Selesai_Rencana,
      Total_Jam_Realisasi: isNonLembur ? "00:00" : d.Total_Jam_Rencana,
      Detail_Realisasi_Pekerjaan: isRejected ? "Ditolak pada Rencana" : latestDesc,
      Row_Approval: isRejected ? "Rejected" : "Pending"
    };
  });

  renderRealisasiModalRows();
}

window.onRealisasiStatusChange = function (idx, newStatus) {
  const row = modalRealisasiRows[idx];
  if (!row) return;

  if (!row.Status_Rencana) {
    row.Status_Rencana = row.Status_Kerja || "LEMBUR";
  }

  const nextSt = String(newStatus || "LEMBUR").toUpperCase();
  const tglRea = document.getElementById("realisasi-tanggal")?.value || getTodayStr();
  const spInfo = getEmployeeSpAndLockStatus(row.EmployeeNo, tglRea);

  if (nextSt === "LEMBUR" && spInfo.isOvertimeLocked) {
    alert(
      `⛔ AKSES LEMBUR TERKUNCI!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Status Sanksi: ${spInfo.activeLock.spLabel} • Sisa Kunci: ${spInfo.remainingLockDays} hari (s/d ${formatDateDDMMYYYY(spInfo.activeLock.lockEndIso)}).`
    );
    row.Status_Kerja = "HK";
    renderRealisasiModalRows();
    return;
  }

  row.Status_Kerja = nextSt;
  const qRea = getEmployeeLeaveQuotaSummary(row.EmployeeNo, tglRea);

  if (nextSt === "CT") {
    row.Sub_Cuti = row.Sub_Cuti || "Cuti Tahunan";
    row.SP_Level = "";
    if (row.Sub_Cuti === "Cuti Tahunan" && (!qRea.eligibleCt || qRea.ctRemaining <= 0)) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota Cuti Tahunan ${row.Nama_Karyawan} sudah 0 hari (TMK: ${qRea.tmkStr})!`);
    }
  } else if (nextSt === "M") {
    row.Sub_Cuti = "";
    row.SP_Level = spInfo.nextSpLabelOnRef;
    alert(
      `⚠️ PERINGATAN MANGKIR (M) — WAJIB LAMPIRKAN ${row.SP_Level}!\n\n` +
      `Karyawan: ${row.Nama_Karyawan} (${row.EmployeeNo})\n` +
      `Kunci lembur otomatis selama ${spInfo.nextSpLevelOnRef} bulan setelah disetujui.`
    );
  } else {
    row.Sub_Cuti = "";
    row.SP_Level = "";
    if (nextSt === "ITD" && qRea.itdRemaining <= 0) {
      alert(`⚠️ PERINGATAN SALDO HABIS: Kuota ITD ${row.Nama_Karyawan} sudah 0 hari (TMK: ${qRea.tmkStr})!`);
    }
  }

  if (nextSt !== "LEMBUR") {
    row.Jam_Mulai_Realisasi = "00:00";
    row.Jam_Selesai_Realisasi = "00:00";
    row.Total_Jam_Realisasi = "00:00";

    const defaultDesc = nextSt === "HK"
      ? "Batal lembur - Kerja normal (HK)"
      : `Batal lembur - ${getDefaultDescByStatus(nextSt, row.Sub_Cuti, row.SP_Level || spInfo.nextSpLabelOnRef) || nextSt}`;
    row.Detail_Realisasi_Pekerjaan = defaultDesc;
  } else {
    if (row.Jam_Mulai_Realisasi === "00:00") row.Jam_Mulai_Realisasi = row.Jam_Mulai_Rencana !== "00:00" ? row.Jam_Mulai_Rencana : "";
    if (row.Jam_Selesai_Realisasi === "00:00") row.Jam_Selesai_Realisasi = row.Jam_Selesai_Rencana !== "00:00" ? row.Jam_Selesai_Rencana : "";
    if (String(row.Detail_Realisasi_Pekerjaan || "").startsWith("Batal lembur -")) {
      row.Detail_Realisasi_Pekerjaan = row.Detail_Rencana_Pekerjaan || "";
    }
  }

  renderRealisasiModalRows();
};

window.onRealisasiSubCutiChange = function (idx, newSub) {
  const row = modalRealisasiRows[idx];
  if (!row) return;
  row.Sub_Cuti = newSub;
  if (newSub !== "Cuti Khusus") {
    row.Detail_Realisasi_Pekerjaan = `Batal lembur - ${getDefaultDescByStatus("CT", newSub)}`;
  } else if (String(row.Detail_Realisasi_Pekerjaan || "").startsWith("Batal lembur -")) {
    row.Detail_Realisasi_Pekerjaan = "";
  }
  renderRealisasiModalRows();
};

function renderRealisasiModalRows() {
  const tbody = document.getElementById("realisasi-detail-tbody");
  if (!tbody) return;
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

    const subCutiHtml = st === "CT"
      ? `<select style="display:block;width:100%;max-width:210px;margin-top:5px;padding:4px 6px;font-size:0.8rem;" onchange="onRealisasiSubCutiChange(${idx}, this.value)">
          ${CUTI_SUB_OPTIONS.map(c => `<option value="${c}" ${(r.Sub_Cuti || "Cuti Tahunan") === c ? "selected" : ""}>${c}</option>`).join("")}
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
      <td>${r.Nama_Karyawan} <small style="color:#64748b;">(${r.Code || "-"})</small>${spBadgeRea}</td>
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
        <td><strong>${r.Total_Jam_Realisasi}</strong></td>
        <td>
          <input type="text"
            value="${safeDesc}"
            ${isDetailEditable ? "required placeholder='Wajib isi detail pekerjaan aktual...'" : "placeholder='Keterangan status / alasan batal...'"}
            style="width:100%;min-width:190px;${!isDetailEditable ? "background:#f8fafc;" : ""}"
            oninput="modalRealisasiRows[${idx}].Detail_Realisasi_Pekerjaan = this.value" />
        </td>
      </tr>
    `;
  }).join("");
}

window.updateReaTime = function (idx, field, val) {
  modalRealisasiRows[idx][field] = val;
  modalRealisasiRows[idx].Total_Jam_Realisasi = calcDurationHHMM(
    modalRealisasiRows[idx].Jam_Mulai_Realisasi,
    modalRealisasiRows[idx].Jam_Selesai_Realisasi
  );
  renderRealisasiModalRows();
};

document.getElementById("form-realisasi")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const idPlan = document.getElementById("realisasi-pilih-rencana").value;
  const plan = allRencana.find(p => p.ID_Rencana === idPlan);
  if (!plan) return;

  const isOlah = isOlahShiftNphDept(plan.Department);
  const hasBdDept = isBreakdownDept(plan.Department);
  const mOlah = document.getElementById("rea-mulai-olah").value;
  const sOlah = document.getElementById("rea-selesai-olah").value;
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
// 9. MODAL DETAIL: APPROVE & REJECT PER BARIS, APPROVE 00:00 & SINKRON REVISI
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

  const olahMulai = normalizeHHMM(document.getElementById("rev-olah-mulai")?.value);
  const olahSelesai = normalizeHHMM(document.getElementById("rev-olah-selesai")?.value);
  const totalOlah = calcDur(olahMulai, olahSelesai);

  const shiftMulai = normalizeHHMM(document.getElementById("rev-shift-mulai")?.value);
  const shiftSelesai = normalizeHHMM(document.getElementById("rev-shift-selesai")?.value);
  const totalShift = calcDur(shiftMulai, shiftSelesai);

  const statusNph = document.getElementById("rev-status-nph")?.value || "Tidak Ada NPH";
  const nphMulai = statusNph === "Ada NPH" ? normalizeHHMM(document.getElementById("rev-nph-mulai")?.value) : "00:00";
  const nphSelesai = statusNph === "Ada NPH" ? normalizeHHMM(document.getElementById("rev-nph-selesai")?.value) : "00:00";
  const totalNph = statusNph === "Ada NPH" ? calcDur(nphMulai, nphSelesai) : "00:00";

  const hasBreakDownDept = ["PROSES 1", "PROSES 2", "KCP", "BENGKEL"].includes(String(item.Department || "").toUpperCase());
  const statusBd = hasBreakDownDept ? (document.getElementById("rev-status-bd")?.value || "Tidak Ada Break Down") : (item.Status_Breakdown || "Tidak Ada Break Down");
  const bdMulai = (hasBreakDownDept && statusBd === "Ada Break Down") ? normalizeHHMM(document.getElementById("rev-bd-mulai")?.value) : "00:00";
  const bdSelesai = (hasBreakDownDept && statusBd === "Ada Break Down") ? normalizeHHMM(document.getElementById("rev-bd-selesai")?.value) : "00:00";
  const totalBd = (hasBreakDownDept && statusBd === "Ada Break Down") ? calcDur(bdMulai, bdSelesai) : "00:00";

  const payload = {
    Jam_Olah_Mulai: olahMulai,
    Jam_Olah_Selesai: olahSelesai,
    Total_Jam_Olah: totalOlah,
    Jam_Shift_Mulai: shiftMulai,
    Jam_Shift_Selesai: shiftSelesai,
    Total_Jam_Shift: totalShift,
    Status_NPH: statusNph,
    Jam_Mulai_NPH: nphMulai,
    Jam_Selesai_NPH: nphSelesai,
    Total_Jam_NPH: totalNph,
    Status_Breakdown: statusBd,
    Jam_Mulai_Breakdown: bdMulai,
    Jam_Selesai_Breakdown: bdSelesai,
    Total_Jam_Breakdown: totalBd,
    Updated_At: new Date().toISOString()
  };

  try {
    const dbPath = isPlan ? `Rencana_Lembur/${docId}` : `Realisasi_Lembur/${docId}`;
    await update(ref(db, dbPath), payload);

    if (isPlan) {
      const linkedRea = allRealisasi.find(r => r.ID_Rencana === docId);
      if (linkedRea) {
        await update(ref(db, `Realisasi_Lembur/${linkedRea.ID_Realisasi}`), payload);
      }
    }

    const targetPlanId = isPlan ? docId : (item.ID_Rencana || docId);
    const matchingApproved = allApproved.filter(a => a.ID_Rencana === targetPlanId || a.ID_Realisasi === docId);
    for (const appRow of matchingApproved) {
      await update(ref(db, `Approved_SPPL/${appRow.ID_Approved}`), payload);
    }

    Object.assign(item, payload);
    alert(`Jam Operasional berhasil diperbarui oleh ${currentUser?.Nama_Lengkap || currentUser?.User_ID}!`);
    window.openDetailModal(type, docId);
  } catch (err) {
    console.error("Gagal menyimpan revisi jam operasional:", err);
    alert("Gagal menyimpan revisi jam operasional: " + err.message);
  }
};
window.openDetailModal = function (type, docId) {
  const isPlan = type === "RENCANA";
  const item = isPlan
    ? allRencana.find(x => x.ID_Rencana === docId)
    : allRealisasi.find(x => x.ID_Realisasi === docId);
  if (!item) return;

  const st = isPlan ? item.Status_Rencana : item.Status_Realisasi;
  const role = currentUser.Role;
  const needAsisten = requiresAsistenStep(item.Department);

  const canApproveAsisten = needAsisten && (role === "Asisten" || role === "Admin") && st === "Pending Asisten";
  const canApproveKtu = (role === "KTU" || role === "Admin") && st === "Pending KTU";
  const canApproveMmOrAskep = (role === "MM" || role === "Askep" || role === "Admin") && st === "Pending MM";
  const isApproverAbovePj = canApproveAsisten || canApproveKtu || canApproveMmOrAskep;

  const initialSt = getInitialPendingStatus(item.Department);
  const isOwnDept = String(currentUser.Department || "").toUpperCase() === "ALL" ||
                    String(item.Department).toUpperCase() === String(currentUser.Department).toUpperCase();
  const isUnlockedByPayroll = isPlanRevisionUnlocked(item.ID_Rencana);
  const canPjEdit = ((role === "PJ" && isOwnDept) || role === "Admin") && st === initialSt;
  const canPayrollUnlockedEdit = isUnlockedByPayroll && ((role === "PJ" && isOwnDept) || role === "Payroll" || role === "Admin");

  const isEditable = canPjEdit || canPayrollUnlockedEdit || isApproverAbovePj;
  const asistenLate = !isUnlockedByPayroll && !isPlan && st === "Pending Asisten" && isPastAsistenDeadline(item.Tanggal_Lembur) && role !== "Admin";

  activeDetailEditRows = JSON.parse(JSON.stringify(item.Details || []));
  activeDetailEditRows.forEach(r => {
    if (!r.Row_Approval) r.Row_Approval = "Pending";
  });

  document.getElementById("modal-detail-title").innerText = `${type}: ${docId} — Status: ${st}`;

  const renderDetailEditor = () => {
    const startField = isPlan ? "Jam_Mulai_Rencana" : "Jam_Mulai_Realisasi";
    const endField = isPlan ? "Jam_Selesai_Rencana" : "Jam_Selesai_Realisasi";
    const totalField = isPlan ? "Total_Jam_Rencana" : "Total_Jam_Realisasi";
    const descField = isPlan ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";

    const pendingCount = activeDetailEditRows.filter(r => (r.Row_Approval || "Pending") === "Pending").length;
    const zeroPendingRows = activeDetailEditRows.filter(r =>
      (r.Row_Approval || "Pending") === "Pending" &&
      (String(r[totalField] || "00:00").trim() === "00:00" || String(r[totalField] || "").trim() === "")
    );
    const zeroTotalRows = activeDetailEditRows.filter(r =>
      (r.Row_Approval || "Pending") !== "Rejected" &&
      (String(r[totalField] || "00:00").trim() === "00:00" || String(r[totalField] || "").trim() === "")
    );
    const allZeroChecked = zeroTotalRows.length > 0 && zeroPendingRows.length === 0;

    const rowsHtml = activeDetailEditRows.map((d, i) => {
      const currentDesc = String(d[descField] ?? d.Detail_Rencana_Pekerjaan ?? "");
      d[descField] = currentDesc;
      const safeDesc = escapeHtml(currentDesc);
      const rowStatus = d.Row_Approval || "Pending";
      const rowTotal = String(d[totalField] || "00:00").trim();
      const isZeroRow = rowTotal === "00:00" || rowTotal === "";

      const rowBadgeStyle = rowStatus === "Approved"
        ? "background:#dcfce7;color:#166534;"
        : rowStatus === "Rejected"
          ? "background:#fee2e2;color:#991b1b;"
          : "background:#fef3c7;color:#92400e;";

      const zeroCheckboxHtml = (isApproverAbovePj && isZeroRow && rowStatus !== "Rejected")
        ? `<label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#0369a1;cursor:pointer;margin-right:4px;" title="Centang untuk Approve otomatis baris 00:00">
             <input type="checkbox" ${rowStatus === "Approved" ? "checked" : ""} onchange="toggleZeroRowApproval(${i}, this.checked)" />
             00:00
           </label>`
        : "";

      const rowActionCol = isApproverAbovePj ? `
        <td style="white-space:nowrap;">
          <div style="display:flex;gap:5px;align-items:center;">
            ${zeroCheckboxHtml}
            <button type="button" class="btn btn-sm btn-success" onclick="setDetailRowDecision(${i}, 'Approved')">✅ Approve</button>
            <button type="button" class="btn btn-sm btn-danger" onclick="setDetailRowDecision(${i}, 'Rejected')">❌ Reject</button>
          </div>
          <div style="margin-top:4px;"><span class="role-pill" style="${rowBadgeStyle}">${rowStatus}</span></div>
        </td>
      ` : `<td><span class="role-pill" style="${rowBadgeStyle}">${rowStatus}</span></td>`;

      return `
        <tr style="${rowStatus === "Rejected" ? "background:#fff1f2;" : (rowStatus === "Pending" && isApproverAbovePj ? "background:#fffbeb;" : "")}">
          <td>${i + 1}</td>
          <td><strong>${d.EmployeeNo}</strong></td>
          <td>${d.Nama_Karyawan} <small style="color:#64748b;">(${d.Code || "-"})</small></td>
          <td><span class="role-pill">${d.Status_Kerja || "LEMBUR"}</span></td>
          <td>${isEditable ? `<input type="text" inputmode="numeric" maxlength="5" style="width:76px;text-align:center;" value="${d[startField]}" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditTime(${i}, '${startField}', '${endField}', '${totalField}', this)" />` : d[startField]}</td>
          <td>${isEditable ? `<input type="text" inputmode="numeric" maxlength="5" style="width:76px;text-align:center;" value="${d[endField]}" oninput="handleQuickTimeMask(this)" onblur="updateDetailEditTime(${i}, '${endField}', '${endField}', '${totalField}', this)" />` : d[endField]}</td>
          <td><strong id="det-tot-${i}">${d[totalField]}</strong></td>
          <td style="min-width:240px;">${isEditable ? `<input type="text" class="detail-edit-desc-input" data-idx="${i}" style="min-width:230px;" value="${safeDesc}" oninput="updateDetailEditDesc(${i}, '${descField}', this.value)" />` : (currentDesc || "-")}</td>
          ${rowActionCol}
        </tr>
      `;
    }).join("");

    let olahSummaryHtml = "";
    if (!isPlan && (isOlahShiftNphDept(item.Department) || isBreakdownDept(item.Department))) {
      const partsOp = [];
      if (isOlahShiftNphDept(item.Department)) {
        partsOp.push(`Olah: ${item.Jam_Mulai_Olah} - ${item.Jam_Selesai_Olah} (<strong>${item.Jam_Operasional}</strong>)`);
        partsOp.push(`Shift: ${item.Jam_Mulai_Shift} - ${item.Jam_Selesai_Shift}`);
        partsOp.push(`NPH: <strong>${item.Status_NPH}</strong> (${item.Jam_Mulai_NPH} - ${item.Jam_Selesai_NPH} | Total: <strong>${item.Total_Jam_NPH}</strong>)`);
      }
      if (isBreakdownDept(item.Department)) {
        const stBdDisp = item.Status_Breakdown || "Tidak Ada Break Down";
        const bdJamDisp = stBdDisp === "Ada Break Down" ? `${item.Jam_Mulai_Breakdown || "00:00"} - ${item.Jam_Selesai_Breakdown || "00:00"} | Total: <strong>${item.Total_Jam_Breakdown || "00:00"}</strong>` : "00:00";
        partsOp.push(`Break Down: <strong>${stBdDisp}</strong> (${bdJamDisp})`);
      }
      const userRoleUpper = String(currentUser?.Role || "").toUpperCase();
    const canReviseOps = ["ASISTEN", "KTU", "MM", "ASKEP", "ADMIN"].includes(userRoleUpper);
    const hasBreakDownDept = ["PROSES 1", "PROSES 2", "KCP", "BENGKEL"].includes(String(item.Department || "").toUpperCase());

    const revisiOpsCheckboxHtml = canReviseOps ? `
      <label style="display:inline-flex;align-items:center;gap:6px;background:#fef3c7;border:1px solid #f59e0b;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;color:#92400e;">
        <input type="checkbox" id="chk-revisi-jam-ops" onchange="toggleRevisiJamOperasional(this.checked)" />
        ✏️ Revisi Jam Operasional
      </label>
    ` : "";

    const revisiOpsFormHtml = canReviseOps ? `
      <div id="box-revisi-jam-ops" class="hidden" style="margin-top:10px;padding-top:10px;border-top:1px dashed #cbd5e1;">
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;font-size:12px;">
          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">1. Jam Olah</strong>
            <div style="display:flex;align-items:center;gap:6px;">
              <input type="text" id="rev-olah-mulai" value="${escapeHtml(item.Jam_Olah_Mulai || "00:00")}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-olah-selesai" value="${escapeHtml(item.Jam_Olah_Selesai || "00:00")}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
          </div>

          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">2. Jam Shift</strong>
            <div style="display:flex;align-items:center;gap:6px;">
              <input type="text" id="rev-shift-mulai" value="${escapeHtml(item.Jam_Shift_Mulai || "00:00")}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
              <span>s/d</span>
              <input type="text" id="rev-shift-selesai" value="${escapeHtml(item.Jam_Shift_Selesai || "00:00")}" oninput="autoFormatJamInput(this)" onblur="finalizeJamInput(this)" placeholder="00:00" maxlength="5" style="width:65px;padding:4px;text-align:center;" />
            </div>
          </div>

          <div style="background:#fff;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
            <strong style="display:block;margin-bottom:4px;color:#0f172a;">3. Status & Jam NPH</strong>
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
      <div class="panel-box" style="background:#f1f5f9;padding:10px;margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px;">
          <div>
            <strong>Data Operasional (${item.Department}):</strong>
            ${partsOp.join(" | ")}
          </div>
          ${revisiOpsCheckboxHtml}
        </div>
        ${revisiOpsFormHtml}
      </div>
    `;
  }

    const zeroQuickActionHtml = zeroTotalRows.length > 0 ? `
      <label style="display:inline-flex;align-items:center;gap:6px;background:#e0f2fe;border:1px solid #7dd3fc;padding:4px 10px;border-radius:6px;font-size:12px;font-weight:600;color:#0369a1;cursor:pointer;">
        <input type="checkbox" ${allZeroChecked ? "checked" : ""} onchange="toggleAllZeroRowsApproval(this.checked)" />
        Centang Semua 00:00 (${zeroTotalRows.length} Nama)
      </label>
      <button type="button" class="btn btn-sm btn-primary" onclick="approveZeroDurationRows()" ${zeroPendingRows.length === 0 ? "disabled" : ""}>
        ✅ Approve 00:00 (${zeroPendingRows.length})
      </button>
    ` : "";

    document.getElementById("modal-detail-body").innerHTML = `
      <p style="margin-bottom:8px;"><strong>Mill:</strong> ${item.Mill_Code} | <strong>Department:</strong> ${item.Department} | <strong>Tanggal Lembur:</strong> ${item.Tanggal_Lembur}</p>
      <p style="font-size:12px;color:#475569;margin-bottom:10px;"><strong>Jejak Approval:</strong> ${buildApprovalChainSummary(isPlan ? item : null, isPlan ? null : item)}</p>
      ${asistenLate ? `<div class="alert-error" style="margin-bottom:10px;">⛔ Batas waktu Approval Realisasi oleh Asisten (H+1 Pukul 10:00) telah terlewati!</div>` : ""}
      ${isApproverAbovePj ? `
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:#eff6ff;border:1px solid #bfdbfe;padding:8px 12px;border-radius:8px;margin-bottom:10px;">
          <span style="font-size:12px;color:#1e3a8a;">✏️ Wajib selesaikan <strong>Approve / Reject</strong> untuk semua nama (${pendingCount > 0 ? `<strong style="color:#b91c1c;">Sisa ${pendingCount} Pending</strong>` : `<strong style="color:#15803d;">Semua Sudah Diputuskan ✓</strong>`}).</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${zeroQuickActionHtml}
            <button type="button" class="btn btn-sm btn-success" onclick="approveAllDetailRows()">✅ Approve Semua Nama</button>
          </div>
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
    activeDetailEditRows[idx][descField] = val;
    if (isPlan) {
      activeDetailEditRows[idx].Detail_Rencana_Pekerjaan = val;
    } else {
      activeDetailEditRows[idx].Detail_Realisasi_Pekerjaan = val;
    }
  };

  window.updateDetailEditTime = (idx, changedField, endField, totalField, inputEl) => {
    const formatted = normalizeQuickTimeStr(inputEl.value) || "00:00";
    inputEl.value = formatted;
    activeDetailEditRows[idx][changedField] = formatted;
    const startField = isPlan ? "Jam_Mulai_Rencana" : "Jam_Mulai_Realisasi";
    const dur = calcDurationHHMM(activeDetailEditRows[idx][startField], activeDetailEditRows[idx][endField]);
    activeDetailEditRows[idx][totalField] = dur;
    renderDetailEditor();
  };

  window.toggleZeroRowApproval = (idx, isChecked) => {
    activeDetailEditRows[idx].Row_Approval = isChecked ? "Approved" : "Pending";
    renderDetailEditor();
  };

  window.toggleAllZeroRowsApproval = (isChecked) => {
    const totalField = isPlan ? "Total_Jam_Rencana" : "Total_Jam_Realisasi";
    activeDetailEditRows.forEach(r => {
      const tot = String(r[totalField] || "00:00").trim();
      if ((tot === "00:00" || tot === "") && (r.Row_Approval || "Pending") !== "Rejected") {
        r.Row_Approval = isChecked ? "Approved" : "Pending";
      }
    });
    renderDetailEditor();
  };

  window.approveZeroDurationRows = () => {
    const totalField = isPlan ? "Total_Jam_Rencana" : "Total_Jam_Realisasi";
    activeDetailEditRows.forEach(r => {
      const tot = String(r[totalField] || "00:00").trim();
      if ((tot === "00:00" || tot === "") && (r.Row_Approval || "Pending") === "Pending") {
        r.Row_Approval = "Approved";
      }
    });
    renderDetailEditor();
  };

  window.setDetailRowDecision = (idx, decision) => {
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

  window.approveAllDetailRows = () => {
    activeDetailEditRows.forEach(r => {
      if ((r.Row_Approval || "Pending") === "Pending") {
        r.Row_Approval = "Approved";
      }
    });
    renderDetailEditor();
  };

  renderDetailEditor();

  let actionsHtml = `<button class="btn btn-secondary" onclick="closeModal('modal-detail')">Tutup</button>`;

  if (canPjEdit || canPayrollUnlockedEdit) {
    actionsHtml += `<button class="btn btn-primary" onclick="saveRevisionOnly('${type}', '${docId}')">💾 Simpan Revisi Pengajuan</button>`;
  }
  if (isApproverAbovePj && !asistenLate) {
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
  const descField = type === "RENCANA" ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";
  document.querySelectorAll(".detail-edit-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && activeDetailEditRows[i]) {
      const cleanText = inp.value.trim();
      activeDetailEditRows[i][descField] = cleanText;
      if (type === "RENCANA") {
        activeDetailEditRows[i].Detail_Rencana_Pekerjaan = cleanText;
      } else {
        activeDetailEditRows[i].Detail_Realisasi_Pekerjaan = cleanText;
      }
    }
  });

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
  const descField = type === "RENCANA" ? "Detail_Rencana_Pekerjaan" : "Detail_Realisasi_Pekerjaan";
  document.querySelectorAll(".detail-edit-desc-input").forEach(inp => {
    const i = Number(inp.dataset.idx);
    if (!Number.isNaN(i) && activeDetailEditRows[i]) {
      const cleanText = inp.value.trim();
      activeDetailEditRows[i][descField] = cleanText;
      if (type === "RENCANA") {
        activeDetailEditRows[i].Detail_Rencana_Pekerjaan = cleanText;
      } else {
        activeDetailEditRows[i].Detail_Realisasi_Pekerjaan = cleanText;
      }
    }
  });

  const pendingRows = activeDetailEditRows.filter(r => (r.Row_Approval || "Pending") === "Pending");
  if (pendingRows.length > 0) {
    const sampleNames = pendingRows.slice(0, 3).map(r => r.Nama_Karyawan).join(", ");
    alert(`Tidak dapat Approve dokumen! Masih ada ${pendingRows.length} karyawan berstatus "Pending" (${sampleNames}${pendingRows.length > 3 ? ", ..." : ""}).\n\nSilakan klik "Approve" / "Approve 00:00" / "Reject" pada setiap nama terlebih dahulu.`);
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
      copy.Total_Jam_Rencana = calcDurationHHMM(copy.Jam_Mulai_Rencana, copy.Jam_Selesai_Rencana);
    } else {
      copy.Detail_Realisasi_Pekerjaan = String(copy.Detail_Realisasi_Pekerjaan || "").trim();
      copy.Total_Jam_Realisasi = calcDurationHHMM(copy.Jam_Mulai_Realisasi, copy.Jam_Selesai_Realisasi);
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
    extraFields.Approved_MM_By = approverLabel;
    extraFields.Approved_MM_At_Time = nowReadable;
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
          Jam_Mulai_Realisasi: d.Jam_Mulai_Realisasi,
          Jam_Selesai_Realisasi: d.Jam_Selesai_Realisasi,
          Detail_Realisasi_Pekerjaan: buildDetailRealisasiExcel(d),
          Total_Jam_Realisasi: d.Total_Jam_Realisasi,
          Jam_Mulai_Olah: rea.Jam_Mulai_Olah || "-",
          Jam_Selesai_Olah: rea.Jam_Selesai_Olah || "-",
          Jam_Operasional: rea.Jam_Operasional || "-",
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
          headers: { "Content-Type": "application/json" },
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
function getFilteredApprovedRowsForExport() {
  const dateVal = document.getElementById("filter-approved-date")?.value || "";
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  return allApproved.filter(r => {
    if (!canAccessMill(currentUser, r.Mill_Code)) return false;
    if (!isPersonaliaUser(currentUser) && !canAccessDept(currentUser, r.Department)) return false;
    if (dateVal && r.Tanggal_Lembur !== dateVal) return false;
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

// ================================================
// AMBIL KODE ABSEN BERDASARKAN NIK DARI DATA_MASTER
// ================================================
function getHrmsAbsenCode(r) {
  const nik = String(r.EmployeeNo || "").trim().toUpperCase();

  const emp = masterEmployees.find(e =>
    String(e.EmployeeNo || "").trim().toUpperCase() === nik
  );

  return String(r.Absen || emp?.Absen || "").trim();
}

// ================================================
// VALIDASI KODE ABSEN SEBELUM EXPORT TXT
// ================================================
function validateHrmsAbsenForExport(rows) {
  const invalidRows = rows.filter(r => {
    const absen = getHrmsAbsenCode(r);
    return !absen || absen.length > 16;
  });

  if (invalidRows.length > 0) {
    const names = invalidRows.slice(0, 5)
      .map(r => `${r.Nama_Karyawan} (${r.EmployeeNo})`)
      .join("\n");

    alert(
      "EXPORT TXT DIBATALKAN!\n\n" +
      "Kode Absen belum tersedia atau melebihi 16 karakter:\n\n" +
      names +
      "\n\nSilakan periksa kolom Absen pada Data_Master."
    );

    return false;
  }

  return true;
}

function buildHrmsTxtLine(r, mode, code3) {
  const prefix = mode === "RENCANA" ? "8" : "9";
  const absen = getHrmsAbsenCode(r).padEnd(8, " ");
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

  return `${prefix}${absen}${tgl}${blokJam}${code3}`;
}

// Export txt Rencana (Awalan 8)
document.getElementById("btn-export-txt-rencana")?.addEventListener("click", () => {
  if (!canExportHrmsTxt(currentUser)) {
    alert("Akses ditolak! Fitur Export TXT HRMS hanya untuk Payroll dan Admin.");
    return;
  }

  const rows = getFilteredApprovedRowsForExport();
  if (rows.length === 0) {
    alert("Tidak ada data Approved SPPL pada filter ini untuk diunduh ke TXT Rencana!");
    return;
  }
  if (!validateHrmsAbsenForExport(rows)) return;
  const code3 = getBackupCode3Digit();
  const dateVal = document.getElementById("filter-approved-date")?.value || "ALL";
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";

  const lines = rows.map(r => buildHrmsTxtLine(r, "RENCANA", code3));
  downloadPlainTextFile(`HRMS_Rencana_${dateVal}_${millFilter}.txt`, lines.join("\r\n"));
});

// Export txt Realisasi (Awalan 9)
document.getElementById("btn-export-txt-realisasi")?.addEventListener("click", () => {
  if (!canExportHrmsTxt(currentUser)) {
    alert("Akses ditolak! Fitur Export TXT HRMS hanya untuk Payroll dan Admin.");
    return;
  }

  const rows = getFilteredApprovedRowsForExport();
  if (rows.length === 0) {
    alert("Tidak ada data Approved SPPL pada filter ini untuk diunduh ke TXT Realisasi!");
    return;
  }
  if (!validateHrmsAbsenForExport(rows)) return;
  const code3 = getBackupCode3Digit();
  const dateVal = document.getElementById("filter-approved-date")?.value || "ALL";
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";

  const lines = rows.map(r => buildHrmsTxtLine(r, "REALISASI", code3));
  downloadPlainTextFile(`HRMS_Realisasi_${dateVal}_${millFilter}.txt`, lines.join("\r\n"));
});

window.renderApprovedTable = function () {
  const millSel = document.getElementById("filter-approved-mill");
  const deptSel = document.getElementById("filter-approved-dept");
  const dateVal = document.getElementById("filter-approved-date")?.value || "";

  if (millSel && deptSel) {
    const curMill = millSel.value;
    const curDept = deptSel.value;

    const allowedMills = parseAllowedMills(currentUser.Mill_Code);
    const mills = allowedMills.includes("ALL") ? ALL_20_MILLS : allowedMills;

    const isAllDept = String(currentUser.Department || "").toUpperCase() === "ALL" || isPersonaliaUser(currentUser) || ["KTU", "MM", "Askep", "Payroll"].includes(currentUser.Role);
    const depts = isAllDept ? ALL_8_DEPARTMENTS : [String(currentUser.Department).toUpperCase()];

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
    if (dateVal && r.Tanggal_Lembur !== dateVal) return false;
    if (millFilter !== "ALL" && r.Mill_Code !== millFilter) return false;
    if (deptFilter !== "ALL" && String(r.Department).toUpperCase() !== deptFilter) return false;
    return true;
  });

  const tbody = document.getElementById("approved-tbody");
  if (!tbody) return;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="20" style="text-align:center;color:#64748b;padding:20px;">Belum ada data Approved SPPL pada filter ini.</td></tr>`;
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
      <td><strong>${r.Total_Jam_Realisasi}</strong></td>
      <td>${r.Detail_Realisasi_Pekerjaan}</td>
      <td>${r.Jam_Mulai_Olah} - ${r.Jam_Selesai_Olah} (<strong>${r.Jam_Operasional}</strong>)</td>
      <td>${r.Jam_Mulai_Shift} - ${r.Jam_Selesai_Shift}</td>
      <td>${r.Status_NPH} (${r.Jam_Mulai_NPH} - ${r.Jam_Selesai_NPH} | <strong>${r.Total_Jam_NPH}</strong>)</td>
      <td>${r.Status_Breakdown || "Tidak Ada Break Down"} (${r.Jam_Mulai_Breakdown || "-"} - ${r.Jam_Selesai_Breakdown || "-"} | <strong>${r.Total_Jam_Breakdown || "00:00"}</strong>)</td>
      <td><small>${r.Approved_MM_At}</small></td>
      <td>${r.Unlock_Reason ? `<span style="color:#92400e;font-weight:600;">${escapeHtml(r.Unlock_Reason)}</span><br><small style="color:#64748b;">oleh ${escapeHtml(r.Unlocked_By || "Payroll")}</small>` : "-"}</td>
    </tr>
  `).join("");
};

document.getElementById("btn-export-excel")?.addEventListener("click", () => {
  const dateVal = document.getElementById("filter-approved-date")?.value || "";
  if (!canExportApprovedExcel(currentUser)) {
    alert("Akses ditolak! Fitur Export Excel hanya untuk Personalia, KTU, MM, Payroll, dan Admin.");
    return;
  }
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  const rows = allApproved.filter(r => {
    if (!canAccessMill(currentUser, r.Mill_Code)) return false;
    if (!canAccessDept(currentUser, r.Department)) return false;
    if (dateVal && r.Tanggal_Lembur !== dateVal) return false;
    if (millFilter !== "ALL" && r.Mill_Code !== millFilter) return false;
    if (deptFilter !== "ALL" && String(r.Department).toUpperCase() !== deptFilter) return false;
    return true;
  });

  if (rows.length === 0) {
    alert("Tidak ada data Approved SPPL untuk diunduh!");
    return;
  }

  const headersOrder = [
    "ID_Approved", "Tanggal_Lembur", "EmployeeNo", "Nama_Karyawan",
    "Department", "Position", "Code", "Mill_Code",
    "Jam_Mulai_Rencana", "Jam_Selesai_Rencana", "Detail_Rencana_Pekerjaan", "Total_Jam_Rencana",
    "Jam_Mulai_Realisasi", "Jam_Selesai_Realisasi", "Detail_Realisasi_Pekerjaan", "Total_Jam_Realisasi",
    "Jam_Mulai_Olah", "Jam_Selesai_Olah", "Jam_Operasional",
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
      Detail_Realisasi_Pekerjaan: detailRealisasiFinal,
      Total_Jam_Realisasi: r.Total_Jam_Realisasi,
      Jam_Mulai_Olah: r.Jam_Mulai_Olah,
      Jam_Selesai_Olah: r.Jam_Selesai_Olah,
      Jam_Operasional: r.Jam_Operasional,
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
  XLSX.writeFile(wb, `Approved_SPPL_${dateVal || "ALL"}_${millFilter}.xlsx`);
});

// =========================================================================
// 10A. EXPORT PDF GABUNGAN RENCANA & REALISASI (AUTO-FIT KERTAS A4 LANDSCAPE)
// =========================================================================
document.getElementById("btn-export-pdf")?.addEventListener("click", () => {
  if (!canExportApprovedPdf(currentUser)) {
    alert("Akses ditolak! Fitur Export PDF hanya untuk Kerani Personalia, Payroll, dan Admin.");
    return;
  }

  const dateVal = document.getElementById("filter-approved-date")?.value || "";
  const millFilter = document.getElementById("filter-approved-mill")?.value || "ALL";
  const deptFilter = document.getElementById("filter-approved-dept")?.value || "ALL";

  if (!dateVal) {
    alert("Wajib pilih Tanggal Lembur terlebih dahulu sebelum Export PDF!");
    return;
  }
  if (millFilter === "ALL") {
    alert("Wajib pilih 1 Mill spesifik terlebih dahulu sebelum Export PDF!");
    return;
  }
  if (deptFilter === "ALL") {
    alert("Wajib pilih 1 Department spesifik terlebih dahulu sebelum Export PDF (cetak dilakukan per Department)!");
    return;
  }

  const plansOnScope = allRencana.filter(p =>
    p.Tanggal_Lembur === dateVal &&
    String(p.Mill_Code).toUpperCase() === millFilter &&
    String(p.Department).toUpperCase() === deptFilter
  );

  if (plansOnScope.length === 0) {
    alert(`Tidak ditemukan Rencana Lembur pada Tanggal ${formatDateDDMMYYYY(dateVal)} untuk ${millFilter} - ${deptFilter}.`);
    return;
  }

  const unapprovedPlans = plansOnScope.filter(p => p.Status_Rencana !== "Approved MM");
  if (unapprovedPlans.length > 0) {
    alert(`Belum bisa dicetak PDF! Masih ada Rencana Lembur yang belum Approved MM (${unapprovedPlans.map(x => `${x.ID_Rencana}: ${x.Status_Rencana}`).join(", ")}).`);
    return;
  }

  for (const plan of plansOnScope) {
    const linkedRea = allRealisasi.find(r => r.ID_Rencana === plan.ID_Rencana && !String(r.Status_Realisasi || "").startsWith("Rejected"));
    if (!linkedRea) {
      alert(`Belum bisa dicetak PDF! ID Rencana ${plan.ID_Rencana} belum memiliki pengajuan Realisasi Lembur.`);
      return;
    }
    if (linkedRea.Status_Realisasi !== "Approved Final") {
      alert(`Belum bisa dicetak PDF! Realisasi ${linkedRea.ID_Realisasi} masih berstatus "${linkedRea.Status_Realisasi}" (Wajib Approved Final semua).`);
      return;
    }
  }

  const rows = allApproved.filter(r =>
    r.Tanggal_Lembur === dateVal &&
    String(r.Mill_Code).toUpperCase() === millFilter &&
    String(r.Department).toUpperCase() === deptFilter
  );

  if (rows.length === 0) {
    alert(`Data Approved SPPL untuk Tanggal ${formatDateDDMMYYYY(dateVal)} (${millFilter} - ${deptFilter}) kosong.`);
    return;
  }

  const primaryPlan = plansOnScope[0];
  const primaryRea = allRealisasi.find(r => r.ID_Rencana === primaryPlan.ID_Rencana && r.Status_Realisasi === "Approved Final") || {};
  const firstRow = rows[0];

  const isOlahDept = isOlahShiftNphDept(deptFilter);
  const hasBreakdownDept = isBreakdownDept(deptFilter);
  const jamMulaiOlah = isOlahDept ? (primaryRea.Jam_Mulai_Olah || firstRow.Jam_Mulai_Olah || "00:00") : "-";
  const jamSelesaiOlah = isOlahDept ? (primaryRea.Jam_Selesai_Olah || firstRow.Jam_Selesai_Olah || "00:00") : "-";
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
const escapeHTML = (str) => String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
  const cleanSignerName = (labelStr) => {
      const raw = String(labelStr || "").trim();
      if (!raw) return "..........................";
      return escapeHTML(raw.replace(/\s*\([^)]*\)\s*$/, ""));
    };

    const formatStampDateTime = (tsStr) => {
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
      const alignStyle = alignClass === "s-left"
        ? "margin-right:auto;"
        : alignClass === "s-right"
          ? "margin-left:auto;"
          : "margin:0 auto;";
      return `<td class="${alignClass}" style="vertical-align:middle;padding:3px 0;">
        <div style="display:inline-block;${alignStyle}border:2px double #0284c7;border-radius:4px;padding:2px 6px;color:#0284c7;background:#f0f9ff;text-align:center;line-height:1.15;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
          <div style="font-size:6.5px;font-weight:800;letter-spacing:0.3px;">✔ DIGITAL APPROVED</div>
          <div style="font-size:7px;font-weight:700;margin-top:1px;">${cleanName}</div>
          ${stampTime ? `<div style="font-size:6px;font-weight:600;margin-top:1px;">${stampTime}</div>` : ""}
        </div>
      </td>`;
    };

    const planDibuatRaw = primaryPlan.Created_By_Name || primaryPlan.Created_By;
    const planDiperiksaRaw = primaryPlan.Approved_KTU_By || primaryPlan.Approved_Asisten_By;
    const planDisetujuiRaw = primaryPlan.Approved_MM_By;

    const reaDibuatRaw = primaryRea.Created_By_Name || primaryRea.Created_By;
    const reaDiperiksaRaw = primaryRea.Approved_KTU_By || primaryRea.Approved_Asisten_By;
    const reaDisetujuiRaw = primaryRea.Approved_MM_By;

    const planDibuat = cleanSignerName(planDibuatRaw);
    const planDiperiksa = cleanSignerName(planDiperiksaRaw);
    const planDisetujui = cleanSignerName(planDisetujuiRaw);

    const reaDibuat = cleanSignerName(reaDibuatRaw);
    const reaDiperiksa = cleanSignerName(reaDiperiksaRaw);
    const reaDisetujui = cleanSignerName(reaDisetujuiRaw);

    const planStampDibuat = buildDigitalStamp(planDibuatRaw, primaryPlan.Created_At, "s-left");
    const planStampDiperiksa = buildDigitalStamp(planDiperiksaRaw, primaryPlan.Approved_KTU_At || primaryPlan.Approved_Asisten_At, "");
    const planStampDisetujui = buildDigitalStamp(planDisetujuiRaw, primaryPlan.Approved_MM_At_Time || primaryPlan.Approved_MM_At, "s-right");

    const reaStampDibuat = buildDigitalStamp(reaDibuatRaw, primaryRea.Created_At, "s-left");
    const reaStampDiperiksa = buildDigitalStamp(reaDiperiksaRaw, primaryRea.Approved_KTU_At || primaryRea.Approved_Asisten_At, "");
    const reaStampDisetujui = buildDigitalStamp(reaDisetujuiRaw, primaryRea.Approved_MM_At_Time || primaryRea.Approved_MM_At, "s-right");
  const tableRowsHtml = rows.map((r, idx) => `
    <tr>
      <td class="c-center">${idx + 1}</td>
      <td class="c-center">${escapeHtml(r.EmployeeNo)}</td>
      <td class="c-left">${escapeHtml(r.Nama_Karyawan)}</td>
      <td class="c-left">${escapeHtml(r.Detail_Rencana_Pekerjaan || "-")}</td>
      <td class="c-center">${escapeHtml(r.Jam_Mulai_Rencana || "00:00")}</td>
      <td class="c-center">${escapeHtml(r.Jam_Selesai_Rencana || "00:00")}</td>
      <td class="c-center">${escapeHtml(r.Total_Jam_Rencana || "00:00")}</td>
      <td class="c-left">${escapeHtml(buildDetailRealisasiExcel(r))}</td>
      <td class="c-center">${escapeHtml(r.Jam_Mulai_Realisasi || "00:00")}</td>
      <td class="c-center">${escapeHtml(r.Jam_Selesai_Realisasi || "00:00")}</td>
      <td class="c-center">${escapeHtml(r.Total_Jam_Realisasi || "00:00")}</td>
    </tr>
  `).join("");

  const rowCount = rows.length;
  let baseFontPx = 9.5;
  let cellPadV = 3;
  let signHeightPx = 56;
  if (rowCount > 35) {
    baseFontPx = 7.2;
    cellPadV = 1.5;
    signHeightPx = 38;
  } else if (rowCount > 24) {
    baseFontPx = 8.0;
    cellPadV = 2;
    signHeightPx = 44;
  } else if (rowCount > 16) {
    baseFontPx = 8.8;
    cellPadV = 2.5;
    signHeightPx = 50;
  }

  const printWin = window.open("", "_blank", "width=1200,height=820");
  if (!printWin) {
    alert("Pop-up diblokir oleh browser! Izinkan pop-up untuk membuka pratinjau cetak PDF.");
    return;
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const waktuCetak = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

  const htmlDoc = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <title>&nbsp;</title>
  <style>
    @page {
      size: A4 landscape;
      margin: 0;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: Arial, Helvetica, sans-serif;
    }
    body {
      background: #ffffff;
      color: #000000;
      font-size: ${baseFontPx}px;
      line-height: 1.25;
      padding: 7mm 8mm;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .sheet-wrap {
      width: 100%;
      max-width: 100%;
      margin: 0 auto;
    }
    .meta-grid {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 6px;
    }
    .meta-grid td {
      padding: 1.5px 4px;
      vertical-align: top;
      font-size: ${baseFontPx}px;
    }
    .meta-label {
      white-space: nowrap;
    }
    .meta-val {
      font-weight: 600;
      white-space: nowrap;
    }
    .sppl-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      border: 1.5px solid #000000;
    }
    .sppl-table th,
    .sppl-table td {
      border: 1px solid #000000;
      padding: ${cellPadV}px 4px;
      font-size: ${baseFontPx}px;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }
    .sppl-table thead th {
      font-weight: 700;
      text-align: center;
      background: #ffffff;
    }
    .group-header {
      font-size: ${baseFontPx + 0.5}px;
      border-bottom: 1.5px solid #000000 !important;
    }
    .divider-col {
      border-left: 1.5px solid #000000 !important;
    }
    .c-center { text-align: center; }
    .c-left { text-align: left; }

    col.col-no { width: 3%; }
    col.col-nik { width: 11%; }
    col.col-nama { width: 13%; }
    col.col-det-r { width: 19%; }
    col.col-jm-r { width: 6.5%; }
    col.col-js-r { width: 6.5%; }
    col.col-tot-r { width: 4.5%; }
    col.col-det-a { width: 19%; }
    col.col-jm-a { width: 6.5%; }
    col.col-js-a { width: 6.5%; }
    col.col-tot-a { width: 4.5%; }

    .sign-table {
      width: 100%;
      border-collapse: collapse;
      border-left: 1.5px solid #000000;
      border-right: 1.5px solid #000000;
      border-bottom: 1.5px solid #000000;
    }
    .sign-half {
      width: 50%;
      vertical-align: top;
      padding: 5px 10px 6px;
    }
    .sign-half.right-half {
      border-left: 1.5px solid #000000;
    }
    .sign-inner {
      width: 100%;
      border-collapse: collapse;
    }
    .sign-inner td {
      width: 33.33%;
      text-align: center;
      vertical-align: top;
      font-size: ${baseFontPx}px;
    }
    .sign-inner td.s-left { text-align: left; }
    .sign-inner td.s-right { text-align: right; }
    .sign-space {
      height: ${signHeightPx}px;
    }
    .sign-name {
      font-weight: 600;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="sheet-wrap">
  <div style="width: 100%; text-align: center; font-weight: 700; font-size: 13px; margin-bottom: 10px;">
    SURAT PERINTAH PENUGASAN LEMBUR
  </div>
    ${isOlahDept ? `
    <table class="meta-grid">
      <tr>
        <td style="width:13%;"></td>
        <td class="meta-label" style="width:12%;">Tanggal Lembur</td>
        <td class="meta-val" style="width:11%;">${formatDateDDMMYYYY(dateVal)}</td>
        <td style="width:12%;"></td>
        <td style="width:15.5%;"></td>
        <td style="width:13%;"></td>
        <td style="width:12%;"></td>
        <td style="width:11.5%;"></td>
      </tr>
      <tr>
        <td></td>
        <td class="meta-label">Jam Mulai Olah</td>
        <td class="meta-val">${escapeHtml(jamMulaiOlah)}</td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
      </tr>
      <tr>
        <td></td>
        <td class="meta-label">Jam Selesai Olah</td>
        <td class="meta-val">${escapeHtml(jamSelesaiOlah)}</td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
      </tr>
      <tr><td colspan="8" style="height:4px;"></td></tr>
      <tr>
        <td class="meta-label">Khusus Proses1 &gt;</td>
        <td class="meta-label">Jam NPH</td>
        <td class="meta-val">${escapeHtml(statusNphShort)}</td>
        <td class="meta-label">Jam Break Down</td>
        <td class="meta-val">${escapeHtml(statusBreakdownShort)}</td>
        <td></td>
        <td></td>
        <td></td>
      </tr>
      <tr>
        <td class="meta-label">Proses2, &amp; KCP</td>
        <td class="meta-label">Jam Mulai</td>
        <td class="meta-val">${escapeHtml(jamMulaiNph)}</td>
        <td class="meta-label">Jam Mulai</td>
        <td class="meta-val">${escapeHtml(jamMulaiBreakdown)}</td>
        <td></td>
        <td class="meta-label">Jam Mulai Shift</td>
        <td class="meta-val">${escapeHtml(jamMulaiShift)}</td>
      </tr>
      <tr>
        <td></td>
        <td class="meta-label">Jam Selesai</td>
        <td class="meta-val">${escapeHtml(jamSelesaiNph)}</td>
        <td class="meta-label">Jam Selesai</td>
        <td class="meta-val">${escapeHtml(jamSelesaiBreakdown)}</td>
        <td></td>
        <td class="meta-label">Jam Selesai Shift</td>
        <td class="meta-val">${escapeHtml(jamSelesaiShift)}</td>
      </tr>
      <tr>
        <td colspan="6"></td>
        <td class="meta-label">Department</td>
        <td class="meta-val">${escapeHtml(deptFilter)}</td>
      </tr>
    </table>
    ` : hasBreakdownDept ? `
    <table class="meta-grid">
      <tr>
        <td class="meta-label" style="width:14%;">Tanggal Lembur</td>
        <td class="meta-val" style="width:22%;">${formatDateDDMMYYYY(dateVal)}</td>
        <td class="meta-label" style="width:14%;">Jam Break Down</td>
        <td class="meta-val" style="width:26%;">${escapeHtml(statusBreakdownShort)}</td>
        <td style="width:10%;"></td>
        <td style="width:14%;"></td>
      </tr>
      <tr>
        <td></td>
        <td></td>
        <td class="meta-label">Jam Mulai</td>
        <td class="meta-val">${escapeHtml(jamMulaiBreakdown)}</td>
        <td></td>
        <td></td>
      </tr>
      <tr>
        <td></td>
        <td></td>
        <td class="meta-label">Jam Selesai</td>
        <td class="meta-val">${escapeHtml(jamSelesaiBreakdown)}</td>
        <td class="meta-label">Department</td>
        <td class="meta-val">${escapeHtml(deptFilter)}</td>
      </tr>
    </table>
    ` : `
    <table class="meta-grid">
      <tr>
        <td class="meta-label" style="width:14%;">Tanggal Lembur</td>
        <td class="meta-val" style="width:62%;">${formatDateDDMMYYYY(dateVal)}</td>
        <td class="meta-label" style="width:10%;">Department</td>
        <td class="meta-val" style="width:14%;">${escapeHtml(deptFilter)}</td>
      </tr>
    </table>
    `}

    <table class="sppl-table">
      <colgroup>
        <col class="col-no" />
        <col class="col-nik" />
        <col class="col-nama" />
        <col class="col-det-r" />
        <col class="col-jm-r" />
        <col class="col-js-r" />
        <col class="col-tot-r" />
        <col class="col-det-a" />
        <col class="col-jm-a" />
        <col class="col-js-a" />
        <col class="col-tot-a" />
      </colgroup>
      <thead>
        <tr>
          <th colspan="3" style="border-top:none;border-left:none;"></th>
          <th colspan="4" class="group-header divider-col">Rencana</th>
          <th colspan="4" class="group-header divider-col">Realisasi</th>
        </tr>
        <tr>
          <th>No</th>
          <th>Employee No</th>
          <th>Nama Lengkap</th>
          <th class="divider-col">Detail Pekerjaan</th>
          <th>Jam Mulai Lembur</th>
          <th>Jam Selesai Lembur</th>
          <th>Total Jam</th>
          <th class="divider-col">Detail Pekerjaan</th>
          <th>Jam Mulai Lembur</th>
          <th>Jam Selesai Lembur</th>
          <th>Total Jam</th>
        </tr>
      </thead>
      <tbody>
        ${tableRowsHtml}
      </tbody>
    </table>

    <table class="sign-table">
          <tr>
            <td class="sign-half">
              <table class="sign-inner">
                <tr>
                  <td class="s-left">Dibuat Oleh</td>
                  <td>Diperiksa Oleh</td>
                  <td class="s-right">Disetujui Oleh</td>
                </tr>
                <tr>
                  ${planStampDibuat}
                  ${planStampDiperiksa}
                  ${planStampDisetujui}
                </tr>
                <tr>
                  <td class="s-left"><span class="sign-name">${planDibuat}</span></td>
                  <td><span class="sign-name">${planDiperiksa}</span></td>
                  <td class="s-right"><span class="sign-name">${planDisetujui}</span></td>
                </tr>
              </table>
            </td>
            <td class="sign-half right-half">
              <table class="sign-inner">
                <tr>
                  <td class="s-left">Dibuat Oleh</td>
                  <td>Diperiksa Oleh</td>
                  <td class="s-right">Disetujui Oleh</td>
                </tr>
                <tr>
                  ${reaStampDibuat}
                  ${reaStampDiperiksa}
                  ${reaStampDisetujui}
                </tr>
                <tr>
                  <td class="s-left"><span class="sign-name">${reaDibuat}</span></td>
                  <td><span class="sign-name">${reaDiperiksa}</span></td>
                  <td class="s-right"><span class="sign-name">${reaDisetujui}</span></td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
  <div style="margin-top: 6px; font-size: 8.5px; color: #475569; text-align: left;">
    Dicetak pada: ${waktuCetak}
  </div>
</div>
  <script>
    window.onload = function() {
      setTimeout(function() {
        window.focus();
        window.print();
      }, 250);
    };
  </script>
</body>
</html>`;

  printWin.document.open();
  printWin.document.write(htmlDoc);
  printWin.document.close();
});

// =========================================================================
// 10B. VIEW C2: DASHBOARD VERIFIKASI SURAT SAKIT (S), ITD & CUTI (CT)
// =========================================================================
window.renderSakitItdDashboard = function () {
  const tbody = document.getElementById("sakit-itd-tbody");
  const kpiEl = document.getElementById("sakit-itd-kpi");
  const navBadge = document.getElementById("badge-sakit-itd-nav");
  if (!tbody) return;
  

  const dateVal = document.getElementById("filter-sakit-date")?.value || "";
  const jenisVal = document.getElementById("filter-sakit-jenis")?.value || "ALL";
  const stVal = document.getElementById("filter-sakit-status")?.value || "ALL";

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

  const filtered = millScoped
    .filter(s => {
      if (dateVal && s.Tanggal_Lembur !== dateVal) return false;
      if (jenisVal !== "ALL" && s.Status_Kerja !== jenisVal) return false;
      if (stVal !== "ALL" && s.Status_Verifikasi !== stVal) return false;
      return true;
    })
    .sort((a, b) => String(b.Updated_At || b.Created_At || "").localeCompare(String(a.Updated_At || a.Created_At || "")));

  if (kpiEl) {
    const wajibAtt = filtered.filter(x => x.Status_Verifikasi === "Wajib Attachment Dokumen" || x.Status_Verifikasi === "Rejected KTU").length;
    const waitKtu = filtered.filter(x => x.Status_Verifikasi === "Pending Approval KTU").length;
    const doneKtu = filtered.filter(x => x.Status_Verifikasi === "Approved KTU").length;
    kpiEl.innerHTML = `
      <span class="role-pill" style="background:#fee2e2;color:#991b1b;">Wajib Attachment: ${wajibAtt}</span>
      <span class="role-pill" style="background:#fef3c7;color:#92400e;">Pending KTU: ${waitKtu}</span>
      <span class="role-pill" style="background:#dcfce7;color:#166534;">Approved KTU: ${doneKtu}</span>
    `;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:18px;">Belum ada data karyawan Sakit (S), ITD, Cuti (CT), atau Mangkir (M) pada filter ini.</td></tr>`;
    return;
  }

  const isPersonalia = isPersonaliaUser(currentUser);
  const isKtuOrAdmin = currentUser.Role === "KTU" || currentUser.Role === "Admin";

  tbody.innerHTML = filtered.map(s => {
    const hasFile = Boolean(s.Attachment_Data);
    const st = String(s.Status_Kerja || "").toUpperCase();
    const rawSub = String(s.Sub_Cuti || "").trim();

    let jenisBadgeStyle = "background:#e0e7ff;color:#3730a3;";
    let kategoriDisplay = st;
    let keteranganDisplay = String(s.Keterangan || "").trim();

    if (st === "S") {
      jenisBadgeStyle = "background:#fce7f3;color:#9d174d;";
      kategoriDisplay = "S - Sakit";
      keteranganDisplay = "S - Sakit (Wajib Surat Dokter)";
    } else if (st === "ITD") {
      jenisBadgeStyle = "background:#e0f2fe;color:#0369a1;";
      kategoriDisplay = "ITD - Izin Tidak Dibayar";
      keteranganDisplay = "ITD - Izin Tidak Dibayar";
    } else if (st === "P1") {
      jenisBadgeStyle = "background:#f3e8ff;color:#6b21a8;";
      kategoriDisplay = "P1 - Izin Dibayar";
      keteranganDisplay = "P1 - Izin Dibayar";
    } else if (st === "CT") {
      jenisBadgeStyle = "background:#fef3c7;color:#92400e;";
      if (rawSub === "Cuti Khusus") {
        kategoriDisplay = "Cuti Khusus (UU)";
        keteranganDisplay = keteranganDisplay
          .replace(/^Batal lembur\s*-\s*/i, "")
          .replace(/\s*\(Cuti Tahunan\)\s*$/i, "")
          .trim() || "Cuti Khusus (UU)";
      } else if (rawSub && rawSub !== "Cuti Tahunan") {
        kategoriDisplay = `Cuti Khusus (${rawSub})`;
        keteranganDisplay = `CT - ${rawSub}`;
      } else {
        kategoriDisplay = "CT - Cuti Tahunan";
        keteranganDisplay = "CT - Cuti Tahunan";
      }
    } else if (st === "M") {
      jenisBadgeStyle = "background:#fee2e2;color:#991b1b;";
      const spInfo = getEmployeeSpAndLockStatus(s.EmployeeNo, s.Tanggal_Lembur);
      const spTag = s.SP_Level || (rawSub.startsWith("SP") ? rawSub : spInfo.nextSpLabelOnRef);
      kategoriDisplay = `M - Mangkir (${spTag})`;
      keteranganDisplay = `M - Mangkir (Wajib Lampiran ${spTag})`;
    }

    let statusBadgeStyle = "background:#fee2e2;color:#991b1b;";
    if (s.Status_Verifikasi === "Pending Approval KTU") statusBadgeStyle = "background:#fef3c7;color:#92400e;";
    if (s.Status_Verifikasi === "Approved KTU") statusBadgeStyle = "background:#dcfce7;color:#166534;";

    const fileHtml = hasFile
      ? `<button type="button" class="btn btn-sm btn-secondary" onclick="bukaModalPreviewLampiran('${s.ID_Dokumen}')">👁️ Lihat Lampiran (${escapeHtml(s.Attachment_Name || "File")})</button>
         ${s.Personalia_Note ? `<div style="font-size:0.75rem;color:#475569;margin-top:3px;">Catatan: ${escapeHtml(s.Personalia_Note)}</div>` : ""}`
      : `<span style="color:#dc2626;font-weight:600;font-size:0.8rem;">⚠️ Belum ada lampiran</span>`;

    let actionBtns = [];
    if (isPersonalia && s.Status_Verifikasi !== "Approved KTU") {
      actionBtns.push(`<button type="button" class="btn btn-sm btn-primary" onclick="openUploadSakitModal('${s.ID_Dokumen}')">📎 ${hasFile ? "Ganti File" : "Upload File"}</button>`);
    }
    if (isKtuOrAdmin && hasFile && s.Status_Verifikasi === "Pending Approval KTU") {
      actionBtns.push(`<button type="button" class="btn btn-sm btn-success" onclick="approveSakitItdByKtu('${s.ID_Dokumen}', true)">✅ Approve KTU</button>`);
      actionBtns.push(`<button type="button" class="btn btn-sm btn-danger" onclick="approveSakitItdByKtu('${s.ID_Dokumen}', false)">❌ Reject</button>`);
    }

    return `
      <tr>
        <td data-label="Tanggal">${s.Tanggal_Lembur}</td>
        <td data-label="Mill & Dept"><span><strong>${s.Mill_Code}</strong> — ${s.Department}</span></td>
        <td data-label="NIK & Nama"><div style="text-align:right;line-height:1.35;"><strong style="word-break:normal;overflow-wrap:normal;">${s.EmployeeNo}</strong><div style="font-weight:600;color:#0f172a;margin-top:2px;">${escapeHtml(s.Nama_Karyawan)}</div></div></td>
        <td data-label="Kategori"><span class="role-pill" style="${jenisBadgeStyle}">${escapeHtml(kategoriDisplay)}</span></td>
        <td data-label="Keterangan">${escapeHtml(keteranganDisplay)}</td>
        <td data-label="Lampiran Bukti">${fileHtml}</td>
        <td data-label="Status KTU">
          <span class="role-pill" style="${statusBadgeStyle}">${s.Status_Verifikasi}</span>
          ${s.Approved_KTU_By ? `<div style="font-size:0.72rem;color:#166534;margin-top:3px;">Oleh ${escapeHtml(s.Approved_KTU_By)} (${s.Approved_KTU_At || "-"})</div>` : ""}
        </td>
        <td data-label="Aksi"><div style="display:flex;gap:6px;flex-wrap:wrap;">${actionBtns.length ? actionBtns.join("") : "<span style='color:#94a3b8;'>—</span>"}</div></td>
      </tr>
    `;
  }).join("");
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
  const docId = document.getElementById("upload-sakit-doc-id").value;
  const fileInp = document.getElementById("upload-sakit-file");
  const noteVal = document.getElementById("upload-sakit-note").value.trim();
  const file = fileInp.files[0];
  if (!file) return;

  if (file.size > 2.5 * 1024 * 1024) {
    alert("Ukuran file maksimal 2.5 MB agar cepat tersimpan dan dibuka KTU!");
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
      Updated_At: nowIso
    });

    window.closeModal("modal-upload-sakit");
    await refreshAllData();
    alert("Lampiran berhasil diunggah dan dikirim untuk Approval KTU!");
  };
  reader.readAsDataURL(file);
});

window.approveSakitItdByKtu = async function (docId, isApprove) {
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
  const millSel = document.getElementById("emp-new-mill");
  if (!millSel) return;
  const allowedMills = parseAllowedMills(currentUser.Mill_Code);
  const mills = allowedMills.includes("ALL") ? ALL_20_MILLS : allowedMills;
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
      headers: { "Content-Type": "application/json" },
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
function populateMutasiDepartmentsDropdown(selectedDept = "") {
  const deptSel = document.getElementById("mutasi-dept-tujuan");
  if (!deptSel) return;

  const deptSet = new Set();
  masterEmployees.forEach(emp => {
    const d = String(emp.Department || "").trim().toUpperCase();
    if (d) deptSet.add(d);
  });
  if (selectedDept) deptSet.add(String(selectedDept).trim().toUpperCase());

  const sortedDepts = Array.from(deptSet).sort();
  deptSel.innerHTML =
    `<option value="">-- Pilih Department Tujuan --</option>` +
    sortedDepts.map(d => `<option value="${d}">${d}</option>`).join("");

  if (selectedDept) {
    deptSel.value = String(selectedDept).trim().toUpperCase();
  }
}

window.syncMutasiDeptFromCode = function () {
  const code = document.getElementById("mutasi-code-tujuan")?.value || "";
  const resolvedDept = resolveDepartmentFromCode(code, "");
  populateMutasiDepartmentsDropdown(resolvedDept);
};

function populateMutasiPositionsDropdown(selectedPos = "") {
  const posSel = document.getElementById("mutasi-pos-tujuan");
  if (!posSel) return;

  const posSet = new Set();
  masterEmployees.forEach(emp => {
    const p = String(emp.Position || "").trim().toUpperCase();
    if (p) posSet.add(p);
  });
  if (selectedPos) posSet.add(String(selectedPos).trim().toUpperCase());

  const sortedPositions = Array.from(posSet).sort();
  posSel.innerHTML =
    `<option value="">-- Pilih Jabatan / Position --</option>` +
    sortedPositions.map(p => `<option value="${p}">${p}</option>`).join("") +
    `<option value="__CUSTOM__">+ Ketik Jabatan Baru Manual...</option>`;

  if (selectedPos) {
    posSel.value = String(selectedPos).trim().toUpperCase();
  }
}

document.getElementById("mutasi-pos-tujuan")?.addEventListener("change", (e) => {
  if (e.target.value === "__CUSTOM__") {
    const manualPos = prompt("Ketik nama Position / Jabatan baru (Contoh: KR-PERSONALIA):");
    if (manualPos && manualPos.trim()) {
      populateMutasiPositionsDropdown(manualPos.trim().toUpperCase());
    } else {
      e.target.value = "";
    }
  }
});

function initMutasiKaryawanForm() {
  const millSel = document.getElementById("mutasi-mill-tujuan");
  if (!millSel || !currentUser) return;
  const allowedMills = parseAllowedMills(currentUser.Mill_Code);
  const mills = allowedMills.includes("ALL") ? ALL_20_MILLS : allowedMills;
  millSel.innerHTML = mills.map(m => `<option value="${m}">${m}</option>`).join("");
  window.syncMutasiDeptFromCode();
  populateMutasiPositionsDropdown();
}

document.getElementById("mutasi-search-nama")?.addEventListener("input", (e) => {
  const keyword = String(e.target.value || "").trim().toLowerCase();
  const nikSel = document.getElementById("mutasi-select-nik");
  const infoInput = document.getElementById("mutasi-asal-info");
  if (!nikSel) return;

  if (keyword.length < 2) {
    nikSel.innerHTML = `<option value="">-- Ketik minimal 2 huruf nama --</option>`;
    if (infoInput) infoInput.value = "";
    return;
  }

  const matches = masterEmployees.filter(emp =>
    String(emp.Nama_Karyawan || "").toLowerCase().includes(keyword) ||
    String(emp.EmployeeNo || "").toLowerCase().includes(keyword)
  );

  if (matches.length === 0) {
    nikSel.innerHTML = `<option value="">-- Nama tidak ditemukan di Data_Master --</option>`;
    if (infoInput) infoInput.value = "";
    return;
  }

  
nikSel.innerHTML = matches.map(emp =>
  `<option value="${emp.EmployeeNo}">${emp.Nama_Karyawan} — ${emp.EmployeeNo}</option>`
).join("");


  nikSel.dispatchEvent(new Event("change"));
});

document.getElementById("mutasi-select-nik")?.addEventListener("change", (e) => {
  const nik = String(e.target.value || "").trim().toUpperCase();
  const emp = masterEmployees.find(x => String(x.EmployeeNo || "").trim().toUpperCase() === nik);
  const infoInput = document.getElementById("mutasi-asal-info");
  const codeSel = document.getElementById("mutasi-code-tujuan");

  if (!emp) {
    if (infoInput) infoInput.value = "";
    return;
  }

  if (infoInput) {
    infoInput.value = emp.Position || "-";
  }
  populateMutasiPositionsDropdown(emp.Position || "");
  if (codeSel && emp.Code) {
    codeSel.value = emp.Code;
    window.syncMutasiDeptFromCode();
  }
});

document.getElementById("form-mutasi-karyawan")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const nik = document.getElementById("mutasi-select-nik")?.value.trim().toUpperCase();
  if (!nik) return alert("Pilih NIK karyawan yang akan dimutasi terlebih dahulu!");

  const empAsal = masterEmployees.find(x => String(x.EmployeeNo || "").trim().toUpperCase() === nik);
  if (!empAsal) return alert("Data karyawan tidak ditemukan di Data_Master!");

  const millTujuan = document.getElementById("mutasi-mill-tujuan").value.trim().toUpperCase();
  const codeTujuan = document.getElementById("mutasi-code-tujuan").value.trim().toUpperCase();
  const deptTujuan = resolveDepartmentFromCode(codeTujuan, "");
  const posTujuan = document.getElementById("mutasi-pos-tujuan").value.trim().toUpperCase();

  // Cek apakah Kerani Personalia memutasi karyawan dari wilayah/Mill yang bukan hak aksesnya
  const isCrossRegionByPersonalia = isPersonaliaUser(currentUser) &&
    currentUser.Role !== "Admin" &&
    currentUser.Role !== "Payroll" &&
    !canAccessMill(currentUser, empAsal.Mill_Code);

  if (isCrossRegionByPersonalia) {
    const konfirmasiReq = confirm(
      `Pengajuan Mutasi Lintas Wilayah (Memerlukan Approval Payroll / Admin):\n` +
      `Nama : ${empAsal.Nama_Karyawan}\n` +
      `NIK  : ${nik} (NIK asli tetap dipertahankan)\n` +
      `Dari : Mill ${empAsal.Mill_Code} (${empAsal.Department}) — Di luar wilayah Anda\n` +
      `Ke   : Mill ${millTujuan} (${deptTujuan} - ${posTujuan})\n\nKirim pengajuan mutasi ke Payroll / Admin?`
    );
    if (!konfirmasiReq) return;

    const idMutasi = `MUT-${millTujuan}-${Date.now().toString().slice(-6)}`;
    await set(ref(db, `Mutasi_Requests/${idMutasi}`), {
      ID_Mutasi: idMutasi,
      EmployeeNo: nik,
      Nama_Karyawan: empAsal.Nama_Karyawan,
      Mill_Asal: empAsal.Mill_Code,
      Department_Asal: empAsal.Department,
      Position_Asal: empAsal.Position || "-",
      Code_Asal: empAsal.Code || "-",
      Mill_Tujuan: millTujuan,
      Department_Tujuan: deptTujuan,
      Position_Tujuan: posTujuan,
      Code_Tujuan: codeTujuan,
      Absen: empAsal.Absen || "",
      TMK: empAsal.TMK || empAsal.Tanggal_Masuk || "",
      Tanggal_Masuk: empAsal.TMK || empAsal.Tanggal_Masuk || "",
      Tanggal_Lahir: empAsal.Tanggal_Lahir || "",
      Requested_By: currentUser.User_ID,
      Requested_By_Name: `${currentUser.Nama_Lengkap} (${currentUser.User_ID})`,
      Status_Mutasi: "Pending Payroll/Admin",
      Created_At: new Date().toISOString()
    });

    document.getElementById("form-mutasi-karyawan").reset();
    document.getElementById("mutasi-select-nik").innerHTML = `<option value="">-- Ketik nama karyawan dahulu --</option>`;
    initMutasiKaryawanForm();
    await refreshAllData();
    alert(`Pengajuan Mutasi ${idMutasi} berhasil dikirim! Menunggu persetujuan (Approval) dari Payroll atau Admin.`);
    return;
  }

  const konfirmasi = confirm(
    `Konfirmasi Mutasi Karyawan (NIK Asli Tetap Dipertahankan):\n` +
    `Nama : ${empAsal.Nama_Karyawan}\n` +
    `NIK  : ${nik}\n` +
    `Dari : Mill ${empAsal.Mill_Code} (${empAsal.Department})\n` +
    `Ke   : Mill ${millTujuan} (${deptTujuan} - ${posTujuan})\n\nLanjutkan proses mutasi?`
  );
  if (!konfirmasi) return;

  const tmkAsal = empAsal.TMK || empAsal.Tanggal_Masuk || "";
  const updatedEmp = {
    EmployeeNo: nik,
    Absen: empAsal.Absen || "",
    Nama_Karyawan: empAsal.Nama_Karyawan,
    Mill_Code: millTujuan,
    Department: deptTujuan,
    Position: posTujuan,
    Tanggal_Lahir: empAsal.Tanggal_Lahir || "",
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
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "upsertMaster", employee: updatedEmp })
    }).catch(err => console.warn("Sync mutasi karyawan ke Sheets:", err));
  }

  document.getElementById("form-mutasi-karyawan").reset();
  document.getElementById("mutasi-select-nik").innerHTML = `<option value="">-- Ketik nama karyawan dahulu --</option>`;
  initMutasiKaryawanForm();
  await loadMasterEmployees();
  alert(`Mutasi berhasil! ${empAsal.Nama_Karyawan} (${nik}) kini aktif di Mill ${millTujuan} - ${deptTujuan}.`);
});

window.renderMasterKaryawanTable = function () {
  const tbody = document.getElementById("master-karyawan-tbody");
  if (!tbody) return;

  const search = (document.getElementById("filter-emp-search")?.value || "").toLowerCase();
  const stFilter = document.getElementById("filter-emp-status")?.value || "ALL";

  const list = masterEmployees
    .filter(e => {
      if (!canAccessMill(currentUser, e.Mill_Code)) return false;
      if (stFilter !== "ALL" && e.Status_Karyawan !== stFilter) return false;
      if (search) {
        const hay = `${e.EmployeeNo} ${e.Nama_Karyawan} ${e.Department} ${e.Position}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.Created_At || "").localeCompare(String(a.Created_At || "")));

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align:center;color:#64748b;">Tidak ada data karyawan sesuai filter.</td></tr>`;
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
          <button type="button" class="btn btn-sm ${isAktif ? "btn-danger" : "btn-success"}" onclick="toggleKaryawanStatus('${e.EmployeeNo}', '${nextStatus}')">
            ${isAktif ? "Nonaktifkan" : "Aktifkan Kembali"}
          </button>
        </td>
      </tr>
    `;
  }).join("");
};

window.toggleKaryawanStatus = async function (empNo, newStatus) {
  if (!confirm(`Ubah status karyawan ${empNo} menjadi "${newStatus}"?`)) return;
  await update(ref(db, `Data_Master/${sanitizeKey(empNo)}`), {
    Status_Karyawan: newStatus
  });

  const emp = masterEmployees.find(x => x.EmployeeNo === empNo);
  if (emp && GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
    fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "application/json" },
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
  const tbody = document.getElementById("mutasi-approval-tbody");
  if (!tbody) return;

  const isPayrollOrAdmin = currentUser?.Role === "Payroll" || currentUser?.Role === "Admin";
  if (!isPayrollOrAdmin) return;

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
          ${isPending ? `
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
  if (role !== "Payroll" && role !== "Admin") {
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
        headers: { "Content-Type": "application/json" },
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
  if (currentUser?.Role !== "Admin") {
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

  const isAdmin = currentUser?.Role === "Admin";
  const isPayroll = currentUser?.Role === "Payroll";
  if (!isAdmin && !isPayroll) return;
const optAdmin = document.getElementById("opt-role-admin");
  if (optAdmin) optAdmin.style.display = isAdmin ? "" : "none";

  const millListEl = document.getElementById("list-wilayah-mill");
  const deptListEl = document.getElementById("list-wilayah-dept");
  if (millListEl && Array.isArray(masterEmployees)) {
    const uniqMills = [...new Set(masterEmployees.map(e => String(e.Mill_Code || "").trim().toUpperCase()).filter(Boolean))].sort();
    millListEl.innerHTML = `<option value="ALL">Semua Wilayah (ALL)</option>` +
      uniqMills.map(m => `<option value="${m}">${m}</option>`).join("");
  }
  if (deptListEl && Array.isArray(masterEmployees)) {
    const uniqDepts = [...new Set(masterEmployees.map(e => String(e.Department || "").trim().toUpperCase()).filter(Boolean))].sort();
    deptListEl.innerHTML = `<option value="ALL">Semua Department (ALL)</option>` +
      uniqDepts.map(d => `<option value="${d}">${d}</option>`).join("");
  }
  const [usersSnap, sessSnap] = await Promise.all([
    get(ref(db, "Users")),
    get(ref(db, "Active_Sessions"))
  ]);

  const activeMap = sessSnap.exists() ? sessSnap.val() : {};
  const users = usersSnap.exists() ? Object.values(usersSnap.val()) : [];

  users.sort((a, b) => {
    const aOn = activeMap[sanitizeKey(a.User_ID)] ? 0 : 1;
    const bOn = activeMap[sanitizeKey(b.User_ID)] ? 0 : 1;
    if (aOn !== bOn) return aOn - bOn;
    return String(a.User_ID).localeCompare(String(b.User_ID));
  });

  tbody.innerHTML = users.map(u => {
    const sess = activeMap[sanitizeKey(u.User_ID)];
    const statusHtml = sess
      ? `<span style="color:#16a34a;font-weight:bold;">🟢 Online</span><br><small><code>${sess.Device_ID}</code> (${sess.Login_At})</small>`
      : `<span style="color:#64748b;">⚪ Offline</span>`;

    const isPayroll = String(currentUser?.Role || "").trim().toUpperCase() === "PAYROLL";
    const isTargetAdmin = String(u.Role || "").trim().toUpperCase() === "ADMIN" || String(u.User_ID || "").toUpperCase().startsWith("ADM");
    const canSeePass = isAdmin || (isPayroll && !isTargetAdmin);

    const passDisplay = canSeePass
      ? `<code style="background:#fef3c7;padding:2px 6px;border-radius:4px;">${u.Password}</code>`
      : `<span style="color:#94a3b8;">••••••</span>`;

    return `
      <tr style="${sess ? "background:#f0fdf4;" : ""}">
        <td><strong>${u.User_ID}</strong></td>
        <td>${u.Nama_Lengkap}</td>
        <td>${u.Role}<br><small>${u.Jabatan_Spesifik || "-"}</small></td>
        <td><strong>${u.Mill_Code}</strong> • ${u.Department}</td>
        <td>${passDisplay}</td>
        <td>${statusHtml}</td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          ${isAdmin ? `<button class="btn btn-sm btn-primary" onclick="adminResetPassword('${u.User_ID}')">🔑 Reset Pass</button>` : ""}
          ${sess ? `<button class="btn btn-sm btn-danger" onclick="resetSession('${u.User_ID}')">👢 Kick Sesi</button>` : `<span style="color:#94a3b8;font-size:0.78rem;">Tidak login</span>`}
        </td>
      </tr>
    `;
  }).join("");
}

window.adminResetPassword = async function (targetUserId) {
  if (currentUser?.Role !== "Admin") return;
  const newPass = prompt(`Masukkan password baru untuk user ${targetUserId}:`);
  if (!newPass || newPass.trim().length < 3) return;
  await updatePasswordEverywhere(targetUserId, newPass.trim());
  await loadAdminUsersAndSessions();
  alert(`Password untuk ${targetUserId} berhasil di-reset menjadi "${newPass.trim()}" dan otomatis diperbarui di Google Sheets!`);
};

window.resetSession = async function (userId) {
  if (currentUser?.Role !== "Admin" && currentUser?.Role !== "Payroll") {
    alert("Akses ditolak! Hanya Admin atau Payroll yang dapat melakukan Kick Sesi.");
    return;
  }
  if (!confirm(`Keluarkan (kick) user ${userId} dari perangkat yang sedang aktif?`)) return;
  await remove(ref(db, `Active_Sessions/${sanitizeKey(userId)}`));
  await loadAdminUsersAndSessions();
  alert(`User ${userId} berhasil dikeluarkan dari sesi aktif!`);
};
document.getElementById("form-create-user")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const isAdmin = currentUser?.Role === "Admin";
  const isPayroll = currentUser?.Role === "Payroll";
  if (!isAdmin && !isPayroll) {
    alert("Akses ditolak! Hanya Admin atau Payroll yang dapat membuat akun baru.");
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
  if (!isAdmin && role === "Admin") {
    alert("Akun Payroll tidak diizinkan membuat akun dengan role Admin.");
    return;
  }
  if (password.length < 3) {
    alert("Password minimal 3 karakter!");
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

    // 2. Kirim ke Google Sheets via Webhook GAS (Kode.gs)
    if (GOOGLE_SHEETS_WEBHOOK_URL && GOOGLE_SHEETS_WEBHOOK_URL.startsWith("https://")) {
      fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "addUser",
          data: newUserObj
        })
      }).catch(err => console.warn("Gagal kirim user baru ke Google Sheets:", err));
    }

    document.getElementById("form-create-user").reset();
    document.getElementById("new-user-dept").value = "ALL";
    await loadAdminUsersAndSessions();
    alert(`Akun "${userId}" (${namaLengkap}) berhasil dibuat dan disimpan ke Firebase & Google Sheets!`);
  } catch (err) {
    console.error(err);
    alert("Gagal membuat akun baru: " + err.message);
  } finally {
    btn.disabled = false;
    btn.innerText = "💾 Simpan Akun Baru";
  }
});
document.getElementById("import-users-file")?.addEventListener("change", (e) => {
  importExcelToRTDB(e.target.files[0], "Users", "User_ID");
});

document.getElementById("import-karyawan-file")?.addEventListener("change", (e) => {
  importExcelToRTDB(e.target.files[0], "Data_Master", "EmployeeNo");
});

function importExcelToRTDB(file, nodeName, keyCol) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (evt) => {
    const wb = XLSX.read(evt.target.result, { type: "binary" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
    if (rows.length === 0) return;
    const bulkObj = {};
    let count = 0;
    rows.forEach(r => {
      const id = String(r[keyCol] || "").trim();
      if (id) {
        if (nodeName === "Data_Master") {
          r.Department = resolveDepartmentFromCode(r.Code, r.Department);
        }
        bulkObj[sanitizeKey(id)] = r;
        count++;
      }
    });
    await update(ref(db, nodeName), bulkObj);
    alert(`Berhasil mengimpor ${count} baris ke ${nodeName}!`);
    await loadMasterEmployees();
    if (currentUser?.Role === "Admin" || currentUser?.Role === "Payroll") {
      await loadAdminUsersAndSessions();
    }
  };
  reader.readAsBinaryString(file);
}
