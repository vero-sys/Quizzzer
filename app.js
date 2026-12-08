/* ==========================================================================
   QUIZHUB APPLICATION CORE
   ========================================================================== */

/* --------------------------------------------------------------------------
   1. CONSTANTS & SUPABASE INITIALIZATION
   -------------------------------------------------------------------------- */
const SUPABASE_URL = "https://uvxtokjdedebpuasvbyk.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_xOAPwp8cUxAYmG9CjoiNFQ_XOjNXQ25";
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const MULTI_USER_AUTH_CONFIG = {
  minPasswordLength: 6,
  scopedKeys: new Set([
    "quizzes",
    "quiz_records",
    "quiz_mistake_bank",
    "quiz_subject_colors",
    "quizhub_mp_profile",
  ]),
};

let activeStorageUserId = null;

function getScopedStorageKey(baseKey) {
  if (!MULTI_USER_AUTH_CONFIG.scopedKeys.has(baseKey)) return baseKey;
  return activeStorageUserId ? `${baseKey}__u_${activeStorageUserId}` : `${baseKey}__guest`;
}

(function installPerUserStorageIsolation() {
  const origGetItem = Storage.prototype.getItem;
  const origSetItem = Storage.prototype.setItem;
  const origRemoveItem = Storage.prototype.removeItem;

  Storage.prototype.getItem = function (key) {
    if (this === window.localStorage && MULTI_USER_AUTH_CONFIG.scopedKeys.has(key)) {
      return origGetItem.call(this, getScopedStorageKey(key));
    }
    return origGetItem.call(this, key);
  };

  Storage.prototype.setItem = function (key, value) {
    if (this === window.localStorage && MULTI_USER_AUTH_CONFIG.scopedKeys.has(key)) {
      return origSetItem.call(this, getScopedStorageKey(key), value);
    }
    return origSetItem.call(this, key, value);
  };

  Storage.prototype.removeItem = function (key) {
    if (this === window.localStorage && MULTI_USER_AUTH_CONFIG.scopedKeys.has(key)) {
      return origRemoveItem.call(this, getScopedStorageKey(key));
    }
    return origRemoveItem.call(this, key);
  };

  window.__rawLocalStorage = {
    getItem: (k) => origGetItem.call(window.localStorage, k),
    setItem: (k, v) => origSetItem.call(window.localStorage, k, v),
    removeItem: (k) => origRemoveItem.call(window.localStorage, k),
  };
})();

function migrateLegacyUnscopedDataOnce(targetUserId) {
  const raw = window.__rawLocalStorage;
  if (!raw) return;
  const migrationFlag = "quizhub_legacy_migrated_v1";
  if (raw.getItem(migrationFlag)) return;

  const hasLegacy = Array.from(MULTI_USER_AUTH_CONFIG.scopedKeys).some((k) => raw.getItem(k) !== null);
  if (!hasLegacy) {
    raw.setItem(migrationFlag, "1");
    return;
  }

  const suffix = targetUserId ? `__u_${targetUserId}` : "__guest";
  MULTI_USER_AUTH_CONFIG.scopedKeys.forEach((baseKey) => {
    const legacyVal = raw.getItem(baseKey);
    if (legacyVal !== null) {
      if (raw.getItem(`${baseKey}${suffix}`) === null) {
        raw.setItem(`${baseKey}${suffix}`, legacyVal);
      }
      raw.removeItem(baseKey);
    }
  });
  raw.setItem(migrationFlag, "1");
}

/* --------------------------------------------------------------------------
   2. GLOBAL APPLICATION STATE
   -------------------------------------------------------------------------- */
let currentUser = null;
let pendingAuthCallback = null;

// Library & Runner State
let cachedDecks = [];
let activeQuizInstance = null;
let currentQuestionIdx = 0;
let currentQuizMode = "device"; // "device" | "paper" | "speed"
let pendingQuizForMode = null;
let userAnswers = {};
let visitedQuestions = new Set();
let flaggedQuestions = new Set();
let selectedPaperMistakes = new Set();
let pendingRecheckRecordId = null;
let previousViewBeforeReview = "records";
let currentSummaryReviewItems = [];
let isQuizShuffleEnabled = false;
let isWeakSpotsDrillActive = false;
let draggedItem = null;

// Speed Test State Machine
let pendingSpeedDeck = null;
let selectedSpeedPaceSec = 6;
let customSpeedPaceSec = 15;
let isCustomSpeedPaceActive = false;
let isSpeedShuffleEnabled = false;
let speedTimerInterval = null;
let isSpeedPaused = false;
let isSpeedCardFlipped = false;
let speedPhaseRemainingMs = 0;
let speedPhaseTotalMs = 6000;
let speedSessionStartedAt = 0;
let speedSessionPausedAccumMs = 0;
let speedLastPauseStartedAt = 0;
let lastCompletedSpeedConfig = null;


// Multiplayer Mode State (Supports 3+ Concurrent Players per Room)
const MP_CLIENT_ID = `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

let mpState = {
  active: false,
  role: null, // "host" | "joiner"
  roomCode: "",
  channel: null,
  clientId: MP_CLIENT_ID,
  syncLocked: false, // Free pace by default
  profile: { name: "Player", avatar: "🦁" },
  participants: {}, // { [clientId]: { clientId, name, avatar, role, currentIdx, answeredMap, submitted, score, total, percentage, lastSeenAt } }
  selfSubmitted: false,
  selfRecordId: null,
  sessionStartedAt: 0,
  get partner() {
    const list = Object.values(this.participants || {});
    return list.length > 0 ? list[0] : null;
  },
  set partner(val) {
    if (!val) {
      this.participants = {};
      return;
    }
    const cid = val.clientId || "legacy_partner";
    this.participants[cid] = { clientId: cid, ...val };
  },
};

// Records & Table State
let currentRecordsCache = [];
let currentRecordsFilter = "all"; // "all" | "device" | "paper" | "speed"
let currentSortColumn = "date"; // "title" | "date" | "score" | "accuracy"
let currentSortOrder = "desc"; // "asc" | "desc"
let currentActiveAttemptRecord = null;
let currentAttemptFilter = "all"; // "all" | "correct" | "mistakes" | "flagged"
let pendingDeleteRecordId = null;

/* --------------------------------------------------------------------------
   3. LIFECYCLE, ROUTING & DASHBOARD METRICS
   -------------------------------------------------------------------------- */
document.addEventListener("DOMContentLoaded", async () => {
  initTheme();
  injectMultiPlayerStyles();
  upgradeAuthModalToMultiUser();

  const { data: { session } } = await sb.auth.getSession();
  currentUser = session?.user || null;
  activeStorageUserId = currentUser?.id || null;
  migrateLegacyUnscopedDataOnce(activeStorageUserId);

  initManualCreator();
  initBackgroundRunner();
  initAuthSession();

  await renderQuizList();
  await renderRecordsTable();
  populateUploadSubjectDatalist();
  initMultiplayerLobby();
  updateDashboardMetrics();
});

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatDurationSeconds(totalSec) {
  const sec = Math.max(0, Math.round(totalSec));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function initBackgroundRunner() {
  // Reserved for background interval utilities
}

function switchView(viewName) {
  if (viewName !== "take") {
    stopSpeedTimer();
  }

  document.querySelectorAll(".view-panel").forEach((panel) => panel.classList.remove("active"));
  document.querySelectorAll(".nav-btn").forEach((btn) => btn.classList.remove("active"));

  const targetPanel = document.getElementById("view-" + viewName);
  if (targetPanel) targetPanel.classList.add("active");

  const navButton = Array.from(document.querySelectorAll(".nav-btn")).find((btn) =>
    btn.getAttribute("onclick")?.includes(`'${viewName}'`)
  );
  if (navButton) navButton.classList.add("active");

  const topBar = document.querySelector(".top-action-bar");
  if (topBar) {
    topBar.classList.toggle("is-not-take", viewName !== "take");
  }

  if (viewName === "board-exam") {
    renderBoardExamView();
  } else if (viewName === "speed-test") {
    renderSpeedTestView();
  } else if (viewName === "multiplayer") {
    renderMultiplayerLobby();
  }

  closeSidebar();
  updateDashboardMetrics();
}

function updateDashboardMetrics() {
  let totalDecksCount = 0;
  try {
    totalDecksCount = JSON.parse(localStorage.getItem("quizzes") || "[]").filter(
      (d) => d.isActive !== false && d.deckMode !== "speed"
    ).length;
  } catch {
    totalDecksCount = 0;
  }

  let allRecords = [];
  try {
    allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  } catch {
    allRecords = [];
  }

  // Exclude speed test duration logs and ungraded pending-recheck entries from accuracy averages
  const gradedRecords = allRecords.filter((r) => r.mode !== "speed" && !r.isPendingRecheck);

  const elDecks = document.getElementById("dash-total-decks");
  const elAttempts = document.getElementById("dash-total-attempts");
  const elAccuracy = document.getElementById("dash-avg-accuracy");

  if (elDecks) elDecks.innerText = totalDecksCount;
  if (elAttempts) elAttempts.innerText = allRecords.length;

  if (elAccuracy) {
    if (gradedRecords.length === 0) {
      elAccuracy.innerText = "0%";
    } else {
      let sum = 0;
      let valid = 0;
      gradedRecords.forEach((r) => {
        let val = NaN;
        if (r.percentage !== undefined && r.percentage !== null) {
          val = parseFloat(String(r.percentage).replace("%", ""));
        } else if (r.score !== undefined && r.totalQuestions) {
          val = (parseFloat(r.score) / parseFloat(r.totalQuestions)) * 100;
        }
        if (!isNaN(val)) {
          sum += val;
          valid++;
        }
      });
      elAccuracy.innerText = valid > 0 ? `${Math.round(sum / valid)}%` : "0%";
    }
  }

  calculateRecordsStatistics(gradedRecords);
}

/* --------------------------------------------------------------------------
   4. SIDEBAR, THEME & UI HELPERS
   -------------------------------------------------------------------------- */
function toggleSidebar() {
  const sidebar = document.getElementById("main-sidebar");
  const backdrop = document.getElementById("sidebar-backdrop");
  if (!sidebar) return;

  const isOpen = sidebar.classList.toggle("open");
  if (backdrop) backdrop.classList.toggle("active", isOpen);
}

function closeSidebar() {
  const sidebar = document.getElementById("main-sidebar");
  const backdrop = document.getElementById("sidebar-backdrop");
  if (sidebar) sidebar.classList.remove("open");
  if (backdrop) backdrop.classList.remove("active");
}

function initTheme() {
  const savedTheme = localStorage.getItem("quizhub_theme") || "normal";
  setTheme(savedTheme);
}

function setTheme(themeName) {
  const root = document.documentElement;
  const btnDoraemon = document.getElementById("theme-btn-doraemon");
  const btnNormal = document.getElementById("theme-btn-normal");

  if (themeName === "normal") {
    root.setAttribute("data-theme", "normal");
    if (btnNormal) btnNormal.classList.add("active");
    if (btnDoraemon) btnDoraemon.classList.remove("active");
  } else {
    root.removeAttribute("data-theme");
    if (btnDoraemon) btnDoraemon.classList.add("active");
    if (btnNormal) btnNormal.classList.remove("active");
  }
  localStorage.setItem("quizhub_theme", themeName);
}

function showStatus(elementId, message, statusType) {
  const box = document.getElementById(elementId);
  if (!box) return;
  box.className = `status-box ${statusType}`;
  box.innerText = message;
  box.style.display = "block";
}

function copyAIPromptTemplate(btnElement) {
  if (btnElement && btnElement.classList.contains("copied")) return;

  const promptText = `Please generate a multiple-choice quiz about [TOPIC/DOCUMENT].

Rules:
- Put the entire output inside a text block
- Do NOT use markdown styling (no bold, no italics, no asterisks like **word** or *word*).
- No introductory or concluding remarks (output only the code block).
- Exactly 4 options per question (a, b, c, d).
- Do not escape dots with backslashes (use "1." not "1\\.").
- Provide a clear rationale for each answer in the key. Then "-- ELI5" (you don't have to say eli5 everytime)
- Randomize correct options so consecutive items rarely share the same answer letter.

Strictly format the text block content as follows:

1. [Question text here]
a. [Option A]
b. [Option B]
c. [Option C]
d. [Option D]

Answer Key:
1. a - [Explanation / rationale here -- ELI5]`;

  const originalHtml = btnElement ? btnElement.innerHTML : "";

  navigator.clipboard.writeText(promptText).then(() => {
    if (!btnElement) return;
    btnElement.classList.add("copied");
    btnElement.innerHTML = `<span>✓</span> <span>Copied to Clipboard!</span>`;
    setTimeout(() => {
      btnElement.classList.remove("copied");
      btnElement.innerHTML = originalHtml;
    }, 2000);
  }).catch((err) => {
    console.error("Clipboard copy failed:", err);
  });
}

/* --------------------------------------------------------------------------
   5. MULTI-USER AUTHENTICATION (EMAIL & PASSWORD SIGN IN / SIGN UP)
   -------------------------------------------------------------------------- */
let authModalMode = "signin"; // "signin" | "signup"

function upgradeAuthModalToMultiUser() {
  const modal = document.getElementById("auth-modal");
  if (!modal || modal.dataset.multiUserUpgraded === "1") return;
  modal.dataset.multiUserUpgraded = "1";

  const content = modal.querySelector(".modal-content");
  if (!content) return;

  content.style.maxWidth = "400px";
  content.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
      <h4 id="auth-modal-heading" style="font-size: 1.25rem; font-weight: 800; color: var(--text-header); margin: 0;">Account Sign In</h4>
      <button type="button" class="btn btn-secondary" style="padding: 4px 10px; font-size: 0.8rem;" onclick="closeAuthModal()">✕</button>
    </div>
    <p id="auth-modal-subtext" class="subtitle" style="margin-bottom: 14px; font-size: 0.84rem; color: var(--text-muted);">
      Sign in with your email and password to isolate your decks and sync with Supabase.
    </p>

    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 16px; background: var(--surface-alt); padding: 4px; border-radius: var(--radius-pill); border: 1px solid var(--border-subtle);">
      <button type="button" id="auth-tab-signin" class="summary-pill active" style="justify-content: center; width: 100%;" onclick="setAuthModalMode('signin')">
        Sign In
      </button>
      <button type="button" id="auth-tab-signup" class="summary-pill" style="justify-content: center; width: 100%;" onclick="setAuthModalMode('signup')">
        Create Account
      </button>
    </div>

    <div class="form-group" style="margin-bottom: 12px;">
      <label for="auth-email" style="font-size: 0.74rem;">Email Address</label>
      <input
        type="email"
        id="auth-email"
        placeholder="you@example.com"
        autocomplete="email"
        style="width: 100%; padding: 11px 14px; font-size: 0.94rem; border: 1px solid var(--border-subtle); border-radius: var(--radius-input); box-sizing: border-box;"
        onkeydown="if(event.key === 'Enter') document.getElementById('auth-password')?.focus()"
      />
    </div>

    <div class="form-group" style="margin-bottom: 14px;">
      <label for="auth-password" style="font-size: 0.74rem;">Password</label>
      <input
        type="password"
        id="auth-password"
        placeholder="Minimum 6 characters"
        autocomplete="current-password"
        style="width: 100%; padding: 11px 14px; font-size: 0.94rem; border: 1px solid var(--border-subtle); border-radius: var(--radius-input); box-sizing: border-box;"
        onkeydown="if(event.key === 'Enter') handleAuthLogin()"
      />
    </div>

    <div id="auth-error-msg" style="color: var(--red, #e53e3e); font-size: 0.8rem; font-weight: 700; margin-bottom: 12px; display: none;"></div>
    <div id="auth-info-msg" style="color: #15803d; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 8px 12px; font-size: 0.8rem; font-weight: 700; margin-bottom: 12px; display: none;"></div>

    <button id="auth-submit-btn" class="btn" style="width: 100%; padding: 11px; font-weight: 700;" onclick="handleAuthLogin()">
      Sign In
    </button>
  `;
}

const ADMIN_PRESET_EMAIL = "admin@quizhub.local";

function toggleAdminSignInPreset(isAdmin) {
  const stdBtn = document.getElementById("auth-role-standard");
  const admBtn = document.getElementById("auth-role-admin");
  const emailGroup = document.getElementById("auth-email-group");
  const emailInput = document.getElementById("auth-email");
  const passInput = document.getElementById("auth-password");

  if (stdBtn) stdBtn.classList.toggle("active", !isAdmin);
  if (admBtn) admBtn.classList.toggle("active", !!isAdmin);

  if (isAdmin) {
    if (emailInput) emailInput.value = ADMIN_PRESET_EMAIL;
    if (emailGroup) emailGroup.style.display = "none";
    setTimeout(() => passInput?.focus(), 30);
  } else {
    if (emailInput && emailInput.value === ADMIN_PRESET_EMAIL) {
      emailInput.value = "";
    }
    if (emailGroup) emailGroup.style.display = "flex";
    setTimeout(() => emailInput?.focus(), 30);
  }
}

function setAuthModalMode(mode) {
  authModalMode = mode === "signup" ? "signup" : "signin";
  const isSignup = authModalMode === "signup";

  const tabSignIn = document.getElementById("auth-tab-signin");
  const tabSignUp = document.getElementById("auth-tab-signup");
  const adminWrap = document.getElementById("auth-admin-toggle-wrap");
  const heading = document.getElementById("auth-modal-heading");
  const subtext = document.getElementById("auth-modal-subtext");
  const submitBtn = document.getElementById("auth-submit-btn");
  const passInput = document.getElementById("auth-password");
  const errBox = document.getElementById("auth-error-msg");
  const infoBox = document.getElementById("auth-info-msg");

  if (tabSignIn) tabSignIn.classList.toggle("active", !isSignup);
  if (tabSignUp) tabSignUp.classList.toggle("active", isSignup);
  if (adminWrap) adminWrap.style.display = isSignup ? "none" : "inline-flex";

  if (isSignup) {
    toggleAdminSignInPreset(false);
  }

  if (heading) heading.innerText = isSignup ? "Create New Account" : "Account Sign In";
  if (subtext) {
    subtext.innerText = isSignup
      ? "Register an email and password to keep your own personal decks, scores, and cloud backups."
      : "Sign in with your email and password to load your personal workspace and sync with Supabase.";
  }
  if (submitBtn) submitBtn.innerText = isSignup ? "Create Account" : "Sign In";
  if (passInput) passInput.autocomplete = isSignup ? "new-password" : "current-password";
  if (errBox) errBox.style.display = "none";
  if (infoBox) infoBox.style.display = "none";
}

async function switchActiveUserWorkspace(user) {
  const nextUserId = user?.id || null;
  const changed = activeStorageUserId !== nextUserId;
  activeStorageUserId = nextUserId;

  if (nextUserId) {
    migrateLegacyUnscopedDataOnce(nextUserId);
  }

  if (!changed) return;

  // Reset in-memory caches so another user's data never bleeds across sessions
  cachedDecks = [];
  currentRecordsCache = [];
  currentActiveAttemptRecord = null;
  if (activeQuizInstance && !mpState.active) {
    finishAndReturnToLibrary();
  }

  await renderQuizList();
  await renderRecordsTable();
  populateEditQuizDropdown();
  populateUploadSubjectDatalist();
  renderWeakSpotsBanner();
  renderMultiplayerLobby();
  updateDashboardMetrics();
}

async function initAuthSession() {
  upgradeAuthModalToMultiUser();
  const { data: { session } } = await sb.auth.getSession();
  currentUser = session?.user || null;
  activeStorageUserId = currentUser?.id || null;
  updateAuthSidebar(currentUser);

  sb.auth.onAuthStateChange(async (_event, sessionState) => {
    currentUser = sessionState?.user || null;
    updateAuthSidebar(currentUser);
    await switchActiveUserWorkspace(currentUser);
  });
}

function handleAuthAction() {
  if (currentUser) {
    handleAuthLogout();
  } else {
    openAuthModal();
  }
}

function openAuthModal(callbackAfterLogin = null) {
  upgradeAuthModalToMultiUser();
  setAuthModalMode("signin");
  toggleAdminSignInPreset(false);
  pendingAuthCallback = callbackAfterLogin;

  const modal = document.getElementById("auth-modal");
  const emailInput = document.getElementById("auth-email");
  const passInput = document.getElementById("auth-password");
  const errBox = document.getElementById("auth-error-msg");
  const infoBox = document.getElementById("auth-info-msg");

  if (errBox) errBox.style.display = "none";
  if (infoBox) infoBox.style.display = "none";
  if (emailInput) emailInput.value = "";
  if (passInput) passInput.value = "";
  if (modal) modal.style.display = "flex";

  setTimeout(() => emailInput?.focus(), 50);
}

function closeAuthModal() {
  const modal = document.getElementById("auth-modal");
  const passInput = document.getElementById("auth-password");
  if (modal) modal.style.display = "none";
  if (passInput) passInput.value = "";
  pendingAuthCallback = null;
}

async function handleAuthLogin() {
  const emailInput = document.getElementById("auth-email");
  const passInput = document.getElementById("auth-password");
  const submitBtn = document.getElementById("auth-submit-btn");
  const errBox = document.getElementById("auth-error-msg");
  const infoBox = document.getElementById("auth-info-msg");

  if (errBox) errBox.style.display = "none";
  if (infoBox) infoBox.style.display = "none";

  const email = (emailInput?.value || "").trim().toLowerCase();
  const password = passInput?.value || "";

  if (!email || !email.includes("@")) {
    if (errBox) {
      errBox.innerText = "Please enter a valid email address.";
      errBox.style.display = "block";
    }
    emailInput?.focus();
    return;
  }

  if (password.length < MULTI_USER_AUTH_CONFIG.minPasswordLength) {
    if (errBox) {
      errBox.innerText = `Password must be at least ${MULTI_USER_AUTH_CONFIG.minPasswordLength} characters.`;
      errBox.style.display = "block";
    }
    passInput?.focus();
    return;
  }

  if (submitBtn) submitBtn.disabled = true;

  try {
    if (authModalMode === "signup") {
      const { data, error } = await sb.auth.signUp({
        email,
        password,
      });

      if (error) throw error;

      // If email confirmation is disabled in Supabase, session is returned immediately
      if (data?.session?.user) {
        currentUser = data.session.user;
        updateAuthSidebar(currentUser);
        await switchActiveUserWorkspace(currentUser);
        closeAuthModal();

        if (typeof pendingAuthCallback === "function") {
          const action = pendingAuthCallback;
          pendingAuthCallback = null;
          await action();
        } else {
          typeof showToast === "function"
            ? showToast(`Welcome, ${email}! Account created.`)
            : alert(`Welcome, ${email}! Account created.`);
        }
      } else {
        if (infoBox) {
          infoBox.innerText = "Account created! Please check your email inbox to confirm your address, then sign in.";
          infoBox.style.display = "block";
        }
        setAuthModalMode("signin");
      }
      return;
    }

    const { data, error } = await sb.auth.signInWithPassword({
      email,
      password,
    });

    if (error) throw error;

    currentUser = data.user;
    updateAuthSidebar(currentUser);
    await switchActiveUserWorkspace(currentUser);
    closeAuthModal();

    if (typeof pendingAuthCallback === "function") {
      const action = pendingAuthCallback;
      pendingAuthCallback = null;
      await action();
    } else {
      typeof showToast === "function"
        ? showToast(`Signed in as ${currentUser.email}`)
        : alert(`Signed in as ${currentUser.email}`);
    }
  } catch (err) {
    if (errBox) {
      errBox.innerText = err.message || "Authentication failed.";
      errBox.style.display = "block";
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
    if (passInput) passInput.value = "";
  }
}

async function handleAuthLogout() {
  try {
    const { error } = await sb.auth.signOut();
    if (error) throw error;

    currentUser = null;
    updateAuthSidebar(null);
    await switchActiveUserWorkspace(null);

    typeof showToast === "function"
      ? showToast("Signed out. Switched to Guest workspace.")
      : alert("Signed out. Switched to Guest workspace.");
  } catch (err) {
    console.error("Sign-out failed:", err);
    typeof showToast === "function"
      ? showToast("Sign out failed: " + err.message)
      : alert("Sign out failed: " + err.message);
  }
}

function updateAuthSidebar(user) {
  const labelEl = document.getElementById("auth-nav-label");
  const btnEl = document.getElementById("auth-sidebar-item");
  if (!labelEl || !btnEl) return;

  if (user) {
    const shortName = user.email ? user.email.split("@")[0] : "Account";
    labelEl.textContent = `Sign Out (${shortName})`;
    btnEl.title = `Signed in as ${user.email || user.id}`;
  } else {
    labelEl.textContent = "Sign In / Sign Up";
    btnEl.title = "Sign in or create an account for personal cloud sync";
  }
}

/* --------------------------------------------------------------------------
   6. WEAK SPOTS MISTAKE BANK & DRILL CHALLENGE
   -------------------------------------------------------------------------- */
function getMistakeBank() {
  let bank = {};
  try {
    bank = JSON.parse(localStorage.getItem("quiz_mistake_bank") || "{}");
  } catch {
    bank = {};
  }

  if (Object.keys(bank).length === 0) {
    try {
      const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
      records.forEach((rec) => {
        if (rec.isBoardExam || rec.mode === "speed" || rec.isPendingRecheck) return;
        if (!rec.questions || !Array.isArray(rec.mistakenIndices)) return;
        rec.mistakenIndices.forEach((idx) => {
          const q = rec.questions[idx];
          if (!q || !q.question) return;
          const key = `${rec.id || "rec"}_${q.id || idx}_${q.question.trim().slice(0, 30)}`;
          if (!bank[key]) {
            bank[key] = {
              id: key,
              deckId: rec.id || "historical",
              question: q,
              fail_count: 1,
              is_mastered: false,
              historical_mistake: true,
              last_failed_at: rec.date || new Date().toISOString().split("T")[0],
            };
          } else {
            bank[key].fail_count = (bank[key].fail_count || 1) + 1;
          }
        });
      });
      if (Object.keys(bank).length > 0) {
        saveMistakeBank(bank);
      }
    } catch (e) {
      console.warn("Backfill note:", e);
    }
  }

  return bank;
}

function saveMistakeBank(bank) {
  localStorage.setItem("quiz_mistake_bank", JSON.stringify(bank));
}

function recordQuestionMistake(questionObj, deckId = "general") {
  if (!questionObj || !questionObj.question) return;

  const key = `${deckId}_${questionObj.id}_${questionObj.question.trim().slice(0, 30)}`;
  const bank = getMistakeBank();

  if (!bank[key]) {
    bank[key] = {
      id: key,
      deckId: deckId,
      question: questionObj,
      fail_count: 1,
      is_mastered: false,
      historical_mistake: true,
      last_failed_at: new Date().toISOString().split("T")[0],
    };
  } else {
    bank[key].fail_count = (bank[key].fail_count || 0) + 1;
    bank[key].is_mastered = false;
    bank[key].last_failed_at = new Date().toISOString().split("T")[0];
  }

  saveMistakeBank(bank);
}

function renderWeakSpotsBanner() {
  const container = document.getElementById("weak-spots-deck-container");
  if (!container) return;

  const bank = getMistakeBank();
  const allEntries = Object.values(bank);
  const activeMistakes = allEntries.filter((item) => item.is_mastered !== true);

  if (allEntries.length === 0) {
    container.innerHTML = "";
    return;
  }

  if (activeMistakes.length === 0) {
    container.innerHTML = `
      <div class="weak-spots-card" style="border-color: #86efac; background: linear-gradient(135deg, #f0fdf4 0%, #ffffff 100%);">
        <div class="weak-spots-icon" style="background: #dcfce7; color: #15803d; border-color: #86efac;">🎉</div>
        <div class="quiz-card-info">
          <strong>Weak Spots Cleared!</strong>
          <span class="weak-spots-badge" style="background: #22c55e;">100% Mastered</span>
          <p style="font-size: 0.8rem; color: var(--text-muted); margin-top: 4px;">
            All ${allEntries.length} recorded mistakes have been successfully cleared.
          </p>
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="weak-spots-card">
      <div class="weak-spots-icon">🧠</div>
      <div class="quiz-card-info">
        <strong>Weak Spots Drill Challenge</strong>
        <span class="weak-spots-badge">Mistake Bank</span>
        <p style="font-size: 0.8rem; color: var(--text-muted); margin-top: 4px;">
          ${activeMistakes.length} Active Mistake${activeMistakes.length > 1 ? "s" : ""} to Master &bull; Lifetime Recorded: ${allEntries.length}
        </p>
      </div>
      <div class="quiz-card-actions">
        <button class="btn btn-secondary" type="button" style="padding: 9px 12px;" title="Recalculate from saved records" onclick="recalculateMistakeBankFromRecords()">
          Recalculate Mistakes
        </button>
        <button class="btn" type="button" style="background: var(--amber); border-color: var(--amber);" onclick="launchWeakSpotsDrill()">
          Start Practice
        </button>
      </div>
    </div>
  `;
}

function recalculateMistakeBankFromRecords() {
  if (!confirm("This will rebuild your Mistake Bank exclusively from your regular saved Attempt Records (excluding Board Exams & Speed Tests).\n\nContinue?")) {
    return;
  }

  const newBank = {};
  let totalMistakesFound = 0;

  try {
    const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");

    records.forEach((rec) => {
      if (rec.isBoardExam || rec.mode === "speed" || rec.isPendingRecheck) return;
      if (!rec.questions || !Array.isArray(rec.mistakenIndices)) return;

      rec.mistakenIndices.forEach((idx) => {
        const q = rec.questions[idx];
        if (!q || !q.question) return;

        const key = `${rec.id || "rec"}_${q.id || idx}_${q.question.trim().slice(0, 30)}`;

        if (!newBank[key]) {
          newBank[key] = {
            id: key,
            deckId: rec.id || "historical",
            question: q,
            fail_count: 1,
            is_mastered: false,
            historical_mistake: true,
            last_failed_at: rec.date || new Date().toISOString().split("T")[0],
          };
          totalMistakesFound++;
        } else {
          newBank[key].fail_count = (newBank[key].fail_count || 1) + 1;
        }
      });
    });

    saveMistakeBank(newBank);
    renderWeakSpotsBanner();
    updateDashboardMetrics();

    alert(`✅ Mistake Bank rebuilt successfully!\n• Active Mistakes: ${totalMistakesFound}`);
  } catch (err) {
    console.error("Recalculate error:", err);
    alert("Failed to recalculate: " + err.message);
  }
}

function launchWeakSpotsDrill() {
  const bank = getMistakeBank();
  const activeMistakes = Object.values(bank).filter((item) => item.is_mastered !== true);
  if (activeMistakes.length === 0) return;

  const syntheticQuestions = activeMistakes.map((entry, idx) => ({
    ...entry.question,
    id: idx + 1,
    bankKey: entry.id,
    failCount: entry.fail_count,
  }));

  const syntheticQuiz = {
    id: "weak_spots_drill_deck",
    title: "Weak Spots Drill Challenge",
    subject: "Mastery Bank",
    totalQuestions: syntheticQuestions.length,
    questions: syntheticQuestions,
    isWeakSpots: true,
  };

  isWeakSpotsDrillActive = true;
  pendingQuizForMode = syntheticQuiz;
  configureAndOpenModeModal({
    modalTitle: "Weak Spots Drill Format",
    modalSubtitle: "Master your tracked mistakes on screen or on paper.",
    totalAvailable: syntheticQuestions.length,
    defaultCount: syntheticQuestions.length,
    shuffleDefault: true,
    samplingNote: "",
  });
}

/* --------------------------------------------------------------------------
   7. QUIZ LIBRARY, SUBJECT FRAMES & THEME ACCENTS (SLOW VS SPEED)
   -------------------------------------------------------------------------- */
function isDeckNew(uploadedAtStr, daysThreshold = 3) {
  if (!uploadedAtStr) return false;
  const uploadedDate = new Date(uploadedAtStr);
  if (isNaN(uploadedDate.getTime())) return false;
  const diffTime = Date.now() - uploadedDate.getTime();
  const diffDays = diffTime / (1000 * 60 * 60 * 24);
  return diffDays >= 0 && diffDays <= daysThreshold;
}

function getSubjectColorsMap() {
  try {
    return JSON.parse(localStorage.getItem("quiz_subject_colors") || "{}");
  } catch {
    return {};
  }
}

function saveSubjectColorsMap(map) {
  localStorage.setItem("quiz_subject_colors", JSON.stringify(map));
}

function getSubjectColor(subjectName, deckColorAccent = null) {
  if (deckColorAccent && /^#[0-9A-F]{6}$/i.test(deckColorAccent)) {
    return deckColorAccent;
  }

  const map = getSubjectColorsMap();
  const normalizedKey = (subjectName || "General").trim().toLowerCase();

  if (map[normalizedKey]) {
    return map[normalizedKey];
  }

  for (const savedSubject of Object.keys(map)) {
    if (savedSubject.includes(normalizedKey) || normalizedKey.includes(savedSubject)) {
      return map[savedSubject];
    }
  }

  return "#2563eb";
}

function buildSubjectDecksHTML(container, decksList, isSpeedTab = false) {
  container.innerHTML = "";

  if (decksList.length === 0) {
    container.innerHTML = isSpeedTab
      ? `<p style="color: var(--text-muted); font-size: 0.9rem; padding: 12px 0;">No Speed Test decks yet. Import or build a deck tagged <strong>Speed</strong>, or move an existing deck from Library.</p>`
      : `<p style="color: var(--text-muted); font-size: 0.9rem; padding: 12px 0;">No quizzes found in library. Upload or create one to get started.</p>`;
    return;
  }

  const subjectsMap = {};
  decksList.forEach((deck) => {
    const subj = deck.subject || "General";
    if (!subjectsMap[subj]) subjectsMap[subj] = [];
    subjectsMap[subj].push(deck);
  });

  const prefix = isSpeedTab ? "speed-subject-frame" : "subject-frame";

  Object.keys(subjectsMap).forEach((subjectName) => {
    const decks = subjectsMap[subjectName];
    const safeSubjId = `${prefix}-${encodeURIComponent(subjectName).replace(/%/g, "_")}`;
    const subjectColor = getSubjectColor(subjectName);

    const frame = document.createElement("div");
    frame.className = "subject-frame";
    frame.id = safeSubjId;
    frame.dataset.subject = subjectName;
    frame.style.setProperty("--subj-accent", subjectColor);

    const boardExamHeaderBtn = isSpeedTab
      ? ""
      : `<button type="button" class="btn-subject-board-exam" onclick="event.stopPropagation(); launchSubjectBoardExam('${encodeURIComponent(subjectName)}')" title="Take balanced Board Exam across all decks in ${escapeHtml(subjectName)}">
           <span>🎓 Board Exam</span>
         </button>`;

    frame.innerHTML = `
      <div class="subject-frame-header">
        <div style="display: flex; align-items: center; gap: 10px; min-width: 0;" onclick="toggleSubjectCollapse('${safeSubjId}')">
          <span class="subject-badge">
            <span class="subject-color-indicator"></span>
            📁 ${escapeHtml(subjectName)}
          </span>
        </div>

        <div class="subject-header-actions" style="display: flex; align-items: center; gap: 8px;">
          ${boardExamHeaderBtn}

          <button type="button" class="btn-subject-theme" onclick="event.stopPropagation(); openSubjectColorModal('${encodeURIComponent(subjectName)}')">
            <span>🎨 Color</span>
          </button>

          <button type="button" class="subject-toggle-pill" onclick="toggleSubjectCollapse('${safeSubjId}')" title="Click to collapse or expand">
            <span>${decks.length} Deck${decks.length > 1 ? "s" : ""}</span>
            <span class="subject-toggle-arrow">▼</span>
          </button>
        </div>
      </div>
      <div class="subject-quiz-list" data-subject="${subjectName}"></div>
    `;

    const listContainer = frame.querySelector(".subject-quiz-list");
    decks.forEach((quiz) => {
      const isNew = isDeckNew(quiz.uploadedAt);
      const newBadgeHtml = isNew ? `<span class="deck-new-badge">NEW</span>` : "";

      const card = document.createElement("div");
      card.className = "quiz-card";
      card.draggable = true;
      card.dataset.id = quiz.id;
      card.dataset.subject = subjectName;

      const startBtnHtml = isSpeedTab
        ? `<button class="btn btn-start-quiz" type="button" onclick="openSpeedLaunchModal('${quiz.id}')">⚡ Start Speed</button>`
        : `<button class="btn btn-start-quiz" type="button" onclick="launchQuizById('${quiz.id}')">Start Quiz</button>`;

      const moveModeMenuBtn = isSpeedTab
        ? `<button type="button" onclick="toggleDeckModeTag('${quiz.id}', 'slow')">📚 Move to Normal Library</button>`
        : `<button type="button" onclick="toggleDeckModeTag('${quiz.id}', 'speed')">⚡ Move to Speed Test</button>`;

      const iconSvg = isSpeedTab
        ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
             <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
           </svg>`
        : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
             <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>
             <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>
           </svg>`;

      const itemNoun = isSpeedTab ? "Cards" : "Questions";

      card.innerHTML = `
        <div class="quiz-drag-handle" title="Drag to reorder">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="9" cy="6" r="1"></circle><circle cx="15" cy="6" r="1"></circle>
            <circle cx="9" cy="12" r="1"></circle><circle cx="15" cy="12" r="1"></circle>
            <circle cx="9" cy="18" r="1"></circle><circle cx="15" cy="18" r="1"></circle>
          </svg>
        </div>

        <div class="deck-icon-tile">
          ${iconSvg}
        </div>

        <div class="quiz-card-info">
          <div>
            <strong>${escapeHtml(quiz.title)}</strong>${newBadgeHtml}
          </div>
          <p style="font-size: 0.8rem; color: var(--text-muted); margin-top: 4px;">
            ${quiz.totalQuestions} ${itemNoun} &bull; Added on ${quiz.uploadedAt}
          </p>
        </div>

        <div class="quiz-card-actions">
          ${startBtnHtml}
          <button class="btn-deck-report" type="button" onclick="openDeckReportModal('${quiz.id}')" title="View Deck Report & Statistics" aria-label="View Deck Report">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="20" x2="18" y2="10"></line>
              <line x1="12" y1="20" x2="12" y2="4"></line>
              <line x1="6" y1="20" x2="6" y2="14"></line>
            </svg>
          </button>
          
          <div class="card-menu-container">
            <button class="menu-trigger-btn" type="button" onclick="toggleCardMenu(event, '${quiz.id}')" title="More options" aria-label="More options">&#8942;</button>
            <div class="card-menu-dropdown" id="card-menu-${quiz.id}">
              <button type="button" onclick="openDeckReportModal('${quiz.id}')">📊 Report Data</button>
              ${moveModeMenuBtn}
              <button class="btn-menu-rename" type="button" onclick="openRenameModal('${quiz.id}', '${encodeURIComponent(quiz.title)}')">✏️ Rename</button>
              <button class="btn-menu-rename" type="button" onclick="openCategorizeModal('${quiz.id}')">📁 Change Subject</button>
              <button type="button" onclick="exportQuizDeckToPDF('${quiz.id}')">📄 Export as PDF</button>
              <button class="btn-menu-delete" type="button" onclick="deleteQuiz('${quiz.id}')">🗑️ Delete</button>
            </div>
          </div>
        </div>
      `;

      attachDragEvents(card, listContainer);
      listContainer.appendChild(card);
    });

    container.appendChild(frame);
  });
}

async function renderQuizList() {
  const container = document.getElementById("available-quiz-list");
  if (!container) return;

  const rawStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const allActive = rawStored.filter((deck) => deck.isActive !== false);
  cachedDecks = allActive.filter((deck) => deck.deckMode !== "speed");

  populateEditQuizDropdown();
  populateUploadSubjectDatalist();
  updateDashboardMetrics();
  renderWeakSpotsBanner();

  if (document.getElementById("view-board-exam")?.classList.contains("active")) {
    renderBoardExamView();
  }
  if (document.getElementById("view-speed-test")?.classList.contains("active")) {
    renderSpeedTestView();
  }

  buildSubjectDecksHTML(container, cachedDecks, false);
}

async function toggleDeckModeTag(quizId, targetMode) {
  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const target = stored.find((q) => q.id === quizId);
  if (!target) return;

  target.deckMode = targetMode === "speed" ? "speed" : "slow";
  localStorage.setItem("quizzes", JSON.stringify(stored));

  await renderQuizList();
  renderSpeedTestView();
  updateDashboardMetrics();
}

function renderSpeedTestView() {
  const rawStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const speedDecks = rawStored.filter(
    (deck) => deck.isActive !== false && deck.deckMode === "speed"
  );
  const allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const speedRecords = allRecords.filter((r) => r.mode === "speed");

  // 1. Speed Test KPI Strip
  const kpiEl = document.getElementById("speed-test-kpis");
  if (kpiEl) {
    const totalCardsPool = speedDecks.reduce((acc, d) => acc + (d.questions ? d.questions.length : 0), 0);
    const totalCardsCompleted = speedRecords.reduce((acc, r) => {
      const m = String(r.score || "").match(/^(\d+)/);
      return acc + (m ? parseInt(m[1], 10) : 0);
    }, 0);
    const totalTimeSec = speedRecords.reduce((acc, r) => acc + (Number(r.durationSec) || 0), 0);

    kpiEl.innerHTML = `
      <div class="report-kpi-box">
        <span class="report-kpi-label">Speed Decks</span>
        <span class="report-kpi-val">${speedDecks.length}</span>
        <span class="report-kpi-sub">${totalCardsPool} total flashcards</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Completed Runs</span>
        <span class="report-kpi-val" style="color: var(--primary);">${speedRecords.length}</span>
        <span class="report-kpi-sub">${totalCardsCompleted} total cards drilled</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Total Drill Time</span>
        <span class="report-kpi-val">${formatDurationSeconds(totalTimeSec)}</span>
        <span class="report-kpi-sub">Cumulative active recall</span>
      </div>
    `;
  }

  // 2. Render Segregated Speed Decks
  const listEl = document.getElementById("speed-quiz-list");
  if (listEl) {
    buildSubjectDecksHTML(listEl, speedDecks, true);
  }

  // 3. Render Speed Test Run History Table
  const tbody = document.getElementById("speed-history-body");
  if (tbody) {
    if (speedRecords.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 24px;">No Speed Test runs logged yet.</td></tr>`;
    } else {
      tbody.innerHTML = speedRecords
        .map((r, idx) => {
          const recordId = r.id || `rec_${idx}`;
          const timeLabel = r.durationSec !== undefined ? formatDurationSeconds(r.durationSec) : escapeHtml(r.percentage || "--");
          return `
            <tr onclick="if(!event.target.closest('button')) openFullAttemptReview('${recordId}', 'speed-test')">
              <td><strong>⚡ ${escapeHtml(r.title)}</strong></td>
              <td>${escapeHtml(r.date)}</td>
              <td><strong>${escapeHtml(r.score)}</strong> Cards</td>
              <td><span style="color: var(--primary); font-weight: 800;">${timeLabel}</span></td>
              <td style="text-align: center;">
                <button class="btn btn-danger" style="padding: 5px 12px; font-size: 0.8rem;" type="button" onclick="handleDeleteRecordClick('${recordId}', ${idx})">Delete</button>
              </td>
            </tr>
          `;
        })
        .join("");
    }
  }
}

function filterQuizzesRealtime(query) {
  const term = query.toLowerCase().trim();
  const libraryContainer = document.getElementById("available-quiz-list");
  if (!libraryContainer) return;

  if (!term) {
    libraryContainer.querySelectorAll(".quiz-card").forEach((card) => (card.style.display = ""));
    libraryContainer.querySelectorAll(".subject-frame").forEach((frame) => (frame.style.display = ""));
    return;
  }

  const subjectFrames = libraryContainer.querySelectorAll(".subject-frame");
  subjectFrames.forEach((frame) => {
    const cards = frame.querySelectorAll(".quiz-card");
    let hasVisibleCards = false;

    cards.forEach((card) => {
      const title = card.querySelector("strong")?.innerText.toLowerCase() || "";
      const subject = card.dataset.subject?.toLowerCase() || "";
      const matches = title.includes(term) || subject.includes(term);

      card.style.display = matches ? "" : "none";
      if (matches) hasVisibleCards = true;
    });

    frame.style.display = hasVisibleCards ? "" : "none";
    if (hasVisibleCards && frame.classList.contains("is-collapsed")) {
      frame.classList.remove("is-collapsed");
    }
  });
}

function toggleSubjectCollapse(fullFrameId) {
  const frame = document.getElementById(fullFrameId);
  if (!frame) return;

  const isCollapsed = frame.classList.toggle("is-collapsed");
  const pillSpan = frame.querySelector(".subject-toggle-pill span:first-child");
  const arrow = frame.querySelector(".subject-toggle-arrow");
  const deckCount = frame.querySelectorAll(".quiz-card").length;
  const countText = `${deckCount} Deck${deckCount > 1 ? "s" : ""}`;

  if (isCollapsed) {
    if (pillSpan) pillSpan.innerText = `${countText} (Hidden)`;
    if (arrow) arrow.innerText = "◀";
  } else {
    if (pillSpan) pillSpan.innerText = countText;
    if (arrow) arrow.innerText = "▼";
  }
}

function toggleCardMenu(event, quizId) {
  event.stopPropagation();
  const targetDropdown = document.getElementById(`card-menu-${quizId}`);
  const isOpen = targetDropdown?.classList.contains("show");

  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));
  if (!isOpen && targetDropdown) targetDropdown.classList.add("show");
}

document.addEventListener("click", () => {
  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));
});

function attachDragEvents(card) {
  const handle = card.querySelector(".quiz-drag-handle") || card;

  card.addEventListener("dragstart", (e) => {
    draggedItem = card;
    card.classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
  });

  card.addEventListener("dragend", () => {
    card.classList.remove("is-dragging");
    draggedItem = null;
    document.querySelectorAll(".quiz-card").forEach((c) => c.classList.remove("drag-over"));
    saveReorderedDeckSequence(card.dataset.subject);
  });

  card.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!draggedItem || draggedItem === card) return;
    if (draggedItem.dataset.subject !== card.dataset.subject) return;

    card.classList.add("drag-over");
    const bounding = card.getBoundingClientRect();
    const offset = e.clientY - bounding.top;
    offset > bounding.height / 2 ? card.after(draggedItem) : card.before(draggedItem);
  });

  card.addEventListener("dragleave", () => {
    card.classList.remove("drag-over");
  });

  handle.addEventListener("touchstart", () => {
    draggedItem = card;
    card.classList.add("is-dragging");
    if (navigator.vibrate) navigator.vibrate(25);
  }, { passive: true });

  handle.addEventListener("touchmove", (e) => {
    if (!draggedItem) return;
    const touch = e.touches[0];
    const targetEl = document.elementFromPoint(touch.clientX, touch.clientY);
    const targetCard = targetEl ? targetEl.closest(".quiz-card") : null;

    if (targetCard && targetCard !== draggedItem && targetCard.dataset.subject === draggedItem.dataset.subject) {
      const bounding = targetCard.getBoundingClientRect();
      const offset = touch.clientY - bounding.top;
      offset > bounding.height / 2 ? targetCard.after(draggedItem) : targetCard.before(draggedItem);
    }
  }, { passive: true });

  handle.addEventListener("touchend", () => {
    if (!draggedItem) return;
    card.classList.remove("is-dragging");
    card.classList.add("drop-settle");
    setTimeout(() => card.classList.remove("drop-settle"), 300);
    if (navigator.vibrate) navigator.vibrate(15);
    saveReorderedDeckSequence(card.dataset.subject);
    draggedItem = null;
  });
}

async function saveReorderedDeckSequence(subjectName) {
  const allStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const cardElements = Array.from(
    document.querySelectorAll(`.subject-quiz-list[data-subject="${subjectName}"] .quiz-card`)
  );
  cardElements.forEach((el, index) => {
    const deckId = el.dataset.id;
    const target = allStored.find((d) => d.id === deckId);
    if (target) target.sortOrder = index;
  });
  localStorage.setItem("quizzes", JSON.stringify(allStored));
  cachedDecks = allStored.filter((d) => d.isActive !== false && d.deckMode !== "speed");
}

// Rename, Categorize, Delete & Color Modals
function setRenameColor(hexColor) {
  const colorInput = document.getElementById("rename-quiz-color");
  if (colorInput) colorInput.value = hexColor;

  document.querySelectorAll(".swatch-btn").forEach((btn) => {
    const btnColor = btn.style.getPropertyValue("--c").trim().toLowerCase();
    btn.classList.toggle("active", btnColor === hexColor.toLowerCase());
  });
}

function openRenameModal(quizId, encodedTitle) {
  const decodedTitle = decodeURIComponent(encodedTitle);
  document.getElementById("rename-quiz-id").value = quizId;
  const titleInput = document.getElementById("rename-quiz-input");
  titleInput.value = decodedTitle;

  const allStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const targetQuiz = allStored.find((q) => q.id === quizId);
  const subjectInput = document.getElementById("rename-quiz-subject");
  if (subjectInput) subjectInput.value = targetQuiz ? (targetQuiz.subject || "General") : "General";

  const currentColor = targetQuiz?.colorAccent || "#2563eb";
  setRenameColor(currentColor);

  const modal = document.getElementById("rename-modal");
  modal.style.display = "flex";
  titleInput.focus();
  titleInput.select();
}

function closeRenameModal() {
  document.getElementById("rename-modal").style.display = "none";
}

async function saveQuizRename() {
  const quizId = document.getElementById("rename-quiz-id").value;
  const newTitle = document.getElementById("rename-quiz-input").value.trim();
  const newSubject = (document.getElementById("rename-quiz-subject")?.value || "").trim() || "General";
  const newColor = document.getElementById("rename-quiz-color")?.value || "#2563eb";
  if (!newTitle) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const targetQuiz = stored.find((q) => q.id === quizId);
  if (targetQuiz) {
    targetQuiz.title = newTitle;
    targetQuiz.subject = newSubject;
    targetQuiz.colorAccent = newColor;
    localStorage.setItem("quizzes", JSON.stringify(stored));
  }

  closeRenameModal();
  await renderQuizList();
  populateEditQuizDropdown();
  updateDashboardMetrics();
}

function openCategorizeModal(quizId) {
  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));
  const allStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const targetQuiz = allStored.find((q) => q.id === quizId);
  if (!targetQuiz) return;

  document.getElementById("categorize-quiz-id").value = quizId;
  const input = document.getElementById("categorize-subject-input");
  const select = document.getElementById("categorize-subject-select");
  const currentSubject = targetQuiz.subject || "General";

  input.value = currentSubject;
  const uniqueSubjects = Array.from(
    new Set(allStored.filter((d) => d.isActive !== false).map((d) => d.subject || "General"))
  );

  select.innerHTML = '<option value="">-- Choose Existing Subject --</option>';
  uniqueSubjects.forEach((subj) => {
    const opt = document.createElement("option");
    opt.value = subj;
    opt.innerText = subj;
    if (subj.toLowerCase() === currentSubject.toLowerCase()) opt.selected = true;
    select.appendChild(opt);
  });

  const modal = document.getElementById("categorize-modal");
  if (modal) modal.style.display = "flex";
}

function syncCategorizeInput(val) {
  if (val) document.getElementById("categorize-subject-input").value = val;
}

function closeCategorizeModal() {
  const modal = document.getElementById("categorize-modal");
  if (modal) modal.style.display = "none";
}

async function saveSubjectCategorization() {
  const quizId = document.getElementById("categorize-quiz-id").value;
  const newSubject = (document.getElementById("categorize-subject-input").value || "").trim() || "General";
  if (!quizId) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const target = stored.find((q) => q.id === quizId);
  if (target) {
    target.subject = newSubject;
    localStorage.setItem("quizzes", JSON.stringify(stored));
  }

  closeCategorizeModal();
  await renderQuizList();
  updateDashboardMetrics();
}

async function deleteQuiz(quizId) {
  if (!confirm("Are you sure you want to remove this quiz from your local library?")) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const target = stored.find((q) => q.id === quizId);
  if (target) {
    target.isActive = false;
  }
  localStorage.setItem("quizzes", JSON.stringify(stored));

  await renderQuizList();
  updateDashboardMetrics();
}

function openSubjectColorModal(encodedSubjectName) {
  const subjectName = decodeURIComponent(encodedSubjectName);
  const currentColor = getSubjectColor(subjectName);

  document.getElementById("subj-modal-subject-key").value = subjectName;
  const nameDisplay = document.getElementById("subj-modal-name-display");
  if (nameDisplay) nameDisplay.innerText = subjectName;

  selectSubjectColor(currentColor);

  const modal = document.getElementById("subject-color-modal");
  if (modal) modal.style.display = "flex";
}

function selectSubjectColor(hexColor) {
  const picker = document.getElementById("subj-modal-custom-picker");
  const hexInput = document.getElementById("subj-modal-hex-input");

  if (picker) picker.value = hexColor;
  if (hexInput) hexInput.value = hexColor.toUpperCase();

  document.querySelectorAll(".subj-swatch").forEach((btn) => {
    const btnColor = btn.style.getPropertyValue("--c").trim().toLowerCase();
    btn.classList.toggle("active", btnColor === hexColor.toLowerCase());
  });
}

function syncSubjCustomColor(val) {
  const hexInput = document.getElementById("subj-modal-hex-input");
  if (hexInput) hexInput.value = val.toUpperCase();
  selectSubjectColor(val);
}

function syncSubjHexInput(val) {
  if (/^#[0-9A-F]{6}$/i.test(val)) {
    const picker = document.getElementById("subj-modal-custom-picker");
    if (picker) picker.value = val;
    selectSubjectColor(val);
  }
}

function closeSubjectColorModal() {
  const modal = document.getElementById("subject-color-modal");
  if (modal) modal.style.display = "none";
}

async function saveSubjectColor() {
  const subjectName = document.getElementById("subj-modal-subject-key")?.value;
  const newColor = document.getElementById("subj-modal-custom-picker")?.value || "#2563eb";
  if (!subjectName) return;

  const map = getSubjectColorsMap();
  map[subjectName.trim().toLowerCase()] = newColor;
  saveSubjectColorsMap(map);

  closeSubjectColorModal();
  await renderQuizList();
}

function openDeckColorModal(quizId) {
  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));
  const allStored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const target = allStored.find((q) => q.id === quizId);
  if (!target) return;

  document.getElementById("color-modal-quiz-id").value = quizId;
  const currentColor = target.colorAccent || "#2563eb";
  selectDeckColorModal(currentColor);

  const modal = document.getElementById("deck-color-modal");
  if (modal) modal.style.display = "flex";
}

function selectDeckColorModal(hexColor) {
  const colorPicker = document.getElementById("deck-modal-custom-color");
  const hexInput = document.getElementById("deck-modal-hex-input");

  if (colorPicker) colorPicker.value = hexColor;
  if (hexInput) hexInput.value = hexColor.toUpperCase();

  document.querySelectorAll(".deck-modal-swatch").forEach((btn) => {
    const btnColor = btn.style.getPropertyValue("--c").trim().toLowerCase();
    btn.classList.toggle("active", btnColor === hexColor.toLowerCase());
  });
}

function syncDeckModalCustomColor(val) {
  const hexInput = document.getElementById("deck-modal-hex-input");
  if (hexInput) hexInput.value = val.toUpperCase();
  selectDeckColorModal(val);
}

function syncDeckModalHexInput(val) {
  if (/^#[0-9A-F]{6}$/i.test(val)) {
    const colorPicker = document.getElementById("deck-modal-custom-color");
    if (colorPicker) colorPicker.value = val;
    selectDeckColorModal(val);
  }
}

function closeDeckColorModal() {
  const modal = document.getElementById("deck-color-modal");
  if (modal) modal.style.display = "none";
}

async function saveDeckColorModal() {
  const quizId = document.getElementById("color-modal-quiz-id")?.value;
  const chosenColor = document.getElementById("deck-modal-custom-color")?.value || "#2563eb";
  if (!quizId) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const target = stored.find((q) => q.id === quizId);
  if (target) {
    target.colorAccent = chosenColor;
    localStorage.setItem("quizzes", JSON.stringify(stored));
  }

  closeDeckColorModal();
  await renderQuizList();
}

/* --------------------------------------------------------------------------
   8. BALANCED BOARD EXAM SAMPLING & LAUNCHERS (SLOW DECKS ONLY)
   -------------------------------------------------------------------------- */
function sampleBalancedQuestionsFromDecks(decks, targetCount) {
  const activeDecks = (decks || []).filter(
    (d) => Array.isArray(d.questions) && d.questions.length > 0 && d.deckMode !== "speed"
  );
  if (activeDecks.length === 0) return [];

  const pools = activeDecks.map((deck) => {
    const shuffled = shuffleArray(deck.questions).map((q) => ({
      ...q,
      sourceDeckId: deck.id,
      sourceDeckTitle: deck.title || "Untitled Deck",
      sourceSubject: deck.subject || "General",
    }));
    return {
      deck,
      items: shuffled,
      picked: [],
    };
  });

  const totalAvailable = pools.reduce((acc, p) => acc + p.items.length, 0);
  const clampedTarget = Math.max(1, Math.min(targetCount, totalAvailable));

  const orderedPools = shuffleArray(pools);
  let remainingNeeded = clampedTarget;

  while (remainingNeeded > 0) {
    const eligible = orderedPools.filter((p) => p.items.length > 0);
    if (eligible.length === 0) break;

    const baseShare = Math.floor(remainingNeeded / eligible.length);
    let remainder = remainingNeeded % eligible.length;

    for (const bucket of eligible) {
      if (remainingNeeded <= 0) break;
      const quota = baseShare + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder--;

      const take = Math.min(quota, bucket.items.length);
      if (take > 0) {
        bucket.picked.push(...bucket.items.splice(0, take));
        remainingNeeded -= take;
      }
    }
  }

  const combined = orderedPools.flatMap((p) => p.picked);
  return isQuizShuffleEnabled ? shuffleArray(combined) : combined;
}

function configureAndOpenModeModal({
  modalTitle = "Select Test Format",
  modalSubtitle = "How would you like to take this quiz?",
  totalAvailable = 1,
  defaultCount = 1,
  shuffleDefault = false,
  samplingNote = "",
}) {
  const modal = document.getElementById("quiz-mode-modal");
  const titleEl = document.getElementById("quiz-mode-modal-title");
  const subEl = document.getElementById("quiz-mode-modal-subtitle");
  const input = document.getElementById("mode-item-count-input");
  const slider = document.getElementById("mode-item-range-slider");
  const totalHint = document.getElementById("mode-total-hint");
  const noteEl = document.getElementById("mode-sampling-note");

  if (titleEl) titleEl.innerText = modalTitle;
  if (subEl) subEl.innerText = modalSubtitle;

  const safeMax = Math.max(1, totalAvailable);
  const safeDefault = Math.max(1, Math.min(defaultCount, safeMax));

  if (input && slider) {
    input.min = 1;
    input.max = safeMax;
    input.value = safeDefault;
    slider.min = 1;
    slider.max = safeMax;
    slider.value = safeDefault;
    if (totalHint) totalHint.innerText = `(of ${safeMax} available)`;
  }

  if (noteEl) {
    if (samplingNote) {
      noteEl.innerText = samplingNote;
      noteEl.style.display = "block";
    } else {
      noteEl.innerText = "";
      noteEl.style.display = "none";
    }
  }

  isQuizShuffleEnabled = !!shuffleDefault;
  const shuffleBtn = document.getElementById("btn-toggle-shuffle");
  const shuffleLabel = document.getElementById("shuffle-btn-text");
  if (shuffleBtn) shuffleBtn.classList.toggle("selected", isQuizShuffleEnabled);
  if (shuffleLabel) {
    shuffleLabel.innerText = isQuizShuffleEnabled
      ? "Question Order: Shuffled 🔀"
      : "Question Order: Normal";
  }

  if (modal) {
    modal.style.display = "flex";
  } else if (pendingQuizForMode) {
    selectQuizMode("device");
  }
}

function launchSubjectBoardExam(encodedSubjectName) {
  const subjectName = decodeURIComponent(encodedSubjectName);
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const subjectDecks = stored.filter(
    (d) =>
      d.isActive !== false &&
      d.deckMode !== "speed" &&
      (d.subject || "General").trim().toLowerCase() === subjectName.trim().toLowerCase() &&
      Array.isArray(d.questions) &&
      d.questions.length > 0
  );

  if (subjectDecks.length === 0) {
    alert(`No active standard decks available under "${subjectName}".`);
    return;
  }

  const totalPool = subjectDecks.reduce((acc, d) => acc + d.questions.length, 0);
  const subjectColor = getSubjectColor(subjectName);

  isWeakSpotsDrillActive = false;
  pendingQuizForMode = {
    id: `board_exam_subj_${subjectName.trim().toLowerCase().replace(/\s+/g, "_")}`,
    title: `${subjectName} — Board Exam`,
    subject: subjectName,
    colorAccent: subjectColor,
    totalQuestions: totalPool,
    questions: [],
    isBoardExam: true,
    boardExamScope: "subject",
    sourceDecks: subjectDecks,
  };

  configureAndOpenModeModal({
    modalTitle: `🎓 ${subjectName} — Board Exam`,
    modalSubtitle: "Balanced stratified sampling across all standard decks in this subject.",
    totalAvailable: totalPool,
    defaultCount: Math.min(totalPool, 50),
    shuffleDefault: true,
    samplingNote: `Balanced pool across ${subjectDecks.length} deck${subjectDecks.length > 1 ? "s" : ""} (${totalPool} total items). Mistakes will NOT enter Mistake Bank.`,
  });
}

function launchComprehensiveBoardExam() {
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const activeDecks = stored.filter(
    (d) =>
      d.isActive !== false &&
      d.deckMode !== "speed" &&
      Array.isArray(d.questions) &&
      d.questions.length > 0
  );

  if (activeDecks.length === 0) {
    alert("No active standard decks with questions found in your library.");
    return;
  }

  const uniqueSubjects = Array.from(new Set(activeDecks.map((d) => d.subject || "General")));
  const totalPool = activeDecks.reduce((acc, d) => acc + d.questions.length, 0);

  isWeakSpotsDrillActive = false;
  pendingQuizForMode = {
    id: "board_exam_comprehensive_all",
    title: "Comprehensive Board Exam (All Subjects)",
    subject: "All Subjects",
    colorAccent: "#1e3a8a",
    totalQuestions: totalPool,
    questions: [],
    isBoardExam: true,
    boardExamScope: "comprehensive",
    sourceDecks: activeDecks,
  };

  configureAndOpenModeModal({
    modalTitle: "🎓 Comprehensive Board Exam",
    modalSubtitle: "Balanced cross-subject simulation across every standard deck in your library.",
    totalAvailable: totalPool,
    defaultCount: Math.min(totalPool, 100),
    shuffleDefault: true,
    samplingNote: `Balanced across ${uniqueSubjects.length} subject${uniqueSubjects.length > 1 ? "s" : ""} and ${activeDecks.length} deck${activeDecks.length > 1 ? "s" : ""} (${totalPool} total items).`,
  });
}

/* --------------------------------------------------------------------------
   9. SPEED TEST LAUNCHER, COUNTDOWN STATE MACHINE & FLOATER OVERRIDES
   -------------------------------------------------------------------------- */
function openSpeedLaunchModal(quizId) {
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const deck = stored.find((q) => q.id === quizId && q.isActive !== false);
  if (!deck || !Array.isArray(deck.questions) || deck.questions.length === 0) {
    alert("This Speed Test deck has no cards.");
    return;
  }

  pendingSpeedDeck = JSON.parse(JSON.stringify(deck));
  const total = deck.questions.length;

  const titleEl = document.getElementById("speed-launch-title");
  if (titleEl) titleEl.innerText = `⚡ ${deck.title}`;

  const input = document.getElementById("speed-item-count-input");
  const slider = document.getElementById("speed-item-range-slider");
  const hint = document.getElementById("speed-total-hint");

  if (input && slider) {
    input.min = 1;
    input.max = total;
    input.value = total;
    slider.min = 1;
    slider.max = total;
    slider.value = total;
    if (hint) hint.innerText = `(max ${total} cards)`;
  }

  const customInput = document.getElementById("speed-custom-sec-input");
  if (customInput) {
    customInput.value = customSpeedPaceSec || 15;
  }

  if (isCustomSpeedPaceActive) {
    activateCustomSpeedPace(false);
  } else {
    selectSpeedPace(selectedSpeedPaceSec || 6);
  }

  isSpeedShuffleEnabled = false;
  const shufBtn = document.getElementById("btn-speed-toggle-shuffle");
  const shufLbl = document.getElementById("speed-shuffle-btn-text");
  if (shufBtn) shufBtn.classList.remove("selected");
  if (shufLbl) shufLbl.innerText = "Card Order: Normal";

  const modal = document.getElementById("speed-launch-modal");
  if (modal) modal.style.display = "flex";
}

