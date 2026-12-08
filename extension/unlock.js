// Touch ID / Face ID in a normal extension tab, for when the side panel can't show the system sheet.
// One click here: unlock (or, with ?mode=enroll, turn Touch ID on), then this tab closes itself and the
// side panel follows through chrome.storage.onChanged.
(() => {
  const $ = (s) => document.querySelector(s);
  const enroll = new URLSearchParams(location.search).get('mode') === 'enroll';
  const status = (t, kind = '') => { $('#status').textContent = t; $('#status').className = 'status ' + kind; };
  if (enroll) { $('#what').textContent = 'Turn on Touch ID / Face ID for the extension. Unlock it with your passcode in the side panel first.'; $('#go').textContent = 'Turn on Touch ID / Face ID'; }
  const done = (msg) => { status(msg, 'ok'); setTimeout(() => window.close(), 900); };
  $('#go').addEventListener('click', async () => {
    $('#go').disabled = true; status('Waiting for Touch ID…');
    try {
      if (enroll) {
        const { key } = await chrome.storage.session.get('key');
        if (!key) throw new Error('Unlock the extension with your passcode first, then try again.');
        await OVABio.enroll(key);
        return done('Touch ID is on. You can close this tab.');
      }
      const key = await OVABio.unlock();
      await chrome.storage.local.set({ fails: 0, until: 0 });
      await chrome.storage.session.set({ key, at: Date.now() });
      done('Unlocked. You can close this tab.');
    } catch (e) { status(OVABio.explain(e), 'err'); } finally { $('#go').disabled = false; }
  });
  $('#go').focus();
})();
