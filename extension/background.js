// Service worker: the only context allowed to grant consent, use the debugger
// and run page actions. Page text and model output never carry authority here.
import {
  PHASE,
  acceptConsent,
  armConsent,
  autoConsent,
  autoRuns,
  createSession,
  finishExecution,
  pointMasked,
  pointsCrossMask,
  validateProposal,
} from './policy.js';
import { createExecutionQueue } from './execution.js';
import { MAX_IMAGES, MAX_PAGE_TILES } from './protocol.js';
import {
  CALLBACK_HOST,
  CALLBACK_PATH,
  CALLBACK_PORT,
  SIGN_IN_TIMEOUT_MS,
  createChatgptAuth,
  isCallbackUrl,
} from './chatgpt-auth.js';
import {
  CLICK_FIELDS,
  CONFLICT_CLICK_FIELDS,
  KEY_FIELDS,
  changedSince,
  conflictFor,
  differsFromApproved,
  driftFromObserved,
  pickState,
  projectTargetState,
  roundedRect,
  trustedAtStart,
} from './target-state.js';

// A trusted batch target may change, but never to another document.
function documentDrift(state, expected) {
  if (!expected || state.docToken === expected.docToken) return null;
  return 'Page state changed (docToken); observe the page again';
}

const ARIA_STATE_FIELDS = Object.freeze(['ariaChecked', 'ariaSelected', 'ariaExpanded', 'ariaPressed']);
const PANEL_URL = chrome.runtime.getURL('sidepanel.html');
const LAUNCHER_ID = 'accessassist-launcher-host';
const LAUNCHER_DEFAULT_POSITION = Object.freeze({ x: 1, y: 1 });
const LEGACY_LAUNCHER_POSITIONS = new Map([
  ['tl', { x: 0, y: 0 }],
  ['tr', { x: 1, y: 0 }],
  ['bl', { x: 0, y: 1 }],
  ['br', { x: 1, y: 1 }],
]);
const DEBUGGER_VERSION = '1.3';
const SETTLE_MS = 150;
const MAX_FIELD_VALUE = 65_536;
const NEW_PAGE_WINDOW_MS = 500;
const MAX_OPENED_TABS = 8;
// Chrome cannot render one screenshot much taller than its texture limit.
const MAX_CAPTURE_DEVICE_PX = 16_000;
const OPENED_TAB_TIMEOUT_MS = 5_000;
// Steps whose input can open a new tab through the page itself.
const OPENABLE_STEPS = new Set(['click', 'press_key', 'navigate', 'drag']);

const intents = new Map();
const lastHttpTab = new Map();
const observations = new Map();
const registry = new Map();
const proposals = new Map();
const undoRecords = new Map();
const executions = createExecutionQueue({ session: chrome.storage.session });
const notices = [];
const activeExecutions = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function panelSender(sender) {
  return sender?.id === chrome.runtime.id
    && typeof sender.url === 'string'
    && sender.url.startsWith(PANEL_URL);
}

function httpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//iu.test(value);
}

// Sign in with ChatGPT runs in a tab of its own. That tab holds a login form,
// so it is never a page the assistant may read, capture, or act on, whatever
// site it shows. The id is cached for the synchronous checks below and
// reloaded from session storage when the worker restarts.
const chatgptAuth = createChatgptAuth({ local: chrome.storage.local, session: chrome.storage.session });
let signInTabId = null;
// A sign-in tab that closed while no worker was listening is let go.
const signInTabReady = chatgptAuth.signInTabId()
  .then(async (id) => {
    if (id === null) return;
    if (await chrome.tabs.get(id).then(() => true, () => false)) signInTabId = id;
    else await chatgptAuth.releaseTab(id);
  })
  .catch(() => {});

// A web page the assistant may serve: http(s) and not the sign-in tab.
function pageTab(tab) {
  return Boolean(tab) && httpUrl(tab.url) && tab.id !== signInTabId;
}

let launcherPositionQueue = Promise.resolve();

function launcherSender(sender) {
  return sender?.id === chrome.runtime.id
    && sender.frameId === 0
    && Number.isInteger(sender.tab?.id)
    && httpUrl(sender.url)
    && httpUrl(sender.tab?.url);
}

function isLauncherPosition(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && Number.isFinite(value.x) && value.x >= 0 && value.x <= 1
    && Number.isFinite(value.y) && value.y >= 0 && value.y <= 1;
}

function launcherPositionFrom(stored) {
  if (isLauncherPosition(stored)) return { position: { x: stored.x, y: stored.y }, current: true };
  return {
    position: LEGACY_LAUNCHER_POSITIONS.get(stored) ?? { ...LAUNCHER_DEFAULT_POSITION },
    current: false,
  };
}

async function migrateLauncherPosition() {
  const stored = await chrome.storage.local.get('launcherPosition');
  const { position, current } = launcherPositionFrom(stored.launcherPosition);
  if (!current) await chrome.storage.local.set({ launcherPosition: position });
  return position;
}

function queueLauncher(operation) {
  const run = launcherPositionQueue.then(operation, operation);
  launcherPositionQueue = run.catch(() => {});
  return run;
}

function modelUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

// Persistence, claims, and deletes share one queue so a slow write can never
// resurrect a consumed intent or let two panels claim the same one.
let intentQueue = Promise.resolve();

function intentTask(work) {
  const task = intentQueue.then(work, work);
  intentQueue = task.then(() => {}, () => {});
  return task;
}

function setIntent(windowId, intent) {
  const entry = { id: crypto.randomUUID(), at: Date.now(), ...intent, windowId };
  intents.set(windowId, entry);
  intentTask(() => chrome.storage.session.set({ [`intent:${windowId}`]: entry })).catch(() => {});
  return entry;
}

async function broadcastIntent(intent) {
  try {
    await chrome.runtime.sendMessage({ type: 'ENTRY_INTENT', intent });
  } catch {}
}

// `intentId` comes from a notification and must match exactly, so an outdated
// notice cannot delete a newer intent. Without it, a cold panel takes the
// newest stored intent for its own window.
async function claimIntent(windowId, intentId = null) {
  return intentTask(async () => {
    const local = intents.get(windowId) ?? null;
    const stored = await chrome.storage.session.get(`intent:${windowId}`).catch(() => ({}));
    const persisted = stored[`intent:${windowId}`] ?? null;
    const candidates = [local, persisted].filter(Boolean).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    const intent = intentId ? candidates.find((entry) => entry.id === intentId) ?? null : candidates[0] ?? null;
    if (!intent) return null;
    if (local?.id === intent.id) intents.delete(windowId);
    if (persisted?.id === intent.id) await chrome.storage.session.remove(`intent:${windowId}`).catch(() => {});
    if (Date.now() - (intent.at ?? 0) > 60_000) return null;
    return intent;
  });
}

async function trackTab(tab) {
  if (pageTab(tab)) lastHttpTab.set(tab.windowId, { tabId: tab.id, at: Date.now() });
}

async function targetTab(tabId, windowId) {
  if (Number.isInteger(tabId)) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
  }
  if (!Number.isInteger(windowId)) return null;
  return (await visibleTab(windowId)).tab;
}

// The page the user sees in a window is its active tab. Only when that tab is
// this panel's own document (the panel shown as a tab rather than docked) is
// the last web page of that window the one it serves. A web page out of sight
// is never substituted: acting there would act where the user cannot look.
async function visibleTab(windowId) {
  const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  if (!active) return { tab: null, active: null };
  if (pageTab(active)) return { tab: active, active };
  if (typeof active.url === 'string' && active.url.startsWith(PANEL_URL)) {
    const remembered = lastHttpTab.get(windowId);
    if (remembered) {
      try {
        const tab = await chrome.tabs.get(remembered.tabId);
        if (pageTab(tab) && tab.windowId === windowId) return { tab, active };
      } catch {}
      lastHttpTab.delete(windowId);
    }
    // A restarted worker forgets the last page; the window's most recently
    // used web page is the one this panel tab was opened beside.
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    const newest = tabs
      .filter((tab) => pageTab(tab))
      .sort((left, right) => (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0))[0];
    if (newest) {
      trackTab(newest);
      return { tab: newest, active };
    }
  }
  return { tab: null, active };
}

const SIGN_IN_PAGE = 'This is the ChatGPT sign-in page. AccessAssist does not read or operate it.';
const NOT_ON_SCREEN = 'That page is no longer on screen; the user switched to another tab. Nothing was done there.';

// Every request that reads or changes a page must name the page on screen.
async function visiblePageTab(tabId) {
  const tab = requireTab(await targetTab(tabId));
  const { tab: visible } = await visibleTab(tab.windowId);
  if (visible?.id !== tab.id) throw new Error(NOT_ON_SCREEN);
  return tab;
}

function requireTab(tab) {
  if (!tab) throw new Error('No web page tab is available');
  if (tab.id === signInTabId) throw new Error(SIGN_IN_PAGE);
  if (!httpUrl(tab.url)) throw new Error('The current tab is not a regular web page and cannot be read or acted on');
  return tab;
}

// What invalidating a tab destroys, by cause. Snapshots die with the document;
// the undo record dies only with the tab, so a new turn can still undo.
// activeExecutions is owned by the running action, never cleared here: a click
// that navigates would otherwise lose its opened-tab attribution.
const TAB_CLEAR = {
  document: { snapshots: true, proposals: true },
  closed: { snapshots: true, proposals: true, undo: true, pointer: true },
  turn: { proposals: true, stop: true },
  turnPage: { proposals: true, stop: true, snapshots: true },
};

function clearTab(tabId, reason) {
  const drop = TAB_CLEAR[reason];
  if (drop.stop) executions.stop(tabId);
  if (drop.snapshots) {
    for (const [snapshotId, entry] of registry) if (entry.tabId === tabId) registry.delete(snapshotId);
    observations.delete(tabId);
    detach(tabId);
  }
  if (drop.proposals) for (const [id, entry] of proposals) if (entry.tabId === tabId) proposals.delete(id);
  if (drop.undo) {
    undoRecords.delete(tabId);
    chrome.storage.session.remove(`undo:${tabId}`).catch(() => {});
  }
  if (drop.pointer) for (const [windowId, entry] of lastHttpTab) if (entry.tabId === tabId) lastHttpTab.delete(windowId);
}

async function injectLauncher(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['launcher.js'] });
  } catch {
    // Protected pages cannot host the launcher; shortcuts and the toolbar remain.
  }
}

async function migrateIntroState() {
  const stored = await chrome.storage.local.get(['introSeen', 'introCompleted']).catch(() => ({}));
  if (stored.introSeen === undefined && stored.introCompleted !== undefined) {
    await chrome.storage.local.set({ introSeen: stored.introCompleted === true }).catch(() => {});
  }
  if ('introCompleted' in stored) await chrome.storage.local.remove('introCompleted').catch(() => {});
}

async function initialize() {
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await migrateIntroState();
  // Text output is system-reader-only now; old profiles must not revive TTS.
  await chrome.storage.local.remove('outputMode').catch(() => {});
  await queueLauncher(migrateLauncherPosition).catch(() => {});
  const stored = await chrome.storage.local.get('apiConfig').catch(() => ({}));
  const defaults = {};
  if (!stored.apiConfig) {
    defaults.apiConfig = {
      protocol: 'openai',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
      anthropicVersion: '2026-10-21',
      effort: 'default',
    };
  }
  if (Object.keys(defaults).length) await chrome.storage.local.set(defaults).catch(() => {});
  const storedMarkers = await chrome.storage.session.get(null).catch(() => ({}));
  const markers = Object.keys(storedMarkers).filter((key) => key.startsWith('executing:'));
  if (markers.length) {
    notices.push('The last action was interrupted while executing; its result is unknown. Observe the page again before deciding.');
    await chrome.storage.session.remove(markers).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  initialize();
  chrome.tabs.query({}).then((tabs) => {
    for (const tab of tabs) if (httpUrl(tab.url)) injectLauncher(tab.id);
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  initialize();
});

async function commandWindowId(tab) {
  if (Number.isInteger(tab?.windowId)) return tab.windowId;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (Number.isInteger(active?.windowId)) return active.windowId;
  const last = await chrome.windows.getLastFocused().catch(() => null);
  return Number.isInteger(last?.id) ? last.id : null;
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  // Closing is not an entry: it never opens the panel or leaves an intent.
  if (command === 'close-assistant') {
    const windowId = await commandWindowId(tab);
    if (!Number.isInteger(windowId)) return;
    // Cleanup must not gate the native close: intent storage and the panel
    // message can hang or have no receiver.
    void claimIntent(windowId).catch(() => null);
    void storeChoiceKeys(windowId, null).catch(() => {});
    void chrome.runtime.sendMessage({ type: 'CLOSE_PANEL', windowId }).catch(() => {});
    try {
      await chrome.sidePanel.close({ windowId });
    } catch (error) {
      console.warn('AccessAssist could not close the side panel', error);
      void chrome.runtime.sendMessage({
        type: 'PANEL_CLOSE_ERROR',
        windowId,
        error: error?.message ?? 'The side panel did not close.',
      }).catch(() => {});
    }
    return;
  }
  // Only the declared entry shortcuts create intents; only listen-once may
  // authorize a microphone session.
  const mode = command === 'open-assistant' ? 'open'
    : command === 'listen-once' ? 'voice'
      : command === 'replay-introduction' ? 'intro'
        : null;
  if (!mode) return;
  const target = tab?.id ? tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!target) return;
  const intent = setIntent(target.windowId, { mode, source: 'command', tabId: target.id });
  // Notification and native opening are independent: a slow storage write or
  // sidePanel.open() must not delay the focus request the panel can act on.
  const opening = chrome.sidePanel.open({ windowId: target.windowId });
  const broadcasting = broadcastIntent(intent);
  await Promise.allSettled([opening, broadcasting]);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then(trackTab).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTab(tabId, 'closed');
  if (tabId === signInTabId) signInTabId = null;
  void signInTabReady
    .then(() => chatgptAuth.releaseTab(tabId))
    .then(() => chatgptAuth.cancelSignIn(undefined, { tabId }))
    .catch(() => {});
});

// The sign-in redirect goes to a loopback address nothing listens on; the
// worker reads the code from the navigation itself. OpenAI may get there by a
// server redirect, which starts no navigation of its own, so every signal
// that can carry the final address is watched; the first one finishes the
// attempt. Only the tab this worker opened for the current attempt counts.
const CALLBACK_FILTER = { url: [{ hostEquals: CALLBACK_HOST, ports: [CALLBACK_PORT], pathEquals: CALLBACK_PATH }] };
for (const event of ['onBeforeNavigate', 'onCommitted', 'onErrorOccurred']) {
  chrome.webNavigation[event].addListener((details) => {
    if (details.frameId !== 0) return;
    void finishChatgptSignIn(details.tabId, details.url).catch(() => {});
  }, CALLBACK_FILTER);
}
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && isCallbackUrl(changeInfo.url)) void finishChatgptSignIn(tabId, changeInfo.url).catch(() => {});
});

let signInFinishing = false;

async function finishChatgptSignIn(tabId, url) {
  if (!isCallbackUrl(url)) return;
  await signInTabReady;
  if (signInFinishing) return;
  const pending = await chatgptAuth.pending();
  // Checked again after the await: another signal may have started first.
  if (signInFinishing || !pending || pending.tabId !== tabId) return;
  signInFinishing = true;
  try {
    await chatgptAuth.completeSignIn(url, { beforeOutcome: leaveSignInTab });
  } finally {
    signInFinishing = false;
  }
}

