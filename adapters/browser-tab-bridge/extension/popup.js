document.getElementById('attachBtn').addEventListener('click', async () => {
  const statusEl = document.getElementById('status');
  statusEl.textContent = '正在校验本地授权...';
  const bridgeUrl = document.getElementById('bridgeUrl').value.trim();
  const bindingId = document.getElementById('bindingId').value.trim();
  const localToken = document.getElementById('localToken').value;
  document.getElementById('localToken').value = ''; // clear password input promptly

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      statusEl.textContent = '未找到当前活动标签页';
      return;
    }
    chrome.runtime.sendMessage(
      { type: 'PIG_ATTACH_TAB_GRANT', tabId: tab.id, bridgeUrl, bindingId, localToken },
      (resp) => {
        if (chrome.runtime.lastError) {
          statusEl.textContent = `错误: ${chrome.runtime.lastError.message}`;
          return;
        }
        if (!resp || !resp.ok) {
          statusEl.textContent = `绑定失败: ${(resp && resp.error) || '未知错误'}`;
          return;
        }
        statusEl.textContent = `已绑定当前标签页\nBinding ID: ${resp.bindingId}\nOrigin: ${resp.origin}`;
      },
    );
  });
});