function closeSpeedLaunchModal() {
  pendingSpeedDeck = null;
  const modal = document.getElementById("speed-launch-modal");
  if (modal) modal.style.display = "none";
}

function selectSpeedPace(seconds) {
  isCustomSpeedPaceActive = false;
  selectedSpeedPaceSec = Number(seconds) || 6;
  document.querySelectorAll(".speed-pace-btn").forEach((btn) => {
    btn.classList.toggle("selected", Number(btn.dataset.sec) === selectedSpeedPaceSec);
  });
}

function activateCustomSpeedPace(shouldFocus = false) {
  isCustomSpeedPaceActive = true;
  const customInput = document.getElementById("speed-custom-sec-input");
  let val = customInput ? parseInt(customInput.value, 10) : customSpeedPaceSec;
  if (isNaN(val) || val < 1) val = 15;
  if (val > 300) val = 300;
  customSpeedPaceSec = val;
  selectedSpeedPaceSec = val;

  document.querySelectorAll(".speed-pace-btn").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.sec === "custom");
  });

  if (shouldFocus && customInput) {
    customInput.focus();
    customInput.select();
  }
}

function updateCustomSpeedPace(rawVal) {
  isCustomSpeedPaceActive = true;
  let num = parseInt(rawVal, 10);
  if (!isNaN(num)) {
    num = Math.max(1, Math.min(300, num));
    customSpeedPaceSec = num;
    selectedSpeedPaceSec = num;
  }
  document.querySelectorAll(".speed-pace-btn").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.sec === "custom");
  });
}

function syncSpeedSliderFromInput(val) {
  const slider = document.getElementById("speed-item-range-slider");
  if (!slider) return;
  let num = parseInt(val, 10);
  const max = parseInt(slider.max, 10);
  if (isNaN(num) || num < 1) num = 1;
  if (num > max) num = max;
  slider.value = num;
}

function syncSpeedInputFromSlider(val) {
  const input = document.getElementById("speed-item-count-input");
  if (input) input.value = val;
}

function toggleSpeedShuffle() {
  isSpeedShuffleEnabled = !isSpeedShuffleEnabled;
  const btn = document.getElementById("btn-speed-toggle-shuffle");
  const lbl = document.getElementById("speed-shuffle-btn-text");
  if (btn) btn.classList.toggle("selected", isSpeedShuffleEnabled);
  if (lbl) {
    lbl.innerText = isSpeedShuffleEnabled ? "Card Order: Shuffled 🔀" : "Card Order: Normal";
  }
}

function confirmStartSpeedTest() {
  const deck = pendingSpeedDeck;
  if (!deck) return;

  if (isCustomSpeedPaceActive) {
    const customInput = document.getElementById("speed-custom-sec-input");
    let customVal = customInput ? parseInt(customInput.value, 10) : customSpeedPaceSec;
    if (isNaN(customVal) || customVal < 1) customVal = 15;
    if (customVal > 300) customVal = 300;
    customSpeedPaceSec = customVal;
    selectedSpeedPaceSec = customVal;
  }

  const totalAvail = deck.questions.length;
  const input = document.getElementById("speed-item-count-input");
  let count = totalAvail;
  if (input) {
    const parsed = parseInt(input.value, 10);
    if (!isNaN(parsed) && parsed >= 1 && parsed <= totalAvail) {
      count = parsed;
    }
  }

  closeSpeedLaunchModal();

  // Strictly capped at deck's available length
  let cards = deck.questions.slice(0, Math.min(count, totalAvail));
  if (isSpeedShuffleEnabled) {
    cards = shuffleArray(cards);
  }

  const sessionDeck = {
    ...deck,
    totalQuestions: cards.length,
    questions: cards,
    speedPaceSec: selectedSpeedPaceSec,
  };

  lastCompletedSpeedConfig = {
    deckId: deck.id,
    count: cards.length,
    paceSec: selectedSpeedPaceSec,
    shuffled: isSpeedShuffleEnabled,
  };

  switchView("take");
  startQuizSession(sessionDeck, "speed");
}

function restartLastSpeedDrill() {
  if (!lastCompletedSpeedConfig) return;
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const deck = stored.find((q) => q.id === lastCompletedSpeedConfig.deckId && q.isActive !== false);
  if (!deck || !Array.isArray(deck.questions) || deck.questions.length === 0) return;

  const cap = Math.min(lastCompletedSpeedConfig.count, deck.questions.length);
  let cards = deck.questions.slice(0, cap);
  if (lastCompletedSpeedConfig.shuffled) {
    cards = shuffleArray(cards);
  }

  const sessionDeck = {
    ...deck,
    totalQuestions: cards.length,
    questions: cards,
    speedPaceSec: lastCompletedSpeedConfig.paceSec,
  };

  switchView("take");
  startQuizSession(sessionDeck, "speed");
}

function stopSpeedTimer() {
  if (speedTimerInterval) {
    clearInterval(speedTimerInterval);
    speedTimerInterval = null;
  }
}

function updateSpeedPlayPauseUI() {
  const btn = document.getElementById("btn-speed-play-pause");
  const badge = document.getElementById("speed-phase-badge");
  if (btn) {
    btn.innerText = isSpeedPaused ? "▶ Play" : "⏸ Pause";
  }
  if (badge) {
    if (isSpeedPaused) {
      badge.innerText = "⏸ Paused";
      badge.classList.add("is-paused");
    } else {
      badge.classList.remove("is-paused");
      badge.innerText = isSpeedCardFlipped ? "✓ Answer Reveal" : "⚡ Recall Phase";
    }
  }
}

function toggleSpeedPlayPause() {
  if (currentQuizMode !== "speed" || !activeQuizInstance) return;

  if (!isSpeedPaused) {
    isSpeedPaused = true;
    speedLastPauseStartedAt = Date.now();
    stopSpeedTimer();
    updateSpeedPlayPauseUI();
  } else {
    isSpeedPaused = false;
    if (speedLastPauseStartedAt > 0) {
      speedSessionPausedAccumMs += Date.now() - speedLastPauseStartedAt;
      speedLastPauseStartedAt = 0;
    }
    updateSpeedPlayPauseUI();
    runSpeedTicker();
  }
}

function startSpeedCardCycle(forceResume = false) {
  if (currentQuizMode !== "speed" || !activeQuizInstance) return;

  // Next / Previous / Matrix Jump always overrides pause state
  if (forceResume && isSpeedPaused) {
    isSpeedPaused = false;
    if (speedLastPauseStartedAt > 0) {
      speedSessionPausedAccumMs += Date.now() - speedLastPauseStartedAt;
      speedLastPauseStartedAt = 0;
    }
  }

  stopSpeedTimer();
  isSpeedCardFlipped = false;

  const cardInner = document.getElementById("speed-flashcard-inner");
  if (cardInner) cardInner.classList.remove("is-flipped");

  const fillEl = document.getElementById("speed-countdown-fill");
  const badgeEl = document.getElementById("speed-phase-badge");
  if (fillEl) {
    fillEl.classList.remove("is-reveal");
    fillEl.style.width = "100%";
  }
  if (badgeEl) {
    badgeEl.classList.remove("is-reveal");
  }

  const recallSec = Number(activeQuizInstance.speedPaceSec) || 6;
  speedPhaseTotalMs = recallSec * 1000;
  speedPhaseRemainingMs = speedPhaseTotalMs;

  updateSpeedCountdownDisplay();
  updateSpeedPlayPauseUI();

  if (!isSpeedPaused) {
    runSpeedTicker();
  }
}

function flipSpeedCardToBack() {
  if (currentQuizMode !== "speed" || !activeQuizInstance) return;

  isSpeedCardFlipped = true;
  const cardInner = document.getElementById("speed-flashcard-inner");
  if (cardInner) cardInner.classList.add("is-flipped");

  const fillEl = document.getElementById("speed-countdown-fill");
  const badgeEl = document.getElementById("speed-phase-badge");
  if (fillEl) {
    fillEl.classList.add("is-reveal");
    fillEl.style.width = "100%";
  }
  if (badgeEl) {
    badgeEl.classList.add("is-reveal");
  }

  // Reveal window: 3.5 seconds before auto-advancing to next card
  speedPhaseTotalMs = 3500;
  speedPhaseRemainingMs = speedPhaseTotalMs;
  updateSpeedCountdownDisplay();
  updateSpeedPlayPauseUI();
}

function flipSpeedCardManual() {
  if (currentQuizMode !== "speed" || !activeQuizInstance) return;
  if (!isSpeedCardFlipped) {
    flipSpeedCardToBack();
  } else {
    advanceSpeedCardOrFinish();
  }
}

function advanceSpeedCardOrFinish() {
  if (!activeQuizInstance || !activeQuizInstance.questions) return;
  const total = activeQuizInstance.questions.length;
  if (currentQuestionIdx < total - 1) {
    currentQuestionIdx++;
    renderActiveQuestion();
    startSpeedCardCycle(false);
  } else {
    completeSpeedTestSession();
  }
}

function updateSpeedCountdownDisplay() {
  const fillEl = document.getElementById("speed-countdown-fill");
  const textEl = document.getElementById("speed-timer-text");
  const pct = speedPhaseTotalMs > 0 ? Math.max(0, Math.min(100, (speedPhaseRemainingMs / speedPhaseTotalMs) * 100)) : 0;
  if (fillEl) fillEl.style.width = `${pct}%`;
  if (textEl) textEl.innerText = `${(Math.max(0, speedPhaseRemainingMs) / 1000).toFixed(1)}s`;
}

function runSpeedTicker() {
  stopSpeedTimer();
  let lastTick = Date.now();

  speedTimerInterval = setInterval(() => {
    if (isSpeedPaused || currentQuizMode !== "speed" || !activeQuizInstance) {
      lastTick = Date.now();
      return;
    }

    const now = Date.now();
    const delta = now - lastTick;
    lastTick = now;
    speedPhaseRemainingMs -= delta;

    if (speedPhaseRemainingMs <= 0) {
      if (!isSpeedCardFlipped) {
        flipSpeedCardToBack();
      } else {
        advanceSpeedCardOrFinish();
      }
    } else {
      updateSpeedCountdownDisplay();
    }
  }, 80);
}

function completeSpeedTestSession() {
  stopSpeedTimer();
  if (!activeQuizInstance || !activeQuizInstance.questions) return;

  const totalCards = activeQuizInstance.questions.length;
  if (isSpeedPaused && speedLastPauseStartedAt > 0) {
    speedSessionPausedAccumMs += Date.now() - speedLastPauseStartedAt;
    speedLastPauseStartedAt = 0;
  }
  isSpeedPaused = false;

  const elapsedMs = Math.max(1000, Date.now() - speedSessionStartedAt - speedSessionPausedAccumMs);
  const totalSeconds = Math.max(1, Math.round(elapsedMs / 1000));
  const formattedTime = formatDurationSeconds(totalSeconds);
  const avgPace = (totalSeconds / Math.max(1, totalCards)).toFixed(1);

  const flaggedArray = Array.from(flaggedQuestions).map((n) => Number(n));
  const syntheticAnswers = {};
  activeQuizInstance.questions.forEach((q, idx) => {
    syntheticAnswers[idx] = q.answer ? q.answer.toLowerCase() : "a";
  });

  const record = {
    id: "rec_" + Date.now(),
    deckId: activeQuizInstance.id,
    title: activeQuizInstance.title,
    subject: activeQuizInstance.subject || "General",
    date: new Date().toISOString().split("T")[0],
    score: `${totalCards} / ${totalCards}`,
    percentage: formattedTime,
    durationSec: totalSeconds,
    mode: "speed",
    mistakesCount: 0,
    mistakenIndices: [],
    flaggedIndices: flaggedArray,
    questions: activeQuizInstance.questions,
    userAnswers: syntheticAnswers,
  };

  try {
    const localRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    localRecords.unshift(record);
    localStorage.setItem("quiz_records", JSON.stringify(localRecords));
    currentRecordsCache = localRecords;
  } catch (err) {
    console.error("Failed to save Speed Test record:", err);
  }

  const reviewItems = activeQuizInstance.questions.map((q, idx) => ({
    ...q,
    originalIndex: idx,
    isCorrect: true,
    isFlagged: flaggedQuestions.has(idx),
    chosenAnswer: q.answer || "a",
  }));

  currentSummaryReviewItems = reviewItems;
  updateSummaryFilterPillCounts(reviewItems);
  filterSummaryReview("all");

  // Configure Summary Card for Speed Test
  const sumTitle = document.getElementById("summary-heading-title");
  const sumSub = document.getElementById("summary-heading-subtitle");
  const scoreDisplay = document.getElementById("result-score-display");
  const speedStrip = document.getElementById("speed-summary-metrics");
  const restartBtn = document.getElementById("btn-speed-restart");
  const backBtn = document.getElementById("btn-summary-back");

  if (sumTitle) sumTitle.innerText = "⚡ Speed Drill Completed!";
  if (sumSub) sumSub.innerText = "Session logged to Attempt Records & Speed Test History.";
  if (scoreDisplay) scoreDisplay.innerText = `${totalCards} / ${totalCards} Cards • ${formattedTime}`;
  if (speedStrip) {
    speedStrip.style.display = "grid";
    document.getElementById("speed-sum-cards").innerText = `${totalCards} / ${totalCards}`;
    document.getElementById("speed-sum-time").innerText = formattedTime;
    document.getElementById("speed-sum-pace").innerText = `${avgPace}s`;
  }
  if (restartBtn) restartBtn.style.display = "inline-flex";
  if (backBtn) backBtn.innerText = "Back to Speed Decks";

  closeQuestionMatrix();
  const runner = document.getElementById("quiz-active-runner");
  const summary = document.getElementById("quiz-result-summary");
  if (runner) runner.style.display = "none";
  if (summary) summary.style.display = "block";

  updateRecordFilterCounts(currentRecordsCache);
  renderFilteredRecordsRows();
  updateDashboardMetrics();
}

/* --------------------------------------------------------------------------
   10. QUIZ EXECUTION ENGINE & FLOATING QUESTION MATRIX
   -------------------------------------------------------------------------- */
function launchQuizById(quizId) {
  const quiz = (cachedDecks || []).find((q) => q.id === quizId);
  if (!quiz || !quiz.questions || quiz.questions.length === 0) {
    alert("This quiz deck has no questions.");
    return;
  }

  isWeakSpotsDrillActive = false;
  pendingQuizForMode = JSON.parse(JSON.stringify(quiz));

  configureAndOpenModeModal({
    modalTitle: "Select Test Format",
    modalSubtitle: "How would you like to take this quiz?",
    totalAvailable: quiz.questions.length,
    defaultCount: quiz.questions.length,
    shuffleDefault: false,
    samplingNote: "",
  });
}

function syncSliderFromInput(val) {
  const slider = document.getElementById("mode-item-range-slider");
  if (!slider) return;
  let num = parseInt(val, 10);
  const max = parseInt(slider.max, 10);
  if (isNaN(num) || num < 1) num = 1;
  if (num > max) num = max;
  slider.value = num;
}

function syncInputFromSlider(val) {
  const input = document.getElementById("mode-item-count-input");
  if (input) input.value = val;
}

function shuffleArray(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function toggleQuizShuffle() {
  isQuizShuffleEnabled = !isQuizShuffleEnabled;
  const btn = document.getElementById("btn-toggle-shuffle");
  const label = document.getElementById("shuffle-btn-text");

  if (btn) btn.classList.toggle("selected", isQuizShuffleEnabled);
  if (label) {
    label.innerText = isQuizShuffleEnabled
      ? "Question Order: Shuffled 🔀"
      : "Question Order: Normal";
  }
}

function selectQuizMode(mode) {
  currentQuizMode = mode;
  const targetQuiz = pendingQuizForMode;
  const input = document.getElementById("mode-item-count-input");
  const maxAvail = targetQuiz ? targetQuiz.totalQuestions || targetQuiz.questions.length : 1;
  let limit = maxAvail;

  if (input && targetQuiz) {
    const parsed = parseInt(input.value, 10);
    if (!isNaN(parsed) && parsed >= 1 && parsed <= maxAvail) {
      limit = parsed;
    }
  }

  closeQuizModeModal();
  if (!targetQuiz) return;

  let chosenQuestions = [];
  if (targetQuiz.isBoardExam && Array.isArray(targetQuiz.sourceDecks)) {
    chosenQuestions = sampleBalancedQuestionsFromDecks(targetQuiz.sourceDecks, limit);
  } else {
    chosenQuestions = targetQuiz.questions.slice(0, limit);
    if (isQuizShuffleEnabled) {
      chosenQuestions = shuffleArray(chosenQuestions);
    }
  }

  const limitedInstance = {
    ...targetQuiz,
    totalQuestions: chosenQuestions.length,
    questions: chosenQuestions,
  };
  delete limitedInstance.sourceDecks;

  switchView("take");
  startQuizSession(limitedInstance, mode);
}

function closeQuizModeModal() {
  pendingQuizForMode = null;
  const modal = document.getElementById("quiz-mode-modal");
  if (modal) modal.style.display = "none";
}

function startQuizSession(quiz, mode = "device") {
  stopSpeedTimer();
  document.querySelector(".app-container")?.classList.add("quiz-focus-mode");
  activeQuizInstance = quiz;
  currentQuizMode = mode;
  currentQuestionIdx = 0;
  flaggedQuestions.clear();
  visitedQuestions.clear();
  userAnswers = {};

  const isSpeed = mode === "speed";
  if (isSpeed) {
    isSpeedPaused = false;
    isSpeedCardFlipped = false;
    speedSessionStartedAt = Date.now();
    speedSessionPausedAccumMs = 0;
    speedLastPauseStartedAt = 0;
  }

  // Toggle Standard vs Speed UI elements inside Runner
  const segTrack = document.getElementById("quiz-progress-segments-track");
  const speedWrap = document.getElementById("speed-countdown-wrapper");
  const stdPrompt = document.getElementById("quiz-question-text");
  const stdOptions = document.getElementById("quiz-options-container");
  const speedStage = document.getElementById("speed-flashcard-stage");
  const playPauseBtn = document.getElementById("btn-speed-play-pause");

  if (segTrack) segTrack.style.display = isSpeed ? "none" : "flex";
  if (speedWrap) speedWrap.style.display = isSpeed ? "block" : "none";
  if (stdPrompt) stdPrompt.style.display = isSpeed ? "none" : "block";
  if (stdOptions) stdOptions.style.display = isSpeed ? "none" : "flex";
  if (speedStage) speedStage.style.display = isSpeed ? "block" : "none";
  if (playPauseBtn) playPauseBtn.style.display = isSpeed ? "inline-flex" : "none";

  // Reset Summary Card defaults
  const sumTitle = document.getElementById("summary-heading-title");
  const sumSub = document.getElementById("summary-heading-subtitle");
  const speedStrip = document.getElementById("speed-summary-metrics");
  const restartBtn = document.getElementById("btn-speed-restart");
  const backBtn = document.getElementById("btn-summary-back");
  if (sumTitle) sumTitle.innerText = "Quiz Completed!";
  if (sumSub) sumSub.innerText = "Your score has been logged to your attempt records.";
  if (speedStrip) speedStrip.style.display = "none";
  if (restartBtn) restartBtn.style.display = "none";
  if (backBtn) backBtn.innerText = "Back to Library";

  const activeColor = getSubjectColor(quiz.subject || "General", quiz.colorAccent);
  document.documentElement.style.setProperty("--subj-accent", activeColor);
  document.body.style.setProperty("--subj-accent", activeColor);

  const runnerEl = document.getElementById("quiz-active-runner");
  if (runnerEl) {
    runnerEl.style.setProperty("--subj-accent", activeColor);
  }

  const deckView = document.getElementById("quiz-deck-view");
  const resultSummary = document.getElementById("quiz-result-summary");
  if (deckView) deckView.style.display = "none";
  if (resultSummary) resultSummary.style.display = "none";
  if (runnerEl) runnerEl.style.display = "block";

  const modeBadge = mode === "paper" ? " [Pen & Paper]" : mode === "speed" ? " [⚡ Speed]" : "";
  const titleEl = document.getElementById("active-quiz-title");
  if (titleEl) titleEl.innerText = quiz.title + modeBadge;

  window.scrollTo({ top: 0, behavior: "smooth" });
  renderActiveQuestion();

  if (isSpeed) {
    startSpeedCardCycle(false);
  }
}

function renderSegmentedProgressBar() {
  const track = document.getElementById("quiz-progress-segments-track");
  if (!track || !activeQuizInstance || !activeQuizInstance.questions) return;

  const total = activeQuizInstance.questions.length;
  track.innerHTML = "";

  for (let i = 0; i < total; i++) {
    const step = document.createElement("div");
    step.className = "quiz-progress-step";

    const hasAnswer = userAnswers[i] !== undefined;
    const isVisited = visitedQuestions.has(i);
    const isCurrent = i === currentQuestionIdx;

    if (hasAnswer) {
      step.classList.add("is-answered");
      step.title = `Question ${i + 1}: Answered`;
    } else if (isVisited && !isCurrent) {
      step.classList.add("is-skipped");
      step.title = `Question ${i + 1}: Skipped`;
    } else {
      step.title = `Question ${i + 1}`;
    }

    if (isCurrent) {
      step.classList.add("is-current");
    }

    step.onclick = () => {
      currentQuestionIdx = i;
      renderActiveQuestion();
    };

    if (mpState.active && mpState.participants) {
      const playersHere = Object.values(mpState.participants).filter(
        (p) => Number(p.currentIdx) === i
      );
      if (playersHere.length > 0) {
        const avBadge =
          playersHere.length <= 2
            ? playersHere.map((p) => p.avatar || "🦊").join("")
            : `${playersHere[0].avatar || "🦊"}+${playersHere.length - 1}`;
        const namesList = playersHere.map((p) => p.name || "Player").join(", ");
        step.classList.add("mp-partner-locator-dot");
        step.setAttribute("data-partner-av", avBadge);
        step.title += ` | ${namesList} on Q${i + 1}`;
      }
    }

    track.appendChild(step);
  }
  updateMultiplayerHud();
}

function renderActiveQuestion() {
  if (!activeQuizInstance || !activeQuizInstance.questions) return;

  const total = activeQuizInstance.questions.length;
  const q = activeQuizInstance.questions[currentQuestionIdx];
  if (!q) return;

  visitedQuestions.add(currentQuestionIdx);

  const activeColor = getSubjectColor(
    activeQuizInstance.subject || "General",
    activeQuizInstance.colorAccent
  );

  const counterLabel = document.getElementById("q-counter-label");
  if (counterLabel) {
    counterLabel.innerText =
      currentQuizMode === "speed"
        ? `Card ${currentQuestionIdx + 1} of ${total}`
        : `Question ${currentQuestionIdx + 1} of ${total}`;
  }

  const navCounter = document.getElementById("runner-matrix-counter");
  if (navCounter) navCounter.innerText = `${currentQuestionIdx + 1} / ${total}`;

  const rawPrompt = String(q.question || "").replace(/^\d+[\.\)]\s*/, "");

  if (currentQuizMode === "speed") {
    const frontEl = document.getElementById("speed-card-front-text");
    const backAnsEl = document.getElementById("speed-card-back-answer");
    const backRatEl = document.getElementById("speed-card-back-rationale");

    if (frontEl) {
      frontEl.innerText = `${currentQuestionIdx + 1}. ${rawPrompt}`;
    }

    const ansLetter = (q.answer || "a").toLowerCase();
    const matchedOpt = (q.options || []).find(
      (o) => (o.letter || "").toLowerCase() === ansLetter
    ) || (q.options && q.options[0]);
    const ansText = matchedOpt ? matchedOpt.text : "(No answer text provided)";

    if (backAnsEl) {
      backAnsEl.innerText = ansText;
    }
    if (backRatEl) {
      if (q.explanation) {
        backRatEl.innerText = q.explanation;
        backRatEl.style.display = "block";
      } else {
        backRatEl.innerText = "";
        backRatEl.style.display = "none";
      }
    }
  } else {
    const qTextEl = document.getElementById("quiz-question-text");
    if (qTextEl) {
      if (activeQuizInstance.isBoardExam && q.sourceDeckTitle) {
        const scopeTag =
          activeQuizInstance.boardExamScope === "comprehensive" && q.sourceSubject
            ? `${escapeHtml(q.sourceSubject)} • ${escapeHtml(q.sourceDeckTitle)}`
            : escapeHtml(q.sourceDeckTitle);
        qTextEl.innerHTML = `<div class="quiz-source-deck-chip">📚 ${scopeTag}</div><div>${currentQuestionIdx + 1}. ${escapeHtml(rawPrompt)}</div>`;
      } else {
        qTextEl.innerText = `${currentQuestionIdx + 1}. ${rawPrompt}`;
      }
    }

    const expBox = document.getElementById("active-explanation");
    if (expBox) expBox.style.display = "none";

    const container = document.getElementById("quiz-options-container");
    if (container) {
      container.innerHTML = "";

      (q.options || []).forEach((opt, optIdx) => {
        const optLetter = (opt.letter || String.fromCharCode(97 + optIdx)).toLowerCase();
        const optText = typeof opt === "string" ? opt : (opt.text || "");
        const isSelected = userAnswers[currentQuestionIdx] === optLetter;

        const optionRow = document.createElement("div");
        optionRow.className = "quiz-option-pill" + (isSelected ? " selected" : "");

        if (isSelected) {
          optionRow.style.setProperty("border-color", activeColor, "important");
          optionRow.style.setProperty(
            "background-color",
            `color-mix(in srgb, ${activeColor} 8%, #ffffff)`,
            "important"
          );
        }

        optionRow.innerHTML = `
          <span class="option-letter-circle" style="color: ${activeColor} !important;">${optLetter.toUpperCase()}.</span>
          <span class="option-text-body">${escapeHtml(optText)}</span>
        `;

        if (mpState.active && mpState.participants) {
          const pickers = Object.values(mpState.participants).filter(
            (p) =>
              p.answeredMap &&
              String(p.answeredMap[currentQuestionIdx] || "").toLowerCase() === optLetter
          );
          if (pickers.length > 0) {
            const badgeWrap = document.createElement("span");
            badgeWrap.className = "mp-opt-pickers-wrap";
            pickers.forEach((p) => {
              const badge = document.createElement("span");
              badge.className = "mp-partner-opt-badge";
              badge.innerText = `${p.avatar || "🦊"} ${p.name || "Player"}`;
              badgeWrap.appendChild(badge);
            });
            optionRow.appendChild(badgeWrap);
          }
        }

        optionRow.onclick = () => {
          userAnswers[currentQuestionIdx] = optLetter;
          renderActiveQuestion();
          if (mpState.active) {
            broadcastMultiplayerProgress();
          }
        };

        container.appendChild(optionRow);
      });
    }

    renderSegmentedProgressBar();
  }

  const prevBtn = document.getElementById("btn-runner-prev");
  if (prevBtn) prevBtn.disabled = currentQuestionIdx === 0;

  const nextBtn = document.getElementById("btn-runner-next");
  if (nextBtn) {
    nextBtn.style.setProperty("background-color", activeColor, "important");
    nextBtn.style.setProperty("border-color", activeColor, "important");
    nextBtn.style.setProperty(
      "box-shadow",
      `0 4px 12px color-mix(in srgb, ${activeColor} 30%, transparent)`,
      "important"
    );

    if (currentQuizMode === "speed") {
      if (currentQuestionIdx === total - 1) {
        nextBtn.innerText = "Finish Drill ✓";
        nextBtn.onclick = () => completeSpeedTestSession();
      } else {
        nextBtn.innerText = "Next →";
        nextBtn.onclick = () => changeQuestion(1);
      }
    } else if (currentQuestionIdx === total - 1) {
      nextBtn.innerText = "Submit Quiz ✓";
      nextBtn.onclick = () => submitQuizAttempt();
    } else {
      nextBtn.innerText = "Next →";
      nextBtn.onclick = () => changeQuestion(1);
    }
  }

  updateFlagButtonUI();
}

function changeQuestion(step) {
  if (!activeQuizInstance || !activeQuizInstance.questions) return;
  const newIdx = currentQuestionIdx + step;
  if (newIdx >= 0 && newIdx < activeQuizInstance.questions.length) {
    currentQuestionIdx = newIdx;
    renderActiveQuestion();
    if (currentQuizMode === "speed") {
      // Pressing Next or Previous overrides pause state and restarts card timer
      startSpeedCardCycle(true);
    } else if (mpState.active) {
      broadcastMultiplayerProgress(mpState.syncLocked);
    }
  }
}

function toggleCurrentFlag() {
  if (!flaggedQuestions) flaggedQuestions = new Set();
  const idx = Number(currentQuestionIdx);
  if (flaggedQuestions.has(idx)) {
    flaggedQuestions.delete(idx);
  } else {
    flaggedQuestions.add(idx);
  }
  updateFlagButtonUI();
}

function updateFlagButtonUI() {
  const btn = document.getElementById("btn-flag-q");
  const icon = document.getElementById("flag-icon");
  const label = document.getElementById("flag-label");
  if (!btn) return;

  const isFlagged = flaggedQuestions.has(Number(currentQuestionIdx));
  btn.classList.toggle("is-flagged", isFlagged);
  if (icon) icon.innerText = isFlagged ? "🚩" : "🏳️";
  if (label) label.innerText = isFlagged ? "Flagged" : "Flag";
}

function toggleQuestionMatrix() {
  const drawer = document.getElementById("quiz-matrix-drawer");
  const overlay = document.getElementById("quiz-matrix-overlay");
  if (!drawer || !overlay) return;

  const isOpen = drawer.classList.contains("open");
  if (isOpen) {
    closeQuestionMatrix();
  } else {
    buildMatrixGrid();
    drawer.classList.add("open");
    overlay.classList.add("open");
  }
}

function closeQuestionMatrix() {
  const drawer = document.getElementById("quiz-matrix-drawer");
  const overlay = document.getElementById("quiz-matrix-overlay");
  if (drawer) drawer.classList.remove("open");
  if (overlay) overlay.classList.remove("open");
}

function buildMatrixGrid() {
  const grid = document.getElementById("drawer-matrix-grid");
  if (!grid || !activeQuizInstance || !activeQuizInstance.questions) return;

  grid.innerHTML = "";
  activeQuizInstance.questions.forEach((_, idx) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "matrix-node";
    node.innerText = idx + 1;

    if (idx === currentQuestionIdx) node.classList.add("current");
    if (userAnswers[idx] !== undefined) node.classList.add("answered");
    if (flaggedQuestions && flaggedQuestions.has(idx)) node.classList.add("flagged");
    if (mpState.active && mpState.participants) {
      const playersHere = Object.values(mpState.participants).filter(
        (p) => Number(p.currentIdx) === idx
      );
      if (playersHere.length > 0) {
        node.classList.add("has-partner");
        const tag = document.createElement("span");
        tag.className = "mp-matrix-partner-tag";
        tag.innerText =
          playersHere.length <= 2
            ? playersHere.map((p) => p.avatar || "🦊").join("")
            : `${playersHere[0].avatar || "🦊"}+${playersHere.length - 1}`;
        tag.title = playersHere.map((p) => p.name || "Player").join(", ");
        node.appendChild(tag);
      }
    }

    node.onclick = () => {
      currentQuestionIdx = idx;
      renderActiveQuestion();
      closeQuestionMatrix();
      if (currentQuizMode === "speed") {
        // Matrix number jump also overrides pause state and starts fresh timer
        startSpeedCardCycle(true);
      } else if (mpState.active) {
        broadcastMultiplayerProgress(mpState.syncLocked);
      }
    };

    grid.appendChild(node);
  });
}

function exitQuizRunner() {
  stopSpeedTimer();
  if (currentQuizMode === "paper" && activeQuizInstance && document.getElementById("quiz-active-runner").style.display !== "none") {
    openPaperScoreModal();
  } else {
    finishAndReturnToLibrary();
  }
}

function finishAndReturnToLibrary() {
  stopSpeedTimer();
  const wasBoardExam = !!activeQuizInstance?.isBoardExam;
  const wasSpeedTest = currentQuizMode === "speed" || activeQuizInstance?.deckMode === "speed";

  document.querySelector(".app-container")?.classList.remove("quiz-focus-mode");
  document.documentElement.style.removeProperty("--subj-accent");

  const runner = document.getElementById("quiz-active-runner");
  const summary = document.getElementById("quiz-result-summary");
  const deckView = document.getElementById("quiz-deck-view");

  if (runner) runner.style.display = "none";
  if (summary) summary.style.display = "none";
  if (deckView) deckView.style.display = "block";

  closeQuestionMatrix();
  activeQuizInstance = null;
  updateDashboardMetrics();

  if (wasBoardExam) {
    switchView("board-exam");
  } else if (wasSpeedTest) {
    switchView("speed-test");
  }
}

