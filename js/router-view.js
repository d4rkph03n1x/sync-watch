const VIEWS = {
  auth: { elId: 'view-auth', label: 'Giriş' },
  lobby: { elId: 'view-lobby', label: 'Ana Ekran' },
  room: { elId: 'view-room', label: 'İzleme Odası' }
};

const historyStack = ['auth'];
let currentView = 'auth';

export function navigateTo(viewName, { pushHistory = true } = {}) {
  if (!VIEWS[viewName]) return;

  if (pushHistory && currentView !== viewName) {
    historyStack.push(viewName);
  }

  currentView = viewName;

  Object.entries(VIEWS).forEach(([key, cfg]) => {
    const el = document.getElementById(cfg.elId);
    if (!el) return;
    el.classList.toggle('d-none', key !== viewName);
  });

  const breadcrumb = document.getElementById('navBreadcrumb');
  if (breadcrumb) {
    breadcrumb.textContent = VIEWS[viewName].label;
  }

  updateBackButton();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

export function goBack() {
  if (historyStack.length <= 1) return false;
  historyStack.pop();
  const previousView = historyStack[historyStack.length - 1];
  navigateTo(previousView, { pushHistory: false });
  return true;
}

function updateBackButton() {
  const btnBack = document.getElementById('btnNavBack');
  if (!btnBack) return;
  btnBack.disabled = historyStack.length <= 1;
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btnNavBack')?.addEventListener('click', () => {
    goBack();
  });
  updateBackButton();
});