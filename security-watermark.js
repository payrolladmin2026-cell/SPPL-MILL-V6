/*
 * SPPL MILL V7 - Dynamic Security Watermark
 * ------------------------------------------------------------
 * File terpisah; tidak mengubah app.js dan tidak mengakses Firebase.
 * Identitas dibaca dari sesi aman yang disimpan aplikasi pada localStorage:
 *   sppl_v6_user -> User_ID, Nama_Lengkap, Role, Mill_Code, Department
 *
 * Catatan: watermark adalah pencegah/pelacak visual, bukan pemblokir screenshot.
 */
(() => {
  "use strict";

  const USER_STORAGE_KEY = "sppl_v6_user";
  const APP_SHELL_ID = "app-shell";
  const WATERMARK_ID = "sppl-security-watermark";
  const STYLE_ID = "sppl-security-watermark-style";
  const TILE_COUNT = 30;
  const REFRESH_INTERVAL_MS = 30_000;

  let watermarkElement = null;
  let refreshTimer = null;
  let lastSignature = "";
  let appShellObserver = null;

  function readSessionUser() {
    try {
      const raw = localStorage.getItem(USER_STORAGE_KEY);
      if (!raw) return null;

      const user = JSON.parse(raw);
      if (!user || typeof user !== "object" || !user.User_ID) return null;

      return {
        userId: String(user.User_ID).trim(),
        name: String(user.Nama_Lengkap || user.User_ID).trim(),
        role: String(user.Role || "Pengguna").trim(),
        mill: String(user.Mill_Code || "").trim(),
        department: String(user.Department || "").trim()
      };
    } catch (error) {
      console.warn("[SPPL Watermark] Sesi pengguna tidak dapat dibaca:", error);
      return null;
    }
  }

  function isAppReady() {
    const appShell = document.getElementById(APP_SHELL_ID);
    return Boolean(
      appShell &&
      !appShell.classList.contains("hidden") &&
      window.getComputedStyle(appShell).display !== "none"
    );
  }

  function getLocalDateTime() {
    const now = new Date();
    try {
      return new Intl.DateTimeFormat("id-ID", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      }).format(now);
    } catch (_) {
      return now.toLocaleString("id-ID");
    }
  }

  function buildUserSignature(user) {
    return [
      user.userId,
      user.name,
      user.role,
      user.mill,
      user.department
    ].join("|");
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;

    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${WATERMARK_ID} {
        position: fixed;
        inset: -22vh -22vw;
        z-index: 2147483000;
        display: grid;
        grid-template-columns: repeat(4, minmax(185px, 1fr));
        grid-auto-rows: minmax(112px, 1fr);
        align-items: center;
        justify-items: center;
        overflow: hidden;
        transform: rotate(-22deg) scale(1.04);
        transform-origin: center center;
        pointer-events: none !important;
        user-select: none !important;
        -webkit-user-select: none !important;
        -webkit-touch-callout: none !important;
        color: rgba(30, 41, 59, 0.16);
        contain: layout paint;
      }

      #${WATERMARK_ID} .sppl-wm-stamp {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 3px;
        max-width: 100%;
        padding: 5px 8px;
        color: inherit;
        font-family: Arial, Helvetica, sans-serif;
        font-size: 11px;
        font-weight: 700;
        line-height: 1.35;
        letter-spacing: 0.55px;
        text-align: center;
        white-space: nowrap;
        text-transform: uppercase;
        text-shadow: 0 0 1px rgba(30, 41, 59, 0.08);
      }

      #${WATERMARK_ID} .sppl-wm-name {
        font-size: 12px;
        font-weight: 800;
      }

      #${WATERMARK_ID} .sppl-wm-meta {
        font-size: 10px;
        font-weight: 700;
      }

      @media (max-width: 700px) {
        #${WATERMARK_ID} {
          inset: -18vh -38vw;
          grid-template-columns: repeat(3, minmax(145px, 1fr));
          grid-auto-rows: minmax(105px, 1fr);
          transform: rotate(-22deg) scale(1.08);
        }

        #${WATERMARK_ID} .sppl-wm-stamp {
          font-size: 9px;
          letter-spacing: 0.35px;
        }

        #${WATERMARK_ID} .sppl-wm-name {
          font-size: 10px;
        }

        #${WATERMARK_ID} .sppl-wm-meta {
          font-size: 8px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function createStamp(user, dateTime) {
    const stamp = document.createElement("div");
    stamp.className = "sppl-wm-stamp";

    const name = document.createElement("span");
    name.className = "sppl-wm-name";
    name.textContent = user.name || user.userId;

    const identity = document.createElement("span");
    identity.className = "sppl-wm-meta";
    identity.textContent = `${user.userId} · ${user.role}`;

    const location = document.createElement("span");
    location.className = "sppl-wm-meta";
    const scope = [user.mill, user.department].filter(Boolean).join(" · ");
    location.textContent = scope ? `SPPL MILL · ${scope}` : "SPPL MILL";

    const time = document.createElement("span");
    time.className = "sppl-wm-meta";
    time.textContent = dateTime;

    stamp.append(name, identity, location, time);
    return stamp;
  }

  function removeWatermark() {
    if (watermarkElement) {
      watermarkElement.remove();
      watermarkElement = null;
    }
    lastSignature = "";
  }

  function syncWatermark(forceRebuild = false) {
    const user = readSessionUser();

    // Watermark hanya tampil setelah dashboard aktif dan sesi pengguna tersedia.
    if (!isAppReady() || !user || !user.userId) {
      removeWatermark();
      return;
    }

    const signature = buildUserSignature(user);
    const userChanged = signature !== lastSignature;

    if (!watermarkElement || !watermarkElement.isConnected || forceRebuild || userChanged) {
      removeWatermark();
      injectStyles();

      watermarkElement = document.createElement("div");
      watermarkElement.id = WATERMARK_ID;
      watermarkElement.setAttribute("aria-hidden", "true");
      watermarkElement.setAttribute("role", "presentation");

      const dateTime = getLocalDateTime();
      for (let index = 0; index < TILE_COUNT; index += 1) {
        watermarkElement.appendChild(createStamp(user, dateTime));
      }

      document.body.appendChild(watermarkElement);
      lastSignature = signature;
      return;
    }

    // Perbarui timestamp tanpa mengubah elemen-elemen aplikasi.
    const dateTime = getLocalDateTime();
    watermarkElement.querySelectorAll(".sppl-wm-stamp").forEach((stamp) => {
      const time = stamp.lastElementChild;
      if (time) time.textContent = dateTime;
    });
  }

  function start() {
    const appShell = document.getElementById(APP_SHELL_ID);
    if (!appShell) {
      console.warn("[SPPL Watermark] Elemen #app-shell tidak ditemukan. Watermark tidak diaktifkan.");
      return;
    }

    syncWatermark(true);

    appShellObserver = new MutationObserver(() => syncWatermark());
    appShellObserver.observe(appShell, {
      attributes: true,
      attributeFilter: ["class", "style"]
    });

    // Menangani perubahan sesi dari tab lain atau penghapusan sesi.
    window.addEventListener("storage", (event) => {
      if (event.key === USER_STORAGE_KEY || event.key === null) {
        syncWatermark(true);
      }
    });

    window.addEventListener("pageshow", () => syncWatermark(true));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) syncWatermark();
    });

    refreshTimer = window.setInterval(() => syncWatermark(), REFRESH_INTERVAL_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }

  // Untuk debugging manual oleh pengembang melalui DevTools.
  window.SPPLSecurityWatermark = Object.freeze({
    refresh: () => syncWatermark(true),
    remove: removeWatermark
  });
})();