async function submitQuizAttempt() {
  if (!activeQuizInstance || !activeQuizInstance.questions) return;

  if (currentQuizMode === "speed") {
    completeSpeedTestSession();
    return;
  }

  if (currentQuizMode === "paper") {
    openPaperScoreModal();
    return;
  }

  const total = activeQuizInstance.questions.length;
  let score = 0;
  const reviewItems = [];
  const flaggedArray = Array.from(flaggedQuestions).map((n) => Number(n));
  const isBoardExam = !!activeQuizInstance.isBoardExam;
  const isMultiplayer = !!mpState.active;
  const skipMistakeBank = isBoardExam || isMultiplayer;
  const mistakeBank = skipMistakeBank ? null : getMistakeBank();

  activeQuizInstance.questions.forEach((q, idx) => {
    const userChoice = userAnswers[idx];
    const isCorrect = userChoice && q.answer && String(userChoice).toLowerCase() === String(q.answer).toLowerCase();
    const isFlagged = flaggedQuestions.has(idx);

    if (isCorrect) {
      score++;
      if (!skipMistakeBank && activeQuizInstance.isWeakSpots && q.bankKey && mistakeBank[q.bankKey]) {
        mistakeBank[q.bankKey].is_mastered = true;
      }
    } else if (!skipMistakeBank) {
      recordQuestionMistake(q, activeQuizInstance.id);
    }

    reviewItems.push({
      ...q,
      originalIndex: idx,
      isCorrect: !!isCorrect,
      isFlagged: !!isFlagged,
      chosenAnswer: userChoice || null,
    });
  });

  if (!skipMistakeBank && mistakeBank) {
    saveMistakeBank(mistakeBank);
    renderWeakSpotsBanner();
  }

  const pct = total > 0 ? Math.round((score / total) * 100) : 0;
  const scoreDisplay = document.getElementById("result-score-display") || document.getElementById("summary-score-text");
  if (scoreDisplay) scoreDisplay.innerText = `${score} / ${total} (${pct}%)`;

  const record = {
    id: "rec_" + Date.now(),
    deckId: activeQuizInstance.id,
    title: activeQuizInstance.title,
    subject: activeQuizInstance.subject || "General",
    isBoardExam: isBoardExam,
    boardExamScope: activeQuizInstance.boardExamScope || null,
    date: new Date().toISOString().split("T")[0],
    score: `${score} / ${total}`,
    percentage: `${pct}%`,
    mode: currentQuizMode || "device",
    mistakesCount: total - score,
    mistakenIndices: reviewItems.filter((i) => !i.isCorrect).map((i) => i.originalIndex),
    flaggedIndices: flaggedArray,
    questions: activeQuizInstance.questions,
    userAnswers: userAnswers,
  };

  if (isMultiplayer) {
    record.mode = "multiplayer";
    record.mpRoomCode = mpState.roomCode;
    const allOthers = Object.values(mpState.participants || {}).map((p) => ({
      clientId: p.clientId,
      name: p.name,
      avatar: p.avatar,
      score: p.score,
      total: p.total,
      percentage: p.percentage,
      submitted: !!p.submitted,
    }));
    record.mpParticipants = allOthers;
    record.mpPartner = allOthers.length > 0 ? allOthers[0] : null;
    mpState.selfSubmitted = true;
    mpState.selfRecordId = record.id;
  }

  try {
    const localRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    localRecords.unshift(record);
    localStorage.setItem("quiz_records", JSON.stringify(localRecords));
    currentRecordsCache = localRecords;
  } catch (err) {
    console.error("Local storage save error:", err);
  }

  if (isMultiplayer) {
    updateHeadToHeadSummaryUI(score, total, pct);
    broadcastMultiplayerSubmission(score, total, pct, userAnswers);
  } else {
    const h2hPanel = document.getElementById("mp-head-to-head-panel");
    if (h2hPanel) h2hPanel.style.display = "none";
  }

  currentSummaryReviewItems = reviewItems;
  updateSummaryFilterPillCounts(reviewItems);
  filterSummaryReview("all");

  closeQuestionMatrix();
  const runner = document.getElementById("quiz-active-runner");
  const summary = document.getElementById("quiz-result-summary");
  if (runner) runner.style.display = "none";
  if (summary) summary.style.display = "block";

  try {
    updateRecordFilterCounts(currentRecordsCache);
    renderFilteredRecordsRows();
    if (document.getElementById("view-board-exam")?.classList.contains("active")) {
      renderBoardExamView();
    }
  } catch (e) {
    console.warn("UI update warning:", e);
  }
  updateDashboardMetrics();
}

/* --------------------------------------------------------------------------
   11. PEN & PAPER MODE & RECHECK / RE-GRADE HANDLERS
   -------------------------------------------------------------------------- */
function renderPaperChecklistGrid(total, preselectedSet = new Set()) {
  const container = document.getElementById("paper-items-grid");
  if (!container) return;
  container.innerHTML = "";

  const baseSize = Math.floor(total / 3);
  const remainder = total % 3;
  const colSizes = [baseSize + (remainder > 0 ? 1 : 0), baseSize + (remainder > 1 ? 1 : 0), baseSize];
  let currentItemIdx = 0;

  for (let c = 0; c < 3; c++) {
    const colDiv = document.createElement("div");
    colDiv.className = "paper-col";
    for (let i = 0; i < colSizes[c]; i++) {
      if (currentItemIdx >= total) break;
      const qIndex = currentItemIdx;
      const qNum = currentItemIdx + 1;

      const itemCard = document.createElement("div");
      itemCard.className = "mistake-check-item" + (preselectedSet.has(qIndex) ? " is-wrong" : "");
      itemCard.id = `paper-item-${qIndex}`;
      itemCard.innerHTML = `<span>Item ${qNum}</span><div class="mistake-box"></div>`;
      itemCard.onclick = () => togglePaperMistake(qIndex);
      colDiv.appendChild(itemCard);
      currentItemIdx++;
    }
    container.appendChild(colDiv);
  }
}

function openPaperScoreModal() {
  if (!activeQuizInstance) return;
  pendingRecheckRecordId = null;

  const total = activeQuizInstance.questions.length;
  selectedPaperMistakes.clear();

  const titleEl = document.getElementById("paper-modal-title");
  const subEl = document.getElementById("paper-modal-subtitle");
  const secBtn = document.getElementById("paper-modal-secondary-btn");
  const priBtn = document.getElementById("paper-modal-primary-btn");

  if (titleEl) titleEl.innerText = "Log Mistakes";
  if (subEl) subEl.innerText = "Tap the items you got wrong, or click 'Save & Check Later' to preserve this exact exam set and grade it in Review.";
  if (secBtn) {
    secBtn.innerText = "Save & Check Later";
    secBtn.onclick = () => skipPaperScoreLogging();
  }
  if (priBtn) {
    priBtn.innerText = "Save Graded Record";
    priBtn.onclick = () => confirmPaperScoreLogging(false);
  }

  renderPaperChecklistGrid(total, selectedPaperMistakes);
  updatePaperMistakeSummary(total);

  const modal = document.getElementById("paper-score-modal");
  if (modal) {
    modal.style.display = "flex";
    modal.style.zIndex = "99999";
  }
}

function openRecheckRecordModal(recordId) {
  if (!recordId) return;
  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const record = records.find((r) => r.id === recordId);
  if (!record || !Array.isArray(record.questions) || record.questions.length === 0) {
    alert("Question list not available for rechecking this record.");
    return;
  }

  pendingRecheckRecordId = recordId;
  const total = record.questions.length;
  selectedPaperMistakes = new Set(
    (record.mistakenIndices || record.mistaken_indices || []).map((n) => Number(n))
  );

  const titleEl = document.getElementById("paper-modal-title");
  const subEl = document.getElementById("paper-modal-subtitle");
  const secBtn = document.getElementById("paper-modal-secondary-btn");
  const priBtn = document.getElementById("paper-modal-primary-btn");

  if (titleEl) titleEl.innerText = `Recheck Score: ${record.title}`;
  if (subEl) subEl.innerText = "Tap every item number you missed on your sheet to update the saved score.";
  if (secBtn) {
    secBtn.innerText = "Cancel";
    secBtn.onclick = () => closePaperScoreModal();
  }
  if (priBtn) {
    priBtn.innerText = "Update Score";
    priBtn.onclick = () => confirmRecheckRecordUpdate();
  }

  renderPaperChecklistGrid(total, selectedPaperMistakes);
  updatePaperMistakeSummary(total);

  const modal = document.getElementById("paper-score-modal");
  if (modal) {
    modal.style.display = "flex";
    modal.style.zIndex = "99999";
  }
}

function togglePaperMistake(index) {
  const itemEl = document.getElementById(`paper-item-${index}`);
  if (selectedPaperMistakes.has(index)) {
    selectedPaperMistakes.delete(index);
    if (itemEl) itemEl.classList.remove("is-wrong");
  } else {
    selectedPaperMistakes.add(index);
    if (itemEl) itemEl.classList.add("is-wrong");
  }

  let total = 0;
  if (pendingRecheckRecordId) {
    const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    const rec = records.find((r) => r.id === pendingRecheckRecordId);
    total = rec && rec.questions ? rec.questions.length : 0;
  } else if (activeQuizInstance) {
    total = activeQuizInstance.questions.length;
  }
  updatePaperMistakeSummary(total);
}

function updatePaperMistakeSummary(total) {
  const summaryEl = document.getElementById("paper-mistake-summary");
  if (!summaryEl) return;
  const mistakes = selectedPaperMistakes.size;
  const score = total - mistakes;
  const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
  summaryEl.innerHTML = `Score: <strong>${score} / ${total} (${percentage}%)</strong> &bull; Mistakes: <strong>${mistakes}</strong>`;
}

function applyMistakesToRecordObject(record, mistakesSet) {
  const total = Array.isArray(record.questions) ? record.questions.length : 0;
  const sortedMistakes = Array.from(mistakesSet)
    .map((n) => Number(n))
    .filter((n) => n >= 0 && n < total)
    .sort((a, b) => a - b);

  const mistakesCount = sortedMistakes.length;
  const score = Math.max(0, total - mistakesCount);
  const pct = total > 0 ? Math.round((score / total) * 100) : 0;

  const updatedAnswers = { ...(record.userAnswers || {}) };
  record.questions.forEach((q, idx) => {
    if (mistakesSet.has(idx)) {
      updatedAnswers[idx] = "__WRONG__";
    } else if (!updatedAnswers[idx] || updatedAnswers[idx] === "__WRONG__") {
      updatedAnswers[idx] = q.answer ? q.answer.toLowerCase() : "correct";
    }
  });

  record.score = `${score} / ${total}`;
  record.percentage = `${pct}%`;
  record.mistakesCount = mistakesCount;
  record.mistakenIndices = sortedMistakes;
  record.userAnswers = updatedAnswers;
  record.isPendingRecheck = false;
  return record;
}

async function confirmRecheckRecordUpdate() {
  if (!pendingRecheckRecordId) return;
  const targetId = pendingRecheckRecordId;

  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const idx = records.findIndex((r) => r.id === targetId);
  if (idx === -1) {
    closePaperScoreModal();
    return;
  }

  const updated = applyMistakesToRecordObject(records[idx], selectedPaperMistakes);
  records[idx] = updated;
  localStorage.setItem("quiz_records", JSON.stringify(records));
  currentRecordsCache = records;

  pendingRecheckRecordId = null;
  closePaperScoreModal();

  await renderRecordsTable();
  if (document.getElementById("view-board-exam")?.classList.contains("active")) {
    renderBoardExamView();
  }
  updateDashboardMetrics();

  if (
    document.getElementById("view-review")?.classList.contains("active") &&
    currentActiveAttemptRecord?.id === targetId
  ) {
    openFullAttemptReview(targetId, previousViewBeforeReview);
  }
}

function toggleReviewItemGrade(questionIdx) {
  if (!currentActiveAttemptRecord || !Array.isArray(currentActiveAttemptRecord.questions)) return;

  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const recIdx = records.findIndex((r) => r.id === currentActiveAttemptRecord.id);
  const targetRecord = recIdx !== -1 ? records[recIdx] : currentActiveAttemptRecord;

  const isPaperMode = targetRecord.mode === "paper";
  const mistakesSet = new Set();

  targetRecord.questions.forEach((q, idx) => {
    let wasCorrect = false;
    if (isPaperMode) {
      const isMistake = targetRecord.mistakenIndices
        ? targetRecord.mistakenIndices.includes(idx)
        : targetRecord.userAnswers && targetRecord.userAnswers[idx] === "__WRONG__";
      wasCorrect = !isMistake;
    } else {
      const userChoice =
        targetRecord.userAnswers && targetRecord.userAnswers[idx]
          ? String(targetRecord.userAnswers[idx]).toLowerCase()
          : null;
      wasCorrect = !!(userChoice && q.answer && userChoice === q.answer.toLowerCase());
    }
    if (!wasCorrect) mistakesSet.add(idx);
  });

  if (mistakesSet.has(questionIdx)) {
    mistakesSet.delete(questionIdx);
  } else {
    mistakesSet.add(questionIdx);
  }

  if (!isPaperMode) {
    targetRecord.mode = "paper";
  }

  applyMistakesToRecordObject(targetRecord, mistakesSet);

  if (recIdx !== -1) {
    records[recIdx] = targetRecord;
    localStorage.setItem("quiz_records", JSON.stringify(records));
    currentRecordsCache = records;
  }
  currentActiveAttemptRecord = targetRecord;

  const bannerEl = document.getElementById("review-score-banner");
  if (bannerEl) {
    bannerEl.firstElementChild.innerHTML = `Score: <span id="review-score-text" style="color: var(--primary);">${escapeHtml(targetRecord.score)}</span> &bull; Accuracy: <span id="review-accuracy-text" style="color: var(--primary);">${escapeHtml(targetRecord.percentage)}</span>`;
  }

  const total = targetRecord.questions.length;
  const mistakesCount = targetRecord.mistakesCount;
  const correctCount = total - mistakesCount;

  const setEl = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = val;
  };
  setEl("review-count-all", total);
  setEl("review-count-correct", correctCount);
  setEl("review-count-mistakes", mistakesCount);

  renderAttemptReviewCards();
  updateRecordFilterCounts(currentRecordsCache);
  renderFilteredRecordsRows();
  updateDashboardMetrics();
}

function retakeCurrentReviewRecord() {
  const record = currentActiveAttemptRecord;
  if (!record || !Array.isArray(record.questions) || record.questions.length === 0) {
    alert("Cannot retake: Question data is unavailable for this record.");
    return;
  }

  const clonedQuestions = JSON.parse(JSON.stringify(record.questions));
  const exactInstance = {
    id: record.deckId || "retake_" + Date.now(),
    title: record.title.replace(/\s*\(Pen & Paper\)/i, ""),
    subject: record.subject || "General",
    colorAccent: getSubjectColor(record.subject || "General"),
    totalQuestions: clonedQuestions.length,
    questions: clonedQuestions,
    isBoardExam: !!record.isBoardExam,
    boardExamScope: record.boardExamScope || null,
  };

  isWeakSpotsDrillActive = false;
  pendingQuizForMode = exactInstance;

  configureAndOpenModeModal({
    modalTitle: `🔄 Retake Exact Exam`,
    modalSubtitle: `Re-run the exact same ${clonedQuestions.length}-question set.`,
    totalAvailable: clonedQuestions.length,
    defaultCount: clonedQuestions.length,
    shuffleDefault: false,
    samplingNote: "Using the exact preserved questions from this recorded attempt.",
  });
}

async function confirmPaperScoreLogging(isPendingRecheck = false) {
  if (!activeQuizInstance || !Array.isArray(activeQuizInstance.questions)) {
    closePaperScoreModal();
    finishAndReturnToLibrary();
    return;
  }

  const total = activeQuizInstance.questions.length;
  const mistakes = isPendingRecheck ? 0 : selectedPaperMistakes.size;
  const score = isPendingRecheck ? 0 : total - mistakes;
  const percentage = isPendingRecheck
    ? "Pending"
    : total > 0
    ? Math.round((score / total) * 100) + "%"
    : "0%";
  const isBoardExam = !!activeQuizInstance.isBoardExam;
  const flaggedArray = Array.from(flaggedQuestions).map((n) => Number(n));

  const syntheticAnswers = {};
  activeQuizInstance.questions.forEach((q, idx) => {
    if (isPendingRecheck) {
      syntheticAnswers[idx] = "__UNGRADED__";
    } else {
      syntheticAnswers[idx] = selectedPaperMistakes.has(idx)
        ? "__WRONG__"
        : q.answer
        ? q.answer.toLowerCase()
        : "correct";
    }
  });

  const record = {
    id: "rec_" + Date.now(),
    deckId: activeQuizInstance.id,
    title: activeQuizInstance.title + " (Pen & Paper)",
    subject: activeQuizInstance.subject || "General",
    isBoardExam: isBoardExam,
    boardExamScope: activeQuizInstance.boardExamScope || null,
    isPendingRecheck: !!isPendingRecheck,
    date: new Date().toISOString().split("T")[0],
    score: `${score} / ${total}`,
    percentage: percentage,
    mode: "paper",
    mistakesCount: mistakes,
    mistakenIndices: isPendingRecheck ? [] : Array.from(selectedPaperMistakes),
    flaggedIndices: flaggedArray,
    questions: activeQuizInstance.questions,
    userAnswers: syntheticAnswers,
  };

  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  records.unshift(record);
  localStorage.setItem("quiz_records", JSON.stringify(records));
  currentRecordsCache = records;

  await renderRecordsTable();
  updateDashboardMetrics();
  closePaperScoreModal();

  if (isPendingRecheck) {
    // Open Attempt Review immediately so the user can view answer keys and check their paper right away
    const returnTarget = isBoardExam ? "board-exam" : "records";
    document.querySelector(".app-container")?.classList.remove("quiz-focus-mode");
    document.documentElement.style.removeProperty("--subj-accent");
    const runner = document.getElementById("quiz-active-runner");
    const summary = document.getElementById("quiz-result-summary");
    const deckView = document.getElementById("quiz-deck-view");
    if (runner) runner.style.display = "none";
    if (summary) summary.style.display = "none";
    if (deckView) deckView.style.display = "block";
    closeQuestionMatrix();
    activeQuizInstance = null;
    openFullAttemptReview(record.id, returnTarget);
  } else {
    finishAndReturnToLibrary();
  }
}

function closePaperScoreModal() {
  pendingRecheckRecordId = null;
  const modal = document.getElementById("paper-score-modal");
  if (modal) modal.style.display = "none";
}

async function skipPaperScoreLogging() {
  // Always save the Pen & Paper attempt as Pending Recheck so randomized Board Exam / quiz question pools are never lost
  await confirmPaperScoreLogging(true);
}

/* --------------------------------------------------------------------------
   12. RESULT BREAKDOWN & HISTORICAL ATTEMPT REVIEW
   -------------------------------------------------------------------------- */
function updateSummaryFilterPillCounts(items) {
  const setEl = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = val;
  };
  setEl("filter-count-all", items.length);
  setEl("filter-count-correct", items.filter((i) => i.isCorrect).length);
  setEl("filter-count-incorrect", items.filter((i) => !i.isCorrect).length);
  setEl("filter-count-flagged", items.filter((i) => i.isFlagged).length);
}

function filterSummaryReview(filterType) {
  document.querySelectorAll(".summary-filter-pills .summary-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("onclick").includes(`'${filterType}'`));
  });

  const sourceItems = Array.isArray(currentSummaryReviewItems) ? currentSummaryReviewItems : [];
  let filtered = sourceItems;

  if (filterType === "correct") filtered = sourceItems.filter((i) => i.isCorrect);
  else if (filterType === "incorrect") filtered = sourceItems.filter((i) => !i.isCorrect);
  else if (filterType === "flagged") filtered = sourceItems.filter((i) => i.isFlagged);

  renderSummaryReviewItems(filtered);
}

function updateQuestionAnswerKey(questionOriginalIdx, newAnswerKey) {
  if (!activeQuizInstance || !activeQuizInstance.questions) return;

  const targetQ = activeQuizInstance.questions[questionOriginalIdx];
  if (!targetQ) return;

  targetQ.answer = newAnswerKey.toLowerCase();

  try {
    const storedQuizzes = JSON.parse(localStorage.getItem("quizzes") || "[]");
    const targetDeckId = targetQ.sourceDeckId || activeQuizInstance.id;
    const targetDeck = storedQuizzes.find((d) => d.id === targetDeckId);
    if (targetDeck && targetDeck.questions) {
      const deckQ = targetDeck.questions.find(
        (q, idx) =>
          (q.question && targetQ.question && q.question.trim() === targetQ.question.trim()) ||
          q.id === targetQ.id ||
          idx === questionOriginalIdx
      );
      if (deckQ) {
        deckQ.answer = targetQ.answer;
        localStorage.setItem("quizzes", JSON.stringify(storedQuizzes));
      }
    }
  } catch (err) {
    console.error("Failed to update permanent quiz key:", err);
  }

  let newScore = 0;
  const total = activeQuizInstance.questions.length;

  currentSummaryReviewItems.forEach((item) => {
    if (item.originalIndex === questionOriginalIdx) {
      item.answer = targetQ.answer;
    }
    const userChoice = item.chosenAnswer;
    const isCorrect = userChoice && item.answer && String(userChoice).toLowerCase() === String(item.answer).toLowerCase();
    item.isCorrect = !!isCorrect;
    if (item.isCorrect) newScore++;
  });

  const pct = total > 0 ? Math.round((newScore / total) * 100) : 0;
  const scoreDisplay = document.getElementById("result-score-display") || document.getElementById("summary-score-text");
  if (scoreDisplay) scoreDisplay.innerText = `${newScore} / ${total} (${pct}%)`;

  try {
    const localRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    if (localRecords.length > 0) {
      const latestRecord = localRecords[0];
      latestRecord.score = `${newScore} / ${total}`;
      latestRecord.percentage = `${pct}%`;
      latestRecord.mistakesCount = total - newScore;
      latestRecord.mistakenIndices = currentSummaryReviewItems.filter((i) => !i.isCorrect).map((i) => i.originalIndex);
      latestRecord.questions = activeQuizInstance.questions;
      localStorage.setItem("quiz_records", JSON.stringify(localRecords));
      currentRecordsCache = localRecords;
      updateRecordFilterCounts(currentRecordsCache);
      renderFilteredRecordsRows();
    }
  } catch (err) {
    console.error("Failed to update attempt record with new key:", err);
  }

  updateSummaryFilterPillCounts(currentSummaryReviewItems);
  const activePill = document.querySelector(".summary-filter-pills .summary-pill.active");
  const currentFilter = activePill ? (activePill.getAttribute("onclick").match(/'([^']+)'/) || [])[1] || "all" : "all";
  filterSummaryReview(currentFilter);
  updateDashboardMetrics();
}

function renderSummaryReviewItems(items) {
  const container = document.getElementById("summary-wrong-items-container");
  const list = document.getElementById("summary-wrong-items-list");
  if (!container || !list) return;

  container.style.display = "block";
  list.innerHTML = "";

  if (!items || items.length === 0) {
    list.innerHTML = `
      <div style="text-align: center; padding: 32px 16px; background: var(--surface-alt); border-radius: 16px; border: 1px dashed var(--border-subtle); margin-top: 8px;">
        <p style="color: var(--text-muted); font-size: 0.92rem; font-weight: 600;">No questions found under this filter.</p>
      </div>`;
    return;
  }

  const isSpeedSummary = currentQuizMode === "speed";

  items.forEach((q) => {
    const card = document.createElement("div");
    card.onclick = (e) => e.stopPropagation();

    let cardClass = "review-item-card";
    if (q.isFlagged) cardClass += " is-flagged";
    else if (q.isCorrect) cardClass += " is-correct";
    else cardClass += " is-wrong";
    card.className = cardClass;

    let optionsHtml = "";
    if (isSpeedSummary) {
      const ansLetter = (q.answer || "a").toLowerCase();
      const matchedOpt = (q.options || []).find((o) => (o.letter || "").toLowerCase() === ansLetter) || (q.options && q.options[0]);
      optionsHtml = `<div class="review-opt-row is-answer"><span>✓</span><span><strong>Answer:</strong> ${escapeHtml(matchedOpt ? matchedOpt.text : "")}</span></div>`;
    } else {
      optionsHtml = q.options.map((opt) => {
        let extraClass = "";
        let labelTag = "";
        if (q.chosenAnswer && opt.letter.toLowerCase() === String(q.chosenAnswer).toLowerCase()) {
          extraClass = q.isCorrect ? "is-answer" : "user-wrong";
          labelTag = q.isCorrect ? " <strong>(Your Answer - Correct)</strong>" : " <strong>(Your Answer)</strong>";
        } else if (q.answer && opt.letter.toLowerCase() === q.answer.toLowerCase()) {
          extraClass = "is-answer";
          labelTag = " <strong>(Correct Answer)</strong>";
        }
        return `<div class="review-opt-row ${extraClass}"><span>${opt.letter.toUpperCase()}.</span><span>${opt.text}${labelTag}</span></div>`;
      }).join("");
    }

    let badgesHtml = q.isFlagged ? `<span class="review-item-badge badge-flagged">🚩 Flagged</span> ` : "";
    if (isSpeedSummary) {
      badgesHtml += `<span class="review-item-badge badge-correct">Card ${q.originalIndex + 1}</span>`;
    } else {
      badgesHtml += q.isCorrect
        ? `<span class="review-item-badge badge-correct">Question ${q.originalIndex + 1} &bull; Correct</span>`
        : `<span class="review-item-badge badge-wrong">Question ${q.originalIndex + 1} &bull; Incorrect</span>`;
    }

    if (q.sourceDeckTitle) {
      badgesHtml += ` <span class="review-item-badge" style="background: var(--surface-alt); color: var(--text-muted); border: 1px solid var(--border-subtle);">📚 ${escapeHtml(q.sourceDeckTitle)}</span>`;
    }

    const optionsDropdownHtml = q.options.map((opt) => {
      const isSelected = q.answer && q.answer.toLowerCase() === opt.letter.toLowerCase();
      return `<option value="${opt.letter.toLowerCase()}" ${isSelected ? "selected" : ""}>Option ${opt.letter.toUpperCase()}</option>`;
    }).join("");

    const rawPrompt = String(q.question || "").replace(/^\d+[\.\)]\s*/, "");
    const keyControlHtml = isSpeedSummary
      ? ""
      : `<div class="review-card-key-control">
           <span>Correct Key:</span>
           <select class="review-key-select" onchange="updateQuestionAnswerKey(${q.originalIndex}, this.value)">
             ${optionsDropdownHtml}
           </select>
         </div>`;

    card.innerHTML = `
      <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px;">${badgesHtml}</div>
      <div style="font-weight: 800; font-size: 0.98rem; margin-bottom: 8px;">${q.originalIndex + 1}. ${escapeHtml(rawPrompt)}</div>
      <div class="review-options-list">${optionsHtml}</div>
      ${q.explanation ? `<div class="explanation-callout" style="margin-top: 10px;"><strong>Rationale:</strong> ${q.explanation}</div>` : ""}
      ${keyControlHtml}
    `;
    list.appendChild(card);
  });
}

function openFullAttemptReview(recordId, returnView = "records") {
  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const record = records.find((r) => r.id === recordId);
  if (!record || !record.questions) {
    alert("Full question breakdown not available for this record.");
    return;
  }

  previousViewBeforeReview = returnView || (record.isBoardExam ? "board-exam" : record.mode === "speed" ? "speed-test" : "records");
  currentActiveAttemptRecord = record;

  const isSpeedRecord = record.mode === "speed";
  document.getElementById("review-panel-title").innerText = `Review: ${record.title}`;
  document.getElementById("review-panel-subtitle").innerText = `Attempted on ${record.date}`;

  const bannerEl = document.getElementById("review-score-banner");
  if (bannerEl) {
    if (isSpeedRecord) {
      const timeStr = record.durationSec !== undefined ? formatDurationSeconds(record.durationSec) : record.percentage;
      bannerEl.firstElementChild.innerHTML = `Cards Completed: <span id="review-score-text" style="color: var(--primary);">${escapeHtml(record.score)}</span> &bull; Total Time: <span id="review-accuracy-text" style="color: var(--primary);">${escapeHtml(timeStr)}</span>`;
    } else if (record.isPendingRecheck) {
      bannerEl.firstElementChild.innerHTML = `Status: <span id="review-score-text" style="color: #b45309;">Pending Recheck (${record.questions.length} items)</span> &bull; <span id="review-accuracy-text" style="color: var(--text-muted);">Tap 'Mark Mistake' below or use Recheck Grid</span>`;
    } else {
      bannerEl.firstElementChild.innerHTML = `Score: <span id="review-score-text" style="color: var(--primary);">${escapeHtml(record.score)}</span> &bull; Accuracy: <span id="review-accuracy-text" style="color: var(--primary);">${escapeHtml(record.percentage)}</span>`;
    }
  }

  const backBtn = document.getElementById("btn-review-back");
  if (backBtn) {
    backBtn.innerText =
      previousViewBeforeReview === "board-exam"
        ? "← Back to Board Exam"
        : previousViewBeforeReview === "speed-test"
        ? "← Back to Speed Test"
        : "← Back to Records";
  }

  const recheckBtn = document.getElementById("btn-review-recheck-modal");
  const recheckHint = document.getElementById("review-recheck-hint");
  if (recheckBtn) recheckBtn.style.display = isSpeedRecord ? "none" : "inline-flex";
  if (recheckHint) recheckHint.style.display = isSpeedRecord ? "none" : "inline";

  const retakeBtn = document.getElementById("btn-review-retake-exact");
  if (retakeBtn) {
    retakeBtn.style.display = !isSpeedRecord && (record.isBoardExam || /board exam/i.test(record.title || "")) ? "inline-flex" : "none";
  }

  const isPaperMode = record.mode === "paper";
  const total = record.questions.length;
  const rawFlags = record.flaggedIndices || record.flagged_indices || [];
  const flaggedSet = new Set(rawFlags.map((n) => Number(n)));
  let correctCount = 0;
  let mistakesCount = 0;

  record.questions.forEach((q, idx) => {
    let isCorrect = false;
    if (isSpeedRecord) {
      isCorrect = true;
    } else if (isPaperMode) {
      const isMistake = record.mistakenIndices
        ? record.mistakenIndices.includes(idx)
        : (record.userAnswers && record.userAnswers[idx] === "__WRONG__");
      isCorrect = !isMistake;
    } else {
      const userChoice = record.userAnswers && record.userAnswers[idx] ? String(record.userAnswers[idx]).toLowerCase() : null;
      isCorrect = userChoice && q.answer && userChoice === q.answer.toLowerCase();
    }
    isCorrect ? correctCount++ : mistakesCount++;
  });

  const setEl = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = val;
  };
  setEl("review-count-all", total);
  setEl("review-count-correct", correctCount);
  setEl("review-count-mistakes", mistakesCount);
  setEl("review-count-flagged", flaggedSet.size);

  filterAttemptReview("all");
  switchView("review");
}

function returnFromAttemptReview() {
  switchView(previousViewBeforeReview || "records");
}

function filterAttemptReview(filterType) {
  currentAttemptFilter = filterType;
  document.querySelectorAll(".attempt-review-filter-pills .summary-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("onclick").includes(`'${filterType}'`));
  });
  renderAttemptReviewCards();
}

