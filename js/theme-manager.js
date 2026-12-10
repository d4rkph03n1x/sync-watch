const THEME_STORAGE_KEY = 'syncwatch_theme';

export function getSavedTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  return saved === 'light' || saved === 'dark' ? saved : 'dark';
}

export function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-bs-theme', normalized);
  localStorage.setItem(THEME_STORAGE_KEY, normalized);
  updateThemeButtonUI(normalized);
}

export function toggleTheme() {
  const current = getSavedTheme();
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}

function updateThemeButtonUI(theme) {
  const iconEl = document.getElementById('themeIcon');
  const labelEl = document.getElementById('themeLabel');
  if (!iconEl || !labelEl) return;

  if (theme === 'dark') {
    iconEl.className = 'bi bi-sun-fill';
    labelEl.textContent = 'Aydınlık';
  } else {
    iconEl.className = 'bi bi-moon-stars-fill';
    labelEl.textContent = 'Karanlık';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  applyTheme(getSavedTheme());
  document.getElementById('btnThemeToggle')?.addEventListener('click', toggleTheme);
});