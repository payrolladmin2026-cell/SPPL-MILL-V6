/* ==========================================================================
   MONITORING LEMBUR GABUNGAN — LOGIKA LOKAL (1 TAB/SHEET = 1 COMPANY)
   • Deteksi otomatis jumlah & nama tab company (bisa 8, lebih, atau berubah)
   • Auto-scan baris header di baris 1–15 (aman untuk sheet seperti PBL)
   • Persistensi lokal di IndexedDB (tahan F5 tanpa server/CMD/VS Code)
   • Visualisasi Chart.js bergaya Modern Minimalist Premium Dashboard V14
   ========================================================================== */

(() => {
  'use strict';

  /* ---------- KONFIGURASI ---------- */
  const DB_NAME_BASE = 'MonitoringLemburGabunganDB';
  let DB_NAME = `${DB_NAME_BASE}_inactive`;
  let activeUserKey = '';
  let loadedUserKey = '';
  let activationToken = 0;
  let eventsBound = false;
  const DB_VERSION = 2;
  const PARSER_VERSION = 5;
  const STORE_NAME = 'datasets';
  const BUDGET_STORE_NAME = 'budgets';
  const BUDGET_LOG_STORE_NAME = 'budget_logs';
  const ACTIVE_KEY = 'latestWorkbook';
  const ACTIVE_BUDGET_KEY = 'latestBudgetMap';
  const BUDGET_LOG_KEY = 'latestBudgetLogs';
  const MAX_BUDGET_LOGS = 30;
  const BUDGET_WARN_PCT = 80;
  const THEME_KEY_BASE = 'mlg-theme-v14';
  let THEME_KEY = `${THEME_KEY_BASE}_inactive`;

  const BUDGET_ALIASES = {
    nik: ['nik', 'employeeno', 'employee no', 'id karyawan', 'no karyawan', 'emp no', 'emp_no', 'no. induk', 'no induk'],
    nama: ['fullname', 'full name', 'nama karyawan', 'nama', 'employee name', 'name'],
    budget: [
      'budget total',
      'total budget',
      'budget baru',
      'budget_baru',
      'budget revisi',
      'revisi budget',
      'budget jam',
      'budget (jam)',
      'kuota jam',
      'kuota (jam)',
      'limit jam',
      'target jam',
      'budget',
      'kuota',
      'limit',
      'target',
      'plafon',
      'anggaran',
    ],
    budgetExclude: ['budget lama', 'old budget', 'budget sebelumnya', 'previous budget', 'aktual', 'actual', 'selisih', 'serapan', 'persen', '%', 'sisa'],
    note: ['keterangan', 'catatan', 'note', 'notes', 'alasan', 'remark', 'remarks'],
  };

  // Tab non-company yang otomatis dilewati (nama tab berawalan "_" juga dilewati)
  const IGNORE_SHEETS = [
    'REKAP',
    'RINGKASAN',
    'MASTER',
    'TEMPLATE',
    'PETUNJUK',
    'SUMMARY',
    'DASHBOARD',
    'CONTOH',
    'INFO',
    'README',
    'CONFIG',
    'LIST PT',
  ];

  // Alias header (case-insensitive) agar tahan sedikit variasi penulisan
  const ALIASES = {
    empNo: ['employeeno', 'employee no', 'nik', 'id karyawan', 'no karyawan', 'emp no', 'emp_no', 'no. induk'],
    fullName: ['fullname', 'full name', 'nama', 'nama karyawan', 'employee name', 'name'],
    jabatan: ['jabatan', 'position', 'posisi', 'job title', 'title'],
    department: ['department', 'departemen', 'dept', 'divisi', 'bagian', 'section', 'mill', 'unit'],
    rpPriority: [
      'rp total',
      'total lembur rp',
      'total lembur (rp)',
      'lembur rupiah',
      'total rp',
      'nominal lembur',
      'biaya lembur',
      'total biaya lembur',
      'total lembur',
      'lembur rp',
      'rupiah',
    ],
    jam: ['total jam', 'lembur jam', 'jam lembur', 'lembur konversi', 'total konversi', 'summary'],
  };

  // Palet Warna Premium V14 (Emerald, Teal, Soft Blue, Slate harmonis — siklus aman >20 PT)
  const PALETTE_V14 = [
    '#10b981', // Emerald Green (Primary)
    '#14b8a6', // Teal (Secondary)
    '#3b82f6', // Soft Blue (Accent)
    '#64748b', // Slate Gray (Neutral)
    '#34d399', // Mint Emerald
    '#2dd4bf', // Soft Teal
    '#60a5fa', // Sky Blue
    '#059669', // Deep Emerald
    '#0d9488', // Deep Teal
    '#38bdf8', // Light Cyan Blue
    '#475569', // Cool Slate
    '#94a3b8', // Muted Slate
  ];

  // Pemetaan Company Excel ke Mill_Code resmi SPPL-MILL.
  const COMPANY_TO_MILL_CODE = {
    SAL: 'K05', TBS: 'K06', PSL: 'K07', PAM: 'K09', PBL: 'K10', PMK: 'K11', HPS: 'K12',
    'SBW-S': 'K13', 'SBW-B': 'K14', MUB: 'K15', ISS: 'K18', 'PTL 1': 'K19', 'PTL 2': 'K21',
    'MUB-K': 'K23', PSP: 'K24', MPL: 'K25', PAR: 'K26', KSS: 'K27', PLPB: 'K28', SUP: 'K29',
    CAS: 'K33', MSN: 'K34'
  };
  const SPPL_DEPARTMENTS = ['PROSES 1', 'PROSES 2', 'KCP', 'SORTASI', 'LABORATORIUM', 'BENGKEL', 'KANTOR', 'KEAMANAN'];
  // Warna stabil per Company agar PT yang sama selalu memiliki warna sama pada seluruh grafik.
  const COMPANY_COLORS = {
    CAS: '#0EA5E9', MSN: '#F97316', PBL: '#8B5CF6', 'SBW-S': '#0D9488',
    'SBW-B': '#EAB308', MUB: '#EC4899', ISS: '#6366F1', KSS: '#EF4444',
    SAL: '#14B8A6', TBS: '#A855F7', PSL: '#F59E0B', PAM: '#64748B', PMK: '#22C55E',
    HPS: '#06B6D4', 'PTL 1': '#D946EF', 'PTL 2': '#84CC16', 'MUB-K': '#FB7185',
    PSP: '#A3A3A3', MPL: '#2563EB', PAR: '#C026D3', PLPB: '#059669', SUP: '#B45309'
  };

  const TOTAL_ROW_REGEX = /^(grand\s*)?total\b|^sub\s*total\b|^jumlah\b|^rata[\s-]rata\b|^average\b|^summary\b$/i;
  const WEEKLY_COL_REGEX = /^(q\s*\d+\s*[-–_]?\s*week\s*\d+|week\s*\d+|minggu\s*\d+|w\s*[1-6])$/i;

  /* ---------- STATE APLIKASI ---------- */
  const state = {
    dataset: null, // { fileName, updatedAt, isDemo, companies: {...}, companyOrder: [], diagnostics: {...}, groupLabel, hasJam }
    selectedCompany: 'ALL',
    selectedGroup: 'ALL',
    selectedPeriod: 'ALL',
    spplContext: null,
    companyMetric: 'rp', // 'rp' | 'emp' | 'jam'
    searchQuery: '',
    sortKey: '_rp',
    sortDir: 'desc',
    page: 1,
    pageSize: 15,
    filteredRows: [],
    budgetFilter: 'ALL', // 'ALL' | 'OVER' | 'WARNING' | 'AMAN' | 'EMPTY'
    budgetMap: {},       // { [NORMALIZED_NIK]: { nik, budget, nama, note, updatedAt, sourceFile } }
    budgetLogs: [],      // array riwayat update budget
    budgetTab: 'upload', // 'upload' | 'manage' | 'history'
    budgetWorkbook: null,
    budgetFileName: '',
    budgetSelectedSheet: '',
    budgetPreview: null, // hasil parse & validasi sheet budget
    budgetPreviewFilter: 'ALL',
    budgetManageSearch: '',
    budgetEditingNik: null,
  };

  const charts = {
    company: null,
    share: null,
    weekly: null,
    group: null,
  };

  /* ---------- SHORTCUT DOM ---------- */
  const $ = (id) => document.getElementById(id);

  const dom = {
    html: $('sppl-build-dashboard'),
    statusText: $('data-status-text'),
    fileInput: $('excel-file-input'),
    btnUpload: $('btn-upload-excel'),
    btnEmptyUpload: $('btn-empty-upload'),
    btnLoadDemo: $('btn-load-demo'),
    btnParseInfo: $('btn-parse-info'),
    parseInfoLabel: $('parse-info-label'),
    btnTheme: $('btn-theme-toggle'),
    btnClear: $('btn-clear-storage'),
    btnExport: $('btn-export-xlsx'),
    libWarning: $('lib-warning'),
    emptyState: $('empty-state'),
    inlineDropzone: $('inline-dropzone'),
    dropOverlay: $('drop-overlay'),
    dashboardMain: $('dashboard-main'),
    companyPills: $('company-pills'),
    filterGroupLabel: $('filter-group-label'),
    filterGroup: $('filter-group'),
    kpiTotalRp: $('kpi-total-rp'),
    kpiTotalRpSub: $('kpi-total-rp-sub'),
    kpiTotalEmp: $('kpi-total-emp'),
    kpiTotalEmpSub: $('kpi-total-emp-sub'),
    kpiMetricLabel: $('kpi-metric-label'),
    kpiMetricValue: $('kpi-metric-value'),
    kpiMetricSub: $('kpi-metric-sub'),
    kpiTbsValue: $('kpi-tbs-value'),
    kpiTbsSub: $('kpi-tbs-sub'),
    kpiCostTbsValue: $('kpi-cost-tbs-value'),
    kpiCostTbsSub: $('kpi-cost-tbs-sub'),
    weekFilter: $('sppl-week-filter'),
    tbsDateFrom: $('sppl-tbs-date-from'),
    tbsDateTo: $('sppl-tbs-date-to'),
    dataNote: $('sppl-dashboard-data-note'),
    metricBtnJam: $('metric-btn-jam'),
    chartCompanySub: $('chart-company-sub'),
    chartShareSub: $('chart-share-sub'),
    donutCenterValue: $('donut-center-value'),
    donutLegend: $('donut-legend'),
    chartWeeklyTitle: $('chart-weekly-title'),
    chartWeeklySub: $('chart-weekly-sub'),
    chartWeeklyBadge: $('chart-weekly-badge'),
    chartGroupTitle: $('chart-group-title'),
    chartGroupSub: $('chart-group-sub'),
    tableCountLabel: $('table-count-label'),
    searchInput: $('search-input'),
    pageSizeSelect: $('page-size-select'),
    tableHead: $('table-head'),
    tableBody: $('table-body'),
    paginationInfo: $('pagination-info'),
    btnPrevPage: $('btn-prev-page'),
    btnNextPage: $('btn-next-page'),
    tooltip: $('chart-tooltip'),
    parseModal: $('parse-modal'),
    parseModalBody: $('parse-modal-body'),
    filterBudgetStatus: $('filter-budget-status'),
    budgetSummaryStrip: $('budget-summary-strip'),
    btnOpenBudgetModal: $('btn-open-budget-modal'),
    budgetCountBadge: $('budget-count-badge'),
    budgetModal: $('budget-modal'),
    budgetTabCount: $('budget-tab-count'),
    budgetPanelUpload: $('budget-panel-upload'),
    budgetPanelManage: $('budget-panel-manage'),
    budgetPanelHistory: $('budget-panel-history'),
    budgetTemplateHint: $('budget-template-hint'),
    btnDownloadBudgetTemplate: $('btn-download-budget-template'),
    btnImportBudget: $('btn-import-budget'),
    budgetFileInput: $('budget-file-input'),
    budgetDropzone: $('budget-dropzone'),
    budgetDropzoneTitle: $('budget-dropzone-title'),
    budgetDropzoneSub: $('budget-dropzone-sub'),
    budgetSheetPicker: $('budget-sheet-picker'),
    budgetSheetSelect: $('budget-sheet-select'),
    budgetSheetMeta: $('budget-sheet-meta'),
    budgetPreviewWrap: $('budget-preview-wrap'),
    budgetPreviewSummary: $('budget-preview-summary'),
    budgetPreviewFilters: $('budget-preview-filters'),
    btnDownloadBudgetErrors: $('btn-download-budget-errors'),
    budgetPreviewTbody: $('budget-preview-tbody'),
    budgetPreviewFootnote: $('budget-preview-footnote'),
    btnResetBudgetPreview: $('btn-reset-budget-preview'),
    btnCommitBudget: $('btn-commit-budget'),
    budgetManageSearch: $('budget-manage-search'),
    btnExportBudgetActive: $('btn-export-budget-active'),
    btnClearAllBudget: $('btn-clear-all-budget'),
    budgetManageTbody: $('budget-manage-tbody'),
    budgetManageFootnote: $('budget-manage-footnote'),
    budgetHistoryList: $('budget-history-list'),
    toast: $('toast'),
  };

  /* ---------- UTILITAS FORMAT & PARSING ANGKA ---------- */
  const normalizeText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const normalizeKey = (v) => normalizeText(v).toLowerCase();

  function toNumber(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    if (typeof val === 'boolean' || val == null) return 0;
    const raw = String(val).replace(/rp\.?/gi, '').replace(/[^\d.,-]/g, '').trim();
    if (!raw || raw === '-' || raw === '.') return 0;

    const dots = (raw.match(/\./g) || []).length;
    const commas = (raw.match(/,/g) || []).length;

    let clean = raw;
    if (dots > 0 && commas > 0) {
      clean = raw.lastIndexOf(',') > raw.lastIndexOf('.')
        ? raw.replace(/\./g, '').replace(',', '.')
        : raw.replace(/,/g, '');
    } else if (dots > 1) {
      clean = raw.replace(/\./g, '');
    } else if (commas > 1) {
      clean = raw.replace(/,/g, '');
    } else if (commas === 1) {
      const decimals = raw.split(',')[1];
      clean = decimals.length === 3 ? raw.replace(',', '') : raw.replace(',', '.');
    } else if (dots === 1) {
      const decimals = raw.split('.')[1];
      // Pada data lembur Indonesia, "500.000" biasanya ribuan bukan 500 koma 000
      if (decimals.length === 3 && raw.replace('-', '').length >= 5) {
        clean = raw.replace('.', '');
      }
    }

    const num = Number(clean);
    return Number.isFinite(num) ? num : 0;
  }

  function normalizeEmployeeNo(value) {
    const key = normalizeText(value).replace(/\s+/g, '').toUpperCase();
    return /^\d+$/.test(key) ? key.replace(/^0+(?=\d)/, '') : key;
  }

  function normalizeSpplDepartment(value) {
    const text = normalizeText(value).toUpperCase()
      .replace(/^STASIUN\s*:\s*/, '')
      .replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    if (/PROSES\s*1|PROSES\s*I\b/.test(text)) return 'PROSES 1';
    if (/PROSES\s*2|PROSES\s*II\b/.test(text)) return 'PROSES 2';
    for (const dept of SPPL_DEPARTMENTS) if (text === dept || text.includes(dept)) return dept;
    // PROSES tanpa nomor tidak dapat dipastikan sebagai PROSES 1 atau PROSES 2.
    if (text === 'PROSES' || text === 'STASIUN PROSES') return '';
    // Department/stasiun lain (mis. KTU dan ESTATE) tetap dinormalisasi dengan
    // menghilangkan prefix STASIUN agar tidak muncul sebagai dua nama berbeda.
    if (['', '-', 'N/A', 'NA', 'TIDAK TERIDENTIFIKASI', 'UNASSIGNED'].includes(text)) return '';
    return text;
  }

  // Label filter menyatukan PROSES 1 + PROSES 2 menjadi PROSES.
  // Label detail tetap mempertahankan PROSES 1/2 untuk Top Department dan tabel.
  function getDashboardDepartmentLabels(value) {
    const raw = normalizeText(value).toUpperCase();
    const withoutPrefix = raw.replace(/^STASIUN\s*:\s*/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const department = normalizeSpplDepartment(withoutPrefix);
    if (department) {
      return {
        group: department,
        filterGroup: ['PROSES 1', 'PROSES 2'].includes(department) ? 'PROSES' : department,
        topDepartment: department,
      };
    }
    if (withoutPrefix === 'PROSES' || withoutPrefix === 'STASIUN PROSES') {
      return {
        group: 'PROSES (BELUM DIPETAKAN)',
        filterGroup: 'PROSES',
        topDepartment: 'PROSES (BELUM DIPETAKAN)',
      };
    }
    const fallback = withoutPrefix || 'TIDAK TERIDENTIFIKASI';
    return {
      group: fallback,
      filterGroup: fallback,
      topDepartment: fallback,
    };
  }

  function getSpplEmployeeMap(context) {
    const map = new Map();
    const add = (empNo, mill, dept, priority) => {
      const employeeKey = normalizeEmployeeNo(empNo);
      const millCode = normalizeText(mill).toUpperCase();
      const department = normalizeSpplDepartment(dept);
      if (!employeeKey || !millCode || !department) return;
      const key = `${millCode}|${employeeKey}`;
      const old = map.get(key);
      if (!old || priority > old.priority) map.set(key, { Mill_Code: millCode, Department: department, priority });
    };
    (context?.employees || []).forEach(row => add(row.EmployeeNo, row.Mill_Code, row.Department, 1));
    (context?.approvedRows || []).forEach(row => add(row.EmployeeNo, row.Mill_Code, row.Department, 3));
    (context?.realisasiRows || []).forEach(doc => {
      (doc.Details || []).forEach(detail => add(detail.EmployeeNo, doc.Mill_Code, doc.Department, 2));
    });
    return map;
  }

  function getCompanyMillCode(companyName) {
    return COMPANY_TO_MILL_CODE[normalizeText(companyName).toUpperCase()] || '';
  }

  function parseTbsNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = toNumber(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function getSpplTbsRows(context) {
    if (!context?.scopeValid) return [];
    if (!context?.sourceFlags?.canUseApproved && !context?.sourceFlags?.canUseRealisasi) return [];
    const allowedMills = new Set((context?.allowedMills || []).map(v => String(v).toUpperCase()));
    const allowedDepartments = new Set((context?.allowedDepartments || []).map(v => normalizeSpplDepartment(v)).filter(Boolean));
    const departmentPriority = { 'PROSES 1': 3, 'PROSES 2': 2, 'KCP': 1 };
    const approved = new Map();
    const realisasi = new Map();
    const makeKey = row => `${String(row.Tanggal_Lembur || '').slice(0, 10)}|${String(row.Mill_Code || '').toUpperCase()}`;

    const add = (target, row) => {
      const date = String(row.Tanggal_Lembur || '').slice(0, 10);
      const mill = String(row.Mill_Code || '').toUpperCase();
      const dept = normalizeSpplDepartment(row.Department);
      const kg = parseTbsNumber(row.Olah_TBS_Kg);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !mill || !['PROSES 1', 'PROSES 2', 'KCP'].includes(dept) || kg === null) return;
      if (allowedMills.size && !allowedMills.has(mill)) return;
      if (allowedDepartments.size && !allowedDepartments.has(dept)) return;

      const key = makeKey(row);
      const priority = departmentPriority[dept] || 0;
      const existing = target.get(key);
      // Olah TBS adalah volume pabrik yang sama di P1/P2/KCP.
      // Simpan satu nilai per tanggal + Mill; pilih P1, fallback P2, lalu KCP.
      const shouldReplace = !existing
        || (kg > 0 && existing.kg <= 0)
        || ((kg > 0) === (existing.kg > 0) && priority > existing.priority);
      if (shouldReplace) {
        target.set(key, { date, mill, dept, kg, priority });
      }
    };

    (context?.approvedRows || []).forEach(row => add(approved, row));
    (context?.realisasiRows || []).forEach(row => {
      const status = String(row.Status_Realisasi || '').toLowerCase();
      if (status.startsWith('rejected')) return;
      add(realisasi, row);
    });

    // Data Approved menjadi sumber utama; Realisasi hanya mengisi tanggal/Mill yang belum ada.
    const combined = new Map(realisasi);
    approved.forEach((value, key) => combined.set(key, value));
    return Array.from(combined.values());
  }

  function dateBetween(date, from, to) {
    const d = String(date || '').slice(0, 10);
    if (!d) return false;
    return (!from || d >= from) && (!to || d <= to);
  }

  function getPeriodCode() { return state.selectedPeriod === 'ALL' ? '' : state.selectedPeriod; }

  function getRowRpValue(row) {
    const q = getPeriodCode();
    return q ? Number(row._weeklyRp?.[q] || 0) : Number(row._rp || 0);
  }

  function getRowJamValue(row) {
    const q = getPeriodCode();
    if (!q) return Number(row._jam || 0);
    const label = (state.dataset?.weeklyLabels || []).find(value => new RegExp('^' + q + '\\b', 'i').test(value));
    return label ? Number(row._weekly?.[label] || 0) : 0;
  }

  function getTbsDateFilter() {
    return { from: dom.tbsDateFrom?.value || '', to: dom.tbsDateTo?.value || '' };
  }

  function setDefaultTbsDates() {
    if (!state.dataset) return;
    const range = state.selectedPeriod === 'ALL'
      ? state.dataset.dateRange
      : state.dataset.weekRanges?.[state.selectedPeriod];
    if (!range) return;
    if (dom.tbsDateFrom) dom.tbsDateFrom.value = range.from || '';
    if (dom.tbsDateTo) dom.tbsDateTo.value = range.to || '';
    syncTbsDateBounds();
  }

  function syncTbsDateBounds() {
    const from = dom.tbsDateFrom?.value || '';
    const to = dom.tbsDateTo?.value || '';
    if (dom.tbsDateTo) dom.tbsDateTo.min = from;
    if (dom.tbsDateFrom) dom.tbsDateFrom.max = to;
  }

  function getCurrentCompanyCodes() {
    if (state.selectedCompany === 'ALL') return new Set(state.dataset?.companyOrder.map(getCompanyMillCode).filter(Boolean) || []);
    const code = getCompanyMillCode(state.selectedCompany);
    return new Set(code ? [code] : []);
  }

  function getTbsRowsForFilter(departments) {
    const { from, to } = getTbsDateFilter();
    const millCodes = getCurrentCompanyCodes();
    return getSpplTbsRows(state.spplContext).filter(row =>
      departments.includes(row.dept) && (!millCodes.size || millCodes.has(row.mill)) && dateBetween(row.date, from, to)
    );
  }

  function getDatasetPeriodRange() {
    return state.selectedPeriod === 'ALL' ? state.dataset?.dateRange : state.dataset?.weekRanges?.[state.selectedPeriod];
  }

  function isExactCostPeriodDateRange() {
    const expected = getDatasetPeriodRange();
    const current = getTbsDateFilter();
    return Boolean(expected?.from && expected?.to && current.from === expected.from && current.to === expected.to);
  }

  function calculateCostPerTbs() {
    const selectedDept = normalizeText(state.selectedGroup).toUpperCase();
    let costGroups = [];
    if (selectedDept === 'ALL') costGroups = ['PROSES', 'KCP'];
    else if (selectedDept === 'PROSES') costGroups = ['PROSES'];
    else if (selectedDept === 'KCP') costGroups = ['KCP'];

    if (!costGroups.length || !isExactCostPeriodDateRange()) {
      return {
        valid: false,
        value: null,
        top: null,
        reason: costGroups.length ? 'Biaya tersedia per minggu. Pilih satu periode penuh.' : 'Pilih PROSES, KCP, atau Semua Department.',
      };
    }

    // Biaya P1, P2, dan KCP dijumlahkan; baris STASIUN: PROSES yang belum
    // terpetakan tetap masuk ke kelompok PROSES agar biaya tidak hilang.
    const costRows = getCompanyRows(state.selectedCompany).filter(row =>
      costGroups.includes(String(row._filterGroup || row._group || '').toUpperCase())
    );
    const totalCost = costRows.reduce((sum, row) => sum + getRowRpValue(row), 0);

    // Volume TBS hanya satu kali per tanggal/Mill meskipun tercatat pada P1, P2, dan KCP.
    const tbsRows = getTbsRowsForFilter(['PROSES 1', 'PROSES 2', 'KCP']);
    const totalTbs = tbsRows.reduce((sum, row) => sum + row.kg, 0);
    if (totalTbs <= 0) {
      return { valid: false, value: null, top: null, reason: 'Data Olah TBS SPPL belum tersedia untuk periode dan Mill ini.' };
    }

    const value = totalCost / totalTbs;
    const byCompany = new Map();
    costRows.forEach(row => {
      const company = row._company;
      const cur = byCompany.get(company) || { cost: 0, tbs: 0 };
      cur.cost += getRowRpValue(row);
      byCompany.set(company, cur);
    });
    tbsRows.forEach(row => {
      const company = Object.keys(COMPANY_TO_MILL_CODE).find(name => COMPANY_TO_MILL_CODE[name] === row.mill);
      if (!company) return;
      const cur = byCompany.get(company) || { cost: 0, tbs: 0 };
      cur.tbs += row.kg;
      byCompany.set(company, cur);
    });
    const top = Array.from(byCompany.entries())
      .filter(([, item]) => item.tbs > 0)
      .map(([company, item]) => ({ company, ratio: item.cost / item.tbs }))
      .sort((a, b) => b.ratio - a.ratio)[0] || null;
    return { valid: true, value, totalCost, totalTbs, top, reason: '' };
  }

  function applySpplClassification(dataset, context) {
    if (!dataset) return;
    if (!context?.scopeValid) {
      dataset.companyOrder = [];
      dataset.companies = {};
      dataset.diagnostics = dataset.diagnostics || {};
      dataset.diagnostics.scopeBlocked = true;
      return;
    }
    const employeeMap = getSpplEmployeeMap(context);
    const allowedMills = new Set((context?.allowedMills || []).map(v => String(v).toUpperCase()));
    const allowedDepts = new Set((context?.allowedDepartments || []).map(v => normalizeSpplDepartment(v)).filter(Boolean));
    let unmappedProcessRows = 0;
    const unmappedProcessRowsByCompany = {};
    let hiddenByScope = 0;

    dataset.companyOrder = dataset.companyOrder.filter(company => {
      const mill = getCompanyMillCode(company);
      return Boolean(mill) && allowedMills.has(mill);
    });

    Object.keys(dataset.companies || {}).forEach(company => {
      if (!dataset.companyOrder.includes(company)) { delete dataset.companies[company]; return; }
      const mill = getCompanyMillCode(company);
      const rows = dataset.companies[company].rows || [];
      dataset.companies[company].rows = rows.filter(row => {
        const mapped = employeeMap.get(`${mill}|${normalizeEmployeeNo(row._empNo)}`);
        let sourceDepartment = '';
        if (mapped && mapped.Mill_Code === mill) {
          sourceDepartment = mapped.Department;
          row._departmentMapped = true;
        } else {
          sourceDepartment = row._stationMarker || row._baseGroup || row._group || 'TIDAK TERIDENTIFIKASI';
          row._departmentMapped = false;
        }

        const labels = getDashboardDepartmentLabels(sourceDepartment);
        row._group = labels.group;
        row._filterGroup = labels.filterGroup;
        row._topDepartment = labels.topDepartment;
        row._millCode = mill;

        if (!row._departmentMapped && labels.filterGroup === 'PROSES') {
          unmappedProcessRows++;
          unmappedProcessRowsByCompany[company] = (unmappedProcessRowsByCompany[company] || 0) + 1;
        }

        if (allowedDepts.size) {
          const exactDepartment = normalizeSpplDepartment(sourceDepartment);
          if (!exactDepartment || !SPPL_DEPARTMENTS.includes(exactDepartment)) {
            // Stasiun di luar daftar 8 Department SPPL (mis. KTU/ESTATE) hanya
            // ditampilkan untuk akun yang memang memiliki cakupan seluruh Department.
            if (context?.allDepartmentsAllowed && labels.group !== 'TIDAK TERIDENTIFIKASI') return true;
            hiddenByScope++;
            return false;
          }
          if (!allowedDepts.has(exactDepartment)) {
            hiddenByScope++;
            return false;
          }
        }
        return true;
      });
    });

    dataset.companyOrder = dataset.companyOrder.filter(company => (dataset.companies[company]?.rows || []).length > 0);
    dataset.diagnostics = dataset.diagnostics || {};
    dataset.diagnostics.unmappedProcessRows = unmappedProcessRows;
    dataset.diagnostics.unmappedProcessRowsByCompany = unmappedProcessRowsByCompany;
    dataset.diagnostics.hiddenByScope = hiddenByScope;
    dataset.diagnostics.departmentMapCount = employeeMap.size;
    dataset.hasSpplTbs = Boolean(context?.sourceFlags?.canUseApproved || context?.sourceFlags?.canUseRealisasi);
  }

  function formatRp(num) {
    const val = Math.round(Number(num) || 0);
    return 'Rp ' + val.toLocaleString('id-ID');
  }

  function formatRpCompact(num) {
    const abs = Math.abs(Number(num) || 0);
    const sign = num < 0 ? '-' : '';
    if (abs >= 1e9) return `${sign}Rp ${(abs / 1e9).toFixed(2).replace('.', ',')} M`;
    if (abs >= 1e6) return `${sign}Rp ${(abs / 1e6).toFixed(1).replace('.', ',')} jt`;
    if (abs >= 1e3) return `${sign}Rp ${Math.round(abs / 1e3).toLocaleString('id-ID')} rb`;
    return `${sign}Rp ${Math.round(abs).toLocaleString('id-ID')}`;
  }

  function formatNumber(num, maxDecimals = 0) {
    return (Number(num) || 0).toLocaleString('id-ID', {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxDecimals,
    });
  }

  function formatTimestamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function getCssVar(name) {
    return getComputedStyle(dom.html).getPropertyValue(name).trim();
  }

  function hexToRgba(hex, alpha) {
    const clean = hex.replace('#', '');
    const full = clean.length === 3
      ? clean.split('').map((c) => c + c).join('')
      : clean;
    const n = parseInt(full, 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function showToast(message) {
    dom.toast.textContent = message;
    dom.toast.classList.add('is-visible');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      dom.toast.classList.remove('is-visible');
    }, 2900);
  }

  /* ---------- INDEXEDDB (PENYIMPANAN LOKAL BROWSER) ---------- */
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB tidak didukung browser ini.'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(BUDGET_STORE_NAME)) {
          db.createObjectStore(BUDGET_STORE_NAME);
        }
        if (!db.objectStoreNames.contains(BUDGET_LOG_STORE_NAME)) {
          db.createObjectStore(BUDGET_LOG_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveDatasetToDB(dataset) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(dataset, ACTIVE_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('Gagal menyimpan ke IndexedDB:', err);
    }
  }

  async function loadDatasetFromDB() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(ACTIVE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn('Gagal membaca IndexedDB:', err);
      return null;
    }
  }

  async function clearDatasetFromDB() {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('Gagal menghapus IndexedDB:', err);
    }
  }

  async function saveBudgetMapToDB(budgetMap) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(BUDGET_STORE_NAME, 'readwrite');
        tx.objectStore(BUDGET_STORE_NAME).put(budgetMap, ACTIVE_BUDGET_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('Gagal menyimpan budget ke IndexedDB:', err);
    }
  }

  async function loadBudgetMapFromDB() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(BUDGET_STORE_NAME, 'readonly');
        const req = tx.objectStore(BUDGET_STORE_NAME).get(ACTIVE_BUDGET_KEY);
        req.onsuccess = () => resolve(req.result && typeof req.result === 'object' ? req.result : {});
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn('Gagal membaca budget dari IndexedDB:', err);
      return {};
    }
  }

  async function saveBudgetLogsToDB(logs) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(BUDGET_LOG_STORE_NAME, 'readwrite');
        tx.objectStore(BUDGET_LOG_STORE_NAME).put(logs.slice(0, MAX_BUDGET_LOGS), BUDGET_LOG_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('Gagal menyimpan riwayat budget:', err);
    }
  }

  async function loadBudgetLogsFromDB() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(BUDGET_LOG_STORE_NAME, 'readonly');
        const req = tx.objectStore(BUDGET_LOG_STORE_NAME).get(BUDGET_LOG_KEY);
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn('Gagal membaca riwayat budget:', err);
      return [];
    }
  }

  /* ---------- UTILITAS BUDGET & VALIDASI ---------- */
  const normalizeNik = (val) => String(val ?? '').replace(/\s+/g, '').trim().toUpperCase();
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  function parseBudgetNumber(val) {
    if (val === null || val === undefined) {
      return { valid: false, value: null, reason: 'Nilai budget kosong', isBlank: true };
    }
    if (typeof val === 'boolean') {
      return { valid: false, value: null, reason: 'Bukan angka', isBlank: false };
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        return { valid: false, value: null, reason: 'Angka tidak valid', isBlank: false };
      }
      if (val < 0) {
        return { valid: false, value: null, reason: 'Budget tidak boleh negatif', isBlank: false };
      }
      return { valid: true, value: round2(val), reason: '', isBlank: false };
    }

    const raw = String(val).trim();
    if (!raw) {
      return { valid: false, value: null, reason: 'Nilai budget kosong', isBlank: true };
    }
    if (raw.startsWith('-')) {
      return { valid: false, value: null, reason: 'Budget tidak boleh negatif', isBlank: false };
    }
    if (!/^[\d.,\s]+$/.test(raw)) {
      return { valid: false, value: null, reason: 'Harus berupa angka (tanpa huruf/simbol)', isBlank: false };
    }
    const compact = raw.replace(/\s+/g, '');
    if (/[.,]{2,}/.test(compact) || /^[.,]|[.,]$/.test(compact)) {
      return { valid: false, value: null, reason: 'Format pemisah angka tidak valid', isBlank: false };
    }
    const parsed = toNumber(compact);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { valid: false, value: null, reason: 'Angka tidak valid', isBlank: false };
    }
    return { valid: true, value: round2(parsed), reason: '', isBlank: false };
  }

  function getActiveEmployeeIndex() {
    const map = new Map();
    if (!state.dataset) return map;
    state.dataset.companyOrder.forEach((company) => {
      const rows = state.dataset.companies[company]?.rows || [];
      rows.forEach((r) => {
        const key = normalizeNik(r._empNo);
        if (!key || key === '-') return;
        const existing = map.get(key);
        if (existing) {
          existing.jam = round2(existing.jam + (Number(r._jam) || 0));
          existing.rp += Number(r._rp) || 0;
          existing.rowCount += 1;
        } else {
          map.set(key, {
            nik: normalizeText(r._empNo),
            nama: r._fullName || '',
            company: r._company || company,
            group: r._group || '',
            jam: round2(Number(r._jam) || 0),
            rp: Number(r._rp) || 0,
            rowCount: 1,
          });
        }
      });
    });
    return map;
  }

  function computeBudgetMetrics(row) {
    const key = normalizeNik(row._empNo);
    const entry = key && key !== '-' ? state.budgetMap[key] : null;
    if (!entry || typeof entry.budget !== 'number') {
      return {
        hasBudget: false,
        budget: null,
        selisihJam: null,
        serapanPct: null,
        status: 'EMPTY',
        statusLabel: 'Belum Ada',
      };
    }
    const budget = entry.budget;
    const aktual = Number(row._jam) || 0;
    const selisihJam = round2(budget - aktual); // positif = sisa, negatif = over budget

    if (budget === 0) {
      const status = aktual > 0 ? 'OVER' : 'AMAN';
      return {
        hasBudget: true,
        budget,
        selisihJam,
        serapanPct: aktual > 0 ? null : 0,
        status,
        statusLabel: aktual > 0 ? 'Over Budget' : 'Aman (0 jam)',
      };
    }

    const serapanPct = Math.round((aktual / budget) * 1000) / 10;
    let status = 'AMAN';
    let statusLabel = 'Aman';
    if (serapanPct > 100) {
      status = 'OVER';
      statusLabel = 'Over Budget';
    } else if (serapanPct >= BUDGET_WARN_PCT) {
      status = 'WARNING';
      statusLabel = 'Hampir Habis';
    }
    return {
      hasBudget: true,
      budget,
      selisihJam,
      serapanPct,
      status,
      statusLabel,
    };
  }

  function getBudgetCount() {
    return Object.keys(state.budgetMap || {}).length;
  }

  function updateBudgetBadges() {
    const count = getBudgetCount();
    dom.budgetTabCount.textContent = formatNumber(count);
    dom.budgetCountBadge.textContent = formatNumber(count);
    dom.budgetCountBadge.classList.toggle('hidden', count === 0);
  }

  function findBudgetColumnIndex(headersLower, aliasList, excludeList = []) {
    const isExcluded = (h) => excludeList.some((ex) => h.includes(ex));
    // 1. Exact match priority
    for (const alias of aliasList) {
      const idx = headersLower.findIndex((h) => h === alias && !isExcluded(h));
      if (idx !== -1) return idx;
    }
    // 2. Contains match fallback (respect exclusions like "budget lama")
    for (const alias of aliasList) {
      const idx = headersLower.findIndex((h) => h && !isExcluded(h) && h.includes(alias));
      if (idx !== -1) return idx;
    }
    return -1;
  }

  function detectBudgetHeader(matrix) {
    const scanLimit = Math.min(15, matrix.length);
    for (let r = 0; r < scanLimit; r++) {
      const row = matrix[r] || [];
      const headersLower = row.map((cell) => normalizeKey(cell));
      const nikCol = findBudgetColumnIndex(headersLower, BUDGET_ALIASES.nik);
      const budgetCol = findBudgetColumnIndex(headersLower, BUDGET_ALIASES.budget, BUDGET_ALIASES.budgetExclude);
      if (nikCol !== -1 && budgetCol !== -1 && nikCol !== budgetCol) {
        const namaCol = findBudgetColumnIndex(headersLower, BUDGET_ALIASES.nama);
        const companyCol = findBudgetColumnIndex(headersLower, ['company', 'company name', 'mill', 'pt']);
        const stationCol = findBudgetColumnIndex(headersLower, ['stasiun', 'department', 'departemen', 'dept']);
        const noteCol = findBudgetColumnIndex(headersLower, BUDGET_ALIASES.note);
        return { headerRowIndex: r, nikCol, budgetCol, namaCol, companyCol, stationCol, noteCol, headers: row.map((c) => normalizeText(c)) };
      }
    }
    return null;
  }

  function parseBudgetSheet(workbook, sheetName) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) throw new Error(`Sheet "${sheetName}" tidak ditemukan.`);
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: true, raw: true });
    const header = detectBudgetHeader(matrix);
    if (!header) {
      return {
        ok: false,
        sheetName,
        error: 'Header kolom NIK dan BUDGET TOTAL tidak ditemukan pada baris 1–15.',
        rows: [],
        counts: { totalRows: 0, validUnique: 0, newCount: 0, changedCount: 0, unchangedCount: 0, errorCount: 0, skippedCount: 0, unmatchedCount: 0, duplicateCount: 0 },
      };
    }

    const empIndex = getActiveEmployeeIndex();
    const hasActiveData = empIndex.size > 0;
    const rawItems = [];
    let skippedCount = 0;
    let errorCount = 0;
    let duplicateCount = 0;

    for (let r = header.headerRowIndex + 1; r < matrix.length; r++) {
      const row = matrix[r] || [];
      const excelRow = r + 1;
      const rawNik = row[header.nikCol];
      const rawBudget = row[header.budgetCol];
      const rawNama = header.namaCol !== -1 ? normalizeText(row[header.namaCol]) : '';
      const rawCompany = header.companyCol !== -1 ? normalizeText(row[header.companyCol]) : '';
      const rawStation = header.stationCol !== -1 ? normalizeText(row[header.stationCol]) : '';
      const rawNote = header.noteCol !== -1 ? normalizeText(row[header.noteCol]) : '';

      const nikText = normalizeText(rawNik);
      const budgetText = normalizeText(rawBudget);
      if (!nikText && !budgetText && !rawNama) {
        continue; // baris kosong total diabaikan diam-diam
      }

      if (!nikText) {
        errorCount++;
        rawItems.push({
          excelRow,
          nik: '',
          nikKey: '',
          nama: rawNama,
          company: rawCompany,
          station: rawStation,
          note: rawNote,
          oldBudget: null,
          newBudget: null,
          rawBudget: budgetText,
          delta: null,
          actualJam: null,
          matched: false,
          valid: false,
          kind: 'error',
          message: 'NIK kosong',
        });
        continue;
      }

      if (TOTAL_ROW_REGEX.test(nikText)) {
        skippedCount++;
        rawItems.push({
          excelRow,
          nik: nikText,
          nikKey: '',
          nama: rawNama,
          company: rawCompany,
          station: rawStation,
          note: rawNote,
          oldBudget: null,
          newBudget: null,
          rawBudget: budgetText,
          delta: null,
          actualJam: null,
          matched: false,
          valid: false,
          kind: 'skip',
          message: 'Baris total dilewati',
        });
        continue;
      }

      const numRes = parseBudgetNumber(rawBudget);
      if (!numRes.valid) {
        if (numRes.isBlank) {
          skippedCount++;
          rawItems.push({
            excelRow,
            nik: nikText,
            nikKey: normalizeNik(nikText),
            nama: rawNama || (empIndex.get(normalizeNik(nikText))?.nama || ''),
            company: rawCompany || (empIndex.get(normalizeNik(nikText))?.company || ''),
            station: rawStation || (empIndex.get(normalizeNik(nikText))?.group || ''),
            note: rawNote,
            oldBudget: state.budgetMap[normalizeNik(nikText)]?.budget ?? null,
            newBudget: null,
            rawBudget: budgetText,
            delta: null,
            actualJam: empIndex.get(normalizeNik(nikText))?.jam ?? null,
            matched: empIndex.has(normalizeNik(nikText)),
            valid: false,
            kind: 'skip',
            message: 'Kosong (dilewati)',
          });
        } else {
          errorCount++;
          rawItems.push({
            excelRow,
            nik: nikText,
            nikKey: normalizeNik(nikText),
            nama: rawNama || (empIndex.get(normalizeNik(nikText))?.nama || ''),
            company: rawCompany || (empIndex.get(normalizeNik(nikText))?.company || ''),
            station: rawStation || (empIndex.get(normalizeNik(nikText))?.group || ''),
            note: rawNote,
            oldBudget: state.budgetMap[normalizeNik(nikText)]?.budget ?? null,
            newBudget: null,
            rawBudget: budgetText,
            delta: null,
            actualJam: empIndex.get(normalizeNik(nikText))?.jam ?? null,
            matched: empIndex.has(normalizeNik(nikText)),
            valid: false,
            kind: 'error',
            message: numRes.reason,
          });
        }
        continue;
      }

      const nikKey = normalizeNik(nikText);
      const emp = empIndex.get(nikKey);
      const prev = state.budgetMap[nikKey];
      const oldBudget = prev ? prev.budget : null;
      const newBudget = numRes.value;
      const delta = oldBudget !== null ? round2(newBudget - oldBudget) : null;
      const matched = hasActiveData ? Boolean(emp) : true;

      let kind = 'new';
      let message = matched ? 'Budget baru' : 'Baru (NIK belum di data aktif)';
      if (oldBudget !== null) {
        if (oldBudget === newBudget) {
          kind = 'unchanged';
          message = matched ? 'Tidak berubah' : 'Tetap (NIK belum di data aktif)';
        } else {
          kind = 'changed';
          message = matched ? 'Diperbarui' : 'Diperbarui (NIK belum di data aktif)';
        }
      }

      rawItems.push({
        excelRow,
        nik: emp?.nik || nikText,
        nikKey,
        nama: rawNama || emp?.nama || prev?.nama || '',
        company: emp?.company || rawCompany,
        station: emp?.group || rawStation,
        note: rawNote,
        oldBudget,
        newBudget,
        rawBudget: budgetText,
        delta,
        actualJam: emp ? emp.jam : null,
        matched,
        valid: true,
        kind,
        message,
        multiRowWarn: emp && emp.rowCount > 1 ? `NIK di ${emp.rowCount} baris aktif` : '',
      });
    }

    // Tangani duplikat NIK dalam file yang sama (baris paling bawah yang dipakai)
    const lastIdxByNik = new Map();
    rawItems.forEach((item, idx) => {
      if (item.valid && item.nikKey) {
        if (lastIdxByNik.has(item.nikKey)) {
          const prevIdx = lastIdxByNik.get(item.nikKey);
          const prevItem = rawItems[prevIdx];
          prevItem.valid = false;
          prevItem.kind = 'duplicate';
          prevItem.message = `Duplikat — ditimpa baris ${item.excelRow}`;
          duplicateCount++;
        }
        lastIdxByNik.set(item.nikKey, idx);
      }
    });

    const validMap = new Map();
    let newCount = 0;
    let changedCount = 0;
    let unchangedCount = 0;
    let unmatchedCount = 0;

    rawItems.forEach((item) => {
      if (!item.valid) return;
      validMap.set(item.nikKey, item);
      if (item.kind === 'new') newCount++;
      else if (item.kind === 'changed') changedCount++;
      else if (item.kind === 'unchanged') unchangedCount++;
      if (!item.matched) unmatchedCount++;
    });

    return {
      ok: true,
      sheetName,
      headerRow: header.headerRowIndex + 1,
      detectedHeaders: {
        nik: header.headers[header.nikCol],
        budget: header.headers[header.budgetCol],
        nama: header.namaCol !== -1 ? header.headers[header.namaCol] : null,
        company: header.companyCol !== -1 ? header.headers[header.companyCol] : null,
        station: header.stationCol !== -1 ? header.headers[header.stationCol] : null,
        note: header.noteCol !== -1 ? header.headers[header.noteCol] : null,
      },
      rows: rawItems,
      validItems: Array.from(validMap.values()),
      counts: {
        totalRows: rawItems.length,
        validUnique: validMap.size,
        newCount,
        changedCount,
        unchangedCount,
        errorCount,
        skippedCount,
        unmatchedCount,
        duplicateCount,
      },
    };
  }

  function downloadBudgetTemplate() {
    if (typeof XLSX === 'undefined') {
      showToast('Library SheetJS belum termuat.');
      return;
    }

    const headers = ['NIK', 'NAMA', 'COMPANY', 'STASIUN', 'AKTUAL JAM', 'BUDGET TOTAL'];
    const aoa = [headers];
    let fileName = 'Template_Budget_Lembur.xlsx';

    if (state.dataset && state.dataset.companyOrder.length > 0) {
      const empIndex = getActiveEmployeeIndex();
      const sorted = Array.from(empIndex.values()).sort((a, b) =>
        a.company.localeCompare(b.company, 'id') || a.nik.localeCompare(b.nik, 'id', { numeric: true })
      );
      sorted.forEach((emp) => {
        // Kolom BUDGET TOTAL sengaja kosong agar tidak menampilkan nominal lama.
        // Baris kosong akan dilewati saat import; hanya NIK dengan Budget Total terisi yang di-upsert.
        // AKTUAL JAM berasal dari Summary Sum Q1–Q4 pada Excel lembur.
        aoa.push([emp.nik, emp.nama, emp.company, emp.group, emp.jam, '']);
      });
      fileName = `Template_Budget_Lembur_${sorted.length}_Karyawan.xlsx`;
    } else {
      fileName = 'Template_Budget_Lembur_Kosong.xlsx';
    }

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    // Paksa kolom NIK (kolom A) bertipe teks agar nol depan / format ID tidak rusak Excel
    for (let r = 1; r < aoa.length; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: 0 });
      if (ws[addr]) {
        ws[addr].t = 's';
        ws[addr].z = '@';
      }
    }
    ws['!cols'] = [
      { wch: 22 }, { wch: 28 }, { wch: 12 }, { wch: 22 },
      { wch: 14 }, { wch: 16 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Template_Budget');
    XLSX.writeFile(wb, fileName);
    showToast(state.dataset ? `Template ${fileName} berhasil diunduh. Isi BUDGET TOTAL untuk karyawan yang ingin diperbarui.` : 'Template kosong diunduh. Muat Excel lembur utama untuk menyertakan daftar karyawan.');
  }

  function downloadBudgetErrorRows() {
    if (!state.budgetPreview || typeof XLSX === 'undefined') return;
    const problemRows = state.budgetPreview.rows.filter((r) => !r.valid);
    if (!problemRows.length) {
      showToast('Tidak ada baris error atau yang dilewati.');
      return;
    }
    const aoa = [['BARIS EXCEL', 'NIK', 'NAMA', 'BUDGET INPUT', 'STATUS', 'ALASAN']];
    problemRows.forEach((r) => {
      aoa.push([r.excelRow, r.nik, r.nama, r.rawBudget, r.kind.toUpperCase(), r.message]);
    });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    for (let r = 1; r < aoa.length; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: 1 });
      if (ws[addr]) {
        ws[addr].t = 's';
        ws[addr].z = '@';
      }
    }
    ws['!cols'] = [{ wch: 12 }, { wch: 20 }, { wch: 26 }, { wch: 16 }, { wch: 12 }, { wch: 34 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Baris_Error');
    XLSX.writeFile(wb, `Budget_Baris_Error_${Date.now()}.xlsx`);
    showToast(`${problemRows.length} baris bermasalah diunduh.`);
  }

  function exportActiveBudgetToExcel() {
    if (typeof XLSX === 'undefined') {
      showToast('SheetJS belum termuat.');
      return;
    }
    const keys = Object.keys(state.budgetMap);
    if (!keys.length) {
      showToast('Belum ada data budget tersimpan.');
      return;
    }
    const empIndex = getActiveEmployeeIndex();
    const aoa = [['NIK', 'NAMA', 'COMPANY', 'STASIUN', 'BUDGET JAM', 'AKTUAL JAM', 'SELISIH JAM', 'SERAPAN (%)', 'STATUS', 'KETERANGAN', 'SUMBER FILE', 'TERAKHIR UPDATE']];
    keys.sort((a, b) => a.localeCompare(b, 'id', { numeric: true })).forEach((k) => {
      const entry = state.budgetMap[k];
      const emp = empIndex.get(k);
      const metrics = computeBudgetMetrics({ _empNo: k, _jam: emp ? emp.jam : 0 });
      aoa.push([
        entry.nik || k,
        emp?.nama || entry.nama || '',
        emp?.company || '',
        emp?.group || '',
        entry.budget,
        emp ? emp.jam : '',
        emp ? metrics.selisihJam : '',
        emp && metrics.serapanPct !== null ? metrics.serapanPct : '',
        emp ? metrics.statusLabel : 'NIK Belum di Data Aktif',
        entry.note || '',
        entry.sourceFile || '',
        entry.updatedAt ? formatTimestamp(entry.updatedAt) : '',
      ]);
    });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    for (let r = 1; r < aoa.length; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: 0 });
      if (ws[addr]) {
        ws[addr].t = 's';
        ws[addr].z = '@';
      }
    }
    ws['!cols'] = [
      { wch: 20 }, { wch: 26 }, { wch: 11 }, { wch: 15 },
      { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 },
      { wch: 20 }, { wch: 24 }, { wch: 24 }, { wch: 18 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Budget_Tersimpan');
    XLSX.writeFile(wb, 'Data_Budget_Lembur_Aktif.xlsx');
    showToast(`${keys.length} data budget berhasil diekspor.`);
  }

  /* ---------- PARSER EXCEL DINAMIS (1 TAB = 1 COMPANY) ---------- */
  function findColumnIndex(headersLower, aliasList) {
    // 1. Exact match priority
    for (const alias of aliasList) {
      const idx = headersLower.indexOf(alias);
      if (idx !== -1) return idx;
    }
    // 2. Contains match fallback
    for (const alias of aliasList) {
      const idx = headersLower.findIndex((h) => h && h.includes(alias));
      if (idx !== -1) return idx;
    }
    return -1;
  }

  function isDateHeader(value) {
    const text = normalizeText(value);
    return /^\d{4}-\d{2}-\d{2}$/.test(text);
  }

  // Header Excel memakai dua baris: baris pertama berisi Q1/Q2/Q3/Q4
  // (merged cells), baris kedua berisi tanggal harian. Ambil hanya kolom tanggal,
  // jangan kolom Sum atau % di antara tanggal.
  function detectWeeklyColumns(groupHeaders, dateHeaders) {
    const weekly = [];
    let activeWeek = '';

    (dateHeaders || []).forEach((dateValue, idx) => {
      const groupHeader = normalizeText((groupHeaders || [])[idx]);
      if (groupHeader && WEEKLY_COL_REGEX.test(groupHeader)) {
        activeWeek = groupHeader.replace(/\s+/g, ' ').trim();
      }

      if (isDateHeader(dateValue) && activeWeek) {
        weekly.push({ index: idx, label: activeWeek, date: normalizeText(dateValue) });
      }
    });

    // Kompatibilitas untuk workbook lama yang hanya memiliki header mingguan.
    if (weekly.length === 0) {
      (groupHeaders || []).forEach((value, idx) => {
        const label = normalizeText(value);
        if (label && WEEKLY_COL_REGEX.test(label)) {
          weekly.push({ index: idx, label });
        }
      });
    }
    return weekly;
  }

  // Mencari kolom Sum di dalam grup Q1–Q4. Kolom ini adalah total jam resmi per minggu.
  function detectWeeklySumColumns(groupHeaders, subHeaders) {
    const sums = [];
    let activeWeek = '';
    (subHeaders || []).forEach((value, idx) => {
      const groupHeader = normalizeText((groupHeaders || [])[idx]);
      if (groupHeader && WEEKLY_COL_REGEX.test(groupHeader)) {
        activeWeek = groupHeader.replace(/\s+/g, ' ').trim();
      } else if (/^(summary|total lembur rp|rp total)$/i.test(groupHeader)) {
        activeWeek = '';
      }
      if (activeWeek && normalizeText(value).toLowerCase() === 'sum') {
        sums.push({ index: idx, label: activeWeek });
      }
    });
    return sums;
  }

  function parseWorkbook(workbook, fileName) {
    const companies = {};
    const companyOrder = [];
    const loadedSheets = [];
    const skippedSheets = [];
    let anyDepartment = false;
    let anyJam = false;
    const weeklyLabelSet = new Set();
    const weekRanges = {};
    let minDate = '';
    let maxDate = '';

    workbook.SheetNames.forEach((sheetName) => {
      const cleanName = normalizeText(sheetName).toUpperCase();
      if (!cleanName) return;

      const sheetMillCode = getCompanyMillCode(cleanName);
      if (!state.spplContext?.scopeValid) {
        skippedSheets.push({ name: cleanName, reason: 'Akun tidak memiliki cakupan Mill dan Department yang valid untuk Dashboard.' });
        return;
      }
      if (!sheetMillCode) {
        skippedSheets.push({ name: cleanName, reason: 'Nama tab belum memiliki pemetaan Company ke Mill_Code SPPL.' });
        return;
      }
      const allowedMills = new Set((state.spplContext?.allowedMills || []).map(v => String(v).toUpperCase()));
      if (!allowedMills.has(sheetMillCode)) {
        skippedSheets.push({ name: cleanName, reason: `Di luar cakupan Mill akun (${sheetMillCode}).` });
        return;
      }

      if (cleanName.startsWith('_') || IGNORE_SHEETS.includes(cleanName.toUpperCase())) {
        skippedSheets.push({ name: cleanName, reason: 'Tab bantu / dikecualikan' });
        return;
      }

      const ws = workbook.Sheets[sheetName];
      if (!ws) {
        skippedSheets.push({ name: cleanName, reason: 'Sheet tidak terbaca' });
        return;
      }

      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
      if (!rows || rows.length === 0) {
        skippedSheets.push({ name: cleanName, reason: 'Sheet kosong' });
        return;
      }

      // Auto-scan baris header di 15 baris pertama (aman untuk sheet yang mulai di baris 2 seperti PBL)
      const scanLimit = Math.min(rows.length, 15);
      let headerRowIdx = -1;
      let headersRaw = [];
      let headersLower = [];

      for (let r = 0; r < scanLimit; r++) {
        const candidate = (rows[r] || []).map(normalizeText);
        const lower = candidate.map((v) => v.toLowerCase());
        const hasEmp = findColumnIndex(lower, ALIASES.empNo) !== -1;
        const hasName = findColumnIndex(lower, ALIASES.fullName) !== -1;
        if (hasEmp || (hasName && findColumnIndex(lower, ALIASES.rpPriority) !== -1)) {
          headerRowIdx = r;
          headersRaw = candidate;
          headersLower = lower;
          break;
        }
      }

      if (headerRowIdx === -1) {
        skippedSheets.push({ name: cleanName, reason: 'Header EmployeeNo / FullName tidak ditemukan' });
        return;
      }

      const empIdx = findColumnIndex(headersLower, ALIASES.empNo);
      const nameIdx = findColumnIndex(headersLower, ALIASES.fullName);
      const jabIdx = findColumnIndex(headersLower, ALIASES.jabatan);
      const deptIdx = findColumnIndex(headersLower, ALIASES.department);
      const dateHeaders = rows[headerRowIdx + 1] || [];
      const weeklyCols = detectWeeklyColumns(headersRaw, dateHeaders);
      const weeklySumCols = detectWeeklySumColumns(headersRaw, dateHeaders);
      const weeklyRpCols = {};
      dateHeaders.forEach((header, idx) => {
        const match = normalizeText(header).match(/^Q\s*([1-4])$/i);
        if (match) weeklyRpCols[`Q${match[1]}`] = idx;
      });

      // Kumpulkan kandidat kolom Rp untuk menghindari double-count (mis. ada Total Lembur Rp & Rp Total)
      const rpCandidates = [];
      headersLower.forEach((h, idx) => {
        if (ALIASES.rpPriority.some((a) => h === a || (a.length > 5 && h.includes(a)))) {
          rpCandidates.push(idx);
        }
      });

      const jamIdx = headersLower.findIndex((h) =>
        ['total jam', 'lembur jam', 'jam lembur', 'lembur konversi', 'total konversi'].some((a) => h.includes(a))
      );
      const summaryIdx = headersLower.indexOf('summary');

      // Pilih kolom Rp terbaik berdasarkan prioritas alias dan total nilai > 0
      let primaryRpIdx = -1;
      if (rpCandidates.length === 1) {
        primaryRpIdx = rpCandidates[0];
      } else if (rpCandidates.length > 1) {
        // Prioritaskan kecocokan urutan di ALIASES.rpPriority yang punya nilai > 0
        for (const alias of ALIASES.rpPriority) {
          const matchIdx = headersLower.findIndex((h, i) => rpCandidates.includes(i) && (h === alias || h.includes(alias)));
          if (matchIdx !== -1) {
            let sumCheck = 0;
            for (let r = headerRowIdx + 1; r < rows.length; r++) {
              sumCheck += toNumber((rows[r] || [])[matchIdx]);
            }
            if (sumCheck > 0) {
              primaryRpIdx = matchIdx;
              break;
            }
          }
        }
        if (primaryRpIdx === -1) primaryRpIdx = rpCandidates[0];
      }

      const records = [];
      let activeStation = '';
      let stationRows = 0;
      let unassignedRows = 0;

      for (let r = headerRowIdx + 1; r < rows.length; r++) {
        const row = rows[r] || [];

        // Penanda STASIUN adalah batas kelompok. Baris penanda bukan karyawan.
        const stationMarker = row.map(normalizeText).find((cell) => /^STASIUN\s*:/i.test(cell));
        if (stationMarker) {
          const stationName = stationMarker.replace(/^STASIUN\s*:/i, '').trim();
          activeStation = stationName ? `STASIUN: ${stationName.toUpperCase()}` : '';
          if (activeStation) anyDepartment = true;
          continue;
        }

        const empNo = empIdx !== -1 ? normalizeText(row[empIdx]) : '';
        const fullName = nameIdx !== -1 ? normalizeText(row[nameIdx]) : '';

        // Jika kolom EmployeeNo tersedia, hanya baris dengan EmployeeNo yang dianggap karyawan.
        // Ini mencegah baris rekap STASIUN (misalnya BENGKEL/PROSES) ikut dihitung sebagai orang/jam.
        if (empIdx !== -1 ? !empNo : !fullName) continue;
        if (TOTAL_ROW_REGEX.test(empNo) || TOTAL_ROW_REGEX.test(fullName)) continue;

        const jabatan = jabIdx !== -1 ? normalizeText(row[jabIdx]) : '';
        const dept = deptIdx !== -1 ? normalizeText(row[deptIdx]) : '';
        // Department final dipetakan setelah parser selesai dengan EmployeeNo pada data SPPL.
        // Kolom Jabatan tidak pernah dipakai sebagai pengganti Department.
        const explicitStation = /^STASIUN\s*:/i.test(dept) ? dept.toUpperCase() : '';
        const baseStation = activeStation || explicitStation || 'STASIUN: TIDAK TERIDENTIFIKASI';

        const weeklyMap = {};
        let weeklySum = 0;
        weeklyCols.forEach((wc) => {
          weeklyLabelSet.add(wc.label);
          if (wc.date) {
            const qMatch = String(wc.label || '').match(/^Q\s*([1-4])/i);
            if (qMatch) {
              const q = `Q${qMatch[1]}`;
              const range = weekRanges[q] || { from: wc.date, to: wc.date };
              range.from = !range.from || wc.date < range.from ? wc.date : range.from;
              range.to = !range.to || wc.date > range.to ? wc.date : range.to;
              weekRanges[q] = range;
            }
            minDate = !minDate || wc.date < minDate ? wc.date : minDate;
            maxDate = !maxDate || wc.date > maxDate ? wc.date : maxDate;
          }
        });

        if (weeklySumCols.length) {
          weeklySumCols.forEach((wc) => {
            const v = toNumber(row[wc.index]);
            weeklyMap[wc.label] = v;
            weeklySum += v;
            weeklyLabelSet.add(wc.label);
          });
        } else {
          // Kompatibilitas workbook lama yang belum menyediakan kolom Sum per Q.
          weeklyCols.forEach((wc) => {
            const v = toNumber(row[wc.index]);
            weeklyMap[wc.label] = (weeklyMap[wc.label] || 0) + v;
            weeklySum += v;
          });
        }
        const weeklyRpMap = {};
        Object.entries(weeklyRpCols).forEach(([period, idx]) => { weeklyRpMap[period] = toNumber(row[idx]); });

        let rpVal = primaryRpIdx !== -1 ? toNumber(row[primaryRpIdx]) : 0;
        if (rpVal === 0 && primaryRpIdx === -1 && weeklySum > 0) {
          rpVal = weeklySum;
        }

        // Summary > Sum adalah total jam resmi Q1–Q4 pada workbook ini.
        // Jika tidak tersedia, gunakan total Sum mingguan, lalu fallback kolom jam lama.
        let jamVal = 0;
        const summarySubHeader = summaryIdx !== -1 ? normalizeText(dateHeaders[summaryIdx]).toLowerCase() : '';
        if (summaryIdx !== -1 && summarySubHeader === 'sum') {
          jamVal = toNumber(row[summaryIdx]);
        } else if (weeklySumCols.length) {
          jamVal = weeklySum;
        } else if (jamIdx !== -1) {
          jamVal = toNumber(row[jamIdx]);
        } else {
          jamVal = weeklySum;
        }
        if (jamVal > 0) anyJam = true;

        records.push({
          _company: cleanName,
          _empNo: empNo || '-',
          _fullName: fullName || '-',
          _jabatan: jabatan || '-',
          _department: baseStation,
          _group: baseStation,
          _baseGroup: baseStation,
          _stationMarker: activeStation || explicitStation || baseStation,
          _millCode: sheetMillCode,
          _weekly: weeklyMap,
          _weeklyRp: weeklyRpMap,
          _rp: rpVal,
          _jam: jamVal,
          _summaryText: summaryIdx !== -1 ? normalizeText(row[summaryIdx]) : '',
        });
      }

      if (records.length === 0) {
        skippedSheets.push({ name: cleanName, reason: 'Tidak ada baris karyawan valid' });
        return;
      }

      companies[cleanName] = {
        headers: headersRaw.filter(Boolean),
        headerRow: headerRowIdx + 1,
        primaryRpHeader: primaryRpIdx !== -1 ? headersRaw[primaryRpIdx] : 'Sum Weekly',
        rows: records,
      };
      companyOrder.push(cleanName);
      loadedSheets.push({
        name: cleanName,
        rows: records.length,
        headerRow: headerRowIdx + 1,
        rpCol: primaryRpIdx !== -1 ? headersRaw[primaryRpIdx] : 'Otomatis',
      });
    });

    if (companyOrder.length === 0) {
      throw new Error(
        'Tidak ada tab company valid yang terbaca. Pastikan minimal memiliki kolom EmployeeNo atau FullName serta angka lembur.'
      );
    }

    const weeklyLabels = Array.from(weeklyLabelSet).sort((a, b) => a.localeCompare(b, 'id', { numeric: true }));

    return {
      parserVersion: PARSER_VERSION,
      fileName,
      updatedAt: new Date().toISOString(),
      isDemo: false,
      companyOrder,
      companies,
      weeklyLabels,
      weekRanges,
      dateRange: minDate && maxDate ? { from: minDate, to: maxDate } : null,
      groupLabel: anyDepartment ? 'Department / Stasiun' : 'Department / Stasiun',
      hasJam: anyJam,
      diagnostics: {
        totalSheets: workbook.SheetNames.length,
        loaded: loadedSheets,
        skipped: skippedSheets,
        stationRows: Object.values(companies).reduce((sum, company) => sum + company.rows.filter((row) => row._group.startsWith('STASIUN: ') && row._group !== 'STASIUN: TIDAK TERIDENTIFIKASI').length, 0),
        unassignedRows: Object.values(companies).reduce((sum, company) => sum + company.rows.filter((row) => row._group === 'STASIUN: TIDAK TERIDENTIFIKASI').length, 0),
      },
    };
  }

  /* ---------- CONTOH DATA PRATINJAU (1 TAB = 1 COMPANY) ---------- */
  function buildDemoDataset() {
    const demoSpecs = [
      { name: 'PBL', base: 1480000, count: 14 },
      { name: 'KCP', base: 1120000, count: 11 },
      { name: 'SGL', base: 1310000, count: 12 },
      { name: 'MUB-K', base: 980000, count: 10 },
      { name: 'TYN', base: 1240000, count: 11 },
      { name: 'K05', base: 860000, count: 9 },
      { name: 'K18', base: 1050000, count: 10 },
      { name: 'K34', base: 930000, count: 8 },
      { name: 'BLM', base: 780000, count: 7 },
    ];
    const depts = ['Proses', 'Bengkel', 'Sortasi', 'Laboratorium', 'Keamanan', 'KTU', 'KCP'];
    const roles = ['Operator', 'Teknisi', 'Mandor', 'Analis Lab', 'Security', 'Admin', 'Helper'];
    const firstNames = ['Rizky', 'Budi', 'Siti', 'Agus', 'Dewi', 'Fajar', 'Hendra', 'Yuni', 'Arif', 'Rina', 'Dedi', 'Eko', 'Putri', 'Wahyu', 'Andi'];
    const lastNames = ['Saputra', 'Pratama', 'Wijaya', 'Santoso', 'Hidayat', 'Kusuma', 'Permana', 'Nugroho', 'Lestari', 'Setiawan'];
    const weeklyLabels = ['Q1 - Week 1', 'Q2 - Week 2', 'Q3 - Week 3', 'Q4 - Week 4'];

    const companies = {};
    const companyOrder = [];
    const loaded = [];
    let empSeq = 1001;

    demoSpecs.forEach((spec, sIdx) => {
      const rows = [];
      for (let i = 0; i < spec.count; i++) {
        const dIdx = (i + sIdx) % depts.length;
        const w1 = Math.round((spec.base * (0.16 + ((i * 7 + sIdx * 3) % 13) * 0.015)) / 1000) * 1000;
        const w2 = Math.round((spec.base * (0.19 + ((i * 5 + sIdx * 2) % 11) * 0.016)) / 1000) * 1000;
        const w3 = Math.round((spec.base * (0.21 + ((i * 3 + sIdx * 5) % 12) * 0.014)) / 1000) * 1000;
        const w4 = Math.round((spec.base * (0.18 + ((i * 11 + sIdx) % 10) * 0.017)) / 1000) * 1000;
        const totalRp = w1 + w2 + w3 + w4;
        const jam = Number((18 + ((i * 7 + sIdx * 5) % 34) + 0.5).toFixed(1));
        const fn = `${firstNames[(i * 3 + sIdx) % firstNames.length]} ${lastNames[(i * 2 + sIdx * 3) % lastNames.length]}`;
        rows.push({
          _company: spec.name,
          _empNo: `EMP-${empSeq++}`,
          _fullName: fn,
          _jabatan: roles[dIdx],
          _department: depts[dIdx],
          _group: depts[dIdx],
          _weekly: {
            'Q1 - Week 1': w1,
            'Q2 - Week 2': w2,
            'Q3 - Week 3': w3,
            'Q4 - Week 4': w4,
          },
          _rp: totalRp,
          _jam: jam,
          _summaryText: `${jam} jam`,
        });
      }
      companies[spec.name] = {
        headers: ['EmployeeNo', 'FullName', 'Jabatan', 'Department', ...weeklyLabels, 'Summary', 'Total Lembur Rp'],
        headerRow: spec.name === 'PBL' ? 2 : 1,
        primaryRpHeader: 'Total Lembur Rp',
        rows,
      };
      companyOrder.push(spec.name);
      loaded.push({
        name: spec.name,
        rows: rows.length,
        headerRow: spec.name === 'PBL' ? 2 : 1,
        rpCol: 'Total Lembur Rp',
      });
    });

    return {
      fileName: 'Pratinjau_Contoh_9_Company.xlsx',
      updatedAt: new Date().toISOString(),
      isDemo: true,
      companyOrder,
      companies,
      weeklyLabels,
      groupLabel: 'Departemen',
      hasJam: true,
      diagnostics: {
        totalSheets: 10,
        loaded,
        skipped: [{ name: '_Rekap', reason: 'Tab bantu / dikecualikan' }],
      },
    };
  }

  /* ---------- PENGAMBILAN DATA HASIL FILTER ---------- */
  function getCompanyRows(companyName) {
    if (!state.dataset) return [];
    if (companyName === 'ALL') {
      return state.dataset.companyOrder.flatMap((name) => state.dataset.companies[name]?.rows || []);
    }
    return state.dataset.companies[companyName]?.rows || [];
  }

  function enrichRowWithBudget(r) {
    const bm = computeBudgetMetrics(r);
    return {
      ...r,
      _budgetMeta: bm,
      _budget: bm.budget,
      _selisihJam: bm.selisihJam,
      _serapanPct: bm.serapanPct,
      _budgetStatus: bm.status,
    };
  }

  function applyFilters() {
    const baseRows = getCompanyRows(state.selectedCompany);
    const groupFiltered = state.selectedGroup === 'ALL'
      ? baseRows
      : baseRows.filter((r) => (r._filterGroup || r._group) === state.selectedGroup);

    const q = state.searchQuery.trim().toLowerCase();
    const searched = q
      ? groupFiltered.filter((r) =>
          r._empNo.toLowerCase().includes(q) ||
          r._fullName.toLowerCase().includes(q) ||
          r._jabatan.toLowerCase().includes(q) ||
          r._group.toLowerCase().includes(q) || (r._filterGroup || '').toLowerCase().includes(q) ||
          r._company.toLowerCase().includes(q)
        )
      : groupFiltered;

    const enriched = searched.map(enrichRowWithBudget);
    const budgetFiltered = state.budgetFilter === 'ALL'
      ? enriched
      : enriched.filter((r) => r._budgetStatus === state.budgetFilter);

    // Sort (nilai null seperti "Belum Ada Budget" selalu di paling bawah)
    const key = state.sortKey;
    const dir = state.sortDir === 'asc' ? 1 : -1;
    const weeklyLabels = state.dataset?.weeklyLabels || [];

    const sorted = [...budgetFiltered].sort((a, b) => {
      if (weeklyLabels.includes(key)) {
        return ((a._weekly[key] || 0) - (b._weekly[key] || 0)) * dir;
      }
      const va = key === '_rp' ? getRowRpValue(a) : a[key];
      const vb = key === '_rp' ? getRowRpValue(b) : b[key];
      if (['_budget', '_selisihJam', '_serapanPct'].includes(key)) {
        const aNull = va === null || va === undefined;
        const bNull = vb === null || vb === undefined;
        if (aNull && bNull) return 0;
        if (aNull) return 1;
        if (bNull) return -1;
        return (va - vb) * dir;
      }
      if (typeof va === 'number' && typeof vb === 'number') {
        return (va - vb) * dir;
      }
      return String(va ?? '').localeCompare(String(vb ?? ''), 'id', { numeric: true }) * dir;
    });

    state.filteredRows = sorted;
    return { baseRows, groupFiltered, enrichedGroup: groupFiltered.map(enrichRowWithBudget), sorted };
  }

  /* ---------- FLOATING GLASS TOOLTIP HANDLER (FADE + SCALE) ---------- */
  function externalGlassTooltip(context) {
    const { chart, tooltip } = context;
    const el = dom.tooltip;
    if (!el) return;

    if (tooltip.opacity === 0) {
      el.classList.remove('is-visible');
      return;
    }

    const titleLines = tooltip.title || [];
    const dataPoints = tooltip.dataPoints || [];
    let html = '';

    if (titleLines.length > 0) {
      html += `<div class="chart-glass-tooltip__title">${escapeHtml(titleLines.join(' '))}</div>`;
    }

    dataPoints.forEach((dp) => {
      const ds = dp.dataset;
      let color = '#10b981';
      if (Array.isArray(ds.swatchColors) && ds.swatchColors[dp.dataIndex]) {
        color = ds.swatchColors[dp.dataIndex];
      } else if (typeof ds.swatchColor === 'string') {
        color = ds.swatchColor;
      } else if (Array.isArray(ds.backgroundColor) && typeof ds.backgroundColor[dp.dataIndex] === 'string') {
        color = ds.backgroundColor[dp.dataIndex];
      } else if (typeof ds.borderColor === 'string') {
        color = ds.borderColor;
      } else if (typeof ds.backgroundColor === 'string') {
        color = ds.backgroundColor;
      }
      const label = dp.dataset.tooltipLabel || dp.dataset.label || '';
      const rawVal = dp.parsed?.y ?? dp.parsed?.x ?? dp.parsed;
      const formatted = typeof dp.dataset.valueFormatter === 'function'
        ? dp.dataset.valueFormatter(dp)
        : formatNumber(rawVal);

      html += `
        <div class="chart-glass-tooltip__row">
          <span class="chart-glass-tooltip__key">
            <span class="chart-glass-tooltip__swatch" style="background:${escapeHtml(color)}"></span>
            ${escapeHtml(label || dp.label)}
          </span>
          <span class="chart-glass-tooltip__val">${escapeHtml(formatted)}</span>
        </div>
      `;
    });

    el.innerHTML = html;

    const rect = chart.canvas.getBoundingClientRect();
    let x = rect.left + tooltip.caretX;
    let y = rect.top + tooltip.caretY;

    // Jaga tooltip tetap aman di dalam viewport layar HP maupun desktop
    const halfWidth = Math.min(135, el.offsetWidth / 2 || 100);
    x = Math.max(halfWidth + 12, Math.min(window.innerWidth - halfWidth - 12, x));
    if (y < 110) {
      y = y + 96;
    }

    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.classList.add('is-visible');
  }

  /* ---------- HELPER CHART.JS GRADIENT & THEME ---------- */
  function createBarGradient(ctx, chartArea, baseHex, isActive = true) {
    if (!chartArea) return hexToRgba(baseHex, isActive ? 0.9 : 0.35);
    const grad = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
    if (isActive) {
      grad.addColorStop(0, hexToRgba(baseHex, 0.96));
      grad.addColorStop(1, hexToRgba(baseHex, 0.62));
    } else {
      grad.addColorStop(0, hexToRgba('#94a3b8', 0.32));
      grad.addColorStop(1, hexToRgba('#94a3b8', 0.14));
    }
    return grad;
  }

  function createAreaGradient(ctx, chartArea, hex) {
    if (!chartArea) return hexToRgba(hex, 0.18);
    const grad = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
    grad.addColorStop(0, hexToRgba(hex, 0.28));
    grad.addColorStop(0.65, hexToRgba(hex, 0.08));
    grad.addColorStop(1, hexToRgba(hex, 0));
    return grad;
  }

  function createHorizontalGradient(ctx, chartArea, startHex, endHex) {
    if (!chartArea) return startHex;
    const grad = ctx.createLinearGradient(chartArea.left, 0, chartArea.right, 0);
    grad.addColorStop(0, hexToRgba(startHex, 0.72));
    grad.addColorStop(1, hexToRgba(endHex, 0.95));
    return grad;
  }

  function baseChartOptions() {
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: {
        duration: 620,
        easing: 'easeOutQuart',
      },
      interaction: {
        mode: 'index',
        intersect: false,
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: false,
          external: externalGlassTooltip,
        },
      },
    };
  }

  function destroyCharts() {
    Object.keys(charts).forEach((k) => {
      if (charts[k]) {
        charts[k].destroy();
        charts[k] = null;
      }
    });
  }

  /* ---------- RENDER UI KOMPONEN ---------- */
  function renderStatusHeader() {
    if (!state.dataset) {
      dom.statusText.textContent = 'Belum ada file Excel dimuat';
      dom.btnParseInfo.classList.add('hidden');
      return;
    }
    const { fileName, updatedAt, companyOrder, isDemo, diagnostics } = state.dataset;
    const tag = isDemo ? 'Mode Pratinjau Contoh' : `Diperbarui ${formatTimestamp(updatedAt)}`;
    dom.statusText.textContent = `${fileName} • ${tag} • ${companyOrder.length} Company`;
    dom.parseInfoLabel.textContent = `${diagnostics.loaded.length} Sheet`;
    dom.btnParseInfo.classList.remove('hidden');
  }

  function renderCompanyPills() {
    const order = state.dataset.companyOrder;
    const allCount = getCompanyRows('ALL').length;
    let html = `
      <button type="button" class="company-pill ${state.selectedCompany === 'ALL' ? 'is-active' : ''}" data-company="ALL">
        Semua Company <span class="company-pill__count">${order.length}</span>
      </button>
    `;
    order.forEach((name) => {
      const cnt = state.dataset.companies[name]?.rows.length || 0;
      const active = state.selectedCompany === name ? 'is-active' : '';
      html += `
        <button type="button" class="company-pill ${active}" data-company="${escapeHtml(name)}" title="${cnt} karyawan">
          ${escapeHtml(name)} <span class="company-pill__count">${cnt}</span>
        </button>
      `;
    });
    dom.companyPills.innerHTML = html;
  }

  function renderGroupDropdown() {
    const rows = getCompanyRows(state.selectedCompany);
    const groups = Array.from(new Set(rows.map((r) => r._filterGroup || r._group))).sort((a, b) => a.localeCompare(b, 'id'));
    dom.filterGroupLabel.textContent = state.dataset.groupLabel;

    if (state.selectedGroup !== 'ALL' && !groups.includes(state.selectedGroup)) {
      state.selectedGroup = 'ALL';
    }

    let html = `<option value="ALL">Semua ${escapeHtml(state.dataset.groupLabel)}</option>`;
    groups.forEach((g) => {
      const sel = state.selectedGroup === g ? 'selected' : '';
      html += `<option value="${escapeHtml(g)}" ${sel}>${escapeHtml(g)}</option>`;
    });
    dom.filterGroup.innerHTML = html;
  }

  function renderKPIs(groupFilteredRows) {
    const totalRp = groupFilteredRows.reduce((sum, row) => sum + getRowRpValue(row), 0);
    const empSet = new Set(groupFilteredRows.map(row => `${row._company}|${row._empNo !== '-' ? row._empNo : row._fullName}`));
    const empCount = empSet.size;
    const avgRp = empCount > 0 ? totalRp / empCount : 0;
    const totalJam = groupFilteredRows.reduce((sum, row) => sum + getRowJamValue(row), 0);

    dom.kpiTotalRp.textContent = formatRp(totalRp);
    dom.kpiTotalRpSub.textContent = state.selectedPeriod === 'ALL'
      ? `Akumulasi seluruh periode pada file yang diimpor`
      : `Biaya lembur ${state.selectedPeriod} / Week ${state.selectedPeriod.slice(1)}`;

    dom.kpiTotalEmp.textContent = formatNumber(empCount);
    dom.kpiTotalEmpSub.textContent = `${formatNumber(groupFilteredRows.length)} baris data lembur`;

    if (state.dataset.hasJam && totalJam >= 0) {
      dom.kpiMetricLabel.textContent = 'Total Jam Lembur';
      dom.kpiMetricValue.textContent = `${formatNumber(totalJam, 1)} jam`;
      dom.kpiMetricSub.textContent = `Rata-rata biaya ${formatRpCompact(avgRp)} / karyawan`;
    } else {
      dom.kpiMetricLabel.textContent = 'Rata-rata / Karyawan';
      dom.kpiMetricValue.textContent = formatRp(avgRp);
      dom.kpiMetricSub.textContent = 'Data jam lembur tidak tersedia';
    }

    const tbsFrom = getTbsRowsForFilter(['PROSES 1', 'PROSES 2', 'KCP']);
    const totalTbs = tbsFrom.reduce((sum, row) => sum + row.kg, 0);
    const tbsByCompany = new Map();
    tbsFrom.forEach(row => {
      const company = Object.keys(COMPANY_TO_MILL_CODE).find(name => COMPANY_TO_MILL_CODE[name] === row.mill);
      if (!company) return;
      tbsByCompany.set(company, (tbsByCompany.get(company) || 0) + row.kg);
    });
    const topTbs = Array.from(tbsByCompany.entries()).sort((a, b) => b[1] - a[1])[0];
    dom.kpiTbsValue.textContent = `${formatNumber(totalTbs, 0)} kg`;
    dom.kpiTbsSub.textContent = !state.spplContext?.sourceFlags?.canUseApproved && !state.spplContext?.sourceFlags?.canUseRealisasi
      ? 'Akun tidak memiliki akses data TBS SPPL'
      : topTbs ? `Tertinggi: ${topTbs[0]} (${formatNumber(topTbs[1], 0)} kg)` : 'Belum ada data Olah TBS pada filter ini';

    const ratio = calculateCostPerTbs();
    dom.kpiCostTbsValue.textContent = ratio.valid ? `${formatRp(ratio.value)} / kg` : '—';
    dom.kpiCostTbsSub.textContent = ratio.valid
      ? (ratio.top ? `Tertinggi: ${ratio.top.company} (${formatRp(ratio.top.ratio)}/kg)` : `Total ${formatRp(ratio.totalCost)} ÷ ${formatNumber(ratio.totalTbs)} kg`)
      : ratio.reason;

    if (dom.dataNote) {
      const notes = [];
      if (state.dataset.diagnostics?.unmappedProcessRows > 0) {
        notes.push(`${formatNumber(state.dataset.diagnostics.unmappedProcessRows)} baris STASIUN: PROSES belum dapat dibedakan antara PROSES 1/2; biaya tetap dihitung dalam kelompok PROSES, sedangkan Top Department menampilkannya terpisah sebagai belum dipetakan.`);
      }
      if (state.dataset.diagnostics?.hiddenByScope > 0) {
        notes.push(`${formatNumber(state.dataset.diagnostics.hiddenByScope)} baris di luar Department akun disembunyikan.`);
      }
      if (notes.length) {
        dom.dataNote.textContent = notes.join(' ');
        dom.dataNote.classList.remove('hidden');
      } else {
        dom.dataNote.textContent = '';
        dom.dataNote.classList.add('hidden');
      }
    }

    dom.metricBtnJam.classList.toggle('hidden', !state.dataset.hasJam);
    if (!state.dataset.hasJam && state.companyMetric === 'jam') state.companyMetric = 'rp';
  }

  function renderCharts(groupFilteredRows) {
    if (typeof Chart === 'undefined') return;

    const axisColor = getCssVar('--chart-axis-color') || '#64748b';
    const gridColor = getCssVar('--chart-grid-color') || 'rgba(148,163,184,0.16)';
    const donutGap = getCssVar('--chart-donut-gap') || '#ffffff';
    const family = '"Inter", -apple-system, BlinkMacSystemFont, sans-serif';

    // Data agregat semua company (mengikuti filter departemen/jabatan)
    const companyStats = state.dataset.companyOrder
      .map((name, idx) => {
        const raw = state.dataset.companies[name]?.rows || [];
        const rows = state.selectedGroup === 'ALL' ? raw : raw.filter((r) => (r._filterGroup || r._group) === state.selectedGroup);
        const rp = rows.reduce((s, r) => s + getRowRpValue(r), 0);
        const jam = rows.reduce((s, r) => s + getRowJamValue(r), 0);
        const emp = new Set(rows.map((r) => (r._empNo !== '-' ? r._empNo : r._fullName))).size;
        return { name, rp, jam, emp, color: COMPANY_COLORS[name] || PALETTE_V14[idx % PALETTE_V14.length] };
      })
      .sort((a, b) => b[state.companyMetric] - a[state.companyMetric]);

    /* --- 1. BAR CHART: PERBANDINGAN PER COMPANY --- */
    const barLabels = companyStats.map((c) => c.name);
    const barValues = companyStats.map((c) => c[state.companyMetric]);
    const barIsRp = state.companyMetric === 'rp';
    const barIsJam = state.companyMetric === 'jam';

    dom.chartCompanySub.textContent = state.selectedCompany === 'ALL'
      ? `Menampilkan ${companyStats.length} tab company — klik batang untuk filter`
      : `Fokus: ${state.selectedCompany} (klik batang lagi untuk semua company)`;

    const companyDataset = {
      label: barIsRp ? 'Biaya Lembur' : barIsJam ? 'Total Jam' : 'Karyawan',
      data: barValues,
      borderRadius: 10,
      borderSkipped: 'bottom',
      maxBarThickness: 46,
      swatchColors: companyStats.map((c) => c.color),
      backgroundColor: (ctx) => {
        const { chart, dataIndex } = ctx;
        const comp = companyStats[dataIndex];
        const isSelected = state.selectedCompany === 'ALL' || state.selectedCompany === comp?.name;
        const baseHex = comp ? comp.color : '#10b981';
        return createBarGradient(chart.ctx, chart.chartArea, baseHex, isSelected);
      },
      hoverBackgroundColor: (ctx) => {
        const comp = companyStats[ctx.dataIndex];
        return comp ? comp.color : '#10b981';
      },
      valueFormatter: (dp) => {
        if (barIsRp) return formatRp(dp.raw);
        if (barIsJam) return `${formatNumber(dp.raw, 1)} jam`;
        return `${formatNumber(dp.raw)} orang`;
      },
    };

    const companyOpts = {
      ...baseChartOptions(),
      onClick: (_, elements) => {
        if (!elements.length) return;
        const clickedName = barLabels[elements[0].index];
        state.selectedCompany = state.selectedCompany === clickedName ? 'ALL' : clickedName;
        state.page = 1;
        renderDashboard();
      },
      onHover: (event, elements) => {
        event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
      },
      scales: {
        x: {
          grid: { display: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            font: { family, size: 11.5, weight: 500 },
            maxRotation: barLabels.length > 10 ? 35 : 0,
            autoSkip: false,
          },
        },
        y: {
          beginAtZero: true,
          grid: { color: gridColor, drawTicks: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            padding: 8,
            font: { family, size: 11, weight: 500 },
            callback: (val) => {
              if (barIsRp) return formatRpCompact(val).replace('Rp ', '');
              return formatNumber(val);
            },
          },
        },
      },
    };

    if (charts.company) charts.company.destroy();
    charts.company = new Chart($('chart-company').getContext('2d'), {
      type: 'bar',
      data: { labels: barLabels, datasets: [companyDataset] },
      options: companyOpts,
    });

    /* --- 2. DONUT CHART: PROPORSI BIAYA LEMBUR --- */
    const shareSorted = [...companyStats].sort((a, b) => b.rp - a.rp).filter((c) => c.rp > 0);
    const totalShareRp = shareSorted.reduce((s, c) => s + c.rp, 0);
    const MAX_SLICES = Math.max(1, Object.keys(COMPANY_COLORS).length);
    let donutItems = [];

    if (shareSorted.length > MAX_SLICES) {
      donutItems = shareSorted.slice(0, MAX_SLICES - 1);
      const othersRp = shareSorted.slice(MAX_SLICES - 1).reduce((s, c) => s + c.rp, 0);
      donutItems.push({
        name: `Lainnya (${shareSorted.length - (MAX_SLICES - 1)} PT)`,
        rp: othersRp,
        color: '#94a3b8',
      });
    } else {
      donutItems = shareSorted;
    }

    dom.donutCenterValue.textContent = formatRpCompact(totalShareRp);
    dom.chartShareSub.textContent = shareSorted.length > MAX_SLICES
      ? `Top ${MAX_SLICES - 1} + ${shareSorted.length - (MAX_SLICES - 1)} lainnya`
      : `Kontribusi ${shareSorted.length} company`;

    const donutOpts = {
      ...baseChartOptions(),
      cutout: '72%',
      interaction: { mode: 'nearest', intersect: true },
      scales: {},
    };

    if (charts.share) charts.share.destroy();
    charts.share = new Chart($('chart-share').getContext('2d'), {
      type: 'doughnut',
      data: {
        labels: donutItems.map((i) => i.name),
        datasets: [
          {
            label: 'Proporsi',
            tooltipLabel: 'Biaya',
            data: donutItems.map((i) => i.rp),
            backgroundColor: donutItems.map((i) => i.color),
            borderColor: donutGap,
            borderWidth: 3,
            hoverOffset: 7,
            valueFormatter: (dp) => {
              const pct = totalShareRp > 0 ? ((dp.raw / totalShareRp) * 100).toFixed(1) : '0.0';
              return `${formatRpCompact(dp.raw)} (${pct}%)`;
            },
          },
        ],
      },
      options: donutOpts,
    });

    // Custom minimalist HTML legend for Donut
    dom.donutLegend.innerHTML = donutItems.map((item) => {
      const pct = totalShareRp > 0 ? ((item.rp / totalShareRp) * 100).toFixed(1) : '0.0';
      return `
        <div class="chart-legend__item" title="${escapeHtml(item.name)}: ${formatRp(item.rp)}">
          <span class="chart-legend__left">
            <span class="chart-legend__dot" style="background:${item.color}"></span>
            <span class="chart-legend__name">${escapeHtml(item.name)}</span>
          </span>
          <span class="chart-legend__pct">${pct}%</span>
        </div>
      `;
    }).join('');

    /* --- 3. AREA/LINE CHART: TREN MINGGUAN (FALLBACK TOP KARYAWAN) --- */
    const weeklyLabels = state.dataset.weeklyLabels || [];
    let wLabels = [];
    let wValues = [];
    let wIsWeekly = false;

    if (weeklyLabels.length > 0) {
      wLabels = weeklyLabels;
      wValues = weeklyLabels.map((wl) => groupFilteredRows.reduce((s, r) => s + (r._weekly[wl] || 0), 0));
      wIsWeekly = wValues.some((v) => v > 0);
    }

    const totalWeeklySum = wValues.reduce((s, v) => s + v, 0);
    const totalRpForWeekly = groupFilteredRows.reduce((s, r) => s + getRowRpValue(r), 0);
    const weeklyIsJam = wIsWeekly && totalRpForWeekly > 0 && totalWeeklySum < totalRpForWeekly * 0.01;

    if (wIsWeekly) {
      dom.chartWeeklyTitle.textContent = 'Tren Lembur Mingguan';
      dom.chartWeeklySub.textContent = state.selectedCompany === 'ALL'
        ? `Akumulasi seluruh company aktif per minggu (${weeklyIsJam ? 'jam' : 'Rp'})`
        : `Akumulasi ${state.selectedCompany} per minggu (${weeklyIsJam ? 'jam' : 'Rp'})`;
      dom.chartWeeklyBadge.textContent = `${wLabels.length} Minggu`;
    } else {
      const topEmp = [...groupFilteredRows].sort((a, b) => getRowRpValue(b) - getRowRpValue(a)).slice(0, 7);
      wLabels = topEmp.map((r) => r._fullName.split(' ').slice(0, 2).join(' '));
      wValues = topEmp.map((r) => getRowRpValue(r));
      dom.chartWeeklyTitle.textContent = 'Top Karyawan Lembur Tertinggi';
      dom.chartWeeklySub.textContent = 'Kolom mingguan tidak terdeteksi — menampilkan 7 karyawan teratas';
      dom.chartWeeklyBadge.textContent = 'Top 7';
    }

    const weeklyOpts = {
      ...baseChartOptions(),
      scales: {
        x: {
          grid: { display: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            font: { family, size: 11.5, weight: 500 },
          },
        },
        y: {
          beginAtZero: true,
          grid: { color: gridColor, drawTicks: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            padding: 8,
            font: { family, size: 11, weight: 500 },
            callback: (val) => weeklyIsJam ? formatNumber(val, 1) : formatRpCompact(val).replace('Rp ', ''),
          },
        },
      },
    };

    if (charts.weekly) charts.weekly.destroy();
    charts.weekly = new Chart($('chart-weekly').getContext('2d'), {
      type: 'line',
      data: {
        labels: wLabels,
        datasets: [
          {
            label: weeklyIsJam ? 'Total Jam' : 'Total Lembur',
            swatchColor: '#10b981',
            data: wValues,
            borderColor: '#10b981',
            borderWidth: 2.6,
            tension: 0.4,
            fill: true,
            backgroundColor: (ctx) => createAreaGradient(ctx.chart.ctx, ctx.chart.chartArea, '#10b981'),
            pointRadius: 4,
            pointHoverRadius: 7,
            pointBackgroundColor: '#ffffff',
            pointBorderColor: '#10b981',
            pointBorderWidth: 2.5,
            pointHoverBackgroundColor: '#10b981',
            pointHoverBorderColor: '#ffffff',
            valueFormatter: (dp) => weeklyIsJam ? `${formatNumber(dp.raw, 1)} jam` : formatRp(dp.raw),
          },
        ],
      },
      options: weeklyOpts,
    });

    /* --- 4. HORIZONTAL BAR CHART: TOP DEPARTEMEN / JABATAN --- */
    const groupMap = new Map();
    groupFilteredRows.forEach((r) => {
      const topDepartment = r._topDepartment || r._group;
      groupMap.set(topDepartment, (groupMap.get(topDepartment) || 0) + getRowRpValue(r));
    });
    const topGroups = Array.from(groupMap.entries())
      .filter(([name]) => state.dataset.isDemo || String(name).toUpperCase() !== 'TIDAK TERIDENTIFIKASI')
      .map(([name, rp]) => ({ name, rp }))
      .sort((a, b) => b.rp - a.rp);

    dom.chartGroupTitle.textContent = 'Top Department';
    dom.chartGroupSub.textContent = `${topGroups.length} stasiun ditampilkan berdasarkan total biaya lembur`;
    const groupCanvasWrap = $('chart-group').parentElement;
    groupCanvasWrap.style.height = `${Math.max(268, topGroups.length * 34 + 48)}px`;

    const groupOpts = {
      ...baseChartOptions(),
      indexAxis: 'y',
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: gridColor, drawTicks: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            font: { family, size: 11, weight: 500 },
            callback: (val) => formatRpCompact(val).replace('Rp ', ''),
          },
        },
        y: {
          grid: { display: false },
          border: { display: false },
          ticks: {
            color: axisColor,
            font: { family, size: 11.5, weight: 500 },
          },
        },
      },
    };

    if (charts.group) charts.group.destroy();
    charts.group = new Chart($('chart-group').getContext('2d'), {
      type: 'bar',
      data: {
        labels: topGroups.map((g) => g.name.replace(/^STASIUN\s*:\s*/i, '').trim()),
        datasets: [
          {
            label: 'Biaya',
            data: topGroups.map((g) => g.rp),
            borderRadius: 9,
            borderSkipped: 'start',
            maxBarThickness: 26,
            swatchColor: '#14b8a6',
            backgroundColor: (ctx) => createHorizontalGradient(ctx.chart.ctx, ctx.chart.chartArea, '#14b8a6', '#3b82f6'),
            hoverBackgroundColor: '#3b82f6',
            valueFormatter: (dp) => formatRp(dp.raw),
          },
        ],
      },
      options: groupOpts,
    });
  }

  /* ---------- RENDER TABEL DETAIL ---------- */
  function renderBudgetSummaryStrip() {
    if (!dom.budgetSummaryStrip || !state.dataset) return;
    if (getBudgetCount() === 0) {
      dom.budgetSummaryStrip.classList.add('hidden');
      dom.budgetSummaryStrip.innerHTML = '';
      return;
    }

    const baseRows = getCompanyRows(state.selectedCompany);
    const groupRows = state.selectedGroup === 'ALL'
      ? baseRows
      : baseRows.filter((r) => r._group === state.selectedGroup);

    const counts = { ALL: groupRows.length, OVER: 0, WARNING: 0, AMAN: 0, EMPTY: 0 };
    groupRows.forEach((r) => {
      const bm = computeBudgetMetrics(r);
      counts[bm.status] = (counts[bm.status] || 0) + 1;
    });

    const items = [
      { key: 'ALL', label: 'Semua', cls: '' },
      { key: 'OVER', label: 'Over Budget', cls: 'budget-chip--over' },
      { key: 'WARNING', label: `≥${BUDGET_WARN_PCT}%`, cls: 'budget-chip--warn' },
      { key: 'AMAN', label: 'Aman', cls: 'budget-chip--aman' },
      { key: 'EMPTY', label: 'Belum Ada', cls: '' },
    ];

    dom.budgetSummaryStrip.innerHTML = items.map((it) => `
      <button type="button" class="budget-chip ${it.cls} ${state.budgetFilter === it.key ? 'is-active' : ''}" data-budget-chip="${it.key}">
        <span>${escapeHtml(it.label)}</span>
        <strong>${formatNumber(counts[it.key] || 0)}</strong>
      </button>
    `).join('');
    dom.budgetSummaryStrip.classList.remove('hidden');
  }

  function renderTable() {
    renderBudgetSummaryStrip();

    const showBudgetCols = getBudgetCount() > 0;
    const weeklyLabels = state.dataset.weeklyLabels || [];
    const cols = [
      { key: '_company', label: 'Company', isNum: false },
      { key: '_empNo', label: 'EmployeeNo', isNum: false },
      { key: '_fullName', label: 'FullName', isNum: false },
      { key: '_group', label: state.dataset.groupLabel, isNum: false },
      ...weeklyLabels.map((wl) => ({ key: wl, label: wl, isNum: true })),
    ];
    if (state.dataset.hasJam) {
      cols.push({ key: '_jam', label: 'Jam', isNum: true });
    }
    if (showBudgetCols) {
      cols.push({ key: '_budget', label: 'Budget (Jam)', isNum: true });
      cols.push({ key: '_selisihJam', label: 'Sisa / Selisih', isNum: true });
      cols.push({ key: '_serapanPct', label: 'Serapan', isNum: true });
    }
    cols.push({ key: '_rp', label: 'Total Lembur (Rp)', isNum: true });

    dom.tableHead.innerHTML = `<tr>${cols.map((c) => {
      const arrow = state.sortKey === c.key ? (state.sortDir === 'asc' ? '▲' : '▼') : '';
      return `<th class="${c.isNum ? 'is-num' : ''}" data-sort="${escapeHtml(c.key)}">${escapeHtml(c.label)}<span class="sort-indicator">${arrow}</span></th>`;
    }).join('')}</tr>`;

    const total = state.filteredRows.length;
    const perPage = state.pageSize === 'ALL' ? Math.max(1, total) : Number(state.pageSize);
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    if (state.page > totalPages) state.page = totalPages;

    const start = (state.page - 1) * perPage;
    const slice = state.filteredRows.slice(start, start + perPage);

    const overCount = showBudgetCols
      ? state.filteredRows.filter((r) => r._budgetStatus === 'OVER').length
      : 0;
    dom.tableCountLabel.textContent = showBudgetCols && overCount > 0
      ? `${formatNumber(total)} baris ditampilkan • ${formatNumber(overCount)} over budget`
      : `${formatNumber(total)} baris ditampilkan`;

    dom.paginationInfo.textContent = total === 0
      ? 'Tidak ada data'
      : `Menampilkan ${start + 1}–${Math.min(start + perPage, total)} dari ${formatNumber(total)} baris (Hal. ${state.page}/${totalPages})`;
    dom.btnPrevPage.disabled = state.page <= 1;
    dom.btnNextPage.disabled = state.page >= totalPages;

    if (slice.length === 0) {
      dom.tableBody.innerHTML = `<tr><td colspan="${cols.length}" class="table-empty">Tidak ada data yang cocok dengan filter / pencarian.</td></tr>`;
      return;
    }

    dom.tableBody.innerHTML = slice.map((r) => {
      const weeklyCells = weeklyLabels.map((wl) => {
        const val = r._weekly[wl] || 0;
        return `<td class="is-num">${val > 0 ? formatNumber(val) : '—'}</td>`;
      }).join('');
      const jamCell = state.dataset.hasJam
        ? `<td class="is-num">${r._jam > 0 ? formatNumber(r._jam, 1) : '—'}</td>`
        : '';

      let budgetCells = '';
      if (showBudgetCols) {
        const bm = r._budgetMeta || computeBudgetMetrics(r);
        if (!bm.hasBudget) {
          budgetCells = `
            <td class="is-num">—</td>
            <td class="is-num">—</td>
            <td class="is-num"><span class="budget-badge budget-badge--empty">Belum Ada</span></td>
          `;
        } else {
          const diffCls = bm.selisihJam < 0 ? 'cell-diff-neg' : (bm.selisihJam > 0 ? 'cell-diff-pos' : 'cell-diff-zero');
          const diffPrefix = bm.selisihJam > 0 ? '+' : '';
          const badgeCls = bm.status === 'OVER' ? 'budget-badge--over' : (bm.status === 'WARNING' ? 'budget-badge--warning' : 'budget-badge--aman');
          const pctText = bm.serapanPct === null ? 'Over' : `${formatNumber(bm.serapanPct, 1)}%`;
          budgetCells = `
            <td class="is-num">${formatNumber(bm.budget, 2)}</td>
            <td class="is-num ${diffCls}">${diffPrefix}${formatNumber(bm.selisihJam, 2)}</td>
            <td class="is-num"><span class="budget-badge ${badgeCls}" title="${escapeHtml(bm.statusLabel)}">${pctText}</span></td>
          `;
        }
      }

      return `
        <tr>
          <td><span class="company-tag">${escapeHtml(r._company)}</span></td>
          <td>${escapeHtml(r._empNo)}</td>
          <td class="cell-strong">${escapeHtml(r._fullName)}</td>
          <td>${escapeHtml(r._group)}</td>
          ${weeklyCells}
          ${jamCell}
          ${budgetCells}
          <td class="is-num cell-money">${formatRp(getRowRpValue(r))}</td>
        </tr>
      `;
    }).join('');
  }

  /* ---------- RENDER KESELURUHAN ---------- */
  function renderDashboard() {
    updateBudgetBadges();
    renderStatusHeader();

    if (!state.dataset) {
      dom.emptyState.classList.remove('hidden');
      dom.dashboardMain.classList.add('hidden');
      destroyCharts();
      return;
    }

    dom.emptyState.classList.add('hidden');
    dom.dashboardMain.classList.remove('hidden');

    renderCompanyPills();
    renderGroupDropdown();
    if (dom.weekFilter) dom.weekFilter.value = state.selectedPeriod;
    if (dom.tbsDateFrom && !dom.tbsDateFrom.value) setDefaultTbsDates();
    if (dom.tbsDateTo && !dom.tbsDateTo.value) setDefaultTbsDates();
    syncTbsDateBounds();

    const { groupFiltered } = applyFilters();
    renderKPIs(groupFiltered);
    renderCharts(groupFiltered);
    renderTable();
  }

  /* ---------- MODAL DIAGNOSTIK PEMBACAAN TAB ---------- */
  function openParseModal() {
    if (!state.dataset) return;
    const { loaded, skipped, totalSheets } = state.dataset.diagnostics;
    const loadedHtml = loaded.map((s) => `
      <li class="diag-item">
        <span class="diag-item__name">${escapeHtml(s.name)}</span>
        <span class="diag-item__meta">${s.rows} baris • Header baris ${s.headerRow} • Kolom: ${escapeHtml(s.rpCol)}</span>
      </li>
    `).join('');

    const skippedHtml = skipped.length
      ? skipped.map((s) => `
          <li class="diag-item diag-item--warn">
            <span class="diag-item__name">${escapeHtml(s.name)}</span>
            <span class="diag-item__meta">${escapeHtml(s.reason)}</span>
          </li>
        `).join('')
      : '<li class="diag-item"><span class="diag-item__meta">Semua tab terbaca tanpa ada yang dilewati.</span></li>';

    dom.parseModalBody.innerHTML = `
      <div class="diag-section">
        <h4>Tab Company Terbaca (${loaded.length} dari ${totalSheets} tab)</h4>
        <ul class="diag-list">${loadedHtml}</ul>
      </div>
      <div class="diag-section">
        <h4>Tab Dilewati (${skipped.length})</h4>
        <ul class="diag-list">${skippedHtml}</ul>
      </div>
    `;
    dom.parseModal.classList.remove('hidden');
  }

  function closeParseModal() {
    dom.parseModal.classList.add('hidden');
  }

  /* ---------- MODAL UPDATE BUDGET (UI & LOGIKA) ---------- */
  function setBudgetTab(tabName) {
    state.budgetTab = tabName;
    dom.html.querySelectorAll('[data-budget-tab]').forEach((btn) => {
      const active = btn.dataset.budgetTab === tabName;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    dom.budgetPanelUpload.classList.toggle('hidden', tabName !== 'upload');
    dom.budgetPanelManage.classList.toggle('hidden', tabName !== 'manage');
    dom.budgetPanelHistory.classList.toggle('hidden', tabName !== 'history');

    if (tabName === 'manage') renderBudgetManageTable();
    if (tabName === 'history') renderBudgetHistory();
  }

  function openBudgetModal(initialTab = 'upload') {
    if (state.dataset && state.dataset.companyOrder.length > 0) {
      const empCount = getActiveEmployeeIndex().size;
      dom.budgetTemplateHint.textContent = `Template terisi ${formatNumber(empCount)} karyawan aktif. Kolom BUDGET TOTAL kosong untuk diisi.`;
    } else {
      dom.budgetTemplateHint.textContent = 'Belum ada Excel lembur dimuat — template hanya berisi header. Muat Excel utama untuk daftar karyawan.';
    }
    updateBudgetBadges();
    setBudgetTab(initialTab);
    if (state.budgetPreview) renderBudgetPreview();
    dom.budgetModal.classList.remove('hidden');
  }

  function closeBudgetModal() {
    state.budgetEditingNik = null;
    resetClearAllConfirm();
    dom.budgetModal.classList.add('hidden');
  }

  function resetBudgetPreviewState() {
    state.budgetWorkbook = null;
    state.budgetFileName = '';
    state.budgetSelectedSheet = '';
    state.budgetPreview = null;
    state.budgetPreviewFilter = 'ALL';
    dom.budgetFileInput.value = '';
    dom.budgetDropzoneTitle.textContent = 'Klik atau tarik file Excel/CSV Budget ke sini';
    dom.budgetDropzoneSub.textContent = 'Auto-deteksi header baris 1–15 • Periksa preview, lalu klik Import Budget';
    dom.budgetSheetPicker.classList.add('hidden');
    dom.budgetPreviewWrap.classList.add('hidden');
    dom.btnCommitBudget.disabled = true;
    dom.btnCommitBudget.textContent = 'Simpan Budget Valid (0 NIK)';
  }

  async function handleBudgetFile(file) {
    if (!file) return;
    if (typeof XLSX === 'undefined') {
      showToast('Library SheetJS (xlsx.full.min.js) belum termuat.');
      return;
    }

    try {
      let wb;
      if (/\.csv$/i.test(file.name)) {
        const text = (await file.text()).replace(/^\uFEFF/, '');
        const firstLine = text.split(/\r?\n/).find((ln) => ln.trim().length > 0) || '';
        const semiCount = (firstLine.match(/;/g) || []).length;
        const commaCount = (firstLine.match(/,/g) || []).length;
        const opts = semiCount > commaCount ? { type: 'string', FS: ';', raw: true } : { type: 'string', raw: true };
        wb = XLSX.read(text, opts);
      } else {
        const buffer = await file.arrayBuffer();
        wb = XLSX.read(buffer, { type: 'array', cellDates: false });
      }

      if (!wb.SheetNames || wb.SheetNames.length === 0) {
        throw new Error('File tidak memiliki sheet yang dapat dibaca.');
      }

      state.budgetWorkbook = wb;
      state.budgetFileName = file.name;
      state.budgetPreviewFilter = 'ALL';

      // Cari sheet pertama yang memiliki header valid NIK & BUDGET
      let bestSheet = wb.SheetNames[0];
      for (const sn of wb.SheetNames) {
        const test = parseBudgetSheet(wb, sn);
        if (test.ok) {
          bestSheet = sn;
          break;
        }
      }
      state.budgetSelectedSheet = bestSheet;

      dom.budgetDropzoneTitle.textContent = `File dimuat: ${file.name}`;
      dom.budgetDropzoneSub.textContent = 'Klik area ini lagi jika ingin mengganti file budget';

      if (wb.SheetNames.length > 1) {
        dom.budgetSheetSelect.innerHTML = wb.SheetNames.map((sn) =>
          `<option value="${escapeHtml(sn)}" ${sn === bestSheet ? 'selected' : ''}>${escapeHtml(sn)}</option>`
        ).join('');
        dom.budgetSheetPicker.classList.remove('hidden');
      } else {
        dom.budgetSheetPicker.classList.add('hidden');
      }

      state.budgetPreview = parseBudgetSheet(wb, bestSheet);
      renderBudgetPreview();
    } catch (err) {
      console.error(err);
      showToast(err.message || 'Gagal membaca file budget.');
    } finally {
      dom.budgetFileInput.value = '';
    }
  }

  function renderBudgetPreview() {
    const pv = state.budgetPreview;
    if (!pv) {
      dom.budgetPreviewWrap.classList.add('hidden');
      return;
    }

    dom.budgetPreviewWrap.classList.remove('hidden');
    if (!pv.ok) {
      dom.budgetSheetMeta.textContent = 'Header belum cocok';
      dom.budgetPreviewSummary.innerHTML = '';
      dom.btnDownloadBudgetErrors.classList.add('hidden');
      dom.budgetPreviewTbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:22px;color:#dc2626;font-weight:600;">${escapeHtml(pv.error)}</td></tr>`;
      dom.budgetPreviewFootnote.textContent = 'Pastikan terdapat kolom NIK (atau EmployeeNo) dan BUDGET TOTAL (atau Budget / Kuota).';
      dom.btnCommitBudget.disabled = true;
      dom.btnCommitBudget.textContent = 'Header Tidak Valid';
      return;
    }

    dom.budgetSheetMeta.textContent = `Header baris ${pv.headerRow} • NIK: "${pv.detectedHeaders.nik}" • Budget: "${pv.detectedHeaders.budget}"`;
    const c = pv.counts;
    const problemCount = c.errorCount + c.skippedCount + c.duplicateCount;

    dom.budgetPreviewSummary.innerHTML = `
      <div class="preview-stat preview-stat--ok">
        <span class="preview-stat__label">Valid Unik</span>
        <span class="preview-stat__value">${formatNumber(c.validUnique)}</span>
      </div>
      <div class="preview-stat preview-stat--blue">
        <span class="preview-stat__label">Baru</span>
        <span class="preview-stat__value">${formatNumber(c.newCount)}</span>
      </div>
      <div class="preview-stat preview-stat--ok">
        <span class="preview-stat__label">Berubah</span>
        <span class="preview-stat__value">${formatNumber(c.changedCount)}</span>
      </div>
      <div class="preview-stat">
        <span class="preview-stat__label">Tetap</span>
        <span class="preview-stat__value">${formatNumber(c.unchangedCount)}</span>
      </div>
      <div class="preview-stat ${c.unmatchedCount > 0 ? 'preview-stat--warn' : ''}">
        <span class="preview-stat__label">Belum Match</span>
        <span class="preview-stat__value">${formatNumber(c.unmatchedCount)}</span>
      </div>
      <div class="preview-stat ${c.errorCount > 0 ? 'preview-stat--err' : (problemCount > 0 ? 'preview-stat--warn' : '')}">
        <span class="preview-stat__label">Error / Skip</span>
        <span class="preview-stat__value">${formatNumber(c.errorCount)} / ${formatNumber(c.skippedCount + c.duplicateCount)}</span>
      </div>
    `;

    dom.btnDownloadBudgetErrors.classList.toggle('hidden', problemCount === 0);

    dom.budgetPreviewFilters.querySelectorAll('[data-preview-filter]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.previewFilter === state.budgetPreviewFilter);
    });

    const filtered = pv.rows.filter((r) => {
      if (state.budgetPreviewFilter === 'CHANGED') return r.kind === 'new' || r.kind === 'changed';
      if (state.budgetPreviewFilter === 'ERROR') return !r.valid;
      if (state.budgetPreviewFilter === 'UNMATCHED') return r.valid && !r.matched;
      return true;
    });

    const MAX_PREVIEW = 250;
    const shown = filtered.slice(0, MAX_PREVIEW);
    if (!shown.length) {
      dom.budgetPreviewTbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:18px;color:var(--text-secondary);">Tidak ada baris untuk filter preview ini.</td></tr>`;
    } else {
      dom.budgetPreviewTbody.innerHTML = shown.map((r) => {
        const trCls = r.kind === 'error' ? 'is-error-row' : ((r.kind === 'duplicate' || r.kind === 'skip') ? 'is-warn-row' : '');
        let badgeCls = 'budget-badge--empty';
        if (r.kind === 'new') badgeCls = 'budget-badge--info';
        else if (r.kind === 'changed') badgeCls = 'budget-badge--aman';
        else if (r.kind === 'error') badgeCls = 'budget-badge--over';
        else if (r.kind === 'duplicate' || r.kind === 'skip') badgeCls = 'budget-badge--warning';

        const budgetValue = r.newBudget !== null ? formatNumber(r.newBudget, 2) : (r.rawBudget || '—');
        const extraWarn = r.multiRowWarn ? ` <small style="color:#d97706;">(${escapeHtml(r.multiRowWarn)})</small>` : '';

        return `
          <tr class="${trCls}">
            <td><strong>${escapeHtml(r.nik || '—')}</strong></td>
            <td>${escapeHtml(r.nama || '—')}</td>
            <td>${escapeHtml(r.company || '—')}</td>
            <td>${escapeHtml(r.station || '—')}</td>
            <td class="is-num">${r.actualJam !== null ? formatNumber(r.actualJam, 1) : '—'}</td>
            <td class="is-num"><strong>${escapeHtml(budgetValue)}</strong></td>
            <td><span class="budget-badge ${badgeCls}">${escapeHtml(r.message)}</span>${extraWarn}</td>
          </tr>
        `;
      }).join('');
    }

    dom.budgetPreviewFootnote.textContent = filtered.length > MAX_PREVIEW
      ? `Menampilkan ${MAX_PREVIEW} dari ${formatNumber(filtered.length)} baris di preview. Seluruh ${formatNumber(c.validUnique)} NIK valid tetap akan disimpan.`
      : `Menampilkan ${formatNumber(filtered.length)} baris dari sheet "${pv.sheetName}" (${formatNumber(c.validUnique)} NIK valid siap disimpan).`;

    dom.btnCommitBudget.disabled = c.validUnique === 0;
    dom.btnCommitBudget.textContent = `Import Budget (${formatNumber(c.validUnique)} NIK)`;
  }

  async function commitBudgetPreview() {
    const pv = state.budgetPreview;
    if (!pv || !pv.ok || pv.counts.validUnique === 0) return;

    const now = new Date().toISOString();
    const nextMap = { ...state.budgetMap };
    const sampleChanges = [];

    pv.validItems.forEach((item) => {
      const prev = state.budgetMap[item.nikKey];
      nextMap[item.nikKey] = {
        nik: item.nik,
        budget: item.newBudget,
        nama: item.nama || prev?.nama || '',
        note: item.note !== '' ? item.note : (prev?.note || ''),
        updatedAt: now,
        sourceFile: state.budgetFileName,
      };
      if ((item.kind === 'new' || item.kind === 'changed') && sampleChanges.length < 10) {
        sampleChanges.push(`${item.nik}: ${item.kind === 'new' ? 'Budget baru' : 'Budget diperbarui'}`);
      }
    });

    // Import selalu upsert: NIK di file ditambah/diperbarui, NIK lain tetap tersimpan.
    state.budgetMap = nextMap;
    await saveBudgetMapToDB(state.budgetMap);

    const logEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: now,
      fileName: state.budgetFileName,
      sheetName: pv.sheetName,
      mode: 'upsert',
      validUnique: pv.counts.validUnique,
      newCount: pv.counts.newCount,
      changedCount: pv.counts.changedCount,
      unchangedCount: pv.counts.unchangedCount,
      errorCount: pv.counts.errorCount,
      skippedCount: pv.counts.skippedCount + pv.counts.duplicateCount,
      unmatchedCount: pv.counts.unmatchedCount,
      removedCount: 0,
      sampleChanges,
    };
    state.budgetLogs = [logEntry, ...state.budgetLogs].slice(0, MAX_BUDGET_LOGS);
    await saveBudgetLogsToDB(state.budgetLogs);

    const msg = `Budget berhasil diimpor: ${formatNumber(pv.counts.newCount)} baru, ${formatNumber(pv.counts.changedCount)} diperbarui, ${formatNumber(pv.counts.unchangedCount)} tidak berubah.`;
    resetBudgetPreviewState();
    renderDashboard();
    setBudgetTab('manage');
    showToast(msg);
  }

  function renderBudgetManageTable() {
    const q = state.budgetManageSearch.trim().toLowerCase();
    const empIndex = getActiveEmployeeIndex();
    const entries = Object.entries(state.budgetMap).map(([key, entry]) => {
      const emp = empIndex.get(key);
      return { key, entry, emp };
    });

    const filtered = q
      ? entries.filter(({ key, entry, emp }) =>
          key.toLowerCase().includes(q) ||
          (entry.nik || '').toLowerCase().includes(q) ||
          (emp?.nama || entry.nama || '').toLowerCase().includes(q) ||
          (entry.note || '').toLowerCase().includes(q) ||
          (emp?.company || '').toLowerCase().includes(q)
        )
      : entries;

    filtered.sort((a, b) => a.key.localeCompare(b.key, 'id', { numeric: true }));
    dom.btnExportBudgetActive.disabled = entries.length === 0;
    dom.btnClearAllBudget.disabled = entries.length === 0;

    if (!filtered.length) {
      dom.budgetManageTbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--text-secondary);">${entries.length ? 'Tidak ada NIK yang cocok dengan pencarian.' : 'Belum ada data budget tersimpan. Gunakan tab Upload & Preview.'}</td></tr>`;
      dom.budgetManageFootnote.textContent = `Total tersimpan: ${formatNumber(entries.length)} NIK`;
      return;
    }

    const MAX_SHOW = 300;
    const shown = filtered.slice(0, MAX_SHOW);
    dom.budgetManageTbody.innerHTML = shown.map(({ key, entry, emp }) => {
      const isEditing = state.budgetEditingNik === key;
      const metrics = computeBudgetMetrics({ _empNo: key, _jam: emp ? emp.jam : 0 });
      const badgeCls = !emp
        ? 'budget-badge--empty'
        : (metrics.status === 'OVER' ? 'budget-badge--over' : (metrics.status === 'WARNING' ? 'budget-badge--warning' : 'budget-badge--aman'));
      const statusText = !emp ? 'Belum di Data' : metrics.statusLabel;
      const diffTxt = !emp ? '—' : `${metrics.selisihJam > 0 ? '+' : ''}${formatNumber(metrics.selisihJam, 2)}`;
      const diffCls = !emp ? '' : (metrics.selisihJam < 0 ? 'cell-diff-neg' : (metrics.selisihJam > 0 ? 'cell-diff-pos' : 'cell-diff-zero'));

      const budgetCell = isEditing
        ? `<input type="number" step="0.1" min="0" class="inline-budget-input" data-edit-input="${escapeHtml(key)}" value="${escapeHtml(entry.budget)}" />`
        : `${formatNumber(entry.budget, 2)}`;

      const actionCell = isEditing
        ? `<button type="button" class="row-action-btn" data-save-nik="${escapeHtml(key)}">Simpan</button><button type="button" class="row-action-btn" data-cancel-nik="true">Batal</button>`
        : `<button type="button" class="row-action-btn" data-edit-nik="${escapeHtml(key)}">Edit</button><button type="button" class="row-action-btn row-action-btn--del" data-del-nik="${escapeHtml(key)}">Hapus</button>`;

      return `
        <tr>
          <td><strong>${escapeHtml(entry.nik || key)}</strong></td>
          <td>${escapeHtml(emp?.nama || entry.nama || '—')}${emp?.company ? ` <small style="color:var(--text-muted);">(${escapeHtml(emp.company)})</small>` : ''}</td>
          <td class="is-num">${budgetCell}</td>
          <td class="is-num">${emp ? formatNumber(emp.jam, 1) : '—'}</td>
          <td class="is-num ${diffCls}">${diffTxt}</td>
          <td><span class="budget-badge ${badgeCls}">${escapeHtml(statusText)}</span></td>
          <td><small style="color:var(--text-secondary);">${escapeHtml(entry.sourceFile || 'Manual')} • ${escapeHtml(formatTimestamp(entry.updatedAt))}</small></td>
          <td class="is-right">${actionCell}</td>
        </tr>
      `;
    }).join('');

    dom.budgetManageFootnote.textContent = filtered.length > MAX_SHOW
      ? `Menampilkan ${MAX_SHOW} dari ${formatNumber(filtered.length)} NIK (gunakan pencarian untuk menyaring).`
      : `Menampilkan ${formatNumber(filtered.length)} dari ${formatNumber(entries.length)} NIK tersimpan.`;

    if (state.budgetEditingNik) {
      const inp = dom.budgetManageTbody.querySelector(`[data-edit-input="${CSS.escape(state.budgetEditingNik)}"]`);
      if (inp) {
        inp.focus();
        inp.select();
      }
    }
  }

  function renderBudgetHistory() {
    if (!state.budgetLogs.length) {
      dom.budgetHistoryList.innerHTML = `<div class="history-card" style="text-align:center;color:var(--text-secondary);">Belum ada riwayat perubahan budget.</div>`;
      return;
    }
    dom.budgetHistoryList.innerHTML = state.budgetLogs.map((log) => {
      const modeLabel = log.mode === 'replace'
        ? 'Riwayat Ganti Semua (Lama)'
        : (log.mode === 'manual' ? 'Edit Manual' : (log.mode === 'clear' ? 'Hapus Semua' : 'Import Budget / Upsert'));
      const modeCls = log.mode === 'clear' ? 'budget-badge--over' : (log.mode === 'replace' ? 'budget-badge--warning' : 'budget-badge--info');
      const samples = Array.isArray(log.sampleChanges) && log.sampleChanges.length
        ? `<div class="history-samples">${log.sampleChanges.map((s) => escapeHtml(s)).join('<br>')}</div>`
        : '';

      return `
        <div class="history-card">
          <div class="history-card__top">
            <span class="history-card__title">${escapeHtml(log.fileName || 'Update Budget')} ${log.sheetName ? `<small style="color:var(--text-muted);">(${escapeHtml(log.sheetName)})</small>` : ''}</span>
            <span class="history-card__time">${escapeHtml(formatTimestamp(log.timestamp))}</span>
          </div>
          <div class="history-card__stats">
            <span class="budget-badge ${modeCls}">${modeLabel}</span>
            ${log.validUnique ? `<span class="budget-badge budget-badge--empty">Valid: ${formatNumber(log.validUnique)}</span>` : ''}
            ${log.newCount ? `<span class="budget-badge budget-badge--info">+${formatNumber(log.newCount)} Baru</span>` : ''}
            ${log.changedCount ? `<span class="budget-badge budget-badge--aman">${formatNumber(log.changedCount)} Berubah</span>` : ''}
            ${log.removedCount ? `<span class="budget-badge budget-badge--over">${formatNumber(log.removedCount)} Dihapus</span>` : ''}
            ${log.errorCount ? `<span class="budget-badge budget-badge--over">${formatNumber(log.errorCount)} Error</span>` : ''}
          </div>
          ${samples}
        </div>
      `;
    }).join('');
  }

  let clearConfirmTimer = null;
  function resetClearAllConfirm() {
    clearTimeout(clearConfirmTimer);
    dom.btnClearAllBudget.classList.remove('is-confirming');
    dom.btnClearAllBudget.dataset.confirm = '';
    dom.btnClearAllBudget.textContent = 'Hapus Semua Budget';
  }

  /* ---------- PROSES FILE UPLOAD EXCEL ---------- */
  async function handleExcelFile(file) {
    if (!file) return;
    if (typeof XLSX === 'undefined') {
      dom.libWarning.classList.remove('hidden');
      showToast('Library SheetJS (xlsx.full.min.js) belum termuat.');
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array', cellDates: false });
      const parsed = parseWorkbook(workbook, file.name);
      applySpplClassification(parsed, state.spplContext);
      if (!parsed.companyOrder.length) {
        throw new Error('Tidak ada Company dalam file Excel yang sesuai dengan cakupan Mill dan Department akun SPPL ini.');
      }

      state.dataset = parsed;
      state.selectedCompany = 'ALL';
      state.selectedGroup = 'ALL';
      state.selectedPeriod = 'ALL';
      state.searchQuery = '';
      state.page = 1;
      dom.searchInput.value = '';
      if (dom.weekFilter) dom.weekFilter.value = 'ALL';
      if (dom.tbsDateFrom) dom.tbsDateFrom.value = parsed.dateRange?.from || '';
      if (dom.tbsDateTo) dom.tbsDateTo.value = parsed.dateRange?.to || '';
      syncTbsDateBounds();

      await saveDatasetToDB(parsed);
      renderDashboard();
      showToast(`Berhasil memuat ${parsed.companyOrder.length} company dari ${file.name}`);
    } catch (err) {
      console.error(err);
      showToast(err.message || 'Gagal membaca file Excel.');
    } finally {
      dom.fileInput.value = '';
    }
  }

  /* ---------- EXPORT HASIL FILTER KE EXCEL ---------- */
  function exportFilteredToExcel() {
    if (!state.dataset || state.filteredRows.length === 0) {
      showToast('Tidak ada data untuk diekspor.');
      return;
    }
    if (typeof XLSX === 'undefined') {
      showToast('SheetJS belum termuat untuk export Excel.');
      return;
    }
    const weeklyLabels = state.dataset.weeklyLabels || [];
    const exportData = state.filteredRows.map((r) => {
      const obj = {
        Company: r._company,
        EmployeeNo: r._empNo,
        FullName: r._fullName,
        [state.dataset.groupLabel]: r._group,
      };
      weeklyLabels.forEach((wl) => {
        obj[wl] = r._weekly[wl] || 0;
      });
      if (state.dataset.hasJam) obj['Jam Lembur'] = r._jam;
      if (getBudgetCount() > 0) {
        const bm = r._budgetMeta || computeBudgetMetrics(r);
        obj['Budget (Jam)'] = bm.hasBudget ? bm.budget : '';
        obj['Sisa / Selisih (Jam)'] = bm.hasBudget ? bm.selisihJam : '';
        obj['Serapan (%)'] = bm.hasBudget && bm.serapanPct !== null ? bm.serapanPct : '';
        obj['Status Budget'] = bm.statusLabel;
      }
      obj['Total Lembur (Rp)'] = getRowRpValue(r);
      obj['Periode Biaya'] = state.selectedPeriod;
      return obj;
    });

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rekap_Filter');
    const suffix = state.selectedCompany === 'ALL' ? 'Semua_Company' : state.selectedCompany.replace(/[^\w-]/g, '_');
    XLSX.writeFile(wb, `Monitoring_Lembur_${suffix}.xlsx`);
    showToast('File Excel hasil filter berhasil diunduh.');
  }

  /* ---------- DARK / LIGHT THEME ---------- */
  function applyTheme(theme) {
    dom.html.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_KEY, theme);
    if (state.dataset) {
      renderCharts(applyFilters().groupFiltered);
    }
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      dom.html.setAttribute('data-theme', saved);
      return;
    }
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    dom.html.setAttribute('data-theme', prefersDark ? 'dark' : 'light');
  }

  /* ---------- EVENT LISTENERS ---------- */
  function bindEvents() {
    const triggerPick = () => dom.fileInput.click();
    dom.btnUpload.addEventListener('click', triggerPick);
    dom.btnEmptyUpload.addEventListener('click', triggerPick);

    dom.fileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleExcelFile(file);
    });

    // Dashboard SPPL selalu mensyaratkan import Excel asli; pratinjau demo dinonaktifkan.
    dom.btnLoadDemo?.addEventListener('click', () => showToast('Silakan import file Excel milik akun Anda.'));

    dom.btnTheme.addEventListener('click', () => {
      const current = dom.html.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });

    dom.btnClear.addEventListener('click', async () => {
      await clearDatasetFromDB();
      state.dataset = null;
      state.selectedCompany = 'ALL';
      state.selectedGroup = 'ALL';
      state.selectedPeriod = 'ALL';
      state.budgetFilter = 'ALL';
      state.searchQuery = '';
      if (dom.weekFilter) dom.weekFilter.value = 'ALL';
      if (dom.tbsDateFrom) dom.tbsDateFrom.value = '';
      if (dom.tbsDateTo) dom.tbsDateTo.value = '';
      state.filteredRows = [];
      if (dom.filterBudgetStatus) dom.filterBudgetStatus.value = 'ALL';
      renderDashboard();
      showToast('Data lembur dihapus dari browser (data budget tetap aman).');
    });

    dom.weekFilter?.addEventListener('change', () => {
      state.selectedPeriod = dom.weekFilter.value || 'ALL';
      setDefaultTbsDates();
      state.page = 1;
      renderDashboard();
    });
    [dom.tbsDateFrom, dom.tbsDateTo].forEach(input => input?.addEventListener('change', () => {
      syncTbsDateBounds();
      renderDashboard();
    }));

    dom.btnExport.addEventListener('click', exportFilteredToExcel);
    dom.btnParseInfo.addEventListener('click', openParseModal);

    dom.parseModal.addEventListener('click', (e) => {
      if (e.target.dataset.closeModal === 'true' || e.target.closest('[data-close-modal="true"]')) {
        closeParseModal();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!dom.budgetModal.classList.contains('hidden')) {
        closeBudgetModal();
      } else if (!dom.parseModal.classList.contains('hidden')) {
        closeParseModal();
      }
    });

    // Event Modal Update Budget
    dom.btnOpenBudgetModal.addEventListener('click', () => openBudgetModal('upload'));
    dom.budgetModal.addEventListener('click', (e) => {
      if (e.target.dataset.closeBudgetModal === 'true' || e.target.closest('[data-close-budget-modal="true"]')) {
        closeBudgetModal();
      }
    });

    dom.html.querySelectorAll('[data-budget-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setBudgetTab(btn.dataset.budgetTab));
    });

    dom.btnDownloadBudgetTemplate.addEventListener('click', downloadBudgetTemplate);
    dom.btnDownloadBudgetErrors.addEventListener('click', downloadBudgetErrorRows);
    dom.btnExportBudgetActive.addEventListener('click', exportActiveBudgetToExcel);

    const triggerBudgetFilePick = () => dom.budgetFileInput.click();
    dom.btnImportBudget.addEventListener('click', triggerBudgetFilePick);
    dom.budgetDropzone.addEventListener('click', triggerBudgetFilePick);
    dom.budgetDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerBudgetFilePick();
      }
    });
    dom.budgetFileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleBudgetFile(file);
    });
    dom.budgetDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dom.budgetDropzone.classList.add('is-dragover');
    });
    dom.budgetDropzone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dom.budgetDropzone.classList.remove('is-dragover');
    });
    dom.budgetDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dom.budgetDropzone.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file && /\.(xlsx|xls|xlsm|csv)$/i.test(file.name)) {
        handleBudgetFile(file);
      } else if (file) {
        showToast('Harap pilih file budget berformat .xlsx, .xls, .xlsm, atau .csv');
      }
    });

    dom.budgetSheetSelect.addEventListener('change', () => {
      if (!state.budgetWorkbook) return;
      state.budgetSelectedSheet = dom.budgetSheetSelect.value;
      state.budgetPreviewFilter = 'ALL';
      state.budgetPreview = parseBudgetSheet(state.budgetWorkbook, state.budgetSelectedSheet);
      renderBudgetPreview();
    });

    dom.budgetPreviewFilters.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-preview-filter]');
      if (!pill) return;
      state.budgetPreviewFilter = pill.dataset.previewFilter;
      renderBudgetPreview();
    });

    dom.btnResetBudgetPreview.addEventListener('click', resetBudgetPreviewState);
    dom.btnCommitBudget.addEventListener('click', commitBudgetPreview);

    dom.budgetManageSearch.addEventListener('input', () => {
      state.budgetManageSearch = dom.budgetManageSearch.value;
      renderBudgetManageTable();
    });

    dom.budgetManageTbody.addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-nik]');
      if (editBtn) {
        state.budgetEditingNik = editBtn.dataset.editNik;
        renderBudgetManageTable();
        return;
      }
      if (e.target.closest('[data-cancel-nik]')) {
        state.budgetEditingNik = null;
        renderBudgetManageTable();
        return;
      }
      const saveBtn = e.target.closest('[data-save-nik]');
      if (saveBtn) {
        const key = saveBtn.dataset.saveNik;
        const inp = dom.budgetManageTbody.querySelector(`[data-edit-input="${CSS.escape(key)}"]`);
        const res = parseBudgetNumber(inp?.value);
        if (!res.valid) {
          showToast(res.reason || 'Nilai budget tidak valid.');
          return;
        }
        const prev = state.budgetMap[key];
        const now = new Date().toISOString();
        state.budgetMap[key] = {
          ...prev,
          nik: prev?.nik || key,
          budget: res.value,
          updatedAt: now,
          sourceFile: 'Edit Manual',
        };
        await saveBudgetMapToDB(state.budgetMap);
        state.budgetLogs = [{
          id: `${Date.now()}-manual`,
          timestamp: now,
          fileName: `Edit Manual (${prev?.nik || key})`,
          mode: 'manual',
          validUnique: 1,
          changedCount: 1,
          sampleChanges: [`${prev?.nik || key}: ${formatNumber(prev?.budget ?? 0, 2)} → ${formatNumber(res.value, 2)} jam`],
        }, ...state.budgetLogs].slice(0, MAX_BUDGET_LOGS);
        await saveBudgetLogsToDB(state.budgetLogs);
        state.budgetEditingNik = null;
        renderBudgetManageTable();
        renderDashboard();
        showToast(`Budget ${prev?.nik || key} diperbarui menjadi ${formatNumber(res.value, 2)} jam.`);
        return;
      }
      const delBtn = e.target.closest('[data-del-nik]');
      if (delBtn) {
        const key = delBtn.dataset.delNik;
        const prev = state.budgetMap[key];
        delete state.budgetMap[key];
        await saveBudgetMapToDB(state.budgetMap);
        const now = new Date().toISOString();
        state.budgetLogs = [{
          id: `${Date.now()}-del`,
          timestamp: now,
          fileName: `Hapus NIK (${prev?.nik || key})`,
          mode: 'clear',
          removedCount: 1,
          sampleChanges: [`${prev?.nik || key}: ${formatNumber(prev?.budget ?? 0, 2)} jam → dihapus`],
        }, ...state.budgetLogs].slice(0, MAX_BUDGET_LOGS);
        await saveBudgetLogsToDB(state.budgetLogs);
        renderBudgetManageTable();
        renderDashboard();
        showToast(`Budget ${prev?.nik || key} dihapus.`);
      }
    });

    dom.budgetManageTbody.addEventListener('keydown', (e) => {
      if (!e.target.matches('[data-edit-input]')) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        dom.budgetManageTbody.querySelector(`[data-save-nik="${CSS.escape(e.target.dataset.editInput)}"]`)?.click();
      } else if (e.key === 'Escape') {
        state.budgetEditingNik = null;
        renderBudgetManageTable();
      }
    });

    dom.btnClearAllBudget.addEventListener('click', async () => {
      const count = getBudgetCount();
      if (!count) return;
      if (dom.btnClearAllBudget.dataset.confirm !== 'yes') {
        dom.btnClearAllBudget.dataset.confirm = 'yes';
        dom.btnClearAllBudget.classList.add('is-confirming');
        dom.btnClearAllBudget.textContent = `Yakin Hapus (${count})?`;
        clearTimeout(clearConfirmTimer);
        clearConfirmTimer = setTimeout(resetClearAllConfirm, 4500);
        return;
      }
      resetClearAllConfirm();
      state.budgetMap = {};
      state.budgetFilter = 'ALL';
      dom.filterBudgetStatus.value = 'ALL';
      await saveBudgetMapToDB({});
      state.budgetLogs = [{
        id: `${Date.now()}-clear`,
        timestamp: new Date().toISOString(),
        fileName: 'Hapus Semua Budget',
        mode: 'clear',
        removedCount: count,
        sampleChanges: [`Seluruh ${formatNumber(count)} data budget dihapus.`],
      }, ...state.budgetLogs].slice(0, MAX_BUDGET_LOGS);
      await saveBudgetLogsToDB(state.budgetLogs);
      renderBudgetManageTable();
      renderDashboard();
      showToast(`Seluruh ${formatNumber(count)} data budget berhasil dihapus.`);
    });

    // Filter status budget di tabel utama (dropdown & strip chip)
    dom.filterBudgetStatus.addEventListener('change', () => {
      state.budgetFilter = dom.filterBudgetStatus.value;
      state.page = 1;
      applyFilters();
      renderTable();
    });

    dom.budgetSummaryStrip.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-budget-chip]');
      if (!chip) return;
      state.budgetFilter = chip.dataset.budgetChip;
      dom.filterBudgetStatus.value = state.budgetFilter;
      state.page = 1;
      applyFilters();
      renderTable();
    });

    // Dynamic Company Pill clicks (event delegation)
    dom.companyPills.addEventListener('click', (e) => {
      const pill = e.target.closest('.company-pill');
      if (!pill) return;
      state.selectedCompany = pill.dataset.company;
      state.page = 1;
      renderDashboard();
    });

    dom.filterGroup.addEventListener('change', () => {
      state.selectedGroup = dom.filterGroup.value;
      state.page = 1;
      renderDashboard();
    });

    // Metric toggle buttons (Biaya / Karyawan / Jam)
    dom.html.querySelectorAll('.chart-segment__btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        dom.html.querySelectorAll('.chart-segment__btn').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.companyMetric = btn.dataset.metric;
        renderCharts(applyFilters().groupFiltered);
      });
    });

    // Table search & pagination
    dom.searchInput.addEventListener('input', () => {
      state.searchQuery = dom.searchInput.value;
      state.page = 1;
      applyFilters();
      renderTable();
    });

    dom.pageSizeSelect.addEventListener('change', () => {
      state.pageSize = dom.pageSizeSelect.value;
      state.page = 1;
      renderTable();
    });

    dom.tableHead.addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (!th) return;
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sortKey = key;
        state.sortDir = ['_company', '_empNo', '_fullName', '_group'].includes(key) ? 'asc' : 'desc';
      }
      applyFilters();
      renderTable();
    });

    dom.btnPrevPage.addEventListener('click', () => {
      if (state.page > 1) {
        state.page--;
        renderTable();
      }
    });

    dom.btnNextPage.addEventListener('click', () => {
      state.page++;
      renderTable();
    });

    // Drag & Drop tetap seperti Build, tetapi hanya aktif saat Dashboard SPPL sedang dibuka.
    let dragCounter = 0;
    const isDashboardActive = () => Boolean(activeUserKey) && !document.getElementById('view-dashboard')?.classList.contains('hidden');
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!isDashboardActive() || !hasFiles(e)) return;
      e.preventDefault();
      dragCounter++;
      if (!dom.budgetModal.classList.contains('hidden')) return;
      dom.dropOverlay.classList.add('is-visible');
      dom.inlineDropzone?.classList.add('is-dragover');
    });
    window.addEventListener('dragleave', (e) => {
      if (!isDashboardActive() || !hasFiles(e)) return;
      e.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) {
        dom.dropOverlay.classList.remove('is-visible');
        dom.inlineDropzone?.classList.remove('is-dragover');
      }
    });
    window.addEventListener('dragover', (e) => {
      if (!isDashboardActive() || !hasFiles(e)) return;
      e.preventDefault();
    });
    window.addEventListener('drop', (e) => {
      if (!isDashboardActive() || !hasFiles(e)) return;
      e.preventDefault();
      dragCounter = 0;
      dom.dropOverlay.classList.remove('is-visible');
      dom.inlineDropzone?.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (!dom.budgetModal.classList.contains('hidden')) {
        if (/\.(xlsx|xls|xlsm|csv)$/i.test(file.name)) {
          handleBudgetFile(file);
        } else {
          showToast('Harap pilih file budget berformat .xlsx, .xls, .xlsm, atau .csv');
        }
        return;
      }
      if (/\.(xlsx|xls|xlsm)$/i.test(file.name)) {
        handleExcelFile(file);
      } else {
        showToast('Harap pilih file Excel berformat .xlsx, .xls, atau .xlsm');
      }
    });
  }

  /* ---------- INISIALISASI SPPL (DATA TERPISAH PER USER_ID) ---------- */
  function resetInMemoryState() {
    destroyCharts();
    state.dataset = null;
    state.selectedCompany = 'ALL';
    state.selectedGroup = 'ALL';
    state.companyMetric = 'rp';
    state.searchQuery = '';
    state.sortKey = '_rp';
    state.sortDir = 'desc';
    state.page = 1;
    state.pageSize = 15;
    state.filteredRows = [];
    state.selectedPeriod = 'ALL';
    state.spplContext = null;
    state.budgetFilter = 'ALL';
    state.budgetMap = {};
    state.budgetLogs = [];
    state.budgetTab = 'upload';
    state.budgetWorkbook = null;
    state.budgetFileName = '';
    state.budgetSelectedSheet = '';
    state.budgetPreview = null;
    state.budgetPreviewFilter = 'ALL';
    state.budgetManageSearch = '';
    state.budgetEditingNik = null;
  }

  async function activateForSpplUser(userId, spplContext) {
    const normalizedUserId = normalizeText(userId).toUpperCase();
    if (!normalizedUserId) throw new Error('User_ID SPPL tidak ditemukan untuk membuka Dashboard.');
    if (typeof window.canOpenSpplView === 'function' && !window.canOpenSpplView('view-dashboard')) {
      deactivateSpplUser();
      return false;
    }

    state.spplContext = spplContext || state.spplContext || null;
    if (activeUserKey === normalizedUserId && loadedUserKey === normalizedUserId) {
      if (state.dataset) applySpplClassification(state.dataset, state.spplContext);
      renderDashboard();
      return true;
    }

    const token = ++activationToken;
    resetInMemoryState();
    state.spplContext = spplContext || null;
    activeUserKey = normalizedUserId;
    const namespace = encodeURIComponent(normalizedUserId);
    DB_NAME = `${DB_NAME_BASE}_${namespace}`;
    THEME_KEY = `${THEME_KEY_BASE}_${namespace}`;

    if (!eventsBound) {
      initTheme();
      bindEvents();
      eventsBound = true;
    } else {
      initTheme();
    }

    if (typeof XLSX === 'undefined' || typeof Chart === 'undefined') {
      dom.libWarning.classList.remove('hidden');
    } else {
      dom.libWarning.classList.add('hidden');
    }

    const [cached, cachedBudgets, cachedLogs] = await Promise.all([
      loadDatasetFromDB(),
      loadBudgetMapFromDB(),
      loadBudgetLogsFromDB(),
    ]);
    if (token !== activationToken || activeUserKey !== normalizedUserId) return false;

    state.budgetMap = cachedBudgets || {};
    state.budgetLogs = cachedLogs || [];
    updateBudgetBadges();

    if (cached && cached.parserVersion === PARSER_VERSION && cached.companyOrder && cached.companyOrder.length > 0) {
      state.dataset = cached;
      applySpplClassification(state.dataset, state.spplContext);
    } else {
      // Cache lama dipertahankan; parser baru meminta file Excel diimpor ulang tanpa menghapus Budget/riwayat.
      state.dataset = null;
    }
    loadedUserKey = normalizedUserId;
    renderDashboard();
    return true;
  }

  function deactivateSpplUser() {
    activationToken++;
    destroyCharts();
    resetInMemoryState();
    activeUserKey = '';
    loadedUserKey = '';
    DB_NAME = `${DB_NAME_BASE}_inactive`;
    THEME_KEY = `${THEME_KEY_BASE}_inactive`;
  }

  window.activateSpplBudgetDashboard = activateForSpplUser;
  window.deactivateSpplBudgetDashboard = deactivateSpplUser;
})();