function renderAttemptReviewCards() {
  const record = currentActiveAttemptRecord;
  const container = document.getElementById("review-all-questions-list");
  if (!record || !container) return;

  container.innerHTML = "";
  const isPaperMode = record.mode === "paper";
  const isSpeedRecord = record.mode === "speed";
  const rawFlags = record.flaggedIndices || record.flagged_indices || [];
  const flaggedSet = new Set(rawFlags.map((n) => Number(n)));
  let renderedCount = 0;

  record.questions.forEach((q, idx) => {
    const isFlagged = flaggedSet.has(idx);
    let isCorrect = false;

    if (isSpeedRecord) {
      isCorrect = true;
    } else if (isPaperMode) {
      const isMistake = record.mistakenIndices
        ? record.mistakenIndices.includes(idx)
        : (record.userAnswers && record.userAnswers[idx] === "__WRONG__");
      isCorrect = !isMistake;
    } else {
      const userChoice = record.userAnswers && record.userAnswers[idx] ? String(record.userAnswers[idx]).toLowerCase() : null;
      isCorrect = userChoice && q.answer && userChoice === q.answer.toLowerCase();
    }

    if (currentAttemptFilter === "correct" && !isCorrect) return;
    if (currentAttemptFilter === "mistakes" && isCorrect) return;
    if (currentAttemptFilter === "flagged" && !isFlagged) return;
    renderedCount++;

    const card = document.createElement("div");
    let cardClass = "review-item-card";
    if (isFlagged) cardClass += " is-flagged";
    else if (isCorrect) cardClass += " is-correct";
    else cardClass += " is-wrong";
    card.className = cardClass;

    let optionsHtml = "";
    if (isSpeedRecord) {
      const ansLetter = (q.answer || "a").toLowerCase();
      const matchedOpt = (q.options || []).find((o) => (o.letter || "").toLowerCase() === ansLetter) || (q.options && q.options[0]);
      optionsHtml = `<div class="review-opt-row is-answer"><span>✓</span><span><strong>Card Back:</strong> ${escapeHtml(matchedOpt ? matchedOpt.text : "")}</span></div>`;
    } else if (isPaperMode) {
      optionsHtml = q.options.map((opt) => {
        const isAnswer = q.answer && opt.letter.toLowerCase() === q.answer.toLowerCase();
        return `<div class="review-opt-row ${isAnswer ? "is-answer" : "paper-neutral"}">
          <span>${opt.letter.toUpperCase()}.</span><span>${opt.text}${isAnswer ? " <strong>(Correct Key)</strong>" : ""}</span>
        </div>`;
      }).join("");
    } else {
      const userChoice = record.userAnswers && record.userAnswers[idx] ? String(record.userAnswers[idx]).toLowerCase() : null;
      optionsHtml = q.options.map((opt) => {
        let extraClass = "";
        let tag = "";
        if (userChoice && opt.letter.toLowerCase() === userChoice) {
          extraClass = isCorrect ? "is-answer" : "user-wrong";
          tag = isCorrect ? " <strong>(Your Correct Answer)</strong>" : " <strong>(Your Answer)</strong>";
        } else if (q.answer && opt.letter.toLowerCase() === q.answer.toLowerCase()) {
          extraClass = "is-answer";
          tag = " <strong>(Correct Answer)</strong>";
        }
        return `<div class="review-opt-row ${extraClass}">
          <span>${opt.letter.toUpperCase()}.</span><span>${opt.text}${tag}</span>
        </div>`;
      }).join("");
    }

    let badgesHtml = isFlagged ? `<span class="review-item-badge badge-flagged">🚩 Flagged</span> ` : "";
    if (isSpeedRecord) {
      badgesHtml += `<span class="review-item-badge badge-correct">Card ${idx + 1}</span>`;
    } else {
      badgesHtml += isCorrect
        ? `<span class="review-item-badge badge-correct">Question ${idx + 1} &bull; Correct</span>`
        : `<span class="review-item-badge badge-wrong">Question ${idx + 1} &bull; Mistake</span>`;
    }

    if (q.sourceDeckTitle) {
      badgesHtml += ` <span class="review-item-badge" style="background: var(--surface-alt); color: var(--text-muted); border: 1px solid var(--border-subtle);">📚 ${escapeHtml(q.sourceDeckTitle)}</span>`;
    }

    const gradeToggleBtnHtml = isSpeedRecord
      ? ""
      : isCorrect
      ? `<button type="button" class="btn-recheck-grade-toggle is-marked-wrong" onclick="toggleReviewItemGrade(${idx})" title="Mark this item as a mistake">✕ Mark Mistake</button>`
      : `<button type="button" class="btn-recheck-grade-toggle is-marked-correct" onclick="toggleReviewItemGrade(${idx})" title="Mark this item as correct">✓ Mark Correct</button>`;

    const rawPrompt = String(q.question || "").replace(/^\d+[\.\)]\s*/, "");

    card.innerHTML = `
      <div class="review-card-top-row">
        <div style="display: flex; gap: 6px; flex-wrap: wrap;">${badgesHtml}</div>
        ${gradeToggleBtnHtml}
      </div>
      <div style="font-weight: 800; font-size: 1rem; margin-bottom: 8px;">${idx + 1}. ${escapeHtml(rawPrompt)}</div>
      <div class="review-options-list">${optionsHtml}</div>
      ${q.explanation ? `<div class="explanation-callout" style="margin-top: 10px;"><strong>Rationale:</strong> ${q.explanation}</div>` : ""}
    `;
    container.appendChild(card);
  });

  if (renderedCount === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 32px 16px; background: var(--surface-alt); border-radius: 16px; border: 1px dashed var(--border-subtle);">
        <p style="color: var(--text-muted); font-size: 0.92rem; font-weight: 600;">No questions found under this filter.</p>
      </div>`;
  }
}

/* --------------------------------------------------------------------------
   13. RECORDS TABLE, STATISTICS, STREAKS & DELETION
   -------------------------------------------------------------------------- */
function calculateRecordsStatistics(records) {
  const safeRecords = (Array.isArray(records) ? records : []).filter(
    (r) => r.mode !== "speed" && !r.isPendingRecheck
  );
  const storedDecks = JSON.parse(localStorage.getItem("quizzes") || "[]");

  const subjectMap = {};
  storedDecks.forEach((d) => {
    if (d.title) subjectMap[d.title.trim().toLowerCase()] = d.subject || "General";
    if (d.id) subjectMap[d.id] = d.subject || "General";
  });

  const subjectScores = {};
  let totalFlaggedAnswered = 0;
  let totalFlaggedCorrect = 0;

  safeRecords.forEach((rec) => {
    const titleKey = (rec.title || "").replace(/\s*\(pen & paper\)/i, "").trim().toLowerCase();
    const resolvedSubject =
      rec.subject && rec.subject !== "All Subjects"
        ? rec.subject
        : subjectMap[titleKey] || "General";

    let scoreNum = 0;
    let totalNum = 0;
    if (rec.score && typeof rec.score === "string") {
      const match = rec.score.match(/(\d+)\s*\/\s*(\d+)/);
      if (match) {
        scoreNum = parseInt(match[1], 10);
        totalNum = parseInt(match[2], 10);
      }
    } else if (rec.questions) {
      totalNum = rec.questions.length;
      scoreNum = totalNum - (rec.mistakesCount || 0);
    }

    if (totalNum > 0 && resolvedSubject !== "All Subjects") {
      if (!subjectScores[resolvedSubject]) {
        subjectScores[resolvedSubject] = { totalScore: 0, totalQuestions: 0 };
      }
      subjectScores[resolvedSubject].totalScore += scoreNum;
      subjectScores[resolvedSubject].totalQuestions += totalNum;
    }

    const flaggedIdxs = rec.flaggedIndices || rec.flagged_indices || [];
    const mistakeIdxs = new Set(rec.mistakenIndices || rec.mistaken_indices || []);

    flaggedIdxs.forEach((fIdx) => {
      totalFlaggedAnswered++;
      if (!mistakeIdxs.has(fIdx)) {
        totalFlaggedCorrect++;
      }
    });
  });

  const bestSubjEl = document.getElementById("stat-best-subject-val");
  if (bestSubjEl) {
    const subjectsList = Object.keys(subjectScores).map((s) => {
      const item = subjectScores[s];
      const pct = item.totalQuestions > 0 ? Math.round((item.totalScore / item.totalQuestions) * 100) : 0;
      return { subject: s, percentage: pct, totalQuestions: item.totalQuestions };
    });

    subjectsList.sort((a, b) => b.percentage - a.percentage);
    bestSubjEl.innerText = subjectsList.length === 0 ? "--" : `${subjectsList[0].subject} (${subjectsList[0].percentage}%)`;
  }

  const flagRateEl = document.getElementById("stat-flagged-rate-val");
  if (flagRateEl) {
    const flagPct = totalFlaggedAnswered === 0 ? 0 : Math.round((totalFlaggedCorrect / totalFlaggedAnswered) * 100);
    flagRateEl.innerText = `${flagPct}%`;
  }

  const allLocalRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const rawDateStrings = allLocalRecords
    .map((r) => {
      if (!r.date) return null;
      const match = String(r.date).match(/^\d{4}-\d{2}-\d{2}/);
      return match ? match[0] : null;
    })
    .filter(Boolean);

  const uniqueDateStrings = Array.from(new Set(rawDateStrings)).sort((a, b) => b.localeCompare(a));
  let streak = 0;

  if (uniqueDateStrings.length > 0) {
    const now = new Date();
    const formatYMD = (d) => {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const todayStr = formatYMD(now);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = formatYMD(yesterday);

    const latestSessionDate = uniqueDateStrings[0];

    if (latestSessionDate === todayStr || latestSessionDate === yesterdayStr) {
      streak = 1;
      const [y, m, d] = latestSessionDate.split("-").map(Number);
      let anchorDate = new Date(y, m - 1, d);

      for (let i = 1; i < uniqueDateStrings.length; i++) {
        const [ny, nm, nd] = uniqueDateStrings[i].split("-").map(Number);
        const prevSessionDate = new Date(ny, nm - 1, nd);
        const dayDifference = Math.round((anchorDate - prevSessionDate) / (1000 * 60 * 60 * 24));

        if (dayDifference === 1) {
          streak++;
          anchorDate = prevSessionDate;
        } else {
          break;
        }
      }
    }
  }

  const streakValEl = document.getElementById("stat-streak-val");
  if (streakValEl) {
    streakValEl.innerText = streak === 1 ? "1 Day" : `${streak} Days`;
  }
}

async function renderRecordsTable() {
  const tbody = document.getElementById("records-table-body");
  if (!tbody) return;

  currentRecordsCache = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  calculateRecordsStatistics(currentRecordsCache);
  updateRecordFilterCounts(currentRecordsCache);
  updateSortHeaderIcons();
  renderFilteredRecordsRows();
  if (document.getElementById("view-board-exam")?.classList.contains("active")) {
    renderBoardExamView();
  }
  if (document.getElementById("view-speed-test")?.classList.contains("active")) {
    renderSpeedTestView();
  }
  updateDashboardMetrics();
}

function updateRecordFilterCounts(records) {
  const safeRecords = Array.isArray(records) ? records : [];
  const setEl = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = val;
  };
  setEl("record-count-all", safeRecords.length);
  setEl("record-count-device", safeRecords.filter((r) => (r.mode || "device") === "device").length);
  setEl("record-count-paper", safeRecords.filter((r) => r.mode === "paper").length);
  setEl("record-count-speed", safeRecords.filter((r) => r.mode === "speed").length);
}

function filterRecordsTable(filterMode) {
  currentRecordsFilter = filterMode;
  document.querySelectorAll(".records-filter-pills .summary-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("onclick").includes(`'${filterMode}'`));
  });
  renderFilteredRecordsRows();
}

function sortRecordsBy(column) {
  if (currentSortColumn === column) {
    currentSortOrder = currentSortOrder === "asc" ? "desc" : "asc";
  } else {
    currentSortColumn = column;
    currentSortOrder = column === "title" ? "asc" : "desc";
  }
  updateSortHeaderIcons();
  renderFilteredRecordsRows();
}

function updateSortHeaderIcons() {
  const columns = ["title", "date", "score", "accuracy"];
  columns.forEach((col) => {
    const iconEl = document.getElementById(`sort-icon-${col}`);
    if (!iconEl) return;

    if (col === currentSortColumn) {
      iconEl.innerText = currentSortOrder === "asc" ? "▲" : "▼";
      iconEl.style.opacity = "1";
    } else {
      iconEl.innerText = "⇅";
      iconEl.style.opacity = "0.4";
    }
  });
}

function renderFilteredRecordsRows() {
  const tbody = document.getElementById("records-table-body");
  if (!tbody) return;
  tbody.innerHTML = "";

  let items = [...currentRecordsCache];
  if (currentRecordsFilter !== "all") {
    items = items.filter((r) => (r.mode || "device") === currentRecordsFilter);
  }

  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 24px;">No records found under this filter.</td></tr>`;
    return;
  }

  items.sort((a, b) => {
    switch (currentSortColumn) {
      case "title": {
        const valA = (a.title || "").toLowerCase();
        const valB = (b.title || "").toLowerCase();
        return currentSortOrder === "asc" ? valA.localeCompare(valB) : valB.localeCompare(valA);
      }
      case "date": {
        const valA = new Date(a.date || 0).getTime();
        const valB = new Date(b.date || 0).getTime();
        return currentSortOrder === "asc" ? valA - valB : valB - valA;
      }
      case "score": {
        const parseNum = (str) => {
          const m = String(str || "").match(/^(\d+)/);
          return m ? parseInt(m[1], 10) : 0;
        };
        const valA = parseNum(a.score);
        const valB = parseNum(b.score);
        return currentSortOrder === "asc" ? valA - valB : valB - valA;
      }
      case "accuracy": {
        const valA = a.mode === "speed" ? (Number(a.durationSec) || 0) : a.isPendingRecheck ? -1 : (parseFloat(String(a.percentage || "0").replace("%", "")) || 0);
        const valB = b.mode === "speed" ? (Number(b.durationSec) || 0) : b.isPendingRecheck ? -1 : (parseFloat(String(b.percentage || "0").replace("%", "")) || 0);
        return currentSortOrder === "asc" ? valA - valB : valB - valA;
      }
      default:
        return 0;
    }
  });

  items.forEach((r, idx) => {
    const recordId = r.id || `rec_${idx}`;
    const isSpeed = r.mode === "speed";
    const isPending = !!r.isPendingRecheck;
    const row = document.createElement("tr");
    row.onclick = (e) => {
      if (e.target.closest("button")) return;
      openFullAttemptReview(recordId, "records");
    };

    const modeBadge =
      r.mode === "paper"
        ? `<span style="font-size: 0.72rem; padding: 2px 8px; border-radius: 9999px; background: var(--surface-alt); border: 1px solid var(--border-subtle); color: var(--text-muted); margin-left: 6px;">Paper</span>`
        : isSpeed
        ? `<span style="font-size: 0.72rem; padding: 2px 8px; border-radius: 9999px; background: var(--amber-bg); border: 1px solid #fde68a; color: #b45309; font-weight: 800; margin-left: 6px;">⚡ Speed</span>`
        : "";
    const boardBadge = r.isBoardExam
      ? `<span style="font-size: 0.72rem; padding: 2px 8px; border-radius: 9999px; background: var(--accent-mint); border: 1px solid #bfdbfe; color: var(--primary); font-weight: 800; margin-left: 6px;">Board Exam</span>`
      : "";
    const pendingBadge = isPending
      ? `<span class="review-item-badge badge-pending" style="margin-left: 6px;">Pending Recheck</span>`
      : "";

    const recheckBtnHtml = isSpeed
      ? ""
      : `<button class="btn btn-secondary" style="padding: 5px 10px; font-size: 0.78rem; margin-right: 4px;" type="button" onclick="openRecheckRecordModal('${recordId}')" title="Recheck / Grade Score">Recheck</button>`;

    const scoreDisplay = isSpeed
      ? `${escapeHtml(r.score)} Cards`
      : isPending
      ? `-- / ${r.questions ? r.questions.length : 0}`
      : escapeHtml(r.score);
    const metricDisplay = isSpeed
      ? (r.durationSec !== undefined ? formatDurationSeconds(r.durationSec) : escapeHtml(r.percentage))
      : isPending
      ? `<span style="color: #b45309; font-weight: 800;">Ungraded</span>`
      : `<span style="color: var(--primary); font-weight: 800;">${escapeHtml(r.percentage)}</span>`;

    row.innerHTML = `
      <td><strong>${escapeHtml(r.title)}</strong> ${boardBadge}${modeBadge}${pendingBadge}</td>
      <td>${escapeHtml(r.date)}</td>
      <td>${scoreDisplay}</td>
      <td>${metricDisplay}</td>
      <td style="text-align: center; white-space: nowrap;">
        ${recheckBtnHtml}
        <button class="btn btn-danger" style="padding: 5px 10px; font-size: 0.78rem;" type="button" onclick="handleDeleteRecordClick('${recordId}', ${idx})">Delete</button>
      </td>
    `;
    tbody.appendChild(row);
  });
}

function handleDeleteRecordClick(recordId, index) {
  const modal = document.getElementById("delete-record-modal");
  if (modal) {
    pendingDeleteRecordId = recordId;
    modal.style.display = "flex";
  } else if (confirm("Are you sure you want to permanently delete this attempt record?")) {
    executeDeleteRecord(recordId, index);
  }
}

async function executeDeleteRecord(recordId) {
  let records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  records = records.filter((r) => r.id !== recordId);
  localStorage.setItem("quiz_records", JSON.stringify(records));
  currentRecordsCache = records;

  if (currentUser) {
    try {
      await sb.from("quiz_records").delete().eq("id", toCloudRowId(recordId, currentUser.id)).eq("user_id", currentUser.id);
    } catch (err) {
      console.warn("Failed to delete record from cloud:", err);
    }
  }

  await renderRecordsTable();
  updateDashboardMetrics();
}

function closeDeleteRecordModal() {
  pendingDeleteRecordId = null;
  const modal = document.getElementById("delete-record-modal");
  if (modal) modal.style.display = "none";
}

function confirmDeleteRecord() {
  if (!pendingDeleteRecordId) return;
  executeDeleteRecord(pendingDeleteRecordId);
  closeDeleteRecordModal();
}

async function clearAllRecords() {
  const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  if (records.length === 0) return;

  if (confirm("Are you sure you want to clear all quiz records on this device?")) {
    localStorage.removeItem("quiz_records");
    currentRecordsCache = [];

    if (currentUser) {
      try {
        await sb.from("quiz_records").delete().eq("user_id", currentUser.id);
      } catch (err) {
        console.warn("Failed to clear cloud records:", err);
      }
    }

    await renderRecordsTable();
    updateDashboardMetrics();
  }
}

/* --------------------------------------------------------------------------
   14. MANUAL QUIZ CREATOR & DECK EDITOR (SUPPORTS SLOW & SPEED MODES)
   -------------------------------------------------------------------------- */
function openUploadWithMode(defaultMode = "slow") {
  switchView("upload");
  const modeSel = document.getElementById("quiz-deck-mode-select");
  if (modeSel) modeSel.value = defaultMode === "speed" ? "speed" : "slow";
}

function openBuilderWithMode(defaultMode = "slow") {
  switchView("create");
  const modeSel = document.getElementById("create-quiz-deck-mode");
  if (modeSel) {
    modeSel.value = defaultMode === "speed" ? "speed" : "slow";
    onBuilderDeckModeChange("create", modeSel.value);
  }
}

function initManualCreator() {
  populateEditQuizDropdown();
  startFreshQuizCreation();
}

function populateEditQuizDropdown() {
  const dropdown = document.getElementById("select-edit-quiz");
  if (!dropdown) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  dropdown.innerHTML = `<option value="">-- Choose a quiz to load --</option>`;

  stored
    .filter((quiz) => quiz.isActive !== false)
    .forEach((quiz) => {
      const opt = document.createElement("option");
      opt.value = quiz.id;
      const prefix = quiz.deckMode === "speed" ? "⚡ " : "";
      opt.innerText = `${prefix}${quiz.title} (${quiz.totalQuestions} items)`;
      dropdown.appendChild(opt);
    });
}

function onBuilderDeckModeChange(prefix, modeValue) {
  const containerId = prefix === "create" ? "creator-questions-container" : "editor-questions-container";
  const container = document.getElementById(containerId);
  if (!container) return;

  const isSpeed = modeValue === "speed";
  container.querySelectorAll(".create-question-card").forEach((card, idx) => {
    card.classList.toggle("is-speed-card", isSpeed);
    const headerStrong = card.querySelector(".create-card-header strong");
    if (headerStrong) {
      headerStrong.innerText = isSpeed ? `Card ${idx + 1}` : `Question ${idx + 1}`;
    }
    const promptInput = card.querySelector(".q-input-prompt");
    if (promptInput) {
      promptInput.placeholder = isSpeed ? "Front of card (Recall prompt)..." : "Enter question prompt...";
    }
    const optASpan = card.querySelector('.input-with-label span[data-opt-label="a"]');
    const optAInput = card.querySelector('.opt-val[data-opt="a"]');
    if (optASpan) optASpan.innerText = isSpeed ? "Back" : "A";
    if (optAInput) optAInput.placeholder = isSpeed ? "Back of card (Correct Answer)..." : "Option A";
  });
}

function startFreshQuizCreation() {
  const titleInput = document.getElementById("create-quiz-title");
  if (titleInput) titleInput.value = "";

  const subjectInput = document.getElementById("create-quiz-subject");
  if (subjectInput) subjectInput.value = "General";

  const modeSelect = document.getElementById("create-quiz-deck-mode");
  if (modeSelect) modeSelect.value = "slow";

  const container = document.getElementById("creator-questions-container");
  if (container) {
    container.innerHTML = "";
    addQuestionBlock("creator-questions-container");
  }
}

function loadQuizForEditing(quizId) {
  const editArea = document.getElementById("edit-editor-area");
  if (!quizId) {
    if (editArea) editArea.style.display = "none";
    return;
  }

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const quiz = stored.find((q) => q.id === quizId);
  if (!quiz) return;

  const deckMode = quiz.deckMode === "speed" ? "speed" : "slow";
  document.getElementById("editing-quiz-id").value = quiz.id;
  document.getElementById("edit-quiz-title").value = quiz.title;
  document.getElementById("edit-quiz-subject").value = quiz.subject || "General";

  const modeSelect = document.getElementById("edit-quiz-deck-mode");
  if (modeSelect) modeSelect.value = deckMode;

  const container = document.getElementById("editor-questions-container");
  container.innerHTML = "";
  quiz.questions.forEach((q) => {
    addQuestionBlock("editor-questions-container", {
      question: q.question,
      options: q.options,
      answer: q.answer,
      explanation: q.explanation,
    });
  });

  onBuilderDeckModeChange("edit", deckMode);
  if (editArea) editArea.style.display = "block";
}

function addQuestionBlock(targetContainerId, data = null) {
  const container = document.getElementById(targetContainerId);
  if (!container) return;

  const isCreate = targetContainerId === "creator-questions-container";
  const currentMode = document.getElementById(isCreate ? "create-quiz-deck-mode" : "edit-quiz-deck-mode")?.value || "slow";
  const isSpeed = currentMode === "speed";

  const block = document.createElement("div");
  block.className = "create-question-card" + (isSpeed ? " is-speed-card" : "");

  const promptVal = data ? data.question : "";
  const expVal = data ? (data.explanation || "") : "";
  const optA = data?.options?.[0]?.text || "";
  const optB = data?.options?.[1]?.text || "";
  const optC = data?.options?.[2]?.text || "";
  const optD = data?.options?.[3]?.text || "";
  const correctOpt = data ? (data.answer || "a") : "a";

  block.innerHTML = `
    <div class="create-card-header">
      <strong>${isSpeed ? "Card" : "Question"}</strong>
      <button type="button" class="btn btn-danger" style="padding: 4px 12px; font-size: 0.78rem;" onclick="this.closest('.create-question-card').remove(); renumberQuestionBlocks('${targetContainerId}')">Remove</button>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <input type="text" class="q-input-prompt" placeholder="${isSpeed ? "Front of card (Recall prompt)..." : "Enter question prompt..."}" value="${promptVal.replace(/"/g, "&quot;")}" />
    </div>
    <div class="options-input-grid">
      <div class="input-with-label"><span data-opt-label="a">${isSpeed ? "Back" : "A"}</span><input type="text" class="opt-val" data-opt="a" placeholder="${isSpeed ? "Back of card (Correct Answer)..." : "Option A"}" value="${optA.replace(/"/g, "&quot;")}" /></div>
      <div class="input-with-label speed-hide-opt"><span data-opt-label="b">B</span><input type="text" class="opt-val" data-opt="b" placeholder="Option B" value="${optB.replace(/"/g, "&quot;")}" /></div>
      <div class="input-with-label speed-hide-opt"><span data-opt-label="c">C</span><input type="text" class="opt-val" data-opt="c" placeholder="Option C" value="${optC.replace(/"/g, "&quot;")}" /></div>
      <div class="input-with-label speed-hide-opt"><span data-opt-label="d">D</span><input type="text" class="opt-val" data-opt="d" placeholder="Option D" value="${optD.replace(/"/g, "&quot;")}" /></div>
    </div>
    <div class="builder-bottom-meta-grid" style="display: grid; grid-template-columns: 160px 1fr; gap: 14px; align-items: start; margin-top: 14px;">
      <div class="form-group speed-hide-correct-wrap" style="margin-bottom: 0;">
        <label>Correct Answer</label>
        <select class="correct-opt-select" style="padding: 10px 14px; border-radius: var(--radius-input);">
          <option value="a" ${correctOpt === "a" ? "selected" : ""}>Option A</option>
          <option value="b" ${correctOpt === "b" ? "selected" : ""}>Option B</option>
          <option value="c" ${correctOpt === "c" ? "selected" : ""}>Option C</option>
          <option value="d" ${correctOpt === "d" ? "selected" : ""}>Option D</option>
        </select>
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label>Rationale (Optional)</label>
        <input type="text" class="q-input-explanation" placeholder="Rationale explanation..." value="${expVal.replace(/"/g, "&quot;")}" />
      </div>
    </div>
  `;

  container.appendChild(block);
  renumberQuestionBlocks(targetContainerId);
}

function renumberQuestionBlocks(targetContainerId) {
  const container = document.getElementById(targetContainerId);
  if (!container) return;
  const isCreate = targetContainerId === "creator-questions-container";
  const currentMode = document.getElementById(isCreate ? "create-quiz-deck-mode" : "edit-quiz-deck-mode")?.value || "slow";
  const labelPrefix = currentMode === "speed" ? "Card" : "Question";

  container.querySelectorAll(".create-question-card").forEach((card, index) => {
    const headerTitle = card.querySelector(".create-card-header strong");
    if (headerTitle) headerTitle.innerText = `${labelPrefix} ${index + 1}`;
  });
}

async function saveManualQuiz(mode = "create") {
  const isCreate = mode === "create";
  const prefix = isCreate ? "create" : "edit";
  const containerId = isCreate ? "creator-questions-container" : "editor-questions-container";
  const statusBoxId = `${prefix}-status`;

  const title = (document.getElementById(`${prefix}-quiz-title`)?.value || "").trim() || "Untitled Quiz";
  const subject = (document.getElementById(`${prefix}-quiz-subject`)?.value || "").trim() || "General";
  const deckMode = document.getElementById(`${prefix}-quiz-deck-mode`)?.value === "speed" ? "speed" : "slow";
  const isSpeed = deckMode === "speed";
  const editingId = isCreate ? null : document.getElementById("editing-quiz-id").value;

  const container = document.getElementById(containerId);
  const cards = container ? container.querySelectorAll(".create-question-card") : [];

  if (cards.length === 0) {
    showStatus(statusBoxId, "Please add at least one item before saving.", "error");
    return;
  }

  const parsedQuestions = [];
  let hasIncomplete = false;

  cards.forEach((card, index) => {
    const prompt = card.querySelector(".q-input-prompt").value.trim();
    const optInputs = card.querySelectorAll(".opt-val");
    const correctOpt = isSpeed ? "a" : card.querySelector(".correct-opt-select").value;
    const explanation = card.querySelector(".q-input-explanation").value.trim();

    if (!prompt) hasIncomplete = true;
    const options = [];

    if (isSpeed) {
      const backInput = card.querySelector('.opt-val[data-opt="a"]');
      const backVal = backInput ? backInput.value.trim() : "";
      if (!backVal) hasIncomplete = true;
      options.push({ letter: "a", text: backVal });
    } else {
      optInputs.forEach((input) => {
        const val = input.value.trim();
        if (!val) hasIncomplete = true;
        options.push({ letter: input.getAttribute("data-opt"), text: val });
      });
    }

    parsedQuestions.push({
      id: index + 1,
      question: prompt,
      options: options,
      answer: correctOpt,
      explanation: explanation,
    });
  });

  if (hasIncomplete) {
    showStatus(
      statusBoxId,
      isSpeed
        ? "Please fill in both the Front prompt and Back answer for every card."
        : "Please fill in all question prompts and all 4 choices.",
      "error"
    );
    return;
  }

  const quizObj = {
    id: editingId || ("quiz_" + Date.now()),
    title: title,
    subject: subject,
    deckMode: deckMode,
    sortOrder: (cachedDecks || []).length,
    uploadedAt: new Date().toISOString().split("T")[0],
    totalQuestions: parsedQuestions.length,
    questions: parsedQuestions,
  };

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  if (editingId) {
    const idx = stored.findIndex((q) => q.id === editingId);
    if (idx !== -1) stored[idx] = quizObj;
  } else {
    stored.unshift(quizObj);
  }
  localStorage.setItem("quizzes", JSON.stringify(stored));

  populateEditQuizDropdown();
  await renderQuizList();
  updateDashboardMetrics();

  if (isCreate) {
    startFreshQuizCreation();
    switchView(isSpeed ? "speed-test" : "take");
  } else {
    showStatus(statusBoxId, "Changes saved successfully!", "success");
    setTimeout(() => {
      const box = document.getElementById(statusBoxId);
      if (box) box.style.display = "none";
    }, 3000);
  }
}

/* --------------------------------------------------------------------------
   15. FILE UPLOAD & AI TEXT PARSING ENGINE
   -------------------------------------------------------------------------- */
async function handleFileUpload(e) {
  const file = e.target.files[0];
  if (!file) return;

  const ext = file.name.split(".").pop().toLowerCase();
  const titleInput = document.getElementById("quiz-title-input");
  if (!titleInput.value.trim()) titleInput.value = file.name.replace(/\.[^/.]+$/, "");

  showStatus("upload-status", "Reading file: " + file.name, "success");

  try {
    if (ext === "docx") {
      const arrayBuffer = await file.arrayBuffer();
      const result = await mammoth.extractRawText({ arrayBuffer: arrayBuffer });
      document.getElementById("raw-paste").value = result.value;
    } else if (["txt", "json", "csv"].includes(ext)) {
      document.getElementById("raw-paste").value = await file.text();
    }
    processAndLoadQuiz();
  } catch (err) {
    showStatus("upload-status", "Error reading file: " + err.message, "error");
  }
}

function parseFormattedText(rawText) {
  if (!rawText || !rawText.trim()) return [];

  const cleanedText = rawText.replace(/\\([.\-\)])/g, "$1");
  const lines = cleanedText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);

  let splitIndex = -1;
  const answerSectionHeaderRegex = /^(?:answer\s*keys?|answers?|solutions?|correct\s*answers?|rationales?)\b[\s\:\-\=]*$/i;

  for (let i = 0; i < lines.length; i++) {
    if (answerSectionHeaderRegex.test(lines[i])) {
      splitIndex = i;
      break;
    }
  }

  const questionLines = splitIndex !== -1 ? lines.slice(0, splitIndex) : lines;
  const answerLines = splitIndex !== -1 ? lines.slice(splitIndex + 1) : [];

  const questions = [];
  let curQ = null;

  const qStartRegex = /^(?:q(?:uestion)?\.?|item)?\s*\(?(\d+)\)?[\.\:\-\)]\s*(.*)/i;
  const inlineAnsRegex = /^(?:correct\s*)?(?:answer|ans)\s*[\:\-\=]\s*\(?([a-e])\)?[\.\:\-\)]?\s*(.*)/i;
  const inlineExpRegex = /^(?:rationale|explanation|reason)\s*[\:\-\=]\s*(.*)/i;

  for (let line of questionLines) {
    const qMatch = line.match(qStartRegex);
    const inlineAnsMatch = line.match(inlineAnsRegex);
    const inlineExpMatch = line.match(inlineExpRegex);

    if (qMatch && !inlineAnsMatch && !inlineExpMatch) {
      if (curQ) questions.push(curQ);
      curQ = {
        id: parseInt(qMatch[1], 10),
        question: qMatch[2] ? qMatch[2].trim() : "",
        options: [],
        answer: "",
        explanation: "",
      };
    } else if (inlineAnsMatch && curQ) {
      curQ.answer = inlineAnsMatch[1].toLowerCase();
      if (inlineAnsMatch[2]) {
        curQ.explanation = inlineAnsMatch[2].replace(/^(?:explanation|rationale)\s*[\:\-\=]\s*/i, "").trim();
      }
    } else if (inlineExpMatch && curQ) {
      curQ.explanation = inlineExpMatch[1].trim();
    } else if (curQ) {
      const inlineMatches = [...line.matchAll(/(?:^|\s+)(?:option\s*)?\(?([a-e])\)?[\.\:\-\)\]]\s*([^\s].*?)(?=(?:\s+(?:option\s*)?\(?[a-e]\)?[\.\:\-\)\]])|$)/gi)];

      if (inlineMatches.length > 0 && curQ.options.length === 0) {
        inlineMatches.forEach((m) => {
          if (curQ.options.length < 5) {
            curQ.options.push({
              letter: m[1].toLowerCase(),
              text: m[2].trim(),
            });
          }
        });
      } else {
        const singleOptMatch = line.match(/^(?:option\s*)?\(?([a-e])\)?[\.\:\-\)\]]\s*(.+)/i);
        if (singleOptMatch && curQ.options.length < 5) {
          curQ.options.push({
            letter: singleOptMatch[1].toLowerCase(),
            text: singleOptMatch[2].trim(),
          });
        } else if (curQ.options.length === 0) {
          curQ.question = curQ.question ? `${curQ.question} ${line}` : line;
        } else {
          const lastOpt = curQ.options[curQ.options.length - 1];
          lastOpt.text += " " + line;
        }
      }
    }
  }
  if (curQ) questions.push(curQ);

  for (let line of answerLines) {
    const ansMatch = line.match(/^(?:q(?:uestion)?\.?|item)?\s*\(?(\d+)\)?[\.\:\-\)]\s*\(?([a-e])\)?[\.\:\-\)]?\s*(.*)/i);
    if (ansMatch) {
      const num = parseInt(ansMatch[1], 10);
      const qObj = questions.find((q) => q.id === num);
      if (qObj) {
        if (ansMatch[2]) qObj.answer = ansMatch[2].toLowerCase();
        if (ansMatch[3]) {
          qObj.explanation = ansMatch[3].replace(/^(?:explanation|rationale)\s*[\:\-\=]\s*/i, "").trim();
        }
      }
    }
  }

  return questions.map((q, index) => ({
    ...q,
    id: index + 1,
  }));
}