// Returns the person to the page they started from, then closes the
// sign-in tab. Clearing the id first keeps onRemoved from calling it a cancel.
// Only that tab's id is cleared: a newer attempt's tab stays private.
async function leaveSignInTab(entry) {
  if (entry?.tabId === signInTabId) signInTabId = null;
  if (Number.isInteger(entry?.returnTabId)) await chrome.tabs.update(entry.returnTabId, { active: true }).catch(() => {});
  if (Number.isInteger(entry?.tabId)) {
    await chrome.tabs.remove(entry.tabId).catch(() => {});
    await chatgptAuth.releaseTab(entry.tabId).catch(() => {});
  }
}

// Starts run one at a time, so two quick requests cannot both find no attempt
// and open two sign-in tabs, one of them no longer marked private.
let signInStartQueue = Promise.resolve();

function startChatgptSignIn(message) {
  const run = signInStartQueue.then(() => openChatgptSignIn(message));
  signInStartQueue = run.catch(() => {});
  return run;
}

async function openChatgptSignIn(message) {
  await signInTabReady;
  // A new request replaces the earlier attempt, and the earlier tab closes
  // before this one takes its place, even if its attempt already expired.
  const previous = await chatgptAuth.cancelSignIn('An earlier sign-in attempt was replaced.');
  for (const tabId of new Set([previous?.tabId, signInTabId])) {
    if (Number.isInteger(tabId)) await leaveSignInTab({ tabId });
  }
  const returnTabId = Number.isInteger(message.returnTabId) ? message.returnTabId : null;
  const windowId = Number.isInteger(message.windowId) ? message.windowId : null;
  const { url } = await chatgptAuth.startSignIn({ returnTabId, windowId });
  // The tab is marked private before it loads anything: it opens blank, and
  // only then goes to the sign-in page.
  let tab;
  try {
    tab = await chrome.tabs.create({ url: 'about:blank', active: true, ...(windowId != null ? { windowId } : {}) });
    signInTabId = tab.id;
    await chatgptAuth.attachTab(tab.id);
    await chrome.tabs.update(tab.id, { url });
  } catch (error) {
    await chatgptAuth.cancelSignIn('Could not open the ChatGPT sign-in tab.');
    if (tab) await leaveSignInTab({ tabId: tab.id });
    return { error: `Could not open the sign-in tab: ${error?.message ?? 'unknown error'}` };
  }
  setTimeout(() => {
    void chatgptAuth.cancelSignIn('Sign-in timed out. Nothing was saved. Try again.', { tabId: tab.id })
      .then((entry) => (entry ? leaveSignInTab(entry) : null))
      .catch(() => {});
  }, SIGN_IN_TIMEOUT_MS);
  return { ok: true };
}

async function chatgptToken(message) {
  try {
    return { token: await chatgptAuth.accessToken({ force: message.force === true }) };
  } catch (error) {
    return { error: error?.message ?? 'ChatGPT sign-in failed', code: error?.code ?? 'signed_out' };
  }
}

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then((tab) => {
    if (!pageTab(tab)) return;
    lastHttpTab.set(tab.windowId, { tabId: tab.id, at: Date.now() });
    clearTab(details.tabId, 'document');
  }).catch(() => {});
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then((tab) => {
    if (!pageTab(tab)) return;
    lastHttpTab.set(tab.windowId, { tabId: tab.id, at: Date.now() });
    clearTab(details.tabId, 'document');
  }).catch(() => {});
});

// Only a page opened by the input step that is currently running is attributed
// to the assistant; the panel asks the user before any page is adopted.
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  const execution = activeExecutions.get(details.sourceTabId);
  if (!execution || details.sourceFrameId !== execution.frameId) return;
  if (Number.isInteger(details.tabId)) execution.openedTabIds.add(details.tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // CLOSE_PANEL is addressed to the side-panel document, not to this worker.
  if (message?.type === 'CLOSE_PANEL') return false;
  if (message?.type === 'OPEN_ASSISTANT') {
    (async () => {
      if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab) {
        return { error: 'Unauthorized launcher message' };
      }
      const tab = sender.tab;
      if (!pageTab(tab)) return { error: 'The Assistant cannot be opened on this page' };
      const intent = setIntent(tab.windowId, { mode: 'voice', source: 'launcher', tabId: tab.id });
      try {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      } catch (error) {
        return { error: `Could not open the side panel: ${error?.message ?? 'use the toolbar button instead'}` };
      }
      await broadcastIntent(intent);
      return { ok: true };
    })().then(sendResponse);
    return true;
  }
  if (message?.type === 'COMPLETE_VOICE_SETUP') {
    (async () => {
      if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab?.id) {
        return { error: 'Unauthorized setup message' };
      }
      if (sender.url !== `${PANEL_URL}?setup=1`) return { error: 'Unauthorized setup message' };
      let setupTab;
      try {
        setupTab = await chrome.tabs.get(sender.tab.id);
      } catch {
        return { error: 'The setup tab is gone. Open a web page, then open the assistant again.' };
      }
      const openerTabId = setupTab?.openerTabId;
      if (!Number.isInteger(openerTabId)) {
        return { error: 'Open a web page, then open the assistant again.' };
      }
      let opener;
      try {
        opener = await chrome.tabs.get(openerTabId);
      } catch {
        return { error: 'Open a web page, then open the assistant again.' };
      }
      if (!httpUrl(opener?.url) || opener.windowId !== setupTab.windowId) {
        return { error: 'Open a web page, then open the assistant again.' };
      }
      const intent = setIntent(setupTab.windowId, { mode: 'voice', source: 'setup', tabId: opener.id });
      await chrome.tabs.update(opener.id, { active: true }).catch(() => {});
      await chrome.windows.update(setupTab.windowId, { focused: true }).catch(() => {});
      await broadcastIntent(intent);
      return { ok: true, windowId: setupTab.windowId };
    })().then(sendResponse);
    return true;
  }
  if (message?.type === 'GET_LAUNCHER_STATE') {
    if (!launcherSender(sender)) {
      sendResponse({ error: 'Unauthorized launcher message' });
      return false;
    }
    // A page that loads while a question is open learns its keys too.
    const keys = choiceKeysFor(sender.tab.windowId).catch(() => null);
    queueLauncher(migrateLauncherPosition)
      .then(async (position) => sendResponse({ position, choiceKeys: await keys }))
      .catch(() => sendResponse({ error: 'Could not load the Assistant button position.' }));
    return true;
  }
  if (message?.type === 'CHOICE_KEY') {
    if (!launcherSender(sender)) {
      sendResponse({ error: 'Unauthorized launcher message' });
      return false;
    }
    forwardChoiceKey(message, sender.tab)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, choiceKeys: null }));
    return true;
  }
  if (message?.type === 'SET_LAUNCHER_POSITION') {
    if (!launcherSender(sender)) {
      sendResponse({ error: 'Unauthorized launcher message' });
      return false;
    }
    queueLauncher(() => setLauncherPosition(message.position, sender.tab.id))
      .then(sendResponse)
      .catch(() => sendResponse({ error: 'Could not save the Assistant button position. Try again.' }));
    return true;
  }
  if (!panelSender(sender)) {
    sendResponse({ error: 'Unauthorized message source' });
    return false;
  }
  route(message).then(sendResponse).catch((error) => {
    sendResponse({ error: error?.message ?? 'Action failed' });
  });
  return true;
});

let introClaimQueue = Promise.resolve();

async function claimIntroOnce() {
  const stored = await chrome.storage.local.get(['introSeen', 'introCompleted']);
  const seen = stored.introSeen === true || stored.introCompleted === true;
  if (stored.introSeen !== true) await chrome.storage.local.set({ introSeen: true });
  if ('introCompleted' in stored) await chrome.storage.local.remove('introCompleted');
  return { seen };
}

async function route(message) {
  // Page checks below rely on knowing which tab is the sign-in tab.
  await signInTabReady;
  switch (message.type) {
    case 'CLAIM_INTENT': {
      // The panel names its own window; a message without one cannot claim.
      if (!Number.isInteger(message.windowId)) return { intent: null, notices: [] };
      const intent = await claimIntent(message.windowId, message.intentId ?? null);
      return { intent, notices: message.cold === true ? notices.splice(0) : [] };
    }
    case 'CLAIM_INTRO': {
      const claim = introClaimQueue.then(claimIntroOnce, claimIntroOnce);
      introClaimQueue = claim.catch(() => {});
      return claim;
    }
    case 'GET_TAB_INFO': {
      // An explicit id inspects that tab (a candidate before activation); a
      // window alone reads its tab on screen once, so tab and active agree.
      const byWindow = !Number.isInteger(message.tabId) && Number.isInteger(message.windowId);
      const visible = byWindow ? await visibleTab(message.windowId) : null;
      const tab = byWindow ? visible.tab : await targetTab(message.tabId, message.windowId);
      if (!tab) {
        // Name the tab on screen so the panel can say which page it cannot use.
        const shown = visible?.active ?? null;
        if (shown && shown.id === signInTabId) return { error: SIGN_IN_PAGE, title: 'ChatGPT sign-in', signIn: true };
        if (shown) {
          return {
            error: 'This tab is not a regular web page, so it cannot be read or operated.',
            title: shown.title || shown.url || '',
          };
        }
        return { error: 'No web page tab is available' };
      }
      trackTab(tab);
      const documentId = await topDocument(tab.id).then((top) => top.documentId).catch(() => null);
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title ?? '',
        url: modelUrl(tab.url),
        origin: originOf(tab.url),
        documentId,
        readable: pageTab(tab),
      };
    }
    case 'GET_PAGE_ORIGINS': {
      const tab = await visiblePageTab(message.tabId);
      return pageOrigins(tab, message.expectedDocumentId);
    }
    case 'OBSERVE_PAGE': {
      const tab = await visiblePageTab(message.tabId);
      return observePage(
        tab,
        Array.isArray(message.allowedFrameOrigins) ? message.allowedFrameOrigins : [],
        { visual: message.visual === true, expectedDocumentId: message.expectedDocumentId, cursor: message.cursor },
      );
    }
    case 'READ_TARGET': return readTarget(await visiblePageTab(message.tabId), message);
    case 'FOCUS_TARGET': return focusTarget(await visiblePageTab(message.tabId), message);
    case 'SCROLL_PAGE': return scrollPage(await visiblePageTab(message.tabId), message);
    case 'PROPOSE_ACTION': return proposeAction(await visiblePageTab(message.tabId), message);
    case 'ARM_CONSENT': return armProposalConsent(message);
    case 'CONFIRM_PROPOSAL': {
      // A cancel must always reach the worker so the proposal is dropped, even
      // when the user has already moved to another tab.
      const tab = message.optionValue === 'execute'
        ? await visiblePageTab(message.tabId)
        : requireTab(await targetTab(message.tabId));
      return confirmProposal(tab, message);
    }
    case 'RUN_PROPOSAL': return runProposal(await visiblePageTab(message.tabId), message);
    case 'UNDO_REQUEST': return requestUndo(await visiblePageTab(message.tabId));
    case 'CAPTURE_TARGETS': return captureTargets(await visiblePageTab(message.tabId), message);
    case 'CAPTURE_FULL_PAGE': return captureFullPage(await visiblePageTab(message.tabId), message);
    case 'ACTIVATE_TAB': return activateTab(message);
    case 'RESET_SESSION': return resetSession(message.tabId, { clearSnapshots: message.clearSnapshots === true });
    case 'GET_COMMANDS': return { commands: await chrome.commands.getAll() };
    case 'SET_CHOICE_KEYS': return setChoiceKeys(message);
    case 'CHATGPT_SIGN_IN': return startChatgptSignIn(message);
    case 'CHATGPT_TOKEN': return chatgptToken(message);
    case 'CHATGPT_SIGN_OUT': {
      const entry = await chatgptAuth.cancelSignIn('Signed out.');
      if (entry) await leaveSignInTab({ tabId: entry.tabId });
      return chatgptAuth.signOut();
    }
    // Sent during a turn only so Chrome does not stop this worker, and its
    // in-memory snapshots, while the model thinks or the user decides.
    case 'KEEP_ALIVE': return { ok: true };
    default: return { error: 'Unknown message type' };
  }
}

const STALE_PAGE = 'The page changed; observe it again';
const NOT_WEB_PAGE = 'Screenshot unavailable: this tab is not showing a web page.';
const FRAME_IMAGE = 'This image is inside an embedded frame, which cannot be captured on its own.';

// One injection per call: the agent answers if it is already in the document,
// and only a document without it pays for loading page-agent.js and a retry.
async function agentCall(tabId, frame, payload) {
  if (!frame?.documentId) throw new Error(STALE_PAGE);
  const target = { tabId, documentIds: [frame.documentId] };
  const call = async () => {
    const results = await chrome.scripting.executeScript({
      target,
      world: 'ISOLATED',
      func: (data) => (globalThis.__accessAssistAgent?.version === 1
        ? { value: globalThis.__accessAssistAgent.handle(data) }
        : { missing: true }),
      args: [payload],
    }).catch(() => {
      throw new Error(STALE_PAGE);
    });
    const outcome = results?.[0];
    if (!outcome || outcome.documentId !== frame.documentId) throw new Error(STALE_PAGE);
    return outcome.result;
  };
  let answer = await call();
  if (answer?.missing) {
    await chrome.scripting.executeScript({ target, world: 'ISOLATED', files: ['page-agent.js'] }).catch(() => {
      throw new Error(STALE_PAGE);
    });
    answer = await call();
  }
  if (!answer || answer.missing) throw new Error(STALE_PAGE);
  return answer.value;
}

// Frame metadata is the authority for which document a frame ID currently
// shows. Missing document identity fails closed; it is never guessed.
async function framesFor(tabId) {
  let frames;
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId });
  } catch {
    throw new Error(STALE_PAGE);
  }
  if (!frames?.length) throw new Error(STALE_PAGE);
  return frames.map((frame) => ({ ...frame }));
}

async function topDocument(tabId) {
  let top;
  try {
    top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  } catch {
    throw new Error(STALE_PAGE);
  }
  if (!top?.documentId) throw new Error(STALE_PAGE);
  return top;
}

function pinnedTop(frames, expectedDocumentId) {
  const top = frames.find((frame) => frame.frameId === 0);
  if (!top?.documentId || !expectedDocumentId || top.documentId !== expectedDocumentId) {
    throw new Error(STALE_PAGE);
  }
  return top;
}

// Metadata only: the panel may list sources before any frame text is read.
async function pageOrigins(tab, expectedDocumentId) {
  const pageOrigin = originOf(tab.url);
  if (!httpUrl(tab.url) || !pageOrigin) throw new Error('Page address is unavailable');
  const frames = (await framesFor(tab.id)).slice().sort((left, right) => left.frameId - right.frameId);
  const top = pinnedTop(frames, expectedDocumentId);
  const seen = new Set([pageOrigin]);
  const frameOrigins = [];
  for (const frame of frames) {
    if (frame.frameId === 0 || !httpUrl(frame.url)) continue;
    const origin = originOf(frame.url);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    frameOrigins.push(origin);
  }
  return {
    tabId: tab.id, url: modelUrl(tab.url), origin: pageOrigin, frameOrigins,
    documentId: top.documentId,
  };
}

// Flags the model reads as absent when false; visible, inViewport and checked
// stay explicit because a missing "checked" would be ambiguous.
const OMIT_WHEN_FALSE = new Set([
  'focusable', 'focused', 'disabled', 'readOnly', 'contentEditable', 'editable',
  'checkable', 'selectable', 'submits',
]);

