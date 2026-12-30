// PIG Tier-1 MV3 service worker: polls local loopback bridge only for explicitly granted tabId + origin + localToken.
// localToken stays in service-worker memory Map only (never written to chrome.storage). Cookies are never accessed.

const activeGrants = new Map(); // bindingId -> grant record

function isAllowedLoopbackBridgeUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && Boolean(u.port);
  } catch {
    return false;
  }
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
        activeGrants.delete(grant.bindingId);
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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
      void pollGrantLoop(grant);
      sendResponse({ ok: true, bindingId: grant.bindingId, origin: grant.origin });
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true;
});