function parseJSON(text) {
  const data = JSON.parse(text);
  const items = Array.isArray(data) ? data : data.questions;
  return items.map((q, idx) => ({
    id: idx + 1,
    question: q.question,
    options: Array.isArray(q.options)
      ? q.options.map((opt, i) => ({ letter: String.fromCharCode(97 + i), text: opt }))
      : [],
    answer: (q.answer || "").toLowerCase(),
    explanation: q.explanation || q.rationale || "",
  }));
}

async function processAndLoadQuiz() {
  const text = document.getElementById("raw-paste").value.trim();
  const title = document.getElementById("quiz-title-input").value.trim();
  const subject = (document.getElementById("quiz-subject-input")?.value || "").trim();
  const deckMode = document.getElementById("quiz-deck-mode-select")?.value === "speed" ? "speed" : "slow";

  if (!title) {
    showStatus("upload-status", "Please enter a Quiz Title before adding.", "error");
    document.getElementById("quiz-title-input")?.focus();
    return;
  }

  if (!subject) {
    showStatus("upload-status", "Please enter a Subject / Category before adding.", "error");
    document.getElementById("quiz-subject-input")?.focus();
    return;
  }

  if (!text) {
    showStatus("upload-status", "Please paste content or upload a valid quiz file.", "error");
    document.getElementById("raw-paste")?.focus();
    return;
  }

  let parsedQuestions = [];
  try {
    parsedQuestions = (text.startsWith("{") || text.startsWith("[")) ? parseJSON(text) : parseFormattedText(text);
    if (parsedQuestions.length === 0) {
      showStatus("upload-status", "No valid questions detected. Verify numbering format.", "error");
      return;
    }

    const quizRecord = {
      id: "quiz_" + Date.now(),
      title: title,
      subject: subject,
      deckMode: deckMode,
      sortOrder: (cachedDecks || []).length,
      uploadedAt: new Date().toISOString().split("T")[0],
      totalQuestions: parsedQuestions.length,
      questions: parsedQuestions,
    };

    const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
    stored.unshift(quizRecord);
    localStorage.setItem("quizzes", JSON.stringify(stored));

    clearUploadForm();
    await renderQuizList();
    updateDashboardMetrics();

    if (deckMode === "speed") {
      switchView("speed-test");
      openSpeedLaunchModal(quizRecord.id);
    } else {
      switchView("take");
      startQuizSession(quizRecord, "device");
    }
  } catch (err) {
    showStatus("upload-status", "Parsing failed: " + err.message, "error");
  }
}

function populateUploadSubjectDatalist() {
  const datalist = document.getElementById("available-subjects-list");
  if (!datalist) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const uniqueSubjects = Array.from(
    new Set(
      stored
        .filter((q) => q.isActive !== false && q.subject)
        .map((q) => q.subject.trim())
    )
  ).sort((a, b) => a.localeCompare(b));

  datalist.innerHTML = uniqueSubjects
    .map((subj) => `<option value="${escapeHtml(subj)}"></option>`)
    .join("");
}

function clearUploadForm() {
  document.getElementById("raw-paste").value = "";
  document.getElementById("quiz-title-input").value = "";
  document.getElementById("file-input").value = "";
  const box = document.getElementById("upload-status");
  if (box) box.style.display = "none";
  const subjectInput = document.getElementById("quiz-subject-input");
  if (subjectInput) subjectInput.value = "";
}

/* --------------------------------------------------------------------------
   16. OFFLINE BACKUP (JSON IMPORT/EXPORT) & PDF PRINT EXPORT
   -------------------------------------------------------------------------- */
function safeLocalStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (err) {
    if (err && (err.name === "QuotaExceededError" || err.code === 22 || err.code === 1014)) {
      throw new Error(
        `Browser storage limit (~5 MB) exceeded while saving "${key}". Try restoring via Overwrite instead of Merge, deleting unused decks, or clearing browser cache.`
      );
    }
    throw err;
  }
}

function getLocalStorageUsageStats() {
  const raw = window.__rawLocalStorage;
  let totalChars = 0;
  const keys = Object.keys(window.localStorage);

  keys.forEach((k) => {
    const val = raw ? raw.getItem(k) : window.localStorage.getItem(k);
    if (val) totalChars += k.length + val.length;
  });

  const usedKB = (totalChars * 2) / 1024;
  const usedMB = usedKB / 1024;
  return {
    keyCount: keys.length,
    usedKB: Math.round(usedKB),
    usedMB: usedMB.toFixed(2),
    pctOf5MB: Math.min(100, Math.round((usedMB / 5) * 100)),
  };
}

function updateStorageUsageDisplay() {
  const label = document.getElementById("local-storage-usage-label");
  if (!label) return;
  const stats = getLocalStorageUsageStats();
  label.innerText = `${stats.usedMB} MB / 5.00 MB (${stats.pctOf5MB}%)`;
  label.style.color = stats.pctOf5MB >= 80 ? "var(--red)" : "var(--text-muted)";
}

function openDataSyncModal() {
  updateStorageUsageDisplay();
  const modal = document.getElementById("data-sync-modal");
  if (modal) modal.style.display = "flex";
}

async function clearCurrentWorkspaceStorage() {
  const who = currentUser ? currentUser.email || "current account" : "Guest workspace";
  if (
    !confirm(
      `Clear all locally cached decks, attempt records, and mistake bank for ${who}?\n\n(Your Supabase cloud data will NOT be deleted.)`
    )
  ) {
    return;
  }

  MULTI_USER_AUTH_CONFIG.scopedKeys.forEach((baseKey) => {
    localStorage.removeItem(baseKey);
  });

  cachedDecks = [];
  currentRecordsCache = [];
  currentActiveAttemptRecord = null;

  await renderQuizList();
  await renderRecordsTable();
  populateEditQuizDropdown();
  populateUploadSubjectDatalist();
  renderWeakSpotsBanner();
  updateDashboardMetrics();
  updateStorageUsageDisplay();

  alert(`✅ Local storage cleared for ${who}.`);
}

async function clearAllBrowserStorage() {
  const stats = getLocalStorageUsageStats();
  if (
    !confirm(
      `Clear ALL QuizHub local cache across all accounts (${stats.usedMB} MB across ${stats.keyCount} keys)?\n\nThis frees up the full 5 MB browser quota without deleting your Supabase cloud backups.`
    )
  ) {
    return;
  }

  const raw = window.__rawLocalStorage;
  const allKeys = Object.keys(window.localStorage);

  allKeys.forEach((k) => {
    if (k.startsWith("sb-") && k.endsWith("-auth-token")) return;
    if (raw) {
      raw.removeItem(k);
    } else {
      window.localStorage.removeItem(k);
    }
  });

  cachedDecks = [];
  currentRecordsCache = [];
  currentActiveAttemptRecord = null;

  await renderQuizList();
  await renderRecordsTable();
  populateEditQuizDropdown();
  populateUploadSubjectDatalist();
  renderWeakSpotsBanner();
  updateDashboardMetrics();
  updateStorageUsageDisplay();

  alert("✅ All local QuizHub cache cleared! You now have full browser storage space available.");
}

function exportDataBackup() {
  try {
    const rawQuizzes = JSON.parse(localStorage.getItem("quizzes") || "[]").filter((deck) => deck.isActive !== false);
    const rawRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    const rawMistakeBank = JSON.parse(localStorage.getItem("quiz_mistake_bank") || "{}");

    const now = new Date();
    const formattedDate = now.toISOString().split("T")[0];
    const formattedTime = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

    const backupMetadata = {
      backup_summary: {
        app_name: "QuizHub",
        version: "2.5",
        created_date: formattedDate,
        created_time: formattedTime,
        created_timestamp_iso: now.toISOString(),
        total_quizzes: rawQuizzes.length,
        total_attempt_records: rawRecords.length,
        total_tracked_mistakes: Object.keys(rawMistakeBank).length,
        user_account: currentUser ? currentUser.email || currentUser.id : "Local / Guest",
      },
    };

    const sanitizedQuizzes = rawQuizzes.map((deck, idx) => ({
      id: String(deck.id || `quiz_${Date.now()}_${idx}`),
      title: String(deck.title || "Untitled Assessment").trim(),
      subject: String(deck.subject || "General").trim(),
      deckMode: deck.deckMode === "speed" ? "speed" : "slow",
      colorAccent: deck.colorAccent || "#2563eb",
      sortOrder: Number.isInteger(deck.sortOrder) ? deck.sortOrder : idx,
      uploadedAt: deck.uploadedAt || formattedDate,
      totalQuestions: Number(deck.totalQuestions) || (deck.questions ? deck.questions.length : 0),
      questions: Array.isArray(deck.questions)
        ? deck.questions.map((q, qIdx) => ({
            id: Number(q.id) || qIdx + 1,
            question: String(q.question || "").trim(),
            options: Array.isArray(q.options)
              ? q.options.map((opt) => ({
                  letter: String(opt.letter || "").toLowerCase().trim(),
                  text: String(opt.text || "").trim(),
                }))
              : [],
            answer: String(q.answer || "").toLowerCase().trim(),
            explanation: String(q.explanation || q.rationale || "").trim(),
          }))
        : [],
    }));

    const sanitizedRecords = rawRecords.map((rec, idx) => {
      const rawFlags = rec.flaggedIndices || rec.flagged_indices || [];
      const rawMistakes = rec.mistakenIndices || rec.mistaken_indices || [];

      return {
        id: String(rec.id || `rec_${Date.now()}_${idx}`),
        deckId: rec.deckId || null,
        title: String(rec.title || "Untitled Attempt").trim(),
        subject: rec.subject || "General",
        isBoardExam: !!rec.isBoardExam,
        boardExamScope: rec.boardExamScope || null,
        isPendingRecheck: !!rec.isPendingRecheck,
        date: rec.date || formattedDate,
        score: String(rec.score || "0 / 0"),
        percentage: String(rec.percentage || "0%"),
        ...(rec.durationSec !== undefined ? { durationSec: Number(rec.durationSec) } : {}),
        mode: rec.mode === "paper" ? "paper" : rec.mode === "speed" ? "speed" : "device",
        mistakesCount: Number.isInteger(rec.mistakesCount) ? rec.mistakesCount : Number(rec.mistakes_count) || rawMistakes.length,
        mistakenIndices: Array.from(new Set(rawMistakes.map((n) => Number(n)))),
        flaggedIndices: Array.from(new Set(rawFlags.map((n) => Number(n)))),
        questions: Array.isArray(rec.questions) ? rec.questions : [],
        userAnswers: typeof rec.userAnswers === "object" && rec.userAnswers !== null ? rec.userAnswers : rec.user_answers || {},
      };
    });

    const backupEnvelope = {
      ...backupMetadata,
      quizzes: sanitizedQuizzes,
      quiz_records: sanitizedRecords,
      quiz_mistake_bank: rawMistakeBank,
      quiz_subject_colors: getSubjectColorsMap(),
    };

    const blob = new Blob([JSON.stringify(backupEnvelope, null, 2)], { type: "application/json" });
    const downloadUrl = URL.createObjectURL(blob);
    const downloadAnchor = document.createElement("a");
    downloadAnchor.href = downloadUrl;
    downloadAnchor.download = `QuizHub_Backup_${formattedDate}.json`;
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();

    setTimeout(() => {
      document.body.removeChild(downloadAnchor);
      URL.revokeObjectURL(downloadUrl);
    }, 150);
  } catch (err) {
    console.error("Export error:", err);
    alert("Export failed: " + err.message);
  }
}

function triggerImportFileInput() {
  const input = document.getElementById("backup-file-input");
  if (input) {
    input.value = "";
    input.click();
  }
}

function handleBackupFileSelect(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async function (e) {
    try {
      let importedData;
      try {
        importedData = JSON.parse(e.target.result);
      } catch {
        throw new Error("The selected file is not valid JSON.");
      }

      const rawQuizzes = Array.isArray(importedData.quizzes)
        ? importedData.quizzes
        : Array.isArray(importedData)
        ? importedData
        : [];
      const rawRecords = Array.isArray(importedData.quiz_records)
        ? importedData.quiz_records
        : Array.isArray(importedData.records)
        ? importedData.records
        : [];
      const rawMistakes = typeof importedData.quiz_mistake_bank === "object" && importedData.quiz_mistake_bank !== null
        ? importedData.quiz_mistake_bank
        : {};
      const rawSubjectColors = typeof importedData.quiz_subject_colors === "object" && importedData.quiz_subject_colors !== null
        ? importedData.quiz_subject_colors
        : {};

      if (rawQuizzes.length === 0 && rawRecords.length === 0 && Object.keys(rawMistakes).length === 0) {
        alert("Import aborted: No valid quiz data found in this backup file.");
        return;
      }

      const shouldOverwrite = confirm(
        `📦 Backup Found:\n` +
        `• Decks: ${rawQuizzes.length}\n` +
        `• Attempt Records: ${rawRecords.length}\n` +
        `• Tracked Mistakes: ${Object.keys(rawMistakes).length}\n` +
        `• Subject Themes: ${Object.keys(rawSubjectColors).length}\n\n` +
        `Do you want to REPLACE your current local data?\n\n` +
        `• Click [OK] to Overwrite current data.\n` +
        `• Click [Cancel] to MERGE with existing data.`
      );

      const cleanQuizzes = rawQuizzes
        .filter((d) => d.isActive !== false)
        .map((d, i) => ({
          id: String(d.id || `quiz_${Date.now()}_${i}`),
          title: String(d.title || "Untitled Assessment").trim(),
          subject: String(d.subject || "General").trim(),
          deckMode: d.deckMode === "speed" ? "speed" : "slow",
          sortOrder: d.sortOrder ?? i,
          uploadedAt: d.uploadedAt || new Date().toISOString().split("T")[0],
          totalQuestions: d.totalQuestions || (d.questions ? d.questions.length : 0),
          questions: Array.isArray(d.questions) ? d.questions : [],
          isActive: true,
        }));

      const cleanRecords = rawRecords.map((r, i) => {
        const rawFlags = r.flaggedIndices || r.flagged_indices || [];
        const rawItemMistakes = r.mistakenIndices || r.mistaken_indices || [];
        return {
          id: String(r.id || `rec_${Date.now()}_${i}`),
          deckId: r.deckId || null,
          title: String(r.title || "Untitled Attempt").trim(),
          subject: r.subject || "General",
          isBoardExam: !!r.isBoardExam,
          boardExamScope: r.boardExamScope || null,
          isPendingRecheck: !!r.isPendingRecheck || r.percentage === "Pending",
          date: r.date || new Date().toISOString().split("T")[0],
          score: String(r.score || "0 / 0"),
          percentage: String(r.percentage || "0%"),
          ...(r.durationSec !== undefined ? { durationSec: Number(r.durationSec) } : {}),
          mode: r.mode === "paper" ? "paper" : r.mode === "speed" ? "speed" : "device",
          mistakesCount: r.mistakesCount ?? r.mistakes_count ?? rawItemMistakes.length,
          mistakenIndices: Array.from(new Set(rawItemMistakes.map((n) => Number(n)))),
          flaggedIndices: Array.from(new Set(rawFlags.map((n) => Number(n)))),
          questions: Array.isArray(r.questions) ? r.questions : [],
          userAnswers: r.userAnswers || r.user_answers || {},
        };
      });

      if (shouldOverwrite) {
        safeLocalStorageSet("quizzes", JSON.stringify(cleanQuizzes));
        safeLocalStorageSet("quiz_records", JSON.stringify(cleanRecords));
        safeLocalStorageSet("quiz_mistake_bank", JSON.stringify(rawMistakes));
        safeLocalStorageSet("quiz_subject_colors", JSON.stringify(rawSubjectColors));
      } else {
        const existingDecks = JSON.parse(localStorage.getItem("quizzes") || "[]");
        const existingRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
        const existingMistakes = JSON.parse(localStorage.getItem("quiz_mistake_bank") || "{}");
        const existingSubjectColors = JSON.parse(localStorage.getItem("quiz_subject_colors") || "{}");

        const mergedDecksMap = new Map();
        existingDecks.forEach((d) => mergedDecksMap.set(d.id, d));
        cleanQuizzes.forEach((d) => mergedDecksMap.set(d.id, d));

        const mergedRecordsMap = new Map();
        existingRecords.forEach((r) => mergedRecordsMap.set(r.id, r));
        cleanRecords.forEach((r) => mergedRecordsMap.set(r.id, r));

        const mergedMistakes = { ...existingMistakes, ...rawMistakes };
        const mergedSubjectColors = { ...existingSubjectColors, ...rawSubjectColors };

        safeLocalStorageSet("quizzes", JSON.stringify(Array.from(mergedDecksMap.values())));
        safeLocalStorageSet("quiz_records", JSON.stringify(Array.from(mergedRecordsMap.values())));
        safeLocalStorageSet("quiz_mistake_bank", JSON.stringify(mergedMistakes));
        safeLocalStorageSet("quiz_subject_colors", JSON.stringify(mergedSubjectColors));
      }

      await renderQuizList();
      await renderRecordsTable();
      populateEditQuizDropdown();
      renderWeakSpotsBanner();
      updateDashboardMetrics();

      if (currentUser && confirm("Restore complete! Would you like to sync the restored items to your Supabase cloud account now?")) {
        await pushLocalDataToSupabase();
      } else {
        alert("✅ Data successfully restored into your local browser workspace!");
      }
    } catch (err) {
      console.error("Backup restoration failed:", err);
      alert("Restore failed: " + err.message);
    } finally {
      event.target.value = "";
    }
  };
  reader.readAsText(file);
}

function exportQuizDeckToPDF(quizId) {
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const quiz = stored.find((q) => q.id === quizId);

  if (!quiz || !quiz.questions || quiz.questions.length === 0) {
    alert("Unable to export: Quiz deck contains no questions.");
    return;
  }

  const stage = document.getElementById("quiz-pdf-export-stage");
  if (!stage) return;

  const questionsHtml = quiz.questions.map((q, idx) => {
    const qNum = idx + 1;
    const optionsHtml = (q.options || []).map((opt) => `
      <div class="pdf-q-opt">
        <span class="pdf-opt-letter">${(opt.letter || "").toUpperCase()}.</span>
        <span>${escapeHtml(opt.text || "")}</span>
      </div>
    `).join("");

    return `
      <div class="pdf-q-item">
        <div class="pdf-q-prompt">${qNum}. ${escapeHtml(q.question || "")}</div>
        <div class="pdf-q-options">${optionsHtml}</div>
      </div>
    `;
  }).join("");

  const answersHtml = quiz.questions.map((q, idx) => {
    const qNum = idx + 1;
    const answerKey = (q.answer || "N/A").toUpperCase();
    const rationale = q.explanation || q.rationale || "No rationale provided.";

    return `
      <div class="pdf-ans-item">
        <span class="pdf-ans-key">${qNum}. ${answerKey}</span>
        <div class="pdf-ans-rationale">${escapeHtml(rationale)}</div>
      </div>
    `;
  }).join("");

  stage.innerHTML = `
    <div class="pdf-header">
      <div>
        <h1>${escapeHtml(quiz.title || "Quiz Assessment")}</h1>
        <div style="font-size: 0.85rem; font-weight: 700; color: #475569; margin-top: 2px;">
          Subject: ${escapeHtml(quiz.subject || "General")}
        </div>
      </div>
      <div class="pdf-meta">
        <div><strong>Total Items:</strong> ${quiz.questions.length}</div>
        <div>Date: ${new Date().toISOString().split("T")[0]}</div>
      </div>
    </div>

    <div class="pdf-questions-grid">
      ${questionsHtml}
    </div>

    <div class="pdf-answers-section">
      <div class="pdf-answers-header">Answer Key & Rationales</div>
      <div class="pdf-answers-grid">
        ${answersHtml}
      </div>
    </div>
  `;

  const originalTitle = document.title;
  document.title = `${quiz.title.replace(/[\\/:*?"<>|]/g, "_")}_Assessment`;

  window.print();

  setTimeout(() => {
    document.title = originalTitle;
    stage.innerHTML = "";
  }, 1000);
}

/* --------------------------------------------------------------------------
   17. CLOUD SYNCHRONIZATION (SUPABASE PUSH & PULL)
   -------------------------------------------------------------------------- */
