(() => {
  const key = 'trio-color-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let preference = 'light';
  let picker;

  function apply(value) {
    preference = ['light', 'dark', 'system'].includes(value) ? value : 'light';
    const theme = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference;
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'light' ? '#ffffff' : '#10151d';
    if (picker) picker.value = preference;
    window.dispatchEvent(new Event('trio-theme-change'));
  }

  try { apply(localStorage.getItem(key)); }
  catch { apply('light'); }
  system.addEventListener('change', () => { if (preference === 'system') apply('system'); });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.getElementById('theme-picker');
    for (const [value, label] of [['light', 'Light mode'], ['dark', 'Dark mode'], ['system', 'System theme']]) {
      picker.add(new Option(label, value));
    }
    picker.value = preference;
    picker.hidden = false;
    picker.addEventListener('change', () => {
      apply(picker.value);
      try { localStorage.setItem(key, preference); }
      catch { /* The selection still applies when browser storage is unavailable. */ }
    });
  });
})();