function modelTarget(entry, target) {
  const full = {
    id: targetId(entry.snapshotId, target.nodeId),
    kind: target.kind ?? 'native-control',
    role: target.role,
    name: target.name,
    tag: target.tag,
    type: target.type,
    disabled: target.disabled,
    visible: target.visible,
    inViewport: target.inViewport,
    focusable: target.focusable === true,
    focused: target.focused === true,
    editable: target.editable,
    readOnly: target.readOnly === true,
    contentEditable: target.contentEditable === true,
    checkable: target.checkable,
    selectable: target.selectable,
    submits: target.submits,
    link: target.link ? modelUrl(target.link) : null,
    alt: target.alt,
    source: target.source,
    value: target.value,
    checked: target.checked,
    ariaChecked: target.ariaChecked,
    ariaSelected: target.ariaSelected,
    ariaExpanded: target.ariaExpanded,
    ariaPressed: target.ariaPressed,
    styleState: target.styleState ?? null,
    near: target.near ?? null,
    selected: target.selected,
    options: target.options,
    rect: roundedRect(target.rect),
  };
  return Object.fromEntries(Object.entries(full).filter(([key, value]) => (
    value !== null && value !== undefined && !(value === false && OMIT_WHEN_FALSE.has(key))
  )));
}

async function observePage(tab, allowedOrigins, { visual = false, expectedDocumentId, cursor } = {}) {
  const frames = (await framesFor(tab.id)).slice().sort((a, b) => a.frameId - b.frameId);
  const top = pinnedTop(frames, expectedDocumentId);
  const topOrigin = originOf(top.url);
  if (!httpUrl(top.url) || !topOrigin) throw new Error('Page address is unavailable');
  const allowed = new Set(allowedOrigins);
  const sections = [];
  const targets = [];
  const grids = [];
  let omittedTargets = 0;
  const blockedFrames = [];
  const blockedIds = [];
  let merged = null;
  let mergedVisual = null;
  let visualNodeId = null;

  for (const frame of frames) {
    if (frame.frameId !== 0 && !httpUrl(frame.url)) {
      if (!blockedFrames.includes('an embedded area')) blockedFrames.push('an embedded area');
      blockedIds.push(frame.frameId);
      continue;
    }
    const origin = originOf(frame.url);
    const sameOrigin = origin && topOrigin && origin === topOrigin;
    if (frame.frameId !== 0 && !sameOrigin && !allowed.has(origin)) {
      if (!blockedFrames.includes(origin)) blockedFrames.push(origin);
      blockedIds.push(frame.frameId);
      continue;
    }
    if (!frame.documentId) {
      const blocked = originOf(frame.url) ?? 'an embedded area';
      if (!blockedFrames.includes(blocked)) blockedFrames.push(blocked);
      blockedIds.push(frame.frameId);
      continue;
    }
    let observation;
    try {
      observation = await agentCall(tab.id, frame, {
        op: 'observe',
        visual: visual && frame.frameId === 0,
        cursor: frame.frameId === 0 ? cursor : undefined,
      });
    } catch (error) {
      if (frame.frameId === 0) throw new Error(`Could not read the page: ${error?.message ?? 'script injection failed'}`);
      if (!blockedFrames.includes(origin)) blockedFrames.push(origin ?? 'an embedded area');
      blockedIds.push(frame.frameId);
      continue;
    }
    if (observation?.error) {
      if (frame.frameId === 0) throw new Error(observation.error);
      if (!blockedFrames.includes(origin)) blockedFrames.push(origin ?? 'an embedded area');
      blockedIds.push(frame.frameId);
      continue;
    }
    const entry = {
      tabId: tab.id,
      frameId: frame.frameId,
      documentId: frame.documentId,
      snapshotId: observation.snapshotId,
      docToken: observation.docToken,
      createdAt: Date.now(),
      targets: new Map(),
    };
    registry.set(observation.snapshotId, entry);
    while (registry.size > 100) registry.delete(registry.keys().next().value);
    const label = frame.frameId === 0 ? null : `Region ${origin}${new URL(frame.url).pathname}`;
    for (const section of observation.sections ?? []) {
      sections.push({
        name: label && section.name === 'Body' ? label : section.name,
        items: section.items.map(({ role, name, text }) => ({ role, name, text })),
      });
    }
    // Grid cells are registered like any target, so steps name them by id,
    // but the model reads them inside their grid rather than one by one.
    const gridNodes = new Set((observation.grids ?? []).flatMap((grid) => grid.cells.flat()).filter((id) => id !== null));
    const cellTargets = new Map();
    for (const target of observation.targets ?? []) {
      const meta = { ...target, tabId: tab.id, frameId: frame.frameId, snapshotId: observation.snapshotId };
      entry.targets.set(target.nodeId, meta);
      const model = modelTarget(entry, target);
      if (gridNodes.has(target.nodeId)) cellTargets.set(target.nodeId, model);
      else targets.push(model);
    }
    for (const grid of observation.grids ?? []) {
      grids.push(Object.fromEntries(Object.entries({
        region: label,
        caption: grid.caption || null,
        columnLabels: grid.columnLabels,
        rowLabels: grid.rowLabels,
        rowLabelsAt: grid.rowLabelsAt,
        rowsPerLabel: grid.rowsPerLabel,
        partial: grid.partial || null,
        cells: grid.cells.map((row) => row.map((nodeId) => {
          const cell = nodeId === null ? null : cellTargets.get(nodeId);
          if (!cell) return null;
          // A cell's ARIA state can differ where its colours do not.
          const aria = Object.fromEntries(ARIA_STATE_FIELDS
            .filter((field) => cell[field] !== null && cell[field] !== undefined)
            .map((field) => [field, cell[field]]));
          return { id: cell.id, styleState: cell.styleState ?? null, ...aria };
        })),
      }).filter(([, value]) => value !== null && value !== undefined)));
    }
    omittedTargets += Number(observation.omittedTargets) || 0;
    if (frame.frameId === 0 && observation.visual) {
      mergedVisual = observation.visual;
      visualNodeId = observation.visual.nodeId;
    }
    merged ??= observation;
  }

  const record = {
    docToken: merged?.docToken ?? null,
    documentId: top.documentId,
    title: tab.title ?? merged?.title ?? '',
    url: tab.url,
    viewport: merged?.viewport ?? null,
    at: Date.now(),
    blocked: blockedIds,
    visual: null,
  };
  observations.set(tab.id, record);

  const result = {
    title: merged?.title ?? tab.title ?? '',
    url: modelUrl(tab.url),
    viewport: merged?.viewport ?? null,
    sections,
    targets,
    ...(grids.length ? { grids } : {}),
    ...(omittedTargets ? { omittedTargets } : {}),
    nextCursor: merged?.nextCursor ?? null,
    blockedFrames,
    visual: null,
  };
  if (!visual || !mergedVisual) return result;

  if (!Number.isInteger(visualNodeId)) {
    return { ...result, visual: { allowed: false, error: 'The visual area could not be registered; observe again' } };
  }
  const capture = await captureViewport(tab, mergedVisual, { expectedDocumentId: top.documentId });
  if (capture.error) return { ...result, visual: { allowed: false, error: capture.error } };
  const settled = await agentCall(tab.id, top, {
    op: 'state', snapshotId: merged.snapshotId, nodeId: visualNodeId,
  }).catch(() => null);
  if (!settled?.exists || settled.docToken !== merged.docToken
    || settled.scrollX !== capture.scroll.x || settled.scrollY !== capture.scroll.y) {
    return { ...result, visual: { allowed: false, error: 'The page moved while the screenshot was taken; observe again' } };
  }
  const metadata = {
    allowed: true,
    nodeId: visualNodeId,
    snapshotId: merged.snapshotId,
    frameId: 0,
    viewport: capture.viewport,
    scroll: capture.scroll,
    pixel: { width: capture.width, height: capture.height },
    scale: capture.scale,
    pixels: capture.pixels,
    fingerprint: capture.fingerprint,
    masks: capture.masks ?? [],
    createdAt: Date.now(),
  };
  record.visual = metadata;
  const entry = registry.get(merged.snapshotId);
  if (entry) entry.visual = metadata;
  const visualTarget = entry?.targets.get(visualNodeId);
  if (visualTarget) {
    visualTarget.kind = 'visual-region';
    visualTarget.visual = metadata;
    // Point actions inside a painted-over area are refused by policy.
    visualTarget.masks = metadata.masks;
  }
  const { fingerprint, pixels, nodeId, snapshotId, frameId, ...visible } = metadata;
  return { ...result, visual: { ...visible, id: targetId(merged.snapshotId, visualNodeId), dataUrl: capture.dataUrl } };
}

function invalidateVisual(tabId) {
  const record = observations.get(tabId);
  if (record) record.visual = null;
  for (const entry of registry.values()) {
    if (entry.tabId !== tabId || !entry.visual) continue;
    entry.visual = null;
    for (const [nodeId, target] of entry.targets) {
      if (target.kind === 'visual-region') entry.targets.delete(nodeId);
    }
  }
}

const TARGET_ID = /^([0-9a-f]{8})-(\d+)$/u;
const targetId = (snapshotId, nodeId) => `${snapshotId.slice(0, 8)}-${nodeId}`;

// Model ids are short: 8 hex characters of the random snapshot id plus the
// node id. The snapshot prefix makes them unique without extra state, and they
// survive a worker restart because the snapshot id itself does.
function registryTarget(tabId, id) {
  const match = typeof id === 'string' ? TARGET_ID.exec(id) : null;
  if (!match) return null;
  const nodeId = Number(match[2]);
  for (const entry of registry.values()) {
    if (entry.tabId !== tabId || !entry.snapshotId.startsWith(match[1])) continue;
    const target = entry.targets.get(nodeId);
    if (target) return { entry, target, snapshotId: entry.snapshotId, nodeId };
  }
  return null;
}

async function readTarget(tab, message) {
  const found = registryTarget(tab.id, message.id);
  if (!found) return { error: 'Observe the page again first' };
  const result = await agentCall(tab.id, found.entry, {
    op: 'read', snapshotId: found.snapshotId, nodeId: found.nodeId, cursor: message.cursor,
  });
  if (result?.error) return { error: result.error };
  return { name: result.name, role: result.role, text: result.text, nextCursor: result.nextCursor };
}

async function focusTarget(tab, message) {
  const found = registryTarget(tab.id, message.id);
  if (!found) return { error: 'Observe the page again first' };
  try {
    const result = await agentCall(tab.id, found.entry, {
      op: 'focus', snapshotId: found.snapshotId, nodeId: found.nodeId,
    });
    if (result?.error) return { error: result.error };
    return { ok: true };
  } finally {
    // Focus can scroll; older screenshot coordinates may no longer match.
    invalidateVisual(tab.id);
  }
}

async function scrollPage(tab, message) {
  if (!['up', 'down', 'left', 'right'].includes(message.direction)) {
    return { error: 'Unsupported scroll direction' };
  }
  // A strict tool schema sends an omitted optional id as null.
  if (message.id === undefined || message.id === null) {
    const record = observations.get(tab.id);
    if (!record?.documentId) return { error: STALE_PAGE };
    const result = await agentCall(tab.id, { frameId: 0, documentId: record.documentId }, {
      op: 'scroll', direction: message.direction,
    });
    if (result?.error) return { error: result.error };
    invalidateVisual(tab.id);
    return {
      ok: true,
      moved: result.moved === true,
      scrollX: result.scrollX,
      scrollY: result.scrollY,
      scrollLeft: result.scrollLeft ?? null,
      scrollTop: result.scrollTop ?? null,
    };
  }
  const found = registryTarget(tab.id, message.id);
  if (!found) return { error: 'Observe the page again first' };
  const state = await agentCall(tab.id, found.entry, {
    op: 'state', snapshotId: found.snapshotId, nodeId: found.nodeId,
  });
  if (state?.error) return { error: state.error };
  if (!state?.exists) return { error: 'Target no longer exists; observe the page again' };
  if (!state.visible || !state.inViewport) return { error: 'Scroll to the target first, then observe it again' };
  if (state.docToken !== found.entry.docToken) return { error: 'The page changed; observe it again' };
  const result = await agentCall(tab.id, found.entry, {
    op: 'scroll', direction: message.direction, snapshotId: found.snapshotId, nodeId: found.nodeId,
  });
  invalidateVisual(tab.id);
  if (result?.error) return { error: result.error };
  return {
    ok: true,
    moved: result.moved === true,
    scrollX: result.scrollX,
    scrollY: result.scrollY,
    scrollLeft: result.scrollLeft ?? null,
    scrollTop: result.scrollTop ?? null,
  };
}

function currentTargets(tabId) {
  const map = new Map();
  for (const entry of registry.values()) {
    if (entry.tabId !== tabId) continue;
    for (const [nodeId, target] of entry.targets) {
      map.set(`${entry.snapshotId}:${nodeId}`, {
        ...target,
        frameId: entry.frameId,
        snapshotId: entry.snapshotId,
        link: target.link ? target.link : null,
        modelLink: target.link ? modelUrl(target.link) : null,
        documentId: entry.documentId,
      });
    }
  }
  return map;
}

// The model names targets with one short id; policy, execution and undo keep
// the internal snapshot/node pair they were written against.
function internalSteps(tabId, steps) {
  if (!Array.isArray(steps)) return { steps };
  const out = [];
  for (const [index, raw] of steps.entries()) {
    if (!raw || typeof raw !== 'object') {
      out.push(raw);
      continue;
    }
    const { id, toId, ...rest } = raw;
    const found = registryTarget(tabId, id);
    if (!found) return { error: `Step ${index + 1}: Unknown or expired target id ${id}; observe the page again` };
    const step = { ...rest, snapshotId: found.snapshotId, nodeId: found.nodeId };
    if (toId !== undefined) {
      const end = registryTarget(tabId, toId);
      if (!end || end.snapshotId !== found.snapshotId) {
        return { error: `Step ${index + 1}: Drag targets ${id} and ${toId} must come from the same observation; observe the page again` };
      }
      step.toNodeId = end.nodeId;
    }
    out.push(step);
  }
  return { steps: out };
}

async function proposeAction(tab, message) {
  const observation = observations.get(tab.id);
  if (!observation) return { ok: false, errors: ['No current page reading: earlier target ids expired (the page changed or the extension restarted). Call observe_page and plan from the new ids'] };
  const session = createSession();
  const documentIds = new Map();
  for (const entry of registry.values()) {
    if (entry.tabId === tab.id) documentIds.set(entry.frameId, entry.docToken);
  }
  const context = {
    tabId: tab.id,
    windowId: tab.windowId,
    documentId: observation.docToken,
    documentIds,
    url: modelUrl(tab.url),
    targets: currentTargets(tab.id),
    now: Date.now(),
  };
  const translated = internalSteps(tab.id, message.payload?.steps);
  if (translated.error) return { ok: false, errors: [translated.error], message: 'Invalid proposal' };
  const outcome = validateProposal({ ...message.payload, steps: translated.steps }, context);
  if (!outcome.ok) return { ok: false, errors: outcome.errors, message: 'Invalid proposal' };
  const expected = new Map();
  for (const step of outcome.proposal.steps) {
    const entry = registry.get(step.snapshotId);
    if (!entry || entry.tabId !== tab.id) return { ok: false, errors: ['Snapshot expired; observe the page again'] };
  }
  const live = await readTargetStates(tab, outcome.proposal.steps, { strict: true }).catch((error) => ({ error }));
  if (live.error) return { ok: false, errors: [live.error.message ?? STALE_PAGE] };
  for (const step of outcome.proposal.steps) {
    const entry = registry.get(step.snapshotId);
    const state = live.get(`${step.snapshotId}:${step.nodeId}`);
    if (!state?.exists) return { ok: false, errors: ['Target no longer exists; observe the page again'] };
    const drift = driftFromObserved(step, state, entry.targets.get(step.nodeId));
    if (drift) return { ok: false, errors: [`The page changed since it was observed (${drift}); observe the page again`] };
    expected.set(`${step.snapshotId}:${step.nodeId}`, projectTargetState(state));
    if (step.toNodeId !== undefined) {
      const end = live.get(`${step.snapshotId}:${step.toNodeId}`);
      if (!end?.exists) return { ok: false, errors: ['Drag endpoint no longer exists; observe the page again'] };
      const endDrift = driftFromObserved(step, end, entry.targets.get(step.toNodeId));
      if (endDrift) return { ok: false, errors: [`The page changed since it was observed (${endDrift}); observe the page again`] };
      expected.set(`${step.snapshotId}:${step.toNodeId}`, projectTargetState(end));
    }
  }
  const proposal = { ...outcome.proposal, tabId: tab.id, windowId: tab.windowId, expected };
  const stored = {
    ...session,
    phase: PHASE.consent,
    proposal,
  };
  proposals.set(proposal.id, { session: stored, tabId: tab.id });
  return {
    ok: true,
    proposalId: proposal.id,
    summary: proposal.summary,
    risk: proposal.risk,
    undoKind: proposal.undoKind,
    stepCount: proposal.steps.length,
    autoRun: autoRuns(proposal),
  };
}

function armProposalConsent(message) {
  const stored = proposals.get(message.proposalId);
  if (!stored) return { error: 'Proposal expired; propose it again' };
  const outcome = armConsent(stored.session, { choiceSetId: message.choiceSetId });
  if (outcome.error) return { error: outcome.error };
  proposals.set(message.proposalId, { ...stored, session: outcome.session });
  return { ok: true };
}

async function confirmProposal(tab, message) {
  const stored = proposals.get(message.proposalId);
  if (!stored) return { error: 'Confirmation expired; propose the action again' };
  if (stored.tabId !== tab.id) return { error: 'The page changed; propose the action again' };
  const outcome = acceptConsent(stored.session, {
    choiceSetId: message.choiceSetId, optionValue: message.optionValue,
  });
  if (outcome.error) return { error: outcome.error };
  proposals.set(message.proposalId, { ...stored, session: outcome.session });
  if (outcome.action === 'cancel') {
    proposals.delete(message.proposalId);
    return { ok: true, action: 'cancel' };
  }
  return executeAccepted(tab, message.proposalId, outcome.session);
}

async function executeAccepted(tab, proposalId, session) {
  const proposal = session.proposal;
  let report;
  try {
    report = (await executions.run(tab.id, () => executeProposal(tab, proposal))).value;
  } catch (error) {
    report = { completed: 0, failedStep: error?.message ?? 'Execution failed', verified: false, record: null };
  }
  const finished = finishExecution(session, {
    completedSteps: report.completed,
    failedStep: report.failedStep,
    verified: report.verified,
    changed: report.changed ?? report.verified,
    undoKind: report.record?.undoKind ?? 'unavailable',
  });
  // Execution ends the proposal; undo works from the tab's undo record.
  proposals.delete(proposalId);
  return {
    ok: true,
    action: 'execute',
    report: {
      summary: proposal.summary,
      completed: report.completed,
      failedStep: report.failedStep ?? null,
      verified: report.verified,
      changed: report.changed ?? report.verified,
      undoKind: report.record?.undoKind ?? 'unavailable',
      details: report.details ?? [],
      openedTabs: report.record?.openedTabs ?? [],
      // Every page the action opened, loaded or not, so the panel can tell
      // them from a tab the user switched to.
      openedTabIds: report.record?.openedTabIds ?? [],
      openedTabsOverflow: report.record?.openedTabsOverflow === true,
    },
    phase: finished.phase,
  };
}

// The panel reports what it is doing and asks; the worker alone decides whether
// a proposal is safe to run without a question.
async function runProposal(tab, message) {
  const stored = proposals.get(message.proposalId);
  if (!stored) return { error: 'Proposal expired; propose it again' };
  if (stored.tabId !== tab.id) return { error: 'The page changed; propose the action again' };
  const outcome = autoConsent(stored.session);
  if (outcome.error) return { error: outcome.error };
  proposals.set(message.proposalId, { ...stored, session: outcome.session });
  return executeAccepted(tab, message.proposalId, outcome.session);
}

// The page agent answers at most this many targets per states call.
const STATES_PER_CALL = 400;

// States of every target the steps check, keyed `${snapshotId}:${nodeId}`,
// read in one call per observation. Each key keeps the value width of the
// last step that names it. Strict reads fail on an unreachable page; otherwise
// a target that cannot be read is left out, so its own step decides alone.
async function readTargetStates(tab, steps, { strict = false } = {}) {
  const groups = new Map();
  for (const step of steps) {
    const group = groups.get(step.snapshotId) ?? new Map();
    groups.set(step.snapshotId, group);
    group.set(step.nodeId, step.type === 'set_value');
    if (step.toNodeId !== undefined) group.set(step.toNodeId, false);
  }
  const states = new Map();
  for (const [snapshotId, group] of groups) {
    const entry = registry.get(snapshotId);
    if (!entry || entry.tabId !== tab.id) continue;
    const items = [...group].map(([nodeId, fullValue]) => ({ nodeId, fullValue }));
    for (let start = 0; start < items.length; start += STATES_PER_CALL) {
      const chunk = items.slice(start, start + STATES_PER_CALL);
      let result;
      try {
        result = await agentCall(tab.id, entry, { op: 'states', snapshotId, items: chunk });
      } catch (error) {
        if (strict) throw error;
        break;
      }
      if (strict && result?.error) throw new Error(result.error);
      chunk.forEach((item, position) => {
        const state = result?.states?.[position];
        if (state) states.set(`${snapshotId}:${item.nodeId}`, state);
      });
    }
  }
  return states;
}

async function executeProposal(tab, proposal) {
  if (executions.stopped(tab.id)) {
    return {
      completed: 0,
      failedStep: 'The page was reset before this action started; nothing was executed',
      verified: false,
      changed: false,
      record: null,
      details: [],
    };
  }
  const record = {
    transactionId: crypto.randomUUID(),
    tabId: tab.id,
    summary: proposal.summary,
    undoKind: proposal.undoKind,
    isUndo: Boolean(proposal.isUndo),
    fields: [],
    clicks: [],
    urlBefore: tab.url,
    openedTabs: [],
    openedTabsOverflow: false,
    createdAt: Date.now(),
  };
  const details = [];
  let cdp = null;
  let completed = 0;
  let failedStep = null;
  let verified = true;
  let changed = false;
  let stepNumber = 0;
  // Every page opened by any step of this action, in the order seen.
  const openedTabIds = new Set();
  // Approved state per target. Keys in `trusted` matched it when the batch
  // started, so the batch's own steps may change them; the rest must still match.
  const expectations = new Map(proposal.expected ?? []);
  let trusted = null;
  const driftFor = (step, key, state) => {
    const expected = expectations.get(key);
    if (!trusted?.has(key)) return differsFromApproved(step, state, expected);
    return documentDrift(state, expected);
  };
  try {
    cdp = await debuggerSession(tab.id);
    await setLauncherHidden(cdp, true);
    for (const [index, step] of proposal.steps.entries()) {
      stepNumber = index + 1;
      if (executions.stopped(tab.id)) {
        failedStep = 'The user left or reset the page; remaining steps were not executed';
        break;
      }
      const entry = registry.get(step.snapshotId);
      if (!entry || entry.tabId !== tab.id) {
        failedStep = `Step ${index + 1}: observe the page again`;
        break;
      }
      const fullValue = step.type === 'set_value';
      // Only an element click compares the page text before and after.
      const includeHash = step.type === 'click' && !step.point;
      const stateResult = await agentCall(tab.id, entry, {
        op: 'state', snapshotId: step.snapshotId, nodeId: step.nodeId, includeHash, fullValue,
      });
      if (!stateResult?.exists) {
        failedStep = `Step ${index + 1}: target no longer exists`;
        break;
      }
      const stale = driftFor(step, `${step.snapshotId}:${step.nodeId}`, stateResult);
      if (stale) {
        failedStep = `Step ${index + 1}: ${stale}`;
        break;
      }
      const endKey = step.toNodeId === undefined ? null : `${step.snapshotId}:${step.toNodeId}`;
      if (endKey && expectations.has(endKey)) {
        const endState = await agentCall(tab.id, entry, {
          op: 'state', snapshotId: step.snapshotId, nodeId: step.toNodeId,
        });
        const endStale = endState?.exists ? driftFor(step, endKey, endState) : 'Page state changed; observe the page again';
        if (endStale) {
          failedStep = `Step ${index + 1}: ${endStale}`;
          break;
        }
      }
      // One read of every later target, before the first step changes anything.
      if (index === 0 && proposal.steps.length > 1) {
        trusted = trustedAtStart(expectations, await readTargetStates(tab, proposal.steps.slice(1)));
      }
      const openable = OPENABLE_STEPS.has(step.type);
      const openedBefore = openedTabIds.size;
      if (openable) {
        activeExecutions.set(tab.id, {
          proposalId: proposal.id,
          frameId: entry.frameId,
          openedTabIds,
        });
      }
      let outcome;
      try {
        outcome = await executeStep(tab, step, entry, stateResult, cdp, record);
      } catch (error) {
        outcome = { ok: false, error: error?.message ?? 'Execution failed' };
      } finally {
        // Scrolling, focus, or a click can move the pixels a screenshot mapped.
        invalidateVisual(tab.id);
      }
      if (!outcome.ok) {
        activeExecutions.delete(tab.id);
        failedStep = `Step ${index + 1}: ${outcome.error ?? 'Execution failed'}`;
        break;
      }
      completed += 1;
      if (!outcome.verified) verified = false;
      if (outcome.changed ?? outcome.verified) changed = true;
      if (outcome.detail) details.push(outcome.detail);
      if (openable) {
        // Browsers report the new tab asynchronously; give the action a short,
        // bounded window from its input and never guess about pages opened later.
        const sinceInput = Date.now() - (outcome.inputAt ?? Date.now());
        const finishedWindow = await waitSlices(tab.id, Math.max(0, NEW_PAGE_WINDOW_MS - sinceInput));
        const execution = activeExecutions.get(tab.id);
        activeExecutions.delete(tab.id);
        if (!finishedWindow) {
          failedStep = 'The user left or reset the page; remaining steps were not executed';
          break;
        }
        if (execution && openedTabIds.size) record.openedTabIds = [...openedTabIds];
        // Describe only this step's pages; earlier ones were already attributed.
        const stepTabIds = [...openedTabIds].slice(openedBefore);
        if (execution && stepTabIds.length) {
          const opened = await describeOpenedTabs(tab, stepTabIds);
          record.openedTabs = opened.openedTabs;
          record.openedTabsOverflow = opened.openedTabsOverflow;
          if (opened.openedTabs.length || opened.openedTabsOverflow) {
            failedStep = 'A new page opened; remaining steps need a fresh observation.';
            verified = false;
            changed = true;
            break;
          }
        }
      }
      // Steps that send input already waited for the page to settle.
      if (!outcome.settled) await sleep(SETTLE_MS);
    }
  } catch (error) {
    const message = error?.message ?? 'Execution failed';
    failedStep = stepNumber ? `Step ${stepNumber}: ${message}` : message;
  } finally {
    activeExecutions.delete(tab.id);
    if (cdp) await setLauncherHidden(cdp, false);
    if (cdp) cdp.close();
    await detach(tab.id);
  }
  if (record.fields.length === 0 && record.clicks.length === 0) record.undoKind = 'unavailable';
  if (record.isUndo && completed === proposal.steps.length) undoRecords.delete(tab.id);
  if (!record.isUndo && record.undoKind !== 'unavailable' && record.undoKind !== 'local' && record.fields.length + record.clicks.length > 0) {
    undoRecords.set(tab.id, record);
    await chrome.storage.session.set({ [`undo:${tab.id}`]: record }).catch(() => {});
  }
  if (!record.isUndo && record.undoKind === 'local' && record.fields.length > 0) {
    undoRecords.set(tab.id, record);
    await chrome.storage.session.set({ [`undo:${tab.id}`]: record }).catch(() => {});
  }
  return { completed, failedStep, verified, changed, record, details };
}

async function executeStep(tab, step, entry, beforeState, cdp, record) {
  const { snapshotId, nodeId } = step;
  const entryFrame = entry.frameId;
  switch (step.type) {
    case 'set_value': {
      const prepared = await agentCall(tab.id, entry, {
        op: 'prepareText', snapshotId, nodeId, expected: beforeState.value,
      });
      if (prepared?.error) {
        return {
          ok: false,
          error: prepared.error === 'text_conflict'
            ? 'The field text changed; observe the page again'
            : prepared.error,
        };
      }
      if (!prepared?.ok) return { ok: false, error: 'Could not prepare the text target; observe again' };
      if (prepared.docToken !== beforeState.docToken) return { ok: false, error: 'The page changed; observe it again' };
      if (typeof prepared.before !== 'string') return { ok: false, error: 'This field cannot be read safely' };
      if (prepared.before.length > MAX_FIELD_VALUE) {
        return { ok: false, error: 'The field is too large to replace safely.' };
      }
      if (executions.stopped(tab.id)) {
        return { ok: false, error: 'The user left or reset the page; remaining steps were not executed' };
      }
      if (prepared.kind === 'segmented') {
        const result = await agentCall(tab.id, entry, {
          op: 'setValue', snapshotId, nodeId, value: step.value,
        });
        if (result?.error) return { ok: false, error: result.error };
      } else if (step.value) {
        await cdp.send('Input.insertText', { text: step.value });
      } else {
        await pressKey(cdp, 'Delete');
      }
      const finished = await agentCall(tab.id, entry, {
        op: 'finishText', snapshotId, nodeId, blur: step.blur !== false,
      });
      if (finished?.error) return { ok: false, error: finished.error };
      if (!finished?.ok) return { ok: false, error: 'Target no longer exists' };
      const after = finished.value;
      record.fields.push({
        kind: 'value', snapshotId, nodeId, frameId: entryFrame, before: prepared.before, after,
      });
      const expected = step.value;
      const matches = prepared.rich
        ? String(after).replace(/\r\n/gu, '\n').replace(/\n$/u, '') === expected
        : after === expected;
      return {
        ok: true,
        verified: matches,
        changed: prepared.before !== after,
        detail: `Filled; current value ${String(after).slice(0, 300)}`,
      };
    }
    case 'set_checked': {
      let result;
      if (beforeState.checkable && beforeState.tag === 'input') {
        result = await agentCall(tab.id, entry, { op: 'setChecked', snapshotId, nodeId, checked: step.checked });
      } else {
        const current = beforeState.ariaChecked ?? beforeState.checked;
        if (current !== null && current !== undefined && String(current) === String(step.checked)) {
          return { ok: true, verified: true, changed: false, detail: 'The control already had the requested state' };
        }
        const point = await targetPoint(tab.id, entry, snapshotId, nodeId, cdp);
        await clickPoint(cdp, point);
        result = await agentCall(tab.id, entry, { op: 'state', snapshotId, nodeId });
      }
      if (result?.error) return { ok: false, error: result.error };
      const after = result.after ?? result;
      record.fields.push({
        kind: after.ariaChecked !== undefined && result.after === undefined ? 'ariaChecked' : 'checked',
        snapshotId, nodeId, frameId: entryFrame,
        before: beforeState.ariaChecked ?? beforeState.checked,
        after: after.ariaChecked ?? after.checked,
      });
      // Target first, then the sibling the browser cleared, so undo unchecks
      // this control and then re-checks the previous one.
      if (result.previousRadio) {
        record.fields.push({
          kind: 'checked', snapshotId, nodeId: result.previousRadio, frameId: entryFrame, before: true, after: false,
        });
      }
      const actual = after.ariaChecked !== undefined && result.after === undefined ? after.ariaChecked : after.checked;
      return { ok: true, verified: String(actual) === String(step.checked), detail: `Checked state updated` };
    }
    case 'select_option': {
      const result = await agentCall(tab.id, entry, { op: 'setSelected', snapshotId, nodeId, values: step.values });
      if (result?.error) return { ok: false, error: result.error };
      record.fields.push({
        kind: 'selected', snapshotId, nodeId, frameId: entryFrame,
        before: beforeState.selected, after: result.after.selected,
      });
      const same = (result.after.selected ?? []).slice().sort().join('\u0000') === step.values.slice().sort().join('\u0000');
      return { ok: true, verified: same, detail: 'Selection updated' };
    }
    case 'set_alt': {
      const result = await agentCall(tab.id, entry, {
        op: 'setAlt', snapshotId, nodeId, alt: step.alt, present: step.present !== false,
      });
      if (result?.error) return { ok: false, error: result.error };
      record.fields.push({
        kind: 'alt', snapshotId, nodeId, frameId: entryFrame,
        before: result.before, after: result.after,
      });
      const wanted = step.present !== false;
      return {
        ok: true,
        verified: result.after.value === step.alt && result.after.present === wanted,
        detail: wanted ? 'Image description written' : 'Image description restored to unset',
      };
    }
    case 'navigate': {
      const previous = entry.documentId ?? observations.get(tab.id)?.documentId ?? null;
      const commit = waitForUrl(tab.id, previous, 8000, { frameId: entry.frameId ?? 0 });
      const result = await agentCall(tab.id, entry, {
        op: 'navigate', snapshotId, nodeId, href: step.href,
      }).catch((error) => ({ error: error?.message ?? 'The link could not be opened' }));
      if (result?.error) {
        commit.cancel();
        return { ok: false, error: result.error };
      }
      const inputAt = Date.now();
      const changed = await commit.done;
      return {
        ok: true,
        inputAt,
        verified: changed,
        changed,
        detail: changed ? 'Page opened' : 'The page did not finish opening (navigation timeout)',
      };
    }
    case 'click': {
      if (step.point) {
        const target = entry.targets.get(nodeId);
        const visual = entry.visual;
        if (!visual || target?.kind !== 'visual-region') {
          return { ok: false, error: 'Take a fresh screenshot of the page first' };
        }
        if (visual.snapshotId !== step.snapshotId) return { ok: false, error: 'The screenshot expired; observe again' };
        if (beforeState.scrollX !== visual.scroll.x || beforeState.scrollY !== visual.scroll.y) {
          return { ok: false, error: 'The page scrolled; observe again' };
        }
        const fresh = await grabPixels(cdp, visual, beforeState);
        if (fresh.error) return { ok: false, error: fresh.error };
        const hit = await agentCall(tab.id, entry, {
          op: 'hitTest', snapshotId, nodeId, x: step.point.x, y: step.point.y,
        });
        if (hit?.error) return { ok: false, error: hit.error };
        if (!hit.inside || !hit.hit || hit.hit.isFrame) {
          return { ok: false, error: 'That spot is not an available page control; observe again' };
        }
        await withModifiers(cdp, step.modifiers, () => clickPoint(cdp, step.point, {
          button: step.button, clickCount: step.clickCount, holdMs: step.holdMs,
          modifiers: step.modifiers, tabId: tab.id,
        }));
        const inputAt = Date.now();
        await sleep(SETTLE_MS);
        const after = await grabPixels(cdp, visual, beforeState, { validate: false });
        const changed = !after.error && fresh.fingerprint !== after.fingerprint;
        return {
          ok: true,
          inputAt,
          settled: true,
          changed,
          verified: false,
          detail: step.button === 'right'
            ? 'Right-click sent. Observe the page; browser-native menu items cannot be operated.'
            : changed
              ? 'Clicked; the screen changed but the result is not verified'
              : 'Clicked but no visible change was detected',
        };
      }
      const point = await targetPoint(tab.id, entry, snapshotId, nodeId, cdp);
      const before = pickState(beforeState, CLICK_FIELDS);
      await withModifiers(cdp, step.modifiers, () => clickPoint(cdp, point, {
        button: step.button, clickCount: step.clickCount, holdMs: step.holdMs,
        modifiers: step.modifiers, tabId: tab.id,
      }));
      const inputAt = Date.now();
      await sleep(SETTLE_MS);
      let after;
      try {
        after = await agentCall(tab.id, entry, { op: 'state', snapshotId, nodeId, includeHash: true });
      } catch {
        after = { exists: false, docToken: null };
      }
      const { navigated, changed } = changedSince(before, after, CLICK_FIELDS);
      const verified = step.button === 'left' && step.clickCount === 1 && step.holdMs === 0
        && !step.modifiers.length
        && Boolean(navigated || after.ariaChecked !== before.ariaChecked || after.checked !== before.checked);
      record.clicks.push({
        kind: 'click', snapshotId, nodeId, frameId: entryFrame,
        reversible: step.button === 'left' && step.clickCount === 1 && step.holdMs === 0
          && !step.modifiers.length && !navigated,
        before, after: after?.exists ? pickState(after, CLICK_FIELDS) : { docToken: null },
      });
      return {
        ok: true,
        inputAt,
        settled: true,
        changed,
        verified,
        detail: step.button === 'right'
          ? 'Right-click sent. Observe the page; browser-native menu items cannot be operated.'
          : verified
            ? 'Clicked and checked the page result'
            : changed
              ? 'Clicked; the page changed but the result is not verified'
              : 'Clicked but no confirmable change on the page',
      };
    }
    case 'hover': {
      const target = entry.targets.get(nodeId);
      const visual = entry.visual;
      let point;
      if (step.point) {
        if (!visual || target?.kind !== 'visual-region') {
          return { ok: false, error: 'Take a fresh screenshot of the page first' };
        }
        if (visual.snapshotId !== step.snapshotId) return { ok: false, error: 'The screenshot expired; observe again' };
        if (beforeState.scrollX !== visual.scroll.x || beforeState.scrollY !== visual.scroll.y) {
          return { ok: false, error: 'The page scrolled; observe again' };
        }
        const fresh = await grabPixels(cdp, visual, beforeState);
        if (fresh.error) return { ok: false, error: fresh.error };
        const hit = await agentCall(tab.id, entry, {
          op: 'hitTest', snapshotId, nodeId, x: step.point.x, y: step.point.y,
        });
        if (hit?.error) return { ok: false, error: hit.error };
        if (!hit.inside || !hit.hit || hit.hit.isFrame) {
          return { ok: false, error: 'That spot is not an available page control; observe again' };
        }
        point = step.point;
      } else {
        point = await targetPoint(tab.id, entry, snapshotId, nodeId, cdp);
      }
      await hoverPoint(cdp, point, step.durationMs, tab.id);
      await sleep(SETTLE_MS);
      return {
        ok: true,
        settled: true,
        changed: true,
        verified: false,
        detail: `Hovered for ${step.durationMs} ms; observe the page for revealed items.`,
      };
    }
    case 'blur': {
      const result = await agentCall(tab.id, entry, { op: 'blurTarget', snapshotId, nodeId });
      if (result?.error) return { ok: false, error: result.error };
      await sleep(SETTLE_MS);
      const changedNow = result.changed === true;
      return {
        ok: true,
        settled: true,
        changed: changedNow,
        verified: true,
        detail: changedNow ? 'Removed focus so the page can update.' : 'The field was not focused; nothing changed.',
      };
    }
    case 'drag': {
      const target = entry.targets.get(nodeId);
      if (!step.points) {
        const end = entry.targets.get(step.toNodeId);
        if (!target || !end) return { ok: false, error: 'A drag endpoint no longer exists; observe again' };
        if (target.kind === 'visual-region' || end.kind === 'visual-region') {
          return { ok: false, error: 'Drag endpoints need page targets, not a screenshot area' };
        }
        const scrolled = await agentCall(tab.id, entry, { op: 'scrollTo', snapshotId, nodeId });
        if (scrolled?.error) return { ok: false, error: scrolled.error };
        const readLocal = (targetId) => agentCall(tab.id, entry, {
          op: 'state', snapshotId, nodeId: targetId,
        });
        const startState = await readLocal(nodeId);
        const endState = await readLocal(step.toNodeId);
        if (!startState?.exists || !endState?.exists) {
          return { ok: false, error: 'A drag endpoint no longer exists; observe again' };
        }
        if (startState.docToken !== entry.docToken || endState.docToken !== entry.docToken) {
          return { ok: false, error: 'The page changed; observe it again' };
        }
        const visibleNow = (state) => state.visible && state.inViewport && !state.disabled;
        if (!visibleNow(startState) || !visibleNow(endState)) {
          return { ok: false, error: 'Both drag endpoints must be visible on screen; observe the page again' };
        }
        const centerOf = (state) => ({
          x: state.rect.x + state.rect.width / 2,
          y: state.rect.y + state.rect.height / 2,
        });
        const startCenter = centerOf(startState);
        const endCenter = centerOf(endState);
        for (const [point, targetId] of [[startCenter, nodeId], [endCenter, step.toNodeId]]) {
          const hit = await agentCall(tab.id, entry, {
            op: 'hitTest', snapshotId, nodeId: targetId, x: point.x, y: point.y,
          });
          if (hit?.error) return { ok: false, error: hit.error };
          if (!hit?.inside || hit.hit?.isFrame || hit.hit?.matchesTarget !== true) {
            return { ok: false, error: 'A drag endpoint is covered or was replaced; observe again' };
          }
        }
        const localPoints = [];
        for (let index = 0; index <= 5; index += 1) {
          localPoints.push({
            x: startCenter.x + ((endCenter.x - startCenter.x) * index) / 5,
            y: startCenter.y + ((endCenter.y - startCenter.y) * index) / 5,
          });
        }
        const masks = await agentCall(tab.id, entry, { op: 'masks' });
        if (masks?.error) return { ok: false, error: masks.error };
        if (localPoints.some((point) => pointMasked(point, masks.rects))
          || pointsCrossMask(localPoints, masks.rects)) {
          return { ok: false, error: 'The drag would cross a masked or embedded area' };
        }
        const offset = await framePoint(entry, 0, 0, cdp);
        const startAgain = await readLocal(nodeId);
        const endAgain = await readLocal(step.toNodeId);
        const sameRect = (left, right) => Math.abs(left.x - right.x) <= 1
          && Math.abs(left.y - right.y) <= 1
          && Math.abs(left.width - right.width) <= 1 && Math.abs(left.height - right.height) <= 1;
        if (!startAgain?.exists || !endAgain?.exists
          || startAgain.docToken !== startState.docToken || endAgain.docToken !== endState.docToken
          || !sameRect(startAgain.rect, startState.rect) || !sameRect(endAgain.rect, endState.rect)) {
          return { ok: false, error: 'The page moved while preparing the drag; observe the page again' };
        }
        await dragPoints(cdp, localPoints.map((point) => ({ x: offset.x + point.x, y: offset.y + point.y })), {
          modifiers: step.modifiers, tabId: tab.id,
        });
        const inputAt = Date.now();
        await sleep(SETTLE_MS);
        if (executions.stopped(tab.id)) {
          return {
            ok: true, inputAt, settled: true, changed: true, verified: false,
            detail: 'Cancelled during the drag; the mouse button was released.',
          };
        }
        return {
          ok: true,
          inputAt,
          settled: true,
          changed: true,
          verified: false,
          detail: 'Dragged between the two targets; observe the page for the new order or value.',
        };
      }
      const visual = entry.visual;
      if (!visual || target?.kind !== 'visual-region') {
        return { ok: false, error: 'Take a fresh screenshot of the page first' };
      }
      if (visual.snapshotId !== step.snapshotId) return { ok: false, error: 'The screenshot expired; observe again' };
      if (beforeState.scrollX !== visual.scroll.x || beforeState.scrollY !== visual.scroll.y) {
        return { ok: false, error: 'The page scrolled; observe again' };
      }
      const fresh = await grabPixels(cdp, visual, beforeState);
      if (fresh.error) return { ok: false, error: fresh.error };
      const first = await agentCall(tab.id, entry, {
        op: 'hitTest', snapshotId, nodeId, x: step.points[0].x, y: step.points[0].y,
      });
      if (!first?.inside || first.hit?.isFrame) return { ok: false, error: 'The drag start is not available' };
      await dragPoints(cdp, step.points.map(({ x, y }) => ({ x, y })), {
        modifiers: step.modifiers, tabId: tab.id,
      });
      const inputAt = Date.now();
      await sleep(SETTLE_MS);
      const after = await grabPixels(cdp, visual, beforeState, { validate: false });
      const changed = !after.error && fresh.fingerprint !== after.fingerprint;
      return {
        ok: true,
        inputAt,
        settled: true,
        changed,
        verified: false,
        detail: changed
          ? 'Dragged; the screen changed but the result is not verified'
          : 'Dragged but no visible change was detected',
      };
    }
    case 'press_key': {
      const focused = await agentCall(tab.id, entry, { op: 'focus', snapshotId, nodeId });
      if (focused?.error) return { ok: false, error: focused.error };
      const before = await agentCall(tab.id, entry, { op: 'state', snapshotId, nodeId, includeHash: true });
      if (!before?.exists) return { ok: false, error: 'Target no longer exists' };
      if (!before.focused) return { ok: false, error: 'Could not focus the target for the key' };
      await withModifiers(cdp, step.modifiers, () => pressKey(cdp, step.key, step.modifiers));
      const inputAt = Date.now();
      await sleep(SETTLE_MS);
      let after;
      try {
        after = await agentCall(tab.id, entry, { op: 'state', snapshotId, nodeId, includeHash: true });
      } catch {
        after = { exists: false };
      }
      const { changed } = changedSince(before, after, KEY_FIELDS);
      return {
        ok: true,
        inputAt,
        settled: true,
        changed,
        verified: false,
        detail: changed
          ? 'Sent the key and observed a change'
          : 'Sent the key but no change was confirmed',
      };
    }
    default:
      return { ok: false, error: 'Unknown step' };
  }
}

async function requestUndo(tab) {
  return (await executions.run(tab.id, () => undoLastAction(tab))).value;
}

async function undoLastAction(tab) {
  let record = undoRecords.get(tab.id);
  if (!record) {
    const stored = await chrome.storage.session.get(`undo:${tab.id}`).catch(() => ({}));
    record = stored[`undo:${tab.id}`] ?? null;
    if (record) undoRecords.set(tab.id, record);
  }
  if (!record) return { unavailable: true, reason: 'No action to undo' };
  if (record.undoKind === 'unavailable') return { unavailable: true, reason: 'This kind of action cannot be undone automatically' };
  const checked = await detectConflict(record);
  if (checked.conflict) return { conflict: true, reason: checked.conflict };
  const expectedAgainstRecord = checked.expected;
  if (record.undoKind === 'local') {
    const steps = [];
    for (const field of record.fields) steps.push(inverseStep(field));
    const proposal = {
      id: crypto.randomUUID(),
      tabId: tab.id,
      summary: `Undo: ${record.summary}`,
      steps,
      risk: 'local',
      undoKind: 'local',
      isUndo: true,
      documentToken: null,
      expected: expectedAgainstRecord,
    };
    const report = await executeProposal(tab, proposal);
    if (report.completed > 0) {
      undoRecords.delete(tab.id);
      await chrome.storage.session.remove(`undo:${tab.id}`).catch(() => {});
    }
    return { ok: report.completed === steps.length, report };
  }
  const steps = [];
  for (const field of record.fields) steps.push(inverseStep(field));
  for (const click of record.clicks) {
    if (click.reversible !== true) continue;
    if (click.before?.ariaChecked !== click.after?.ariaChecked
      || click.before?.checked !== click.after?.checked) {
      steps.push({ type: 'click', snapshotId: click.snapshotId, nodeId: click.nodeId });
    }
  }
  if (steps.length === 0) return { unavailable: true, reason: 'No step can be safely restored' };
  const proposal = {
    id: crypto.randomUUID(),
    tabId: tab.id,
    windowId: tab.windowId,
    documentId: null,
    url: modelUrl(tab.url),
    summary: `Undo: ${record.summary}`,
    steps,
    risk: 'compensating',
    undoKind: 'compensating',
    createdAt: Date.now(),
    status: 'proposed',
    isUndo: true,
    expected: expectedAgainstRecord,
  };
  const session = { ...createSession(), phase: PHASE.consent, proposal };
  proposals.set(proposal.id, { session, tabId: tab.id });
  return {
    ok: true,
    requiresConsent: true,
    proposalId: proposal.id,
    summary: proposal.summary,
    risk: 'compensating',
    undoKind: 'compensating',
    stepCount: steps.length,
  };
}

function inverseStep(field) {
  const base = { snapshotId: field.snapshotId, nodeId: field.nodeId };
  if (field.kind === 'value') return { ...base, type: 'set_value', value: field.before ?? '' };
  if (field.kind === 'checked' || field.kind === 'ariaChecked') {
    return { ...base, type: 'set_checked', checked: field.before === true || field.before === 'true' };
  }
  if (field.kind === 'selected') return { ...base, type: 'select_option', values: field.before ?? [] };
  if (field.kind === 'alt') {
    return {
      ...base,
      type: 'set_alt',
      alt: field.before?.value ?? '',
      present: field.before?.present !== false,
    };
  }
  throw new Error('Unknown undo field');
}

async function detectConflict(record) {
  const expected = new Map();
  for (const field of record.fields) {
    const entry = registry.get(field.snapshotId);
    if (!entry || entry.tabId !== record.tabId) return { conflict: 'Page snapshot expired; cannot undo safely' };
    const state = await agentCall(record.tabId, entry, {
      op: 'state', snapshotId: field.snapshotId, nodeId: field.nodeId,
      fullValue: field.kind === 'value',
    }).catch(() => null);
    if (!state?.exists) return { conflict: 'Target was replaced; cannot undo safely' };
    const conflict = conflictFor(field, state);
    if (conflict) return { conflict };
    expected.set(`${field.snapshotId}:${field.nodeId}`, projectTargetState(state));
  }
  for (const click of record.clicks) {
    if (click.reversible !== true) continue;
    const entry = registry.get(click.snapshotId);
    if (!entry) return { conflict: 'Page snapshot expired; cannot undo safely' };
    const state = await agentCall(record.tabId, entry, {
      op: 'state', snapshotId: click.snapshotId, nodeId: click.nodeId,
    }).catch(() => null);
    if (!state?.exists) return { conflict: 'Target was replaced; cannot undo safely' };
    if (changedSince(click.after, state, CONFLICT_CLICK_FIELDS).changed) {
      return { conflict: 'Page state changed afterwards; cannot undo safely' };
    }
    expected.set(`${click.snapshotId}:${click.nodeId}`, projectTargetState(state));
  }
  return { conflict: null, expected };
}

async function resetSession(tabId, { clearSnapshots = false } = {}) {
  if (!Number.isInteger(tabId)) return { ok: true };
  clearTab(tabId, clearSnapshots ? 'turnPage' : 'turn');
  return { ok: true };
}

async function waitForCandidateHttp(tabId, timeoutMs) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return null;
  if (pageTab(tab)) return tab;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      clearTimeout(timer);
      resolve(value);
    };
    const updated = (id, info, changed) => {
      if (id !== tabId) return;
      const candidate = changed ?? info;
      if (candidate && pageTab(candidate)) finish(candidate);
    };
    const removed = (id) => {
      if (id === tabId) finish(null);
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

async function describeOpenedTabs(sourceTab, ids) {
  const openedTabs = [];
  for (const tabId of ids.slice(0, MAX_OPENED_TABS)) {
    const tab = await waitForCandidateHttp(tabId, OPENED_TAB_TIMEOUT_MS);
    if (!tab) continue;
    openedTabs.push({
      tabId: tab.id,
      windowId: tab.windowId,
      sourceTabId: sourceTab.id,
      title: tab.title ?? '',
      url: modelUrl(tab.url),
      origin: originOf(tab.url),
    });
  }
  return { openedTabs, openedTabsOverflow: ids.length > MAX_OPENED_TABS };
}

async function activateTab(message) {
  if (!Number.isInteger(message.tabId) || !Number.isInteger(message.windowId)) {
    return { error: 'Invalid tab activation' };
  }
  let tab;
  try {
    tab = await chrome.tabs.get(message.tabId);
  } catch {
    return { error: 'The opened page is no longer available' };
  }
  if (tab.windowId !== message.windowId) return { error: 'The opened page moved to another window; choose the page again.' };
  if (!pageTab(tab)) return { error: 'The opened page is not a regular web page' };
  // Putting the source page back is only right while the page the action opened
  // is still in front; a tab the user has picked since stays selected.
  if (Number.isInteger(message.expectedActiveTabId)) {
    const [active] = await chrome.tabs.query({ active: true, windowId: message.windowId }).catch(() => []);
    if (active?.id !== message.expectedActiveTabId) return { ok: false, skipped: true };
  }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!pageTab(fresh)) return { error: 'The opened page is no longer readable' };
  trackTab(fresh);
  return {
    ok: true,
    tabId: fresh.id,
    windowId: fresh.windowId,
    title: fresh.title ?? '',
    url: modelUrl(fresh.url),
    origin: originOf(fresh.url),
  };
}

// While the panel asks a question, the launcher in each page of that window
// catches Control+Shift and the question's numbers, so the user can answer
// even when keyboard focus is in the page (a page the assistant just brought
// forward takes focus, for one). Kept in session storage: a question can
// outlast the worker's idle shutdown.
const CHOICE_KEYS_PREFIX = 'choiceKeys:';

async function choiceKeysFor(windowId) {
  if (!Number.isInteger(windowId)) return null;
  const key = `${CHOICE_KEYS_PREFIX}${windowId}`;
  const stored = await chrome.storage.session.get(key);
  return stored[key] ?? null;
}

async function broadcastChoiceKeys(windowId, choiceKeys) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  await Promise.all(tabs
    .filter((tab) => Number.isInteger(tab.id) && pageTab(tab))
    .map((tab) => chrome.tabs.sendMessage(tab.id, { type: 'CHOICE_KEYS', choiceKeys }, { frameId: 0 })
      .catch(() => {})));
}

// Serialized: replacing a question withdraws the old keys and publishes the
// new ones back to back, and the pages must end on the newest.
let choiceKeysQueue = Promise.resolve();

function storeChoiceKeys(windowId, choiceKeys) {
  const run = async () => {
    const key = `${CHOICE_KEYS_PREFIX}${windowId}`;
    if (choiceKeys) await chrome.storage.session.set({ [key]: choiceKeys });
    else await chrome.storage.session.remove(key);
    await broadcastChoiceKeys(windowId, choiceKeys);
  };
  const next = choiceKeysQueue.then(run, run);
  choiceKeysQueue = next.catch(() => {});
  return next;
}

async function setChoiceKeys(message) {
  if (!Number.isInteger(message.windowId)) return { error: 'Invalid window' };
  const numbers = Array.isArray(message.numbers)
    ? [...new Set(message.numbers.filter((number) => typeof number === 'string' && /^[1-9]$/u.test(number)))]
    : [];
  const choiceId = typeof message.choiceId === 'string' && message.choiceId ? message.choiceId : null;
  await storeChoiceKeys(message.windowId, choiceId && numbers.length ? { choiceId, numbers } : null);
  return { ok: true };
}

async function forwardChoiceKey(message, tab) {
  const choiceKeys = await choiceKeysFor(tab.windowId);
  if (!choiceKeys) return { ok: false, choiceKeys: null };
  // Only the page in front of the user answers, never while the assistant's
  // own input is running in it, and only the question it was told about.
  if (!tab.active || activeExecutions.has(tab.id)
    || message.choiceId !== choiceKeys.choiceId || !choiceKeys.numbers.includes(message.key)) {
    return { ok: false, choiceKeys };
  }
  try {
    await chrome.runtime.sendMessage({
      type: 'CHOICE_KEY', windowId: tab.windowId, choiceId: choiceKeys.choiceId, key: message.key,
    });
  } catch {
    // No panel received it: the question closed with the panel.
    await storeChoiceKeys(tab.windowId, null).catch(() => {});
    return { ok: false, choiceKeys: null };
  }
  return { ok: true, choiceKeys };
}

async function setLauncherPosition(position, sourceTabId) {
  if (!isLauncherPosition(position)) return { error: 'Invalid launcher position' };
  const next = { x: position.x, y: position.y };
  try {
    await chrome.storage.local.set({ launcherPosition: next });
  } catch {
    return { error: 'Could not save the Assistant button position. Try again.' };
  }
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(tabs
    .filter((tab) => tab.id !== sourceTabId && Number.isInteger(tab.id) && pageTab(tab))
    .map((tab) => chrome.tabs.sendMessage(tab.id, { type: 'SET_LAUNCHER_POSITION', position: next }).catch(() => {})));
  return { ok: true, position: next };
}

function waitForUrl(tabId, previousDocumentId = null, timeoutMs = 8000, { frameId = 0 } = {}) {
  let settled = false;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const cleanup = () => {
    chrome.webNavigation.onCommitted.removeListener(listener);
    chrome.tabs.onRemoved.removeListener(removed);
    clearTimeout(timer);
  };
  const finish = (value) => {
    if (settled) return;
    settled = true;
    cleanup();
    settle(value);
  };
  const listener = (details) => {
    if (details.tabId !== tabId || details.frameId !== frameId) return;
    // Same-document history updates and the old document's own commit do not
    // prove this navigation opened anything.
    if (previousDocumentId && details.documentId === previousDocumentId) return;
    finish(true);
  };
  const removed = (id) => {
    if (id === tabId) finish(false);
  };
  chrome.webNavigation.onCommitted.addListener(listener);
  chrome.tabs.onRemoved.addListener(removed);
  const timer = setTimeout(() => finish(false), timeoutMs);
  return { done, cancel: () => finish(false) };
}

const AUTO_ATTACH = Object.freeze({
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'iframe', exclude: false }],
});

async function detach(tabId) {
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

async function debuggerSession(tabId) {
  let fresh = false;
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
    fresh = true;
  } catch (error) {
    const message = String(error?.message ?? '');
    if (!/already attached/i.test(message)) {
      throw new Error(`Could not connect to the page debugger: ${message || 'close DevTools and try again'}`);
    }
  }
  // docFrames and frameTree are caches of what the browser reported; every
  // target or context change drops both, so they never outlive the layout.
  // frameEpoch counts those drops: a collection that awaited across one must
  // not store what it saw.
  const cdp = {
    tabId, fresh, sessions: new Set(['']), contexts: [], docFrames: new Map(), frameTree: null, frameEpoch: 0,
  };
  const forgetFrames = () => {
    cdp.docFrames.clear();
    cdp.frameTree = null;
    cdp.frameEpoch += 1;
  };
  const onEvent = (source, method, params) => {
    if (source?.tabId !== tabId) return;
    const sessionId = source.sessionId ?? '';
    if (method === 'Target.attachedToTarget') {
      const child = params?.sessionId;
      if (!child) return;
      cdp.sessions.add(child);
      forgetFrames();
      // Flat sessions are not recursive: enable the child and let it attach
      // its own embedded descendants.
      cdp.send('Runtime.enable', {}, child).catch(() => {});
      cdp.send('Target.setAutoAttach', AUTO_ATTACH, child).catch(() => {});
    } else if (method === 'Target.detachedFromTarget') {
      cdp.sessions.delete(params?.sessionId ?? '');
      cdp.contexts = cdp.contexts.filter((context) => context.sessionId !== params?.sessionId);
      forgetFrames();
    } else if (method === 'Runtime.executionContextCreated') {
      const context = params?.context;
      if (!context || !Number.isInteger(context.id)) return;
      cdp.contexts.push({
        sessionId,
        contextId: context.id,
        frameId: context.auxData?.frameId ?? null,
      });
      // A new context can mean a new frame in the tree.
      cdp.frameTree = null;
      cdp.frameEpoch += 1;
    } else if (method === 'Runtime.executionContextDestroyed') {
      cdp.contexts = cdp.contexts.filter((context) => !(context.sessionId === sessionId
        && context.contextId === params?.executionContextId));
      forgetFrames();
    } else if (method === 'Runtime.executionContextsCleared') {
      cdp.contexts = cdp.contexts.filter((context) => context.sessionId !== sessionId);
      forgetFrames();
    }
  };
  chrome.debugger.onEvent.addListener(onEvent);
  cdp.send = (method, params, sessionId = '') => (sessionId
    ? chrome.debugger.sendCommand({ tabId, sessionId }, method, params)
    : chrome.debugger.sendCommand({ tabId }, method, params));
  cdp.close = () => chrome.debugger.onEvent.removeListener(onEvent);
  try {
    await cdp.send('Target.setAutoAttach', AUTO_ATTACH);
    await cdp.send('Runtime.enable');
  } catch {
    // Geometry needs a proven mapping; absence of contexts fails closed there.
  }
  return cdp;
}

async function documentFrameMap(cdp, tokens) {
  const wanted = new Set(tokens.filter(Boolean));
  const found = new Map();
  if (!wanted.size) return found;
  const epoch = cdp.frameEpoch;
  // Contexts already matched to a document, so each is evaluated at most once.
  const matched = new Set();
  for (const token of wanted) {
    const cached = cdp.docFrames.get(token);
    if (!cached) continue;
    found.set(token, cached);
    matched.add(`${cached.sessionId}:${cached.frameId}`);
  }
  const deadline = Date.now() + 1000;
  while (found.size < wanted.size && Date.now() < deadline) {
    for (const context of cdp.contexts) {
      if (found.size === wanted.size) break;
      if (!context.frameId) continue;
      if (matched.has(`${context.sessionId}:${context.frameId}`)) continue;
      const value = await cdp.send('Runtime.evaluate', {
        expression: 'globalThis.__accessAssistAgent?.docToken ?? null',
        contextId: context.contextId,
        returnByValue: true,
      }, context.sessionId).then((response) => response?.result?.value ?? null).catch(() => null);
      if (wanted.has(value) && !found.has(value)) {
        found.set(value, { frameId: context.frameId, sessionId: context.sessionId });
        matched.add(`${context.sessionId}:${context.frameId}`);
      }
    }
    if (found.size === wanted.size) break;
    // Bounded discovery of browser-provided contexts; no page action runs yet.
    await sleep(20);
  }
  if (cdp.frameEpoch === epoch) {
    for (const [token, info] of found) cdp.docFrames.set(token, info);
  }
  return found;
}

async function frameTreeSessions(cdp) {
  if (cdp.frameTree) return cdp.frameTree;
  const epoch = cdp.frameEpoch;
  const roots = new Map();
  const parents = new Map();
  let complete = true;
  const collect = async (sessionId) => {
    const response = await cdp.send('Page.getFrameTree', {}, sessionId).catch(() => null);
    const tree = response?.frameTree;
    if (!tree) {
      complete = false;
      return;
    }
    roots.set(tree.frame.id, sessionId);
    const walk = (node, parentId) => {
      if (parentId && !parents.has(node.frame.id)) parents.set(node.frame.id, parentId);
      for (const child of node.childFrames ?? []) walk(child, node.frame.id);
    };
    walk(tree, null);
  };
  await collect('');
  for (const sessionId of [...cdp.sessions]) {
    if (sessionId) await collect(sessionId);
  }
  const frameTree = { roots, parents };
  // A failed or interrupted collection still answers this caller but is not
  // kept, so the next call reads the tree again.
  if (complete && cdp.frameEpoch === epoch) cdp.frameTree = frameTree;
  return frameTree;
}

async function frameOffset(cdp, frameId) {
  const { roots, parents } = await frameTreeSessions(cdp);
  let current = frameId;
  let x = 0;
  let y = 0;
  let guard = 0;
  const levels = [];
  while (parents.has(current) && guard < 32) {
    guard += 1;
    const parentId = parents.get(current);
    const sessionId = roots.get(parentId) ?? '';
    await cdp.send('DOM.enable', {}, sessionId).catch(() => {});
    const owner = await cdp.send('DOM.getFrameOwner', { frameId: current }, sessionId);
    if (!owner?.backendNodeId) throw new Error('Could not prove the embedded frame position; observe again');
    await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, sessionId).catch(() => {});
    const model = await cdp.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId);
    const quad = model?.model?.content;
    if (!quad || quad.length < 8) throw new Error('Could not prove the embedded frame position; observe again');
    x += Math.min(quad[0], quad[2], quad[4], quad[6]);
    y += Math.min(quad[1], quad[3], quad[5], quad[7]);
    levels.push({ sessionId, frameId: parentId, owner: owner.backendNodeId, x, y });
    current = parentId;
  }
  if (guard >= 32) throw new Error('Could not prove the embedded frame position; observe again');
  return { x, y, levels };
}

async function framePoint(entry, x, y, cdp) {
  if (!entry?.docToken) throw new Error('Could not prove the embedded frame position; observe again');
  const mapped = (await documentFrameMap(cdp, [entry.docToken])).get(entry.docToken);
  if (!mapped) throw new Error('Could not prove the embedded frame position; observe again');
  const offset = await frameOffset(cdp, mapped.frameId);
  return {
    x: offset.x + x,
    y: offset.y + y,
    levels: offset.levels.map((level) => ({ ...level, x: level.x + x, y: level.y + y })),
  };
}

// The in-frame hit test cannot see parent-page overlays; prove each frame
// owner is topmost at the point, from an isolated world page scripts cannot patch.
async function assertFramesTopmost(cdp, levels) {
  for (const level of levels) {
    const world = await cdp.send('Page.createIsolatedWorld', {
      frameId: level.frameId, worldName: 'accessassist-hit',
    }, level.sessionId).catch(() => null);
    const resolved = world?.executionContextId
      ? await cdp.send('DOM.resolveNode', {
        backendNodeId: level.owner, executionContextId: world.executionContextId,
      }, level.sessionId).catch(() => null)
      : null;
    if (!resolved?.object?.objectId) throw new Error('Could not prove the embedded frame position; observe again');
    const topmost = await cdp.send('Runtime.callFunctionOn', {
      objectId: resolved.object.objectId,
      functionDeclaration: 'function (x, y) { return this.getRootNode().elementFromPoint(x, y) === this; }',
      arguments: [{ value: level.x }, { value: level.y }],
      returnByValue: true,
    }, level.sessionId).catch(() => null);
    if (topmost?.result?.value !== true) throw new Error('The embedded area is covered; observe the page again');
  }
}

async function targetPoint(tabId, entry, snapshotId, nodeId, cdp) {
  const scrolled = await agentCall(tabId, entry, { op: 'scrollTo', snapshotId, nodeId });
  if (scrolled?.error) throw new Error(scrolled.error);
  const state = scrolled.state ?? await agentCall(tabId, entry, { op: 'state', snapshotId, nodeId });
  if (!state?.exists) throw new Error('Target no longer exists');
  if (!state.visible) throw new Error('Target is not visible');
  const local = { x: state.rect.x + state.rect.width / 2, y: state.rect.y + state.rect.height / 2 };
  const hit = await agentCall(tabId, entry, { op: 'hitTest', snapshotId, nodeId, x: local.x, y: local.y });
  if (hit?.error) throw new Error(hit.error);
  if (!hit?.inside || hit.hit?.isFrame || hit.hit?.matchesTarget !== true) {
    throw new Error('The target is covered or was replaced; observe the page again');
  }
  const point = await framePoint(entry, local.x, local.y, cdp);
  const viewport = await cdp.send('Page.getLayoutMetrics').catch(() => null);
  const size = viewport?.cssLayoutViewport;
  if (size && (point.x < 0 || point.y < 0 || point.x > size.clientWidth || point.y > size.clientHeight)) {
    throw new Error('Target is outside the viewport');
  }
  await assertFramesTopmost(cdp, point.levels);
  return { x: point.x, y: point.y };
}

async function waitSlices(tabId, totalMs) {
  const deadline = Date.now() + totalMs;
  let remaining = totalMs;
  while (remaining > 0) {
    if (executions.stopped(tabId)) return false;
    await sleep(Math.min(50, remaining));
    remaining = deadline - Date.now();
  }
  return !executions.stopped(tabId);
}

const MODIFIER_MASKS = Object.freeze({ Alt: 1, Control: 2, Meta: 4, Shift: 8 });
const MODIFIER_DEFS = Object.freeze({
  Alt: { key: 'Alt', code: 'AltLeft', virtual: 18 },
  Control: { key: 'Control', code: 'ControlLeft', virtual: 17 },
  Meta: { key: 'Meta', code: 'MetaLeft', virtual: 91 },
  Shift: { key: 'Shift', code: 'ShiftLeft', virtual: 16 },
});

function modifiersMask(modifiers = []) {
  return modifiers.reduce((mask, name) => mask | (MODIFIER_MASKS[name] ?? 0), 0);
}

async function withModifiers(cdp, modifiers = [], run) {
  const pressed = [];
  try {
    for (const name of modifiers) {
      const def = MODIFIER_DEFS[name];
      if (!def) throw new Error('Unsupported modifier');
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.virtual,
        nativeVirtualKeyCode: def.virtual,
        modifiers: modifiersMask(pressed) | MODIFIER_MASKS[name],
      });
      pressed.push(name);
    }
    return await run();
  } finally {
    for (const name of [...pressed].reverse()) {
      const def = MODIFIER_DEFS[name];
      const rest = pressed.filter((candidate) => candidate !== name);
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.virtual,
        nativeVirtualKeyCode: def.virtual,
        modifiers: modifiersMask(rest),
      }).catch(() => {});
      pressed.splice(pressed.indexOf(name), 1);
    }
  }
}

async function clickPoint(cdp, point, options = {}) {
  const {
    button = 'left', clickCount = 1, holdMs = 0, modifiers = [], tabId = null,
  } = options;
  const buttons = button === 'right' ? 2 : 1;
  const mask = modifiersMask(modifiers);
  const press = (count) => cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: point.x, y: point.y, button, buttons, clickCount: count, modifiers: mask,
  });
  const release = (count) => cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: point.x, y: point.y, button, buttons: 0, clickCount: count, modifiers: mask,
  });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0, modifiers: mask });
  let down = 0;
  try {
    if (clickCount === 2) {
      await press(1);
      await release(1);
      await press(2);
      down = 2;
      await release(2);
      down = 0;
    } else {
      await press(1);
      down = 1;
      if (holdMs > 0) await waitSlices(tabId ?? -1, holdMs);
      await release(1);
      down = 0;
    }
  } finally {
    // Some pages commit on release; never leave the button held after a failure.
    if (down) await release(down).catch(() => {});
  }
}

async function hoverPoint(cdp, point, durationMs, tabId) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0 });
  if (durationMs > 0) await waitSlices(tabId, durationMs);
}

const KEY_DEFS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', virtual: 13, text: '\r' },
  Space: { key: ' ', code: 'Space', virtual: 32, text: ' ' },
  Escape: { key: 'Escape', code: 'Escape', virtual: 27 },
  Tab: { key: 'Tab', code: 'Tab', virtual: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', virtual: 8 },
  Delete: { key: 'Delete', code: 'Delete', virtual: 46 },
  F2: { key: 'F2', code: 'F2', virtual: 113 },
  F10: { key: 'F10', code: 'F10', virtual: 112 },
  ContextMenu: { key: 'ContextMenu', code: 'ContextMenu', virtual: 93 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', virtual: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', virtual: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', virtual: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', virtual: 39 },
  Home: { key: 'Home', code: 'Home', virtual: 36 },
  End: { key: 'End', code: 'End', virtual: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', virtual: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', virtual: 34 },
});

function keyDef(name) {
  const named = KEY_DEFS[name];
  if (named) return named;
  if (/^[a-z]$/u.test(name)) {
    const upper = name.toUpperCase();
    return { key: name, code: `Key${upper}`, virtual: upper.charCodeAt(0), text: name };
  }
  if (/^[0-9]$/u.test(name)) {
    return { key: name, code: `Digit${name}`, virtual: name.charCodeAt(0), text: name };
  }
  return null;
}

// CDP key events skip macOS key bindings, so a Control or Command chord edits
// nothing there; name the editing command instead. Other systems already run
// these chords, and naming the command too would apply it twice.
let macPlatform = null;
function isMac() {
  macPlatform ??= chrome.runtime.getPlatformInfo()
    .then((info) => info?.os === 'mac')
    .catch(() => false);
  return macPlatform;
}

export function macEditCommand(key, { command = false, shift = false } = {}) {
  if (!command) return null;
  if (key === 'a') return shift ? null : 'selectAll';
  if (key === 'z') return shift ? 'redo' : 'undo';
  if (key === 'y') return shift ? null : 'redo';
  return null;
}

async function pressKey(cdp, name, modifiers = []) {
  const def = keyDef(name);
  if (!def) throw new Error('Unsupported key');
  const shift = modifiers.includes('Shift');
  const command = modifiers.includes('Control') || modifiers.includes('Meta');
  const alt = modifiers.includes('Alt');
  const mask = modifiersMask(modifiers);
  let key = def.key;
  let text = def.text;
  if (shift && /^[a-z]$/u.test(key)) key = key.toUpperCase();
  // Shortcut chords must not also type a character.
  if (command || alt) text = undefined;
  else if (shift && text) text = key;
  const editing = !alt && await isMac() ? macEditCommand(def.key, { command, shift }) : null;
  const base = {
    key,
    code: def.code,
    windowsVirtualKeyCode: def.virtual,
    nativeVirtualKeyCode: def.virtual,
    modifiers: mask,
    ...(text ? { text, unmodifiedText: def.text ?? text } : {}),
  };
  await cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown',
    ...base,
    ...(editing ? { commands: [editing] } : {}),
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code: def.code,
    windowsVirtualKeyCode: def.virtual,
    nativeVirtualKeyCode: def.virtual,
    modifiers: mask,
  });
}

async function dragPoints(cdp, mapped, { modifiers = [], tabId = null } = {}) {
  if (!mapped.length) return;
  const mask = modifiersMask(modifiers);
  const [start, ...rest] = mapped;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, buttons: 0, modifiers: mask });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1, modifiers: mask,
  });
  let last = start;
  try {
    for (const point of rest) {
      if (tabId !== null && executions.stopped(tabId)) break;
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1, modifiers: mask,
      });
      last = point;
      if (tabId !== null) await waitSlices(tabId, 30);
      else await sleep(30);
    }
  } finally {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1, modifiers: mask,
    }).catch(() => {});
  }
}

const PASSWORD_AUTOCOMPLETE = new Set(['current-password', 'new-password']);

function captureError(error) {
  const message = String(error?.message ?? '');
  if (message === NOT_WEB_PAGE || message === STALE_PAGE || message === TOO_LARGE_TO_MASK) return message;
  return `Could not capture the screen: ${message || 'the page did not respond'}`;
}

async function captureCensus(tab, expectedDocumentId) {
  let fresh;
  try {
    fresh = await chrome.tabs.get(tab.id);
  } catch {
    throw new Error(STALE_PAGE);
  }
  if (!fresh) throw new Error(STALE_PAGE);
  // Embedded frames and a page still loading (ads often never finish) no
  // longer stop a screenshot: frames are painted over instead.
  const frames = await framesFor(tab.id);
  const top = pinnedTop(frames, expectedDocumentId);
  if (!httpUrl(top.url)) throw new Error(NOT_WEB_PAGE);
  return { top, frames };
}

function attributesOf(node) {
  const map = new Map();
  const flat = node?.attributes ?? [];
  for (let index = 0; index + 1 < flat.length; index += 2) {
    map.set(String(flat[index]).toLowerCase(), String(flat[index + 1]));
  }
  return map;
}

const TOO_LARGE_TO_MASK = 'The page is too large to check for private areas; screenshot not taken.';
const EMBEDDED_TAGS = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED']);

// Areas a screenshot must not show: embedded documents (content from another
// site the user was not asked about) and password fields, wherever they live,
// shadow roots included. They are painted black rather than refusing the whole
// screenshot. Fields that are not rendered have no box and show nothing.
// viewport is the area the screenshot covers; offset moves the browser's
// viewport-relative boxes into it (the scroll position for a full-page shot).
async function sensitiveAreas(cdp, root, viewport, offset = { x: 0, y: 0 }) {
  const found = [];
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    if (visited > 200_000) throw new Error(TOO_LARGE_TO_MASK);
    visited += 1;
    const node = stack.pop();
    if (!node) continue;
    const name = String(node.nodeName ?? '').toUpperCase();
    if (EMBEDDED_TAGS.has(name) || node.contentDocument) {
      found.push({ node, reason: 'embedded' });
      continue;
    }
    if (name === 'INPUT' || name === 'TEXTAREA') {
      const attrs = attributesOf(node);
      if ((name === 'INPUT' && (attrs.get('type') ?? '').toLowerCase() === 'password')
        || PASSWORD_AUTOCOMPLETE.has((attrs.get('autocomplete') ?? '').toLowerCase())) {
        found.push({ node, reason: 'password' });
      }
    }
    for (const child of node.children ?? []) stack.push(child);
    for (const shadow of node.shadowRoots ?? []) stack.push(shadow);
  }
  const boxes = await Promise.all(found.map(({ node }) => (
    cdp.send('DOM.getBoxModel', { backendNodeId: node.backendNodeId }).catch(() => null)
  )));
  const areas = [];
  for (const [index, { reason }] of found.entries()) {
    const quad = boxes[index]?.model?.border;
    if (!Array.isArray(quad) || quad.length < 8) continue;
    const xs = [quad[0], quad[2], quad[4], quad[6]].map((value) => value + offset.x);
    const ys = [quad[1], quad[3], quad[5], quad[7]].map((value) => value + offset.y);
    const left = Math.max(0, Math.floor(Math.min(...xs)) - 1);
    const top = Math.max(0, Math.floor(Math.min(...ys)) - 1);
    const right = Math.min(viewport.width, Math.ceil(Math.max(...xs)) + 1);
    const bottom = Math.min(viewport.height, Math.ceil(Math.max(...ys)) + 1);
    if (right <= left || bottom <= top) continue;
    areas.push({ x: left, y: top, width: right - left, height: bottom - top, reason });
  }
  return areas;
}

// A fresh attach shows Chrome's "started debugging this browser" bar, which
// slides in a moment later and shrinks the viewport. A renderer paused in the
// middle of that resize never paints the resized frame, and
// Page.captureScreenshot waits for that frame forever. So before pausing, wait
// for the size to change and then hold still. If no bar appears (already
// attached, or the browser hides it), the wait ends after appearMs.
async function settleViewport(cdp, { appearMs = 600, stableMs = 100, stepMs = 50, limitMs = 2000 } = {}) {
  const size = async () => {
    const view = (await cdp.send('Page.getLayoutMetrics').catch(() => null))?.cssLayoutViewport;
    return view ? `${view.clientWidth}x${view.clientHeight}` : null;
  };
  let last = await size();
  if (last === null) return;
  const started = Date.now();
  let changedAt = null;
  while (Date.now() - started < limitMs) {
    await sleep(stepMs);
    const now = await size();
    if (now !== last) {
      last = now;
      changedAt = Date.now();
    } else if (changedAt === null ? Date.now() - started >= appearMs : Date.now() - changedAt >= stableMs) {
      return;
    }
  }
}

function debuggerEventBarrier(tabId, method, timeoutMs) {
  let settled = false;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const listener = (source, name) => {
    if (source?.tabId !== tabId || name !== method) return;
    finish(true);
  };
  const finish = (value) => {
    if (settled) return;
    settled = true;
    chrome.debugger.onEvent.removeListener(listener);
    clearTimeout(timer);
    settle(value);
  };
  chrome.debugger.onEvent.addListener(listener);
  const timer = setTimeout(() => finish(false), timeoutMs);
  return { done, cancel: () => finish(false) };
}

// keepAttached leaves the debugger on the tab for the caller's next capture,
// so Chrome's debugging bar appears and resizes the page once per batch; the
// caller detaches when the batch ends.
async function withPausedRenderer(tab, expectedDocumentId, { prepare = null, restore = null, run, keepAttached = false }) {
  try {
    await captureCensus(tab, expectedDocumentId);
  } catch (error) {
    return { error: captureError(error) };
  }
  let cdp;
  try {
    cdp = await debuggerSession(tab.id);
  } catch (error) {
    return { error: captureError(error) };
  }
  let barrier = null;
  let prepared = null;
  let value = null;
  let failure = null;
  try {
    // Attaching shows Chrome's debugging bar, which can shrink the viewport.
    // Measure and re-locate the target only after that resize.
    if (cdp.fresh) await settleViewport(cdp);
    if (prepare) prepared = await prepare(cdp);
    barrier = debuggerEventBarrier(tab.id, 'Debugger.paused', 3000);
    await cdp.send('Debugger.enable').catch(() => {});
    await cdp.send('Debugger.pause');
    // A pause request only lands when script runs, and an idle page runs
    // none. This no-op gives it a statement to stop on; it finishes on resume.
    cdp.send('Runtime.evaluate', { expression: 'void 0' }).catch(() => {});
    const paused = await barrier.done;
    if (!paused) throw new Error('The page could not be paused; screenshot not taken');
    // Recheck both authorities while script execution is held.
    await captureCensus(tab, expectedDocumentId);
    await cdp.send('DOM.enable').catch(() => {});
    const document = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    if (!document?.root) throw new Error('Could not inspect the page safely; screenshot not taken');
    value = await run(cdp, prepared, document.root);
  } catch (error) {
    failure = error;
  } finally {
    barrier?.cancel();
    await cdp.send('Debugger.resume').catch(() => {});
    await cdp.send('Debugger.disable').catch(() => {});
    if (restore) await restore(cdp);
    cdp.close();
    if (!keepAttached) await detach(tab.id);
  }
  if (failure) return { error: captureError(failure) };
  try {
    await captureCensus(tab, expectedDocumentId);
  } catch (error) {
    return { error: captureError(error) };
  }
  return value;
}

async function setLauncherHidden(cdp, hidden) {
  await cdp.send('Runtime.evaluate', {
    expression: `(() => { const host = document.getElementById(${JSON.stringify(LAUNCHER_ID)}); if (host) host.style.visibility = ${hidden ? "'hidden'" : "''"}; })()`,
  }).catch(() => {});
}

async function measureViewport(cdp) {
  const result = await cdp.send('Runtime.evaluate', {
    expression: '({ width: innerWidth, height: innerHeight, scrollX, scrollY })',
    returnByValue: true,
  }).catch(() => null);
  const value = result?.result?.value;
  if (!value || !Number.isFinite(value.width) || !Number.isFinite(value.height)) {
    throw new Error('Could not measure the page');
  }
  return value;
}

async function pixelDigest(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const digest = await crypto.subtle.digest('SHA-256', pixels);
  return {
    fingerprint: [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join(''),
    pixels,
  };
}

// RGBA pixels compared four bytes at a time; both buffers are whole
// ImageData arrays, so their byte offsets are 4-aligned.
function samePixelRegion(fresh, freshWidth, stored, storedWidth, width, height) {
  if (!fresh || !stored || width < 1 || height < 1) return false;
  if (fresh.length < freshWidth * height * 4 || stored.length < storedWidth * height * 4) return false;
  const freshWords = new Uint32Array(fresh.buffer, fresh.byteOffset, fresh.length >> 2);
  const storedWords = new Uint32Array(stored.buffer, stored.byteOffset, stored.length >> 2);
  for (let row = 0; row < height; row += 1) {
    const freshStart = row * freshWidth;
    const storedStart = row * storedWidth;
    for (let index = 0; index < width; index += 1) {
      if (freshWords[freshStart + index] !== storedWords[storedStart + index]) return false;
    }
  }
  return true;
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

// masks are CSS viewport rects painted black before anything reads the
// pixels, so the image, its fingerprint and later comparisons all agree.
async function viewportShot(cdp, viewport, scroll, masks = []) {
  const captured = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: { x: scroll.x, y: scroll.y, width: viewport.width, height: viewport.height, scale: 1 },
  });
  if (!captured?.data) throw new Error('Could not capture the screen');
  const raw = await (await fetch(`data:image/png;base64,${captured.data}`)).blob();
  const bitmap = await createImageBitmap(raw);
  const scale = bitmap.width / viewport.width;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('Could not determine the screenshot scale');
  if (bitmap.width !== Math.round(viewport.width * scale) || bitmap.height !== Math.round(viewport.height * scale)) {
    throw new Error('The browser cropped the screenshot; screenshot not taken');
  }
  if (!masks.length) return { dataUrl: `data:image/png;base64,${captured.data}`, bitmap, scale };
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  context.fillStyle = '#000';
  for (const area of masks) {
    const x = Math.floor(area.x * scale);
    const y = Math.floor(area.y * scale);
    context.fillRect(x, y, Math.ceil((area.x + area.width) * scale) - x, Math.ceil((area.y + area.height) * scale) - y);
  }
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { dataUrl: await blobToDataUrl(blob), bitmap: canvas.transferToImageBitmap(), scale };
}

async function captureViewport(tab, visual, { expectedDocumentId }) {
  // withPausedRenderer checks the page before, during and after the pause.
  return withPausedRenderer(tab, expectedDocumentId, {
    prepare: async (cdp) => {
      await setLauncherHidden(cdp, true);
      return measureViewport(cdp);
    },
    restore: (cdp) => setLauncherHidden(cdp, false),
    run: async (cdp, viewport, root) => {
      const masks = await sensitiveAreas(cdp, root, viewport);
      const captured = await viewportShot(cdp, viewport, { x: viewport.scrollX, y: viewport.scrollY }, masks);
      const digest = await pixelDigest(captured.bitmap);
      const width = captured.bitmap.width;
      const height = captured.bitmap.height;
      captured.bitmap.close();
      return {
        dataUrl: captured.dataUrl,
        width,
        height,
        scale: captured.scale,
        viewport: { width: viewport.width, height: viewport.height },
        scroll: { x: viewport.scrollX, y: viewport.scrollY },
        pixels: digest.pixels,
        fingerprint: digest.fingerprint,
        masks,
      };
    },
  });
}

async function grabPixels(cdp, visual, beforeState, { validate = true } = {}) {
  const current = beforeState?.viewport;
  // Chrome's debugging bar can shrink the viewport after the screenshot. The
  // pixels still visible at action time must match the screenshot exactly.
  if (!current || current.scrollX !== visual.scroll.x || current.scrollY !== visual.scroll.y) {
    return { error: 'The page scrolled; observe it again' };
  }
  const width = Math.min(current.width, visual.viewport.width);
  const height = Math.min(current.height, visual.viewport.height);
  if (width < 1 || height < 1) return { error: 'The page shrank; observe it again' };
  const captured = await viewportShot(cdp, { width, height }, visual.scroll, visual.masks ?? [])
    .catch((error) => ({ error: error?.message ?? 'Could not capture the screen' }));
  if (captured.error) return { error: captured.error };
  const digest = await pixelDigest(captured.bitmap);
  const freshWidth = captured.bitmap.width;
  const freshHeight = captured.bitmap.height;
  captured.bitmap.close();
  if (validate) {
    const storedWidth = Math.round(visual.viewport.width * visual.scale);
    if (!visual.pixels || captured.scale !== visual.scale
      || !samePixelRegion(digest.pixels, freshWidth, visual.pixels, storedWidth, freshWidth, freshHeight)) {
      return { error: 'The page changed since the screenshot; observe again' };
    }
    visual.pixels = null;
  }
  return { fingerprint: digest.fingerprint };
}

async function cropPng(dataUrl, source, scale) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const x = Math.max(0, Math.floor(source.x * scale));
  const y = Math.max(0, Math.floor(source.y * scale));
  const width = Math.max(1, Math.min(bitmap.width - x, Math.ceil(source.width * scale)));
  const height = Math.max(1, Math.min(bitmap.height - y, Math.ceil(source.height * scale)));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(bitmap, x, y, width, height, 0, 0, width, height);
  const cropped = await canvas.convertToBlob({ type: 'image/png' });
  return { dataUrl: await blobToDataUrl(cropped), width, height };
}

// One image, cropped from a masked viewport screenshot taken while the page is
// paused. With keepAttached the debugger stays on for the next image.
async function captureOne(tab, expectedDocumentId, id, { keepAttached = false } = {}) {
  const found = registryTarget(tab.id, id);
  if (!found) return { error: 'Observe the image again first' };
  if (found.target.kind !== 'image' && !['img', 'canvas', 'svg'].includes(found.target.tag)) return { error: 'Target is not an image' };
  if (found.entry.frameId !== 0) return { error: FRAME_IMAGE };
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!fresh?.active) return { error: SWITCH_BACK };
  const capture = await withPausedRenderer(tab, expectedDocumentId, {
    keepAttached,
    prepare: async (cdp) => {
      await setLauncherHidden(cdp, true);
      const scrolled = await agentCall(tab.id, found.entry, {
        op: 'scrollTo', snapshotId: found.snapshotId, nodeId: found.nodeId,
      }).catch((error) => ({ error: error?.message ?? STALE_PAGE }));
      if (scrolled?.error) throw new Error(scrolled.error);
      const state = scrolled.state;
      if (!state?.exists || !state.visible || !state.inViewport) throw new Error('Image is outside the viewport; cannot capture');
      if (state.docToken !== found.entry.docToken) throw new Error(STALE_PAGE);
      return state;
    },
    restore: (cdp) => setLauncherHidden(cdp, false),
    run: async (cdp, state, root) => {
      const viewport = state.viewport;
      if (!viewport) throw new Error('Could not measure the page');
      const masks = await sensitiveAreas(cdp, root, viewport);
      const captured = await viewportShot(cdp, viewport, { x: viewport.scrollX, y: viewport.scrollY }, masks);
      const x = Math.max(0, state.rect.x);
      const y = Math.max(0, state.rect.y);
      const right = Math.min(state.rect.x + state.rect.width, viewport.width);
      const bottom = Math.min(state.rect.y + state.rect.height, viewport.height);
      const rect = { x, y, width: right - x, height: bottom - y };
      if (rect.width < 2 || rect.height < 2) throw new Error('Image area is too small to read');
      captured.bitmap.close();
      return { dataUrl: captured.dataUrl, rect, scale: captured.scale };
    },
  });
  if (capture.error) return capture;
  try {
    const cropped = await cropPng(capture.dataUrl, capture.rect, capture.scale);
    return {
      ok: true,
      dataUrl: cropped.dataUrl,
      width: cropped.width,
      height: cropped.height,
      name: found.target.name ?? '',
      alt: found.target.alt?.present ? found.target.alt.value ?? '' : null,
    };
  } catch {
    return { error: 'Could not crop the image' };
  }
}

const SWITCH_BACK = 'Switch back to the page to capture first';

// Several images under one debugger attachment. Each image reports its own
// outcome; a page that changed or left the screen ends the batch, and the
// images not reached carry that reason.
async function captureTargets(tab, message) {
  const ids = Array.isArray(message.ids)
    ? [...new Set(message.ids.filter((id) => typeof id === 'string' && id))].slice(0, MAX_IMAGES)
    : [];
  if (!ids.length) return { error: 'No image ids were given' };
  const results = [];
  try {
    for (const [index, id] of ids.entries()) {
      const outcome = await captureOne(tab, message.expectedDocumentId, id, { keepAttached: true });
      results.push({ id, ...outcome });
      if (outcome.error === STALE_PAGE || outcome.error === SWITCH_BACK || outcome.error === NOT_WEB_PAGE) {
        for (const rest of ids.slice(index + 1)) results.push({ id: rest, error: outcome.error });
        break;
      }
    }
  } finally {
    await detach(tab.id);
  }
  return { results };
}

// The whole scrollable page in one paused, masked capture, cut into
// viewport-height tiles so each stays legible after the model service scales
// it. The page is not scrolled: the browser renders beyond the viewport.
async function captureFullPage(tab, message) {
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!fresh?.active) return { error: SWITCH_BACK };
  const capture = await withPausedRenderer(tab, message.expectedDocumentId, {
    prepare: async (cdp) => {
      await setLauncherHidden(cdp, true);
      const viewport = await measureViewport(cdp);
      const metrics = await cdp.send('Page.getLayoutMetrics').catch(() => null);
      const content = metrics?.cssContentSize;
      if (!content || !Number.isFinite(content.width) || !Number.isFinite(content.height)) {
        throw new Error('Could not measure the page');
      }
      const dpr = await devicePixelRatio(cdp);
      const tileHeight = Math.max(1, Math.floor(viewport.height));
      // Content size leaves out the scrollbar and is never smaller than the
      // page's client area.
      const width = Math.max(1, Math.ceil(content.width));
      const contentHeight = Math.max(1, Math.ceil(content.height));
      const height = Math.min(contentHeight, tileHeight * MAX_PAGE_TILES, Math.floor(MAX_CAPTURE_DEVICE_PX / dpr));
      return { viewport, width, height, contentHeight, tileHeight };
    },
    restore: (cdp) => setLauncherHidden(cdp, false),
    run: async (cdp, plan, root) => {
      const area = { width: plan.width, height: plan.height };
      const masks = await sensitiveAreas(cdp, root, area, { x: plan.viewport.scrollX, y: plan.viewport.scrollY });
      const captured = await viewportShot(cdp, area, { x: 0, y: 0 }, masks);
      try {
        const tiles = [];
        for (let y = 0; y < plan.height; y += plan.tileHeight) {
          const height = Math.min(plan.tileHeight, plan.height - y);
          tiles.push({ y, height, width: plan.width, ...(await cropBitmap(captured.bitmap, { x: 0, y, width: plan.width, height }, captured.scale)) });
        }
        return {
          ok: true,
          tiles,
          width: plan.width,
          contentHeight: plan.contentHeight,
          coveredHeight: plan.height,
          truncated: plan.height < plan.contentHeight,
          scroll: { x: plan.viewport.scrollX, y: plan.viewport.scrollY },
          masks,
        };
      } finally {
        captured.bitmap.close();
      }
    },
  });
  return capture;
}

async function devicePixelRatio(cdp) {
  const result = await cdp.send('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true }).catch(() => null);
  const value = result?.result?.value;
  return Number.isFinite(value) && value > 0 ? value : 1;
}

async function cropBitmap(bitmap, source, scale) {
  const x = Math.max(0, Math.floor(source.x * scale));
  const y = Math.max(0, Math.floor(source.y * scale));
  const width = Math.max(1, Math.min(bitmap.width - x, Math.ceil(source.width * scale)));
  const height = Math.max(1, Math.min(bitmap.height - y, Math.ceil(source.height * scale)));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(bitmap, x, y, width, height, 0, 0, width, height);
  return { dataUrl: await blobToDataUrl(await canvas.convertToBlob({ type: 'image/png' })) };
}

initialize();