function toCloudRowId(localId, userId) {
  const prefix = `${userId}__`;
  const clean = String(localId || "");
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

function fromCloudRowId(cloudId, userId) {
  const prefix = `${userId}__`;
  const raw = String(cloudId || "");
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

async function pushLocalDataToSupabase() {
  if (!currentUser) {
    openAuthModal(pushLocalDataToSupabase);
    return;
  }

  const syncButtons = document.querySelectorAll('.sidebar-footer-card button, .nav-btn[onclick*="pushLocalDataToSupabase"]');
  syncButtons.forEach((btn) => (btn.disabled = true));

  try {
    const rawQuizzes = JSON.parse(localStorage.getItem("quizzes") || "[]");
    const rawRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    const rawSubjectColors = JSON.parse(localStorage.getItem("quiz_subject_colors") || "{}");

    const hasDecks = rawQuizzes.length > 0;
    const hasRecords = rawRecords.length > 0;
    const hasColors = Object.keys(rawSubjectColors).length > 0;

    if (!hasDecks && !hasRecords && !hasColors) {
      typeof showToast === "function" ? showToast("No local data found to push.") : alert("No local data found to push.");
      return;
    }

    const decksPayload = rawQuizzes.map((d, idx) => ({
      id: toCloudRowId(d.id, currentUser.id),
      user_id: currentUser.id,
      title: d.title || "Untitled Assessment",
      subject: d.subject || "General",
      deck_mode: d.deckMode === "speed" ? "speed" : "slow",
      sort_order: Number.isInteger(d.sortOrder) ? d.sortOrder : idx,
      total_questions: Number(d.totalQuestions) || (d.questions ? d.questions.length : 0),
      questions: d.questions || [],
      uploaded_at: d.uploadedAt || new Date().toISOString(),
      is_active: d.isActive !== false,
    }));

    const recordsPayload = rawRecords.map((r) => ({
      id: toCloudRowId(r.id, currentUser.id),
      user_id: currentUser.id,
      title: r.title || "Untitled Attempt",
      date: r.date || new Date().toISOString().split("T")[0],
      score: String(r.score || "0 / 0"),
      percentage: String(r.percentage || "0%"),
      mode: r.mode === "paper" ? "paper" : r.mode === "speed" ? "speed" : "device",
      mistakes_count: Number(r.mistakesCount) || 0,
      mistaken_indices: r.mistakenIndices || [],
      flagged_indices: r.flaggedIndices || [],
      questions: r.questions || [],
      user_answers: r.userAnswers || {},
    }));

    const subjectColorsPayload = Object.keys(rawSubjectColors).map((subjectKey) => ({
      user_id: currentUser.id,
      subject: subjectKey.toLowerCase(),
      color_accent: rawSubjectColors[subjectKey],
      updated_at: new Date().toISOString(),
    }));

    if (decksPayload.length > 0) {
      const { error: deckErr } = await sb.from("quiz_decks").upsert(decksPayload, { onConflict: "id" });
      if (deckErr) throw deckErr;
    }

    if (recordsPayload.length > 0) {
      const { error: recErr } = await sb.from("quiz_records").upsert(recordsPayload, { onConflict: "id" });
      if (recErr) throw recErr;
    }

    if (subjectColorsPayload.length > 0) {
      const { error: colorErr } = await sb
        .from("quiz_subject_colors")
        .upsert(subjectColorsPayload, { onConflict: "user_id,subject" });
      if (colorErr) throw colorErr;
    }

    const summaryMsg = `Cloud sync complete!\n• Decks synced: ${decksPayload.length}\n• Attempt records synced: ${recordsPayload.length}\n• Subject themes synced: ${subjectColorsPayload.length}`;
    typeof showToast === "function" ? showToast(summaryMsg) : alert(summaryMsg);
  } catch (err) {
    console.error("Cloud push failed:", err);
    typeof showToast === "function" ? showToast("Push failed: " + err.message) : alert("Push failed: " + err.message);
  } finally {
    syncButtons.forEach((btn) => (btn.disabled = false));
  }
}

async function pullCloudDataToLocalStorage() {
  if (!currentUser) {
    openAuthModal(pullCloudDataToLocalStorage);
    return;
  }

  try {
    const [decksRes, recordsRes, colorsRes] = await Promise.all([
      sb.from("quiz_decks").select("*").eq("user_id", currentUser.id),
      sb.from("quiz_records").select("*").eq("user_id", currentUser.id),
      sb.from("quiz_subject_colors").select("*").eq("user_id", currentUser.id),
    ]);

    if (decksRes.error) throw decksRes.error;
    if (recordsRes.error) throw recordsRes.error;
    if (colorsRes.error) throw colorsRes.error;

    const cloudDecks = decksRes.data || [];
    const cloudRecords = recordsRes.data || [];
    const cloudColors = colorsRes.data || [];

    if (cloudDecks.length === 0 && cloudRecords.length === 0 && cloudColors.length === 0) {
      typeof showToast === "function"
        ? showToast("No cloud backups found for your account.")
        : alert("No cloud backups found for your account.");
      return;
    }

    const normalizedDecks = cloudDecks.map((d) => ({
      id: fromCloudRowId(d.id, currentUser.id),
      title: d.title,
      subject: d.subject,
      deckMode: d.deck_mode === "speed" ? "speed" : "slow",
      sortOrder: d.sort_order ?? 0,
      totalQuestions: d.total_questions || (d.questions ? d.questions.length : 0),
      questions: d.questions || [],
      uploadedAt: d.uploaded_at,
      isActive: d.is_active !== false,
    }));

    const normalizedRecords = cloudRecords.map((r) => {
      const title = r.title || "";
      const isBoardExam = /board exam/i.test(title);
      const isComp = /comprehensive board exam/i.test(title);
      const inferredSubject = isComp
        ? "All Subjects"
        : isBoardExam
        ? title.replace(/\s*\(pen & paper\)/i, "").replace(/\s*[—\-]\s*board exam.*/i, "").trim()
        : undefined;

      return {
        id: fromCloudRowId(r.id, currentUser.id),
        title: r.title,
        date: r.date,
        score: r.score,
        percentage: r.percentage,
        mode: r.mode || "device",
        mistakesCount: r.mistakes_count ?? 0,
        mistakenIndices: r.mistaken_indices || [],
        flaggedIndices: r.flagged_indices || [],
        questions: r.questions || [],
        userAnswers: r.user_answers || {},
        isBoardExam,
        isPendingRecheck: r.percentage === "Pending",
        boardExamScope: isBoardExam ? (isComp ? "comprehensive" : "subject") : null,
        ...(inferredSubject ? { subject: inferredSubject } : {}),
      };
    });

    const localDecks = JSON.parse(localStorage.getItem("quizzes") || "[]");
    const localRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");

    const deckMap = new Map();
    localDecks.forEach((d) => deckMap.set(d.id, d));
    normalizedDecks.forEach((d) => deckMap.set(d.id, d));

    const recordMap = new Map();
    localRecords.forEach((r) => recordMap.set(r.id, r));
    normalizedRecords.forEach((r) => recordMap.set(r.id, r));

    const localSubjectColors = JSON.parse(localStorage.getItem("quiz_subject_colors") || "{}");
    cloudColors.forEach((entry) => {
      if (entry.subject && entry.color_accent) {
        localSubjectColors[entry.subject.toLowerCase()] = entry.color_accent;
      }
    });

    localStorage.setItem("quizzes", JSON.stringify(Array.from(deckMap.values())));
    localStorage.setItem("quiz_records", JSON.stringify(Array.from(recordMap.values())));
    localStorage.setItem("quiz_subject_colors", JSON.stringify(localSubjectColors));

    await renderQuizList();
    await renderRecordsTable();
    if (typeof populateEditQuizDropdown === "function") populateEditQuizDropdown();
    updateDashboardMetrics();

    const pullSummary = `Successfully pulled from cloud!\n• Decks: ${normalizedDecks.length}\n• Attempt Records: ${normalizedRecords.length}\n• Subject Themes: ${cloudColors.length}`;
    typeof showToast === "function" ? showToast(pullSummary) : alert(pullSummary);
  } catch (err) {
    console.error("Cloud pull failed:", err);
    typeof showToast === "function"
      ? showToast("Pull failed: " + err.message)
      : alert("Pull failed: " + err.message);
  }
}

/* --------------------------------------------------------------------------
   18. DECK REPORT, COMPREHENSIVE ANALYTICS & BOARD EXAM VIEW
   -------------------------------------------------------------------------- */
function computeDeckAnalytics(deck, allRecords) {
  const cleanDeckTitle = (deck.title || "").trim().toLowerCase();

  const matchedRecords = allRecords.filter((rec) => {
    if (rec.isPendingRecheck) return false;
    if (rec.deckId && rec.deckId === deck.id) return true;
    const recCleanTitle = (rec.title || "")
      .replace(/\s*\(pen & paper\)/i, "")
      .trim()
      .toLowerCase();
    return recCleanTitle === cleanDeckTitle;
  });

  const sortedAttempts = [...matchedRecords].sort((a, b) => {
    const idTimeA = Number(String(a.id || "").replace("rec_", "")) || 0;
    const idTimeB = Number(String(b.id || "").replace("rec_", "")) || 0;
    if (idTimeA && idTimeB && a.date === b.date) return idTimeB - idTimeA;
    return new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime();
  });

  const attemptsCount = sortedAttempts.length;

  if (attemptsCount === 0) {
    return {
      deck,
      attemptsCount: 0,
      avgAccuracy: null,
      lastScoreDisplay: "Not taken",
      lastAccuracy: null,
      highestScoreDisplay: "--",
      highestAccuracy: null,
      lowestScoreDisplay: "--",
      lowestAccuracy: null,
      frequencyText: "0 attempts",
      commonMistakes: [],
      history: [],
    };
  }

  let sumPct = 0;
  let validPctCount = 0;
  let highestEntry = null;
  let lowestEntry = null;

  const parsedHistory = sortedAttempts.map((rec) => {
    let pct = NaN;
    if (rec.percentage !== undefined && rec.percentage !== null) {
      pct = parseFloat(String(rec.percentage).replace("%", ""));
    }
    if (isNaN(pct) && rec.score) {
      const m = String(rec.score).match(/(\d+)\s*\/\s*(\d+)/);
      if (m && parseInt(m[2], 10) > 0) {
        pct = Math.round((parseInt(m[1], 10) / parseInt(m[2], 10)) * 100);
      }
    }

    const safePct = isNaN(pct) ? 0 : Math.round(pct);
    sumPct += safePct;
    validPctCount++;

    const entry = {
      id: rec.id,
      date: rec.date || "Unknown",
      score: rec.score || "0 / 0",
      percentage: safePct,
      mode: rec.mode === "paper" ? "Pen & Paper" : rec.mode === "speed" ? "Speed Test" : "On Device",
      mistakesCount: rec.mistakesCount ?? (Array.isArray(rec.mistakenIndices) ? rec.mistakenIndices.length : 0),
    };

    if (!highestEntry || safePct > highestEntry.percentage) {
      highestEntry = entry;
    }
    if (!lowestEntry || safePct < lowestEntry.percentage) {
      lowestEntry = entry;
    }

    return entry;
  });

  const avgAccuracy = validPctCount > 0 ? Math.round(sumPct / validPctCount) : 0;
  const lastEntry = parsedHistory[0];

  const uniqueDates = Array.from(new Set(parsedHistory.map((h) => h.date))).sort();
  let frequencyText = `${attemptsCount} attempt${attemptsCount > 1 ? "s" : ""}`;
  if (uniqueDates.length === 1) {
    frequencyText = `${attemptsCount}x on ${uniqueDates[0]}`;
  } else if (uniqueDates.length > 1) {
    const firstDate = new Date(uniqueDates[0]);
    const latestDate = new Date(uniqueDates[uniqueDates.length - 1]);
    const spanDays = Math.max(1, Math.round((latestDate - firstDate) / (1000 * 60 * 60 * 24)) + 1);
    const perWeek = ((attemptsCount / spanDays) * 7).toFixed(1);
    frequencyText = `${attemptsCount}x in ${spanDays}d (~${perWeek}/wk)`;
  }

  const mistakeFrequencyMap = new Map();
  sortedAttempts.forEach((rec) => {
    const qList = Array.isArray(rec.questions) ? rec.questions : [];
    const mistakenIdxs = Array.isArray(rec.mistakenIndices) ? rec.mistakenIndices : [];

    mistakenIdxs.forEach((idx) => {
      const qObj = qList[idx];
      if (!qObj || !qObj.question) return;
      const cleanPrompt = String(qObj.question).replace(/^\d+[\.\)]\s*/, "").trim();
      const mapKey = cleanPrompt.toLowerCase();

      if (!mistakeFrequencyMap.has(mapKey)) {
        const correctOpt = (qObj.options || []).find(
          (o) => o.letter && qObj.answer && o.letter.toLowerCase() === qObj.answer.toLowerCase()
        );
        mistakeFrequencyMap.set(mapKey, {
          questionText: cleanPrompt,
          answerLetter: (qObj.answer || "").toUpperCase(),
          answerText: correctOpt ? correctOpt.text : "",
          missCount: 1,
        });
      } else {
        mistakeFrequencyMap.get(mapKey).missCount += 1;
      }
    });
  });

  const commonMistakes = Array.from(mistakeFrequencyMap.values()).sort(
    (a, b) => b.missCount - a.missCount
  );

  return {
    deck,
    attemptsCount,
    avgAccuracy,
    lastScoreDisplay: `${lastEntry.score} (${lastEntry.percentage}%)`,
    lastAccuracy: lastEntry.percentage,
    highestScoreDisplay: `${highestEntry.score} (${highestEntry.percentage}%)`,
    highestAccuracy: highestEntry.percentage,
    lowestScoreDisplay: `${lowestEntry.score} (${lowestEntry.percentage}%)`,
    lowestAccuracy: lowestEntry.percentage,
    frequencyText,
    commonMistakes,
    history: parsedHistory,
  };
}

function buildReportCardHTML(stats, includeHeader = false) {
  const accentColor = getSubjectColor(stats.deck.subject || "General", stats.deck.colorAccent);

  const headerHTML = includeHeader
    ? `
      <div class="segregated-deck-header">
        <div>
          <span class="subject-toggle-pill" style="background: color-mix(in srgb, ${accentColor} 14%, #ffffff); color: ${accentColor}; margin-bottom: 6px;">
            📁 ${escapeHtml(stats.deck.subject || "General")}
          </span>
          <h4 style="font-size: 1.15rem; font-weight: 800; color: var(--text-header); margin: 4px 0 2px;">
            ${escapeHtml(stats.deck.title)}
          </h4>
          <span style="font-size: 0.78rem; color: var(--text-muted); font-weight: 600;">
            ${stats.deck.totalQuestions || (stats.deck.questions ? stats.deck.questions.length : 0)} Items &bull; Added ${escapeHtml(stats.deck.uploadedAt || "N/A")}
          </span>
        </div>
        <div style="display: flex; gap: 8px;">
          <button type="button" class="btn btn-secondary" style="padding: 7px 14px; font-size: 0.8rem;" onclick="closeAllTestsAnalyticsModal(); launchQuizById('${stats.deck.id}')">
            Practice Deck
          </button>
        </div>
      </div>
    `
    : "";

  if (stats.attemptsCount === 0) {
    return `
      <div class="${includeHeader ? "segregated-deck-card" : ""}" style="${includeHeader ? `border-left: 4px solid ${accentColor};` : ""}">
        ${headerHTML}
        <div style="text-align: center; padding: 24px 16px; background: var(--surface-alt); border-radius: 14px; border: 1px dashed var(--border-subtle);">
          <p style="font-weight: 700; color: var(--text-muted); font-size: 0.9rem;">No graded test attempts recorded for this deck yet.</p>
          <button type="button" class="btn" style="margin-top: 12px; background: ${accentColor}; border-color: ${accentColor};" onclick="closeDeckReportModal(); closeAllTestsAnalyticsModal(); launchQuizById('${stats.deck.id}')">
            Take First Attempt
          </button>
        </div>
      </div>
    `;
  }

  const mistakesHTML =
    stats.commonMistakes.length === 0
      ? `<p style="font-size: 0.85rem; color: #15803d; background: #f0fdf4; border: 1px solid #bbf7d0; padding: 10px 14px; border-radius: 12px; font-weight: 700;">Zero recurring mistakes recorded across all attempts!</p>`
      : stats.commonMistakes
          .slice(0, 8)
          .map(
            (m) => `
            <div class="report-mistake-row">
              <div>
                <div class="report-mistake-text">${escapeHtml(m.questionText)}</div>
                ${
                  m.answerLetter
                    ? `<div style="font-size: 0.76rem; color: var(--text-muted); margin-top: 4px; font-weight: 600;">
                        Correct Key: <strong style="color: var(--primary);">${escapeHtml(m.answerLetter)}</strong>${m.answerText ? ` — ${escapeHtml(m.answerText)}` : ""}
                      </div>`
                    : ""
                }
              </div>
              <span class="report-mistake-count">Missed ${m.missCount}x</span>
            </div>
          `
          )
          .join("");

  const historyRowsHTML = stats.history
    .map(
      (h, i) => `
      <tr style="cursor: pointer;" onclick="closeDeckReportModal(); closeAllTestsAnalyticsModal(); openFullAttemptReview('${h.id}', 'records')">
        <td>#${stats.history.length - i}</td>
        <td>${escapeHtml(h.date)}</td>
        <td><strong>${escapeHtml(h.score)}</strong></td>
        <td><span style="font-weight: 800; color: ${accentColor};">${h.percentage}%</span></td>
        <td>${escapeHtml(h.mode)}</td>
      </tr>
    `
    )
    .join("");

  return `
    <div class="${includeHeader ? "segregated-deck-card" : ""}" style="${includeHeader ? `border-left: 4px solid ${accentColor};` : ""}">
      ${headerHTML}

      <div class="report-kpi-grid">
        <div class="report-kpi-box">
          <span class="report-kpi-label">Average Score</span>
          <span class="report-kpi-val" style="color: ${accentColor};">${stats.avgAccuracy}%</span>
          <span class="report-kpi-sub">Across ${stats.attemptsCount} attempt${stats.attemptsCount > 1 ? "s" : ""}</span>
        </div>

        <div class="report-kpi-box">
          <span class="report-kpi-label">Test Frequency</span>
          <span class="report-kpi-val" style="font-size: 1rem;">${escapeHtml(stats.frequencyText)}</span>
          <span class="report-kpi-sub">Attempt cadence</span>
        </div>

        <div class="report-kpi-box">
          <span class="report-kpi-label">Last Score</span>
          <span class="report-kpi-val">${escapeHtml(stats.lastScoreDisplay)}</span>
          <span class="report-kpi-sub">${escapeHtml(stats.history[0].date)}</span>
        </div>

        <div class="report-kpi-box">
          <span class="report-kpi-label">Highest Score</span>
          <span class="report-kpi-val" style="color: #059669;">${escapeHtml(stats.highestScoreDisplay)}</span>
          <span class="report-kpi-sub">Personal best</span>
        </div>

        <div class="report-kpi-box">
          <span class="report-kpi-label">Lowest Score</span>
          <span class="report-kpi-val" style="color: var(--red);">${escapeHtml(stats.lowestScoreDisplay)}</span>
          <span class="report-kpi-sub">Baseline floor</span>
        </div>

        <div class="report-kpi-box">
          <span class="report-kpi-label">Recurring Weak Items</span>
          <span class="report-kpi-val">${stats.commonMistakes.length}</span>
          <span class="report-kpi-sub">Unique missed questions</span>
        </div>
      </div>

      <div class="report-section-title">
        <span>Common Mistake Items</span>
        <span style="font-size: 0.72rem; font-weight: 700;">Top ${Math.min(8, stats.commonMistakes.length)} of ${stats.commonMistakes.length}</span>
      </div>
      <div>${mistakesHTML}</div>

      <div class="report-section-title">
        <span>History of Taken Test Scores</span>
        <span style="font-size: 0.72rem; font-weight: 700;">Tap row to review</span>
      </div>
      <div class="table-responsive" style="margin-top: 0;">
        <table class="report-history-table">
          <thead>
            <tr>
              <th>Run</th>
              <th>Date</th>
              <th>Score</th>
              <th>Accuracy</th>
              <th>Mode</th>
            </tr>
          </thead>
          <tbody>${historyRowsHTML}</tbody>
        </table>
      </div>
    </div>
  `;
}

function openDeckReportModal(quizId) {
  document.querySelectorAll(".card-menu-dropdown").forEach((d) => d.classList.remove("show"));

  const storedDecks = JSON.parse(localStorage.getItem("quizzes") || "[]");
  const deck = storedDecks.find((q) => q.id === quizId);
  if (!deck) return;

  const allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const stats = computeDeckAnalytics(deck, allRecords);
  const accentColor = getSubjectColor(deck.subject || "General", deck.colorAccent);

  const badgeEl = document.getElementById("deck-report-subject-badge");
  if (badgeEl) {
    badgeEl.innerText = `📁 ${deck.subject || "General"}`;
    badgeEl.style.background = `color-mix(in srgb, ${accentColor} 14%, #ffffff)`;
    badgeEl.style.color = accentColor;
  }

  const titleEl = document.getElementById("deck-report-title");
  if (titleEl) titleEl.innerText = `${deck.title} — Performance Report`;

  const subtitleEl = document.getElementById("deck-report-subtitle");
  if (subtitleEl) {
    subtitleEl.innerText = `${deck.totalQuestions || (deck.questions ? deck.questions.length : 0)} Questions • Added on ${deck.uploadedAt || "N/A"}`;
  }

  const bodyEl = document.getElementById("deck-report-body");
  if (bodyEl) {
    bodyEl.innerHTML = buildReportCardHTML(stats, false);
    bodyEl.scrollTop = 0;
  }

  const modal = document.getElementById("deck-report-modal");
  if (modal) modal.style.display = "flex";
}

function closeDeckReportModal() {
  const modal = document.getElementById("deck-report-modal");
  if (modal) modal.style.display = "none";
}

function openAllTestsAnalyticsModal() {
  closeSidebar();

  const storedDecks = JSON.parse(localStorage.getItem("quizzes") || "[]").filter(
    (d) => d.isActive !== false && d.deckMode !== "speed"
  );
  const allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");

  const searchInput = document.getElementById("analytics-modal-search");
  if (searchInput) searchInput.value = "";

  const allStats = storedDecks.map((deck) => computeDeckAnalytics(deck, allRecords));

  const testedDecks = allStats.filter((s) => s.attemptsCount > 0);
  const totalAttemptsAll = allStats.reduce((acc, s) => acc + s.attemptsCount, 0);
  const globalAvg =
    testedDecks.length > 0
      ? Math.round(testedDecks.reduce((acc, s) => acc + s.avgAccuracy, 0) / testedDecks.length)
      : 0;

  const summaryStrip = document.getElementById("all-tests-summary-strip");
  if (summaryStrip) {
    summaryStrip.innerHTML = `
      <div class="report-kpi-box">
        <span class="report-kpi-label">Active Test Decks</span>
        <span class="report-kpi-val">${storedDecks.length}</span>
        <span class="report-kpi-sub">${testedDecks.length} tested &bull; ${storedDecks.length - testedDecks.length} untested</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Total Recorded Runs</span>
        <span class="report-kpi-val">${totalAttemptsAll}</span>
        <span class="report-kpi-sub">Across all active decks</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Cross-Deck Mean</span>
        <span class="report-kpi-val" style="color: var(--primary);">${globalAvg}%</span>
        <span class="report-kpi-sub">Average accuracy per tested deck</span>
      </div>
    `;
  }

  const bodyEl = document.getElementById("all-tests-analytics-body");
  if (bodyEl) {
    if (allStats.length === 0) {
      bodyEl.innerHTML = `<p style="text-align: center; color: var(--text-muted); padding: 24px;">No active quiz decks found in your library.</p>`;
    } else {
      bodyEl.innerHTML = allStats
        .map(
          (stats) => `
          <div class="segregated-deck-wrapper" data-search="${escapeHtml((stats.deck.title + " " + (stats.deck.subject || "General")).toLowerCase())}">
            ${buildReportCardHTML(stats, true)}
          </div>
        `
        )
        .join("");
    }
    bodyEl.scrollTop = 0;
  }

  const modal = document.getElementById("all-tests-analytics-modal");
  if (modal) modal.style.display = "flex";
}

function filterAllTestsAnalytics(query) {
  const term = (query || "").toLowerCase().trim();
  const wrappers = document.querySelectorAll("#all-tests-analytics-body .segregated-deck-wrapper");
  wrappers.forEach((w) => {
    const hay = w.dataset.search || "";
    w.style.display = !term || hay.includes(term) ? "" : "none";
  });
}

function closeAllTestsAnalyticsModal() {
  const modal = document.getElementById("all-tests-analytics-modal");
  if (modal) modal.style.display = "none";
}

// --- Board Exam Dedicated View & Historical Analytics ---
function getBoardExamRecords(allRecords) {
  return (allRecords || []).filter(
    (r) => r.isBoardExam === true || /board exam/i.test(r.title || "")
  );
}

function parseRecordPct(rec) {
  if (rec.isPendingRecheck || rec.percentage === "Pending") return 0;
  let pct = NaN;
  if (rec.percentage !== undefined && rec.percentage !== null) {
    pct = parseFloat(String(rec.percentage).replace("%", ""));
  }
  if (isNaN(pct) && rec.score) {
    const m = String(rec.score).match(/(\d+)\s*\/\s*(\d+)/);
    if (m && parseInt(m[2], 10) > 0) {
      pct = Math.round((parseInt(m[1], 10) / parseInt(m[2], 10)) * 100);
    }
  }
  return isNaN(pct) ? 0 : Math.round(pct);
}

function recalculateBoardExamStats(btnEl = null) {
  try {
    const records = JSON.parse(localStorage.getItem("quiz_records") || "[]");
    let patched = false;

    records.forEach((r) => {
      const title = r.title || "";
      if (r.isBoardExam === true || /board exam/i.test(title)) {
        if (!r.isBoardExam) {
          r.isBoardExam = true;
          patched = true;
        }
        if (/comprehensive board exam/i.test(title)) {
          if (r.boardExamScope !== "comprehensive") {
            r.boardExamScope = "comprehensive";
            patched = true;
          }
          if (!r.subject) {
            r.subject = "All Subjects";
            patched = true;
          }
        } else {
          if (!r.boardExamScope) {
            r.boardExamScope = "subject";
            patched = true;
          }
          if (!r.subject || r.subject === "General") {
            const extracted = title
              .replace(/\s*\(pen & paper\)/i, "")
              .replace(/\s*[—\-]\s*board exam.*/i, "")
              .trim();
            if (extracted) {
              r.subject = extracted;
              patched = true;
            }
          }
        }
      }
    });

    if (patched) {
      localStorage.setItem("quiz_records", JSON.stringify(records));
      currentRecordsCache = records;
    }

    renderBoardExamView();
    updateDashboardMetrics();

    if (btnEl) {
      const origHtml = btnEl.innerHTML;
      btnEl.disabled = true;
      btnEl.innerHTML = `✓ Stats Updated`;
      setTimeout(() => {
        btnEl.innerHTML = origHtml;
        btnEl.disabled = false;
      }, 1400);
    }
  } catch (err) {
    console.error("Board Exam stats refresh failed:", err);
    alert("Failed to refresh stats: " + err.message);
  }
}

function renderBoardExamView() {
  const storedDecks = JSON.parse(localStorage.getItem("quizzes") || "[]").filter(
    (d) =>
      d.isActive !== false &&
      d.deckMode !== "speed" &&
      Array.isArray(d.questions) &&
      d.questions.length > 0
  );
  const allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  const boardRecords = getBoardExamRecords(allRecords);
  const gradedBoardRecords = boardRecords.filter((r) => !r.isPendingRecheck && r.percentage !== "Pending");

  const subjectsMap = {};
  storedDecks.forEach((d) => {
    const subj = d.subject || "General";
    if (!subjectsMap[subj]) subjectsMap[subj] = [];
    subjectsMap[subj].push(d);
  });

  const subjectNames = Object.keys(subjectsMap);
  const totalPoolAll = storedDecks.reduce((acc, d) => acc + d.questions.length, 0);

  // 1. Global Board Exam KPIs
  const globalKpisEl = document.getElementById("board-exam-global-kpis");
  if (globalKpisEl) {
    const totalTaken = boardRecords.length;
    const totalGraded = gradedBoardRecords.length;
    const avgAll =
      totalGraded > 0
        ? Math.round(gradedBoardRecords.reduce((acc, r) => acc + parseRecordPct(r), 0) / totalGraded)
        : 0;
    const bestRun =
      totalGraded > 0
        ? gradedBoardRecords.reduce((best, r) => (parseRecordPct(r) > parseRecordPct(best) ? r : best), gradedBoardRecords[0])
        : null;

    globalKpisEl.innerHTML = `
      <div class="report-kpi-box">
        <span class="report-kpi-label">Board Exams Taken</span>
        <span class="report-kpi-val">${totalTaken}</span>
        <span class="report-kpi-sub">${totalGraded} graded &bull; ${totalTaken - totalGraded} pending</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Board Exam Mean</span>
        <span class="report-kpi-val" style="color: var(--primary);">${avgAll}%</span>
        <span class="report-kpi-sub">Across ${totalGraded} graded run${totalGraded === 1 ? "" : "s"}</span>
      </div>
      <div class="report-kpi-box">
        <span class="report-kpi-label">Highest Board Score</span>
        <span class="report-kpi-val" style="color: #059669;">${bestRun ? `${escapeHtml(bestRun.score)} (${parseRecordPct(bestRun)}%)` : "--"}</span>
        <span class="report-kpi-sub">${bestRun ? escapeHtml(bestRun.title) : "No graded runs yet"}</span>
      </div>
    `;
  }

  // 2. Comprehensive All-Subjects Hero Card
  const compCardEl = document.getElementById("board-exam-comprehensive-card");
  if (compCardEl) {
    const compRecords = boardRecords.filter(
      (r) =>
        r.boardExamScope === "comprehensive" ||
        r.deckId === "board_exam_comprehensive_all" ||
        /comprehensive board exam/i.test(r.title || "")
    );
    const gradedComp = compRecords.filter((r) => !r.isPendingRecheck && r.percentage !== "Pending");
    const compAvg =
      gradedComp.length > 0
        ? Math.round(gradedComp.reduce((acc, r) => acc + parseRecordPct(r), 0) / gradedComp.length)
        : null;
    const compLast =
      compRecords.length === 0
        ? "Not taken"
        : compRecords[0].isPendingRecheck
        ? "Pending Recheck"
        : `${compRecords[0].score} (${parseRecordPct(compRecords[0])}%)`;
    const compHigh =
      gradedComp.length > 0
        ? `${Math.max(...gradedComp.map(parseRecordPct))}%`
        : "--";

    compCardEl.innerHTML = `
      <div class="board-exam-hero-card">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; margin-bottom: 14px;">
          <div>
            <span class="subject-toggle-pill" style="margin-bottom: 6px;">🏛️ Multi-Subject Simulation</span>
            <h4 style="font-size: 1.25rem; font-weight: 800; color: var(--text-header);">Full Comprehensive Board Exam (All Subjects)</h4>
            <p class="subtitle" style="font-size: 0.84rem;">
              Draws balanced quotas across ${subjectNames.length} subject${subjectNames.length === 1 ? "" : "s"} &bull; ${storedDecks.length} deck${storedDecks.length === 1 ? "" : "s"} &bull; ${totalPoolAll} total items
            </p>
          </div>
          <button type="button" class="btn" onclick="launchComprehensiveBoardExam()">
            🎓 Start Comprehensive Exam
          </button>
        </div>

        <div class="board-exam-mini-stats">
          <div class="board-exam-mini-box">
            <span class="report-kpi-label">Attempts</span>
            <strong style="font-size: 0.95rem;">${compRecords.length}</strong>
          </div>
          <div class="board-exam-mini-box">
            <span class="report-kpi-label">Average</span>
            <strong style="font-size: 0.95rem; color: var(--primary);">${compAvg !== null ? `${compAvg}%` : "--"}</strong>
          </div>
          <div class="board-exam-mini-box">
            <span class="report-kpi-label">Last Score</span>
            <strong style="font-size: 0.95rem;">${escapeHtml(compLast)}</strong>
          </div>
          <div class="board-exam-mini-box">
            <span class="report-kpi-label">Highest</span>
            <strong style="font-size: 0.95rem; color: #059669;">${compHigh}</strong>
          </div>
        </div>
      </div>
    `;
  }

  // 3. Individual Subject Board Exam Cards
  const subjListEl = document.getElementById("board-exam-subjects-list");
  if (subjListEl) {
    if (subjectNames.length === 0) {
      subjListEl.innerHTML = `<p style="color: var(--text-muted); font-size: 0.9rem;">No active standard subjects available in your library.</p>`;
    } else {
      subjListEl.innerHTML = `<div class="board-exam-subject-grid">${subjectNames
        .map((subjectName) => {
          const decks = subjectsMap[subjectName];
          const poolSize = decks.reduce((acc, d) => acc + d.questions.length, 0);
          const accent = getSubjectColor(subjectName);
          const subjRecs = boardRecords.filter(
            (r) =>
              (r.subject || "").trim().toLowerCase() === subjectName.trim().toLowerCase() &&
              r.boardExamScope !== "comprehensive" &&
              r.deckId !== "board_exam_comprehensive_all"
          );
          const gradedSubj = subjRecs.filter((r) => !r.isPendingRecheck && r.percentage !== "Pending");

          const avg =
            gradedSubj.length > 0
              ? Math.round(gradedSubj.reduce((acc, r) => acc + parseRecordPct(r), 0) / gradedSubj.length)
              : null;
          const lastStr =
            subjRecs.length === 0
              ? "Not taken"
              : subjRecs[0].isPendingRecheck
              ? "Pending Recheck"
              : `${subjRecs[0].score} (${parseRecordPct(subjRecs[0])}%)`;
          const highStr = gradedSubj.length > 0 ? `${Math.max(...gradedSubj.map(parseRecordPct))}%` : "--";
          const lowStr = gradedSubj.length > 0 ? `${Math.min(...gradedSubj.map(parseRecordPct))}%` : "--";

          return `
            <div class="board-exam-subject-card" style="border-left: 4px solid ${accent};">
              <div>
                <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 8px;">
                  <div>
                    <h4 style="font-size: 1.08rem; font-weight: 800; color: var(--text-header);">📁 ${escapeHtml(subjectName)}</h4>
                    <span style="font-size: 0.78rem; color: var(--text-muted); font-weight: 600;">
                      ${decks.length} Deck${decks.length > 1 ? "s" : ""} &bull; ${poolSize} Questions Pool
                    </span>
                  </div>
                  <button type="button" class="btn" style="background: ${accent}; border-color: ${accent}; padding: 7px 14px; font-size: 0.8rem;" onclick="launchSubjectBoardExam('${encodeURIComponent(subjectName)}')">
                    🎓 Take Exam
                  </button>
                </div>
              </div>

              <div class="board-exam-mini-stats">
                <div class="board-exam-mini-box">
                  <span class="report-kpi-label">Attempts</span>
                  <strong style="font-size: 0.9rem;">${subjRecs.length}</strong>
                </div>
                <div class="board-exam-mini-box">
                  <span class="report-kpi-label">Average</span>
                  <strong style="font-size: 0.9rem; color: ${accent};">${avg !== null ? `${avg}%` : "--"}</strong>
                </div>
                <div class="board-exam-mini-box">
                  <span class="report-kpi-label">Last Score</span>
                  <strong style="font-size: 0.9rem;">${escapeHtml(lastStr)}</strong>
                </div>
                <div class="board-exam-mini-box">
                  <span class="report-kpi-label">Best / Low</span>
                  <strong style="font-size: 0.9rem;">${highStr} / ${lowStr}</strong>
                </div>
              </div>
            </div>
          `;
        })
        .join("")}</div>`;
    }
  }

  // 4. Populate History Filter & Render Historical Table
  const filterSelect = document.getElementById("board-exam-history-filter");
  if (filterSelect) {
    const prevVal = filterSelect.value || "all";
    filterSelect.innerHTML =
      `<option value="all">All Board Exams (${boardRecords.length})</option>` +
      `<option value="comprehensive">Comprehensive All-Subjects</option>` +
      subjectNames
        .map((s) => `<option value="${escapeHtml(s.toLowerCase())}">${escapeHtml(s)}</option>`)
        .join("");
    if (Array.from(filterSelect.options).some((o) => o.value === prevVal)) {
      filterSelect.value = prevVal;
    }
  }

  renderBoardExamHistoryTable();
}

function renderBoardExamHistoryTable() {
  const tbody = document.getElementById("board-exam-history-body");
  if (!tbody) return;

  const allRecords = JSON.parse(localStorage.getItem("quiz_records") || "[]");
  let boardRecords = getBoardExamRecords(allRecords);

  const filterVal = (document.getElementById("board-exam-history-filter")?.value || "all").toLowerCase();
  if (filterVal === "comprehensive") {
    boardRecords = boardRecords.filter(
      (r) =>
        r.boardExamScope === "comprehensive" ||
        r.deckId === "board_exam_comprehensive_all" ||
        /comprehensive board exam/i.test(r.title || "")
    );
  } else if (filterVal !== "all") {
    boardRecords = boardRecords.filter(
      (r) => (r.subject || "").trim().toLowerCase() === filterVal
    );
  }

  if (boardRecords.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 24px;">No Board Exam attempts recorded yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = boardRecords
    .map((r, idx) => {
      const recordId = r.id || `rec_${idx}`;
      const isPending = !!r.isPendingRecheck || r.percentage === "Pending";
      const pct = parseRecordPct(r);
      const modeLabel = r.mode === "paper" ? "Pen & Paper" : "On Device";
      const pendingBadge = isPending
        ? `<span class="review-item-badge badge-pending" style="margin-left: 6px;">Pending Recheck</span>`
        : "";
      const scoreCell = isPending ? `-- / ${r.questions ? r.questions.length : 0}` : escapeHtml(r.score);
      const accCell = isPending
        ? `<span style="color: #b45309; font-weight: 800;">Ungraded</span>`
        : `<span style="color: var(--primary); font-weight: 800;">${pct}%</span>`;

      return `
        <tr onclick="if(!event.target.closest('button')) openFullAttemptReview('${recordId}', 'board-exam')">
          <td><strong>${escapeHtml(r.title)}</strong>${pendingBadge}</td>
          <td>${escapeHtml(r.date)}</td>
          <td>${scoreCell}</td>
          <td>${accCell}</td>
          <td>${modeLabel}</td>
          <td style="text-align: center; white-space: nowrap;">
            <button class="btn btn-secondary" style="padding: 5px 10px; font-size: 0.78rem; margin-right: 4px;" type="button" onclick="openRecheckRecordModal('${recordId}')" title="Recheck / Grade Score">✏️ Recheck</button>
            <button class="btn btn-danger" style="padding: 5px 10px; font-size: 0.78rem;" type="button" onclick="handleDeleteRecordClick('${recordId}', ${idx})">Delete</button>
          </td>
        </tr>
      `;
    })
    .join("");
}


/* --------------------------------------------------------------------------
   19. REAL-TIME MULTI-PLAYER ROOMS (3+ CONCURRENT PLAYERS VIA SUPABASE REALTIME)
   -------------------------------------------------------------------------- */
const MP_HANDSHAKE_TIMEOUT_MS = 15000; // 15s incomplete handshake timeout
const MP_RETRY_INTERVAL_MS = 2500;
const MP_MAX_SESSION_MS = 2 * 60 * 60 * 1000; // 2 hours hard limit

let mpSessionEpoch = 0;
let mpHandshakeTimeoutId = null;
let mpRetryIntervalId = null;
let mpTwoHourTimeoutId = null;
let mpSessionGuardIntervalId = null;
let lastMpReactionSentAt = 0;
const mpChannelRegistry = new Set();

function injectMultiPlayerStyles() {
  if (document.getElementById("quizhub-multiplayer-3plus-styles")) return;
  const styleEl = document.createElement("style");
  styleEl.id = "quizhub-multiplayer-3plus-styles";
  styleEl.textContent = `
    .mp-opt-pickers-wrap {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .mp-players-roster-strip {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      flex: 1;
    }
    .mp-leaderboard-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mp-lb-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: #ffffff;
      border: 1.5px solid var(--border-subtle);
      border-radius: 14px;
      padding: 10px 14px;
    }
    .mp-lb-row.is-self {
      border-color: var(--primary);
      background: var(--accent-mint);
    }
    .mp-lb-row.is-leader {
      border-color: #f59e0b;
      background: #fffbeb;
    }
    .mp-lb-rank {
      font-size: 0.82rem;
      font-weight: 900;
      min-width: 28px;
      color: var(--text-muted);
    }
    .mp-lb-player {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 0.92rem;
      font-weight: 700;
      color: var(--text-header);
      flex: 1;
      min-width: 0;
    }
    .mp-lb-score-box {
      text-align: right;
      flex-shrink: 0;
    }
    .mp-lb-score-main {
      font-size: 0.96rem;
      font-weight: 900;
      color: var(--text-header);
    }
    .mp-lb-score-sub {
      font-size: 0.74rem;
      font-weight: 700;
      color: var(--text-muted);
    }
  `;
  document.head.appendChild(styleEl);
}

function clearAllMultiplayerTimers() {
  if (mpHandshakeTimeoutId) {
    clearTimeout(mpHandshakeTimeoutId);
    mpHandshakeTimeoutId = null;
  }
  if (mpRetryIntervalId) {
    clearInterval(mpRetryIntervalId);
    mpRetryIntervalId = null;
  }
  if (mpTwoHourTimeoutId) {
    clearTimeout(mpTwoHourTimeoutId);
    mpTwoHourTimeoutId = null;
  }
  if (mpSessionGuardIntervalId) {
    clearInterval(mpSessionGuardIntervalId);
    mpSessionGuardIntervalId = null;
  }
}

function setMpStatusBadge(mode, text) {
  const badge = document.getElementById("mp-lobby-status-badge");
  if (!badge) return;
  badge.className = "mp-conn-pill";
  if (mode === "loading") badge.classList.add("is-loading");
  else if (mode === "live") badge.classList.add("is-live");
  else if (mode === "error") badge.classList.add("is-error");
  badge.innerText = text;
}

function loadMpProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem("quizhub_mp_profile") || "null");
    if (saved && saved.name) {
      mpState.profile = {
        name: String(saved.name).slice(0, 24),
        avatar: saved.avatar || "🦁",
      };
    } else {
      const defaultName = currentUser?.email ? currentUser.email.split("@")[0] : "Player";
      mpState.profile = { name: defaultName, avatar: "🦁" };
    }
  } catch {
    mpState.profile = { name: "Player", avatar: "🦁" };
  }
}

function saveMpProfileFromUI() {
  const nameInput = document.getElementById("mp-nickname-input");
  const activeBtn = document.querySelector("#mp-avatar-picker .mp-avatar-btn.active");
  const name = (nameInput?.value || "").trim() || "Player";
  const avatar = activeBtn?.dataset.av || mpState.profile.avatar || "🦁";
  mpState.profile = { name, avatar };
  localStorage.setItem("quizhub_mp_profile", JSON.stringify(mpState.profile));
  if (mpState.active) {
    broadcastMultiplayerProgress(false);
    updateMultiplayerHud();
  }
}

