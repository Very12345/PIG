// PIG Tier-1 MV3 service worker: polls local loopback bridge only for explicitly granted tabId + origin + localToken.
// localToken lives ONLY in memory and chrome.storage.session (volatile in-memory area, wiped on browser exit,
// never on-disk local extension storage). Cookies are never accessed.

const activeGrants = new Map(); // bindingId -> grant record
const SESSION_GRANTS_KEY = 'pig_active_grants';
let sessionWriteChain = Promise.resolve();

if (chrome.storage && chrome.storage.session) {
  try { chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* older Chrome defaults already TRUSTED_CONTEXTS */ }
}

function isAllowedLoopbackBridgeUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && Boolean(u.port);
  } catch {
    return false;
  }
}

function toStorableGrant(grant) {
  return {
    bridgeUrl: grant.bridgeUrl,
    bindingId: grant.bindingId,
    localToken: grant.localToken,
    tabId: grant.tabId,
    origin: grant.origin,
    expiresAtMs: grant.expiresAtMs,
  };
}

async function readSessionGrants() {
  if (!chrome.storage || !chrome.storage.session) return {};
  const res = await chrome.storage.session.get(SESSION_GRANTS_KEY);
  const obj = res && res[SESSION_GRANTS_KEY];
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

function updateSessionStore(mutator) {
  sessionWriteChain = sessionWriteChain.then(async () => {
    try {
      if (!chrome.storage || !chrome.storage.session) return;
      const cur = await readSessionGrants();
      const next = mutator(cur) || {};
      await chrome.storage.session.set({ [SESSION_GRANTS_KEY]: next });
    } catch { /* volatile session storage best-effort; never crash SW */ }
  });
  return sessionWriteChain;
}

function removeFromSessionStore(bindingId, expectedLocalToken) {
  return updateSessionStore((cur) => {
    if (cur[bindingId] && (!expectedLocalToken || cur[bindingId].localToken === expectedLocalToken)) {
      const copy = { ...cur };
      delete copy[bindingId];
      return copy;
    }
    return cur;
  });
}

function extractVisibleText(selector, maxChars) {
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { text: '', title: document.title || '' };
  return { text: String(root.innerText || root.textContent || '').slice(0, maxChars || 20000), title: document.title || '' };
}

async function pollGrantLoop(grant) {
  while (activeGrants.get(grant.bindingId) === grant) {
    if (Date.now() >= grant.expiresAtMs) {
      activeGrants.delete(grant.bindingId);
      await removeFromSessionStore(grant.bindingId, grant.localToken);
      break;
    }
    try {
      const pollRes = await fetch(`${grant.bridgeUrl}/tab-bridge/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          bindingId: grant.bindingId,
          localToken: grant.localToken,
          tabId: grant.tabId,
          origin: grant.origin,
        }),
      });
      if (!pollRes.ok) {
        // Bridge rejected binding (revoked / expired / restarted host): drop from memory AND volatile session store
        if (activeGrants.get(grant.bindingId) === grant) {
          activeGrants.delete(grant.bindingId);
          await removeFromSessionStore(grant.bindingId, grant.localToken);
        }
        break;
      }
      const payload = await pollRes.json();
      for (const op of Array.isArray(payload.ops) ? payload.ops : []) {
        const tab = await chrome.tabs.get(grant.tabId);
        let tabOrigin = '';
        try { tabOrigin = new URL(tab.url || '').origin; } catch { tabOrigin = ''; }
        let bodyOut;
        if (tabOrigin !== op.expectedOrigin || tabOrigin !== grant.origin) {
          bodyOut = { ok: false, error: 'tab_origin_changed_since_grant' };
        } else {
          try {
            const out = await chrome.scripting.executeScript({
              target: { tabId: grant.tabId },
              func: extractVisibleText,
              args: [op.selector || null, op.maxChars],
            });
            const value = out && out[0] && out[0].result ? out[0].result : { text: '', title: '' };
            bodyOut = { ok: true, result: { ...value, url: tab.url } };
          } catch (e) {
            bodyOut = { ok: false, error: String((e && e.message) || e).slice(0, 200) };
          }
        }
        await fetch(`${grant.bridgeUrl}/tab-bridge/result`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            bindingId: grant.bindingId,
            localToken: grant.localToken,
            tabId: grant.tabId,
            origin: grant.origin,
            opId: op.opId,
            ok: bodyOut.ok,
            ...(bodyOut.result ? { result: bodyOut.result } : { error: bodyOut.error }),
          }),
        });
      }
    } catch {
      // transient loopback error -> back off
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function restoreSessionGrants() {
  try {
    const stored = await readSessionGrants();
    for (const raw of Object.values(stored)) {
      if (!raw || typeof raw.bindingId !== 'string' || typeof raw.localToken !== 'string' || !raw.localToken) continue;
      const grant = {
        bridgeUrl: String(raw.bridgeUrl || ''),
        bindingId: String(raw.bindingId),
        localToken: String(raw.localToken),
        tabId: Number(raw.tabId),
        origin: String(raw.origin || ''),
        expiresAtMs: Number(raw.expiresAtMs),
      };
      if (!isAllowedLoopbackBridgeUrl(grant.bridgeUrl) || !Number.isInteger(grant.tabId) || grant.tabId < 0) continue;
      if (!Number.isFinite(grant.expiresAtMs) || Date.now() >= grant.expiresAtMs) {
        await removeFromSessionStore(grant.bindingId, grant.localToken);
        continue;
      }
      // Never overwrite a newer in-memory grant attached while restore was awaiting I/O.
      if (!activeGrants.has(grant.bindingId)) {
        activeGrants.set(grant.bindingId, grant);
        void pollGrantLoop(grant);
      }
    }
  } catch { /* restore must never break listener registration */ }
}

// Start restoring session-memory grants immediately on worker startup (in parallel with new listener messages).
void restoreSessionGrants();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'PIG_WAKE_PING') {
    // Clean extension event to wake/restart an idle-terminated MV3 worker without re-supplying any token.
    sendResponse({ ok: true });
    return false;
  }
  if (!msg || msg.type !== 'PIG_ATTACH_TAB_GRANT') return false;
  (async () => {
    try {
      if (!isAllowedLoopbackBridgeUrl(msg.bridgeUrl)) throw new Error('bridgeUrl must be http://127.0.0.1:<port>');
      const bridgeUrl = String(msg.bridgeUrl).replace(/\/+$/, '');
      const tab = await chrome.tabs.get(Number(msg.tabId));
      const tabOrigin = new URL(tab.url || '').origin;
      const grant = {
        bridgeUrl,
        bindingId: String(msg.bindingId || ''),
        localToken: String(msg.localToken || ''),
        tabId: tab.id,
        origin: tabOrigin,
        expiresAtMs: Number(msg.expiresAtMs || (Date.now() + 5 * 60 * 1000)),
      };
      // Verify localToken + origin + tabId via initial poll before activating loop.
      const check = await fetch(`${bridgeUrl}/tab-bridge/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bindingId: grant.bindingId, localToken: grant.localToken, tabId: grant.tabId, origin: grant.origin }),
      });
      if (!check.ok) throw new Error('bindingId/localToken/origin verification rejected by local bridge');
      await check.json();
      activeGrants.set(grant.bindingId, grant);
      await updateSessionStore((cur) => ({ ...cur, [grant.bindingId]: toStorableGrant(grant) }));
      void pollGrantLoop(grant);
      sendResponse({ ok: true, bindingId: grant.bindingId, origin: grant.origin });
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true;
});