function selectMpAvatar(emoji) {
  mpState.profile.avatar = emoji;
  document.querySelectorAll("#mp-avatar-picker .mp-avatar-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.av === emoji);
  });
  saveMpProfileFromUI();
}

function initMultiplayerLobby() {
  loadMpProfile();
  renderMultiplayerLobby();

  try {
    const params = new URLSearchParams(window.location.search);
    const roomParam = (params.get("room") || "").trim().toUpperCase();
    if (roomParam) {
      const joinInput = document.getElementById("mp-join-code-input");
      if (joinInput) joinInput.value = roomParam;
      switchView("multiplayer");
    }
  } catch {
    // Ignore URL query errors
  }
}

function renderMultiplayerLobby() {
  loadMpProfile();
  const nameInput = document.getElementById("mp-nickname-input");
  if (nameInput) nameInput.value = mpState.profile.name;

  document.querySelectorAll("#mp-avatar-picker .mp-avatar-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.av === mpState.profile.avatar);
  });

  const selectEl = document.getElementById("mp-host-deck-select");
  if (!selectEl) return;

  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]").filter(
    (d) =>
      d.isActive !== false &&
      d.deckMode !== "speed" &&
      Array.isArray(d.questions) &&
      d.questions.length > 0
  );

  const totalPool = stored.reduce((acc, d) => acc + d.questions.length, 0);
  const subjects = Array.from(new Set(stored.map((d) => d.subject || "General")));

  let optionsHtml = "";
  if (totalPool > 0) {
    optionsHtml += `<option value="__COMP_BOARD__">🎓 Comprehensive Board Exam Pool (${totalPool} items)</option>`;
    subjects.forEach((subj) => {
      const subPool = stored
        .filter((d) => (d.subject || "General") === subj)
        .reduce((a, b) => a + b.questions.length, 0);
      optionsHtml += `<option value="__SUBJ_BOARD__:${encodeURIComponent(subj)}">📁 ${escapeHtml(subj)} — Board Pool (${subPool} items)</option>`;
    });
  }

  stored.forEach((d) => {
    optionsHtml += `<option value="${escapeHtml(d.id)}">📚 ${escapeHtml(d.title)} (${d.questions.length} Qs)</option>`;
  });

  if (!optionsHtml) {
    optionsHtml = `<option value="">No standard decks available</option>`;
  }

  selectEl.innerHTML = optionsHtml;
  onMpHostDeckChange();
}

function getSelectedMpHostPool() {
  const val = document.getElementById("mp-host-deck-select")?.value || "";
  const stored = JSON.parse(localStorage.getItem("quizzes") || "[]").filter(
    (d) =>
      d.isActive !== false &&
      d.deckMode !== "speed" &&
      Array.isArray(d.questions) &&
      d.questions.length > 0
  );

  if (!val) return null;

  if (val === "__COMP_BOARD__") {
    const pool = stored.reduce((a, b) => a + b.questions.length, 0);
    return {
      id: "mp_comp_board",
      title: "Multiplayer: Comprehensive Exam",
      subject: "All Subjects",
      isBoardExam: true,
      boardExamScope: "comprehensive",
      sourceDecks: stored,
      questions: stored.flatMap((d) => d.questions),
      totalAvailable: pool,
    };
  }

  if (val.startsWith("__SUBJ_BOARD__:")) {
    const subj = decodeURIComponent(val.replace("__SUBJ_BOARD__:", ""));
    const subDecks = stored.filter((d) => (d.subject || "General") === subj);
    const pool = subDecks.reduce((a, b) => a + b.questions.length, 0);
    return {
      id: "mp_subj_board_" + subj.toLowerCase().replace(/\s+/g, "_"),
      title: `Multiplayer: ${subj} Exam`,
      subject: subj,
      isBoardExam: true,
      boardExamScope: "subject",
      sourceDecks: subDecks,
      questions: subDecks.flatMap((d) => d.questions),
      totalAvailable: pool,
    };
  }

  const deck = stored.find((d) => d.id === val);
  if (!deck) return null;
  return {
    ...deck,
    totalAvailable: deck.questions.length,
  };
}

function onMpHostDeckChange() {
  const pool = getSelectedMpHostPool();
  const countInput = document.getElementById("mp-host-count-input");
  const hintEl = document.getElementById("mp-host-max-hint");
  if (!countInput) return;

  const maxAvail = pool ? Math.max(1, pool.totalAvailable) : 1;
  countInput.max = maxAvail;
  const defVal = Math.min(maxAvail, 20);
  countInput.value = defVal;
  if (hintEl) hintEl.innerText = `(max ${maxAvail})`;
}

function generateMpRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "QH-";
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

async function teardownPreviousMpConnection(epochAtStart) {
  clearAllMultiplayerTimers();
  const oldChannel = mpState.channel;
  mpState.channel = null;
  if (oldChannel && epochAtStart === mpSessionEpoch) {
    mpChannelRegistry.delete(oldChannel);
    try {
      await sb.removeChannel(oldChannel);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function armTwoHourSessionLimit(epoch) {
  const startedAt = Date.now();
  mpState.sessionStartedAt = startedAt;

  mpTwoHourTimeoutId = setTimeout(() => {
    if (epoch === mpSessionEpoch && mpState.active) {
      detachMultiplayerOnly("Session ended after 2-hour limit.");
    }
  }, MP_MAX_SESSION_MS);

  mpSessionGuardIntervalId = setInterval(() => {
    if (epoch !== mpSessionEpoch || !mpState.active) {
      clearAllMultiplayerTimers();
      return;
    }
    if (Date.now() - startedAt >= MP_MAX_SESSION_MS) {
      detachMultiplayerOnly("Session ended after 2-hour limit.");
    }
  }, 30000);
}

function armIncompleteHandshakeGuard(epoch, code, onExpire) {
  if (mpHandshakeTimeoutId) {
    clearTimeout(mpHandshakeTimeoutId);
    mpHandshakeTimeoutId = null;
  }
  mpHandshakeTimeoutId = setTimeout(async () => {
    if (epoch !== mpSessionEpoch) return;
    await teardownPreviousMpConnection(epoch);
    mpState.active = false;
    mpState.role = null;
    mpState.roomCode = "";
    activateMultiplayerRunnerUI(false);
    setMpStatusBadge("error", "● Handshake Timed Out");
    showStatus(
      "mp-lobby-status-msg",
      `Handshake for room ${code} did not complete within ${Math.round(MP_HANDSHAKE_TIMEOUT_MS / 1000)}s and was terminated.`,
      "error"
    );
    if (typeof onExpire === "function") onExpire();
  }, MP_HANDSHAKE_TIMEOUT_MS);
}

function completeHandshakeState(epoch, code) {
  if (epoch !== mpSessionEpoch) return;
  if (mpHandshakeTimeoutId) {
    clearTimeout(mpHandshakeTimeoutId);
    mpHandshakeTimeoutId = null;
  }
  if (mpRetryIntervalId) {
    clearInterval(mpRetryIntervalId);
    mpRetryIntervalId = null;
  }
  const count = 1 + Object.keys(mpState.participants || {}).length;
  setMpStatusBadge("live", `● Live (${code} • ${count}p)`);
  showStatus("mp-lobby-status-msg", `Connected and synced to room ${code} (${count} player${count > 1 ? "s" : ""}).`, "success");
}

function upsertRemoteParticipant(clientId, data) {
  if (!clientId || clientId === mpState.clientId) return;
  const prev = mpState.participants[clientId] || {};
  mpState.participants[clientId] = {
    ...prev,
    clientId,
    name: data.name || prev.name || "Player",
    avatar: data.avatar || prev.avatar || "🦊",
    role: data.role || prev.role || "joiner",
    currentIdx: data.currentIdx !== undefined ? Number(data.currentIdx) : (prev.currentIdx ?? 0),
    answeredMap: data.answeredMap !== undefined ? data.answeredMap : (prev.answeredMap || {}),
    submitted: data.submitted !== undefined ? !!data.submitted : !!prev.submitted,
    score: data.score !== undefined ? Number(data.score) : prev.score,
    total: data.total !== undefined ? Number(data.total) : prev.total,
    percentage: data.percentage !== undefined ? Number(data.percentage) : prev.percentage,
    lastSeenAt: Date.now(),
  };
}

async function createAndHostMultiplayerRoom() {
  saveMpProfileFromUI();
  const pool = getSelectedMpHostPool();
  if (!pool || pool.totalAvailable === 0) {
    showStatus("mp-lobby-status-msg", "Please add a standard quiz deck first.", "error");
    return;
  }

  const countInput = document.getElementById("mp-host-count-input");
  let count = parseInt(countInput?.value || "10", 10);
  if (isNaN(count) || count < 1) count = 1;
  count = Math.min(count, pool.totalAvailable);

  const shuffle = document.getElementById("mp-host-shuffle-select")?.value === "1";
  let chosenQuestions = [];

  if (pool.isBoardExam && Array.isArray(pool.sourceDecks)) {
    const pools = pool.sourceDecks.map((d) => ({
      items: shuffleArray(d.questions).map((q) => ({
        ...q,
        sourceDeckId: d.id,
        sourceDeckTitle: d.title,
        sourceSubject: d.subject || "General",
      })),
      picked: [],
    }));
    let rem = count;
    while (rem > 0) {
      const elig = pools.filter((p) => p.items.length > 0);
      if (elig.length === 0) break;
      const share = Math.floor(rem / elig.length);
      let extra = rem % elig.length;
      for (const b of elig) {
        if (rem <= 0) break;
        const qCount = share + (extra > 0 ? 1 : 0);
        if (extra > 0) extra--;
        const take = Math.min(qCount, b.items.length);
        if (take > 0) {
          b.picked.push(...b.items.splice(0, take));
          rem -= take;
        }
      }
    }
    chosenQuestions = pools.flatMap((p) => p.picked);
    if (shuffle) chosenQuestions = shuffleArray(chosenQuestions);
  } else {
    chosenQuestions = pool.questions.slice(0, count);
    if (shuffle) chosenQuestions = shuffleArray(chosenQuestions);
  }

  const quizInstance = {
    id: pool.id,
    title: pool.title,
    subject: pool.subject || "General",
    colorAccent: getSubjectColor(pool.subject || "General"),
    totalQuestions: chosenQuestions.length,
    questions: chosenQuestions,
    isBoardExam: !!pool.isBoardExam,
    boardExamScope: pool.boardExamScope || null,
  };

  const code = generateMpRoomCode();
  const roomBox = document.getElementById("mp-host-room-box");
  const codeDisp = document.getElementById("mp-active-code-display");
  if (roomBox) roomBox.style.display = "flex";
  if (codeDisp) codeDisp.innerText = code;

  switchView("take");
  startQuizSession(quizInstance, "device");
  await connectMultiplayerChannel(code, "host", quizInstance);
}

async function joinMultiplayerRoom() {
  saveMpProfileFromUI();
  const codeRaw = (document.getElementById("mp-join-code-input")?.value || "").trim().toUpperCase();
  if (!codeRaw) {
    showStatus("mp-lobby-status-msg", "Please enter a valid Room Code.", "error");
    return;
  }

  showStatus("mp-lobby-status-msg", `Connecting to room ${codeRaw}...`, "success");
  await connectMultiplayerChannel(codeRaw, "joiner", null);
}

async function connectMultiplayerChannel(code, role, hostedQuiz = null) {
  const epoch = ++mpSessionEpoch;
  await teardownPreviousMpConnection(epoch);
  if (epoch !== mpSessionEpoch) return;

  mpState.active = true;
  mpState.role = role;
  mpState.roomCode = code;
  mpState.syncLocked = false; // Free pace by default
  mpState.participants = {};
  mpState.selfSubmitted = false;
  mpState.selfRecordId = null;

  setMpStatusBadge("loading", `⏳ Loading (${code})...`);
  armTwoHourSessionLimit(epoch);
  armIncompleteHandshakeGuard(epoch, code);

  const ch = sb.channel(`quizhub-mp-${code}`, {
    config: { broadcast: { self: false } },
  });
  mpChannelRegistry.add(ch);

  const buildRoomBundlePayload = (requestId = null) => ({
    epoch,
    requestId,
    handshakeComplete: true,
    quiz: activeQuizInstance,
    syncLocked: mpState.syncLocked,
    hostProfile: {
      clientId: mpState.clientId,
      name: mpState.profile.name,
      avatar: mpState.profile.avatar,
      role: "host",
      currentIdx: currentQuestionIdx,
      answeredMap: userAnswers,
      submitted: mpState.selfSubmitted,
    },
    roster: Object.values(mpState.participants || {}),
  });

  ch.on("broadcast", { event: "sync_request" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !mpState.active) return;
    if (payload?.clientId && payload.clientId !== mpState.clientId) {
      upsertRemoteParticipant(payload.clientId, {
        name: payload.name,
        avatar: payload.avatar,
        role: "joiner",
        currentIdx: 0,
        answeredMap: {},
        submitted: false,
      });
      updateMultiplayerHud();
      if (activeQuizInstance && document.getElementById("quiz-active-runner")?.style.display !== "none") {
        renderSegmentedProgressBar();
      }
    }
    if (mpState.role === "host" && activeQuizInstance) {
      ch.send({
        type: "broadcast",
        event: "room_bundle",
        payload: buildRoomBundlePayload(payload?.requestId || null),
      });
    }
  });

  ch.on("broadcast", { event: "room_bundle" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !payload || !payload.quiz) return;
    mpState.syncLocked = !!payload.syncLocked;

    if (payload.hostProfile) {
      const hCid = payload.hostProfile.clientId || "host_client";
      upsertRemoteParticipant(hCid, {
        ...payload.hostProfile,
        role: "host",
      });
    }

    if (Array.isArray(payload.roster)) {
      payload.roster.forEach((p) => {
        if (p && p.clientId && p.clientId !== mpState.clientId) {
          upsertRemoteParticipant(p.clientId, p);
        }
      });
    }

    completeHandshakeState(epoch, code);

    if (!activeQuizInstance || activeQuizInstance.id !== payload.quiz.id) {
      switchView("take");
      startQuizSession(payload.quiz, "device");
      activateMultiplayerRunnerUI(true);
    } else {
      activateMultiplayerRunnerUI(true);
      renderActiveQuestion();
      updateMultiplayerHud();
    }

    // Announce presence & initial progress to all peers in the 3+ player room
    broadcastMultiplayerProgress(false);
  });

  ch.on("broadcast", { event: "player_progress" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !mpState.active || !payload) return;
    const cid = payload.clientId || "legacy_partner";
    if (cid === mpState.clientId) return;

    upsertRemoteParticipant(cid, {
      name: payload.name,
      avatar: payload.avatar,
      role: payload.role,
      currentIdx: payload.currentIdx,
      answeredMap: payload.answeredMap,
      submitted: payload.submitted,
    });

    if (typeof payload.syncLocked === "boolean") {
      mpState.syncLocked = payload.syncLocked;
      updateMpSyncLockButtonUI();
    }

    if (payload.forceJump && typeof payload.currentIdx === "number" && activeQuizInstance) {
      const clamped = Math.max(0, Math.min(payload.currentIdx, activeQuizInstance.questions.length - 1));
      if (clamped !== currentQuestionIdx) {
        currentQuestionIdx = clamped;
      }
    }

    if (activeQuizInstance && document.getElementById("quiz-active-runner")?.style.display !== "none") {
      renderActiveQuestion();
    }
    updateMultiplayerHud();
    if (mpState.selfSubmitted) {
      refreshLiveStandingsFromDOM();
    }
  });

  ch.on("broadcast", { event: "player_submitted" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !mpState.active || !payload) return;
    const cid = payload.clientId || "legacy_partner";
    if (cid === mpState.clientId) return;

    upsertRemoteParticipant(cid, {
      name: payload.name,
      avatar: payload.avatar,
      currentIdx: payload.currentIdx,
      answeredMap: payload.answeredMap,
      submitted: true,
      score: Number(payload.score) || 0,
      total: Number(payload.total) || (activeQuizInstance ? activeQuizInstance.questions.length : 0),
      percentage: Number(payload.percentage) || 0,
    });

    if (mpState.selfSubmitted && mpState.selfRecordId) {
      try {
        const recs = JSON.parse(localStorage.getItem("quiz_records") || "[]");
        const rIdx = recs.findIndex((r) => r.id === mpState.selfRecordId);
        if (rIdx !== -1) {
          const allOthers = Object.values(mpState.participants || {}).map((p) => ({
            clientId: p.clientId,
            name: p.name,
            avatar: p.avatar,
            score: p.score,
            total: p.total,
            percentage: p.percentage,
            submitted: !!p.submitted,
          }));
          recs[rIdx].mpParticipants = allOthers;
          recs[rIdx].mpPartner = allOthers[0] || null;
          localStorage.setItem("quiz_records", JSON.stringify(recs));
          currentRecordsCache = recs;
          renderFilteredRecordsRows();
        }
      } catch {
        // Ignore storage error
      }
    }

    if (mpState.selfSubmitted) {
      refreshLiveStandingsFromDOM();
    }

    updateMultiplayerHud();
  });

  ch.on("broadcast", { event: "player_left" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !mpState.active || !payload?.clientId) return;
    delete mpState.participants[payload.clientId];
    if (activeQuizInstance && document.getElementById("quiz-active-runner")?.style.display !== "none") {
      renderActiveQuestion();
    }
    updateMultiplayerHud();
    if (mpState.selfSubmitted) {
      refreshLiveStandingsFromDOM();
    }
  });

  ch.on("broadcast", { event: "player_reaction" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch || !mpState.active || !payload || !payload.emoji) return;
    if (payload.clientId === mpState.clientId) return;
    showFloatingReactionPopup(
      payload.avatar || "🦊",
      payload.name || "Player",
      payload.emoji,
      payload.questionIdx
    );
  });

  ch.on("broadcast", { event: "room_terminated" }, ({ payload }) => {
    if (epoch !== mpSessionEpoch) return;
    detachMultiplayerOnly(payload?.reason || "Multiplayer session terminated.");
  });

  await ch.subscribe((status) => {
    if (epoch !== mpSessionEpoch) return;
    if (status === "SUBSCRIBED") {
      if (role === "host" && hostedQuiz) {
        activateMultiplayerRunnerUI(true);
        completeHandshakeState(epoch, code);
        ch.send({
          type: "broadcast",
          event: "room_bundle",
          payload: buildRoomBundlePayload(null),
        });
        broadcastMultiplayerProgress(false);
      } else if (role === "joiner") {
        const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const sendSyncPing = () => {
          if (epoch !== mpSessionEpoch || !mpState.active) return;
          ch.send({
            type: "broadcast",
            event: "sync_request",
            payload: {
              epoch,
              requestId: reqId,
              clientId: mpState.clientId,
              name: mpState.profile.name,
              avatar: mpState.profile.avatar,
            },
          });
        };
        sendSyncPing();
        mpRetryIntervalId = setInterval(sendSyncPing, MP_RETRY_INTERVAL_MS);
      }
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      setMpStatusBadge("error", "● Disconnected");
    }
  });

  mpState.channel = ch;
}

function refreshLiveStandingsFromDOM() {
  const selfScoreText = document.getElementById("result-score-display")?.innerText || "0 / 0 (0%)";
  const m = selfScoreText.match(/(\d+)\s*\/\s*(\d+)\s*\((\d+)%\)/);
  const sNum = m ? parseInt(m[1], 10) : 0;
  const tNum = m ? parseInt(m[2], 10) : (activeQuizInstance ? activeQuizInstance.questions.length : 0);
  const pNum = m ? parseInt(m[3], 10) : 0;
  updateHeadToHeadSummaryUI(sNum, tNum, pNum);
}

function activateMultiplayerRunnerUI(enabled) {
  const hud = document.getElementById("mp-runner-hud");
  const rxBar = document.getElementById("mp-reaction-bar");
  const syncBtn = document.getElementById("btn-mp-sync-lock");
  if (hud) hud.style.display = enabled ? "flex" : "none";
  if (rxBar) rxBar.style.display = enabled ? "flex" : "none";
  if (syncBtn) syncBtn.style.display = enabled ? "inline-flex" : "none";
  updateMpSyncLockButtonUI();
  updateMultiplayerHud();
}

function updateMpSyncLockButtonUI() {
  const btn = document.getElementById("btn-mp-sync-lock");
  if (!btn) return;
  btn.classList.toggle("is-synced", !!mpState.syncLocked);
  btn.innerText = mpState.syncLocked ? "🔒 Synced" : "🔓 Free Pace";
}

function toggleMultiplayerSyncLock() {
  if (!mpState.active) return;
  mpState.syncLocked = !mpState.syncLocked;
  updateMpSyncLockButtonUI();
  broadcastMultiplayerProgress(mpState.syncLocked);
}

function broadcastMultiplayerProgress(forceJump = false) {
  if (!mpState.active || !mpState.channel) return;
  mpState.channel.send({
    type: "broadcast",
    event: "player_progress",
    payload: {
      epoch: mpSessionEpoch,
      clientId: mpState.clientId,
      role: mpState.role,
      name: mpState.profile.name,
      avatar: mpState.profile.avatar,
      currentIdx: currentQuestionIdx,
      answeredMap: userAnswers,
      syncLocked: mpState.syncLocked,
      forceJump: !!forceJump,
      submitted: mpState.selfSubmitted,
    },
  });
}

function broadcastMultiplayerSubmission(score, total, percentage, answersObj) {
  if (!mpState.active || !mpState.channel) return;
  mpState.channel.send({
    type: "broadcast",
    event: "player_submitted",
    payload: {
      epoch: mpSessionEpoch,
      clientId: mpState.clientId,
      role: mpState.role,
      name: mpState.profile.name,
      avatar: mpState.profile.avatar,
      currentIdx: currentQuestionIdx,
      answeredMap: answersObj || userAnswers,
      submitted: true,
      score,
      total,
      percentage,
    },
  });
}

function sendMultiplayerReaction(emoji) {
  if (!mpState.active || !mpState.channel || !emoji) return;
  const now = Date.now();
  if (now - lastMpReactionSentAt < 650) return;
  lastMpReactionSentAt = now;

  const payload = {
    epoch: mpSessionEpoch,
    clientId: mpState.clientId,
    name: mpState.profile.name || "You",
    avatar: mpState.profile.avatar || "🦁",
    emoji,
    questionIdx: currentQuestionIdx,
  };

  showFloatingReactionPopup(payload.avatar, payload.name, payload.emoji, payload.questionIdx);
  mpState.channel.send({
    type: "broadcast",
    event: "player_reaction",
    payload,
  });
}

function showFloatingReactionPopup(avatar, name, emoji, qIdx = null) {
  const host = document.getElementById("mp-floating-popups");
  if (!host) return;

  const toast = document.createElement("div");
  toast.className = "mp-reaction-toast";
  const qLabel = typeof qIdx === "number" ? ` · Q${qIdx + 1}` : "";
  toast.innerHTML = `
    <span>${escapeHtml(avatar)} <strong>${escapeHtml(name)}</strong></span>
    <span class="mp-toast-emoji">${escapeHtml(emoji)}</span>
    <span class="mp-toast-meta">${escapeHtml(qLabel)}</span>
  `;

  host.appendChild(toast);
  setTimeout(() => toast.remove(), 2150);
}

function updateMultiplayerHud() {
  if (!mpState.active) return;
  const total = activeQuizInstance?.questions?.length || 0;
  const others = Object.values(mpState.participants || {});
  const totalPlayers = 1 + others.length;

  const selfAv = document.getElementById("mp-self-avatar");
  const selfNm = document.getElementById("mp-self-name");
  const selfPos = document.getElementById("mp-self-pos");
  const codeEl = document.getElementById("mp-hud-room-code");

  if (selfAv) selfAv.innerText = mpState.profile.avatar || "🦁";
  if (selfNm) selfNm.innerText = `${mpState.profile.name || "You"} (You)`;
  if (selfPos) {
    selfPos.innerText = mpState.selfSubmitted
      ? "Done ✓"
      : `Q${currentQuestionIdx + 1}${total ? "/" + total : ""}`;
  }
  if (codeEl) {
    codeEl.innerText = `ROOM: ${mpState.roomCode} • ${totalPlayers}P`;
  }

  // Update lobby badge count if live
  if (mpHandshakeTimeoutId === null) {
    setMpStatusBadge("live", `● Live (${mpState.roomCode} • ${totalPlayers}p)`);
  }

  const hud = document.getElementById("mp-runner-hud");
  if (!hud) return;

  // Remove any previously rendered extra player chips
  hud.querySelectorAll(".mp-extra-player-chip").forEach((el) => el.remove());

  const pAv = document.getElementById("mp-partner-avatar");
  const pNm = document.getElementById("mp-partner-name");
  const pPos = document.getElementById("mp-partner-pos");

  if (others.length === 0) {
    if (pAv) pAv.innerText = "⏳";
    if (pNm) pNm.innerText = "Waiting for players...";
    if (pPos) pPos.innerText = "--";
  } else {
    const first = others[0];
    if (pAv) pAv.innerText = first.avatar || "🦊";
    if (pNm) pNm.innerText = first.name || "Player 2";
    if (pPos) {
      if (first.submitted) {
        pPos.innerText = `Done (${first.percentage ?? 0}%)`;
      } else {
        const pIdx = Number(first.currentIdx) || 0;
        pPos.innerText = `Q${pIdx + 1}${total ? "/" + total : ""}`;
      }
    }

    // Append chips for 3rd, 4th, Nth players right inside the HUD
    others.slice(1).forEach((pl) => {
      const chip = document.createElement("div");
      chip.className = "mp-player-chip is-partner mp-extra-player-chip";
      const posLabel = pl.submitted
        ? `Done (${pl.percentage ?? 0}%)`
        : `Q${(Number(pl.currentIdx) || 0) + 1}${total ? "/" + total : ""}`;
      chip.innerHTML = `
        <span class="mp-avatar">${escapeHtml(pl.avatar || "🐼")}</span>
        <span class="mp-name">${escapeHtml(pl.name || "Player")}</span>
        <span class="mp-pos-tag">${escapeHtml(posLabel)}</span>
      `;
      hud.appendChild(chip);
    });
  }
}

function updateHeadToHeadSummaryUI(selfScore, selfTotal, selfPct) {
  const panel = document.getElementById("mp-head-to-head-panel");
  if (!panel) return;
  panel.style.display = "block";

  const roster = [
    {
      clientId: mpState.clientId,
      name: `${mpState.profile.name || "You"} (You)`,
      avatar: mpState.profile.avatar || "🦁",
      submitted: true,
      score: selfScore,
      total: selfTotal,
      percentage: selfPct,
      currentIdx: currentQuestionIdx,
      isSelf: true,
    },
    ...Object.values(mpState.participants || {}).map((p) => ({
      clientId: p.clientId,
      name: p.name || "Player",
      avatar: p.avatar || "🦊",
      submitted: !!p.submitted,
      score: Number(p.score) || 0,
      total: Number(p.total) || selfTotal,
      percentage: Number(p.percentage) || 0,
      currentIdx: Number(p.currentIdx) || 0,
      isSelf: false,
    })),
  ];

  // Sort: submitted players first by percentage desc, then in-progress players by currentIdx desc
  roster.sort((a, b) => {
    if (a.submitted !== b.submitted) return a.submitted ? -1 : 1;
    if (a.submitted && b.submitted) {
      if (b.percentage !== a.percentage) return b.percentage - a.percentage;
      return b.score - a.score;
    }
    return b.currentIdx - a.currentIdx;
  });

  const pendingCount = roster.filter((r) => !r.submitted).length;
  const statusPillClass = pendingCount === 0 ? "mp-h2h-status-pill is-done" : "mp-h2h-status-pill";
  const statusPillText =
    roster.length === 1
      ? "Solo Session"
      : pendingCount === 0
      ? `All ${roster.length} Players Finished`
      : `${roster.length - pendingCount}/${roster.length} Submitted • ${pendingCount} In Progress`;

  const rowsHtml = roster
    .map((entry, index) => {
      const rankBadge = index === 0 && entry.submitted ? "🏆 #1" : `#${index + 1}`;
      const rowClasses = ["mp-lb-row"];
      if (entry.isSelf) rowClasses.push("is-self");
      else if (index === 0 && entry.submitted) rowClasses.push("is-leader");

      const scoreMain = entry.submitted ? `${entry.score} / ${entry.total}` : "In Progress";
      const scoreSub = entry.submitted
        ? `${entry.percentage}% accuracy`
        : `Currently on Q${entry.currentIdx + 1}`;

      return `
        <div class="${rowClasses.join(" ")}">
          <span class="mp-lb-rank">${rankBadge}</span>
          <div class="mp-lb-player">
            <span>${escapeHtml(entry.avatar)}</span>
            <span>${escapeHtml(entry.name)}</span>
          </div>
          <div class="mp-lb-score-box">
            <div class="mp-lb-score-main">${escapeHtml(scoreMain)}</div>
            <div class="mp-lb-score-sub">${escapeHtml(scoreSub)}</div>
          </div>
        </div>
      `;
    })
    .join("");

  panel.innerHTML = `
    <div class="mp-h2h-header">
      <strong>⚔️ Live Room Leaderboard (${roster.length} Player${roster.length > 1 ? "s" : ""})</strong>
      <span id="mp-h2h-partner-status" class="${statusPillClass}">${escapeHtml(statusPillText)}</span>
    </div>
    <div class="mp-leaderboard-list">
      ${rowsHtml}
    </div>
  `;
}

function copyMultiplayerRoomCode(btnEl) {
  if (!mpState.roomCode) return;
  navigator.clipboard.writeText(mpState.roomCode).then(() => {
    if (!btnEl) return;
    const orig = btnEl.innerText;
    btnEl.innerText = "Copied ✓";
    setTimeout(() => {
      btnEl.innerText = orig;
    }, 1500);
  });
}

// Detaches multiplayer cleanly without kicking the user out of an active quiz runner
function detachMultiplayerOnly(reasonText = "Multiplayer detached.") {
  clearAllMultiplayerTimers();
  const ch = mpState.channel;
  mpState.active = false;
  mpState.role = null;
  mpState.roomCode = "";
  mpState.channel = null;
  mpState.syncLocked = false;
  mpState.participants = {};
  mpState.selfSubmitted = false;
  mpState.selfRecordId = null;

  if (ch) {
    mpChannelRegistry.delete(ch);
    try {
      sb.removeChannel(ch);
    } catch {
      // Ignore cleanup errors
    }
  }

  activateMultiplayerRunnerUI(false);
  const roomBox = document.getElementById("mp-host-room-box");
  if (roomBox) roomBox.style.display = "none";

  setMpStatusBadge("idle", "● Detached");
  showStatus("mp-lobby-status-msg", reasonText, "error");

  if (activeQuizInstance && document.getElementById("quiz-active-runner")?.style.display !== "none") {
    renderActiveQuestion();
  }
}

async function terminateAllMultiplayerConnections(reasonText = "Maintenance: All multiplayer connections terminated.") {
  ++mpSessionEpoch;
  clearAllMultiplayerTimers();

  if (mpState.channel) {
    try {
      mpState.channel.send({
        type: "broadcast",
        event: "room_terminated",
        payload: { reason: reasonText },
      });
    } catch {
      // Ignore send errors
    }
  }

  const channelsToRemove = new Set(mpChannelRegistry);
  if (mpState.channel) channelsToRemove.add(mpState.channel);
  try {
    const allSbChannels = sb.getChannels ? sb.getChannels() : [];
    allSbChannels.forEach((c) => {
      if (c && typeof c.topic === "string" && c.topic.includes("quizhub-mp-")) {
        channelsToRemove.add(c);
      }
    });
  } catch {
    // Ignore channel list errors
  }

  mpChannelRegistry.clear();
  for (const c of channelsToRemove) {
    try {
      await sb.removeChannel(c);
    } catch {
      // Ignore cleanup errors
    }
  }

  detachMultiplayerOnly(reasonText);
  setMpStatusBadge("idle", "● Ready");
}

async function leaveMultiplayerSession() {
  if (mpState.active && mpState.channel) {
    try {
      mpState.channel.send({
        type: "broadcast",
        event: "player_left",
        payload: {
          epoch: mpSessionEpoch,
          clientId: mpState.clientId,
          name: mpState.profile.name,
        },
      });
    } catch {
      // Ignore send error
    }
  }
  detachMultiplayerOnly("Left multiplayer room.");
  setMpStatusBadge("idle", "● Ready");
  const h2hPanel = document.getElementById("mp-head-to-head-panel");
  if (h2hPanel) h2hPanel.style.display = "none";
  finishAndReturnToLibrary();
}