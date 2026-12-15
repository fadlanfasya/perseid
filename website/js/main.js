// Cobalt ASCII traffic field, screen switcher tabs, and clipboard copy
(() => {
  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Clipboard copy buttons
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const value = btn.getAttribute('data-copy') || '';
      const original = btn.textContent;
      try {
        await navigator.clipboard.writeText(value);
        btn.textContent = 'Copied';
        window.setTimeout(() => {
          btn.textContent = original;
        }, 1600);
      } catch {
        btn.textContent = 'Copy failed';
        window.setTimeout(() => {
          btn.textContent = original;
        }, 1600);
      }
    });
  });

  // Switcher tabs (accessible keyboard + click; all panels remain visible without JS)
  document.querySelectorAll('[data-switch]').forEach((root) => {
    const tabs = [...root.querySelectorAll('[role="tab"]')];
    const panels = [...root.querySelectorAll('[role="tabpanel"]')];
    if (!tabs.length || !panels.length) return;

    const activate = (nextTab, moveFocus) => {
      const targetId = nextTab.getAttribute('aria-controls');
      tabs.forEach((tab) => {
        const selected = tab === nextTab;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
      });
      panels.forEach((panel) => {
        panel.hidden = panel.id !== targetId;
      });
      if (moveFocus) nextTab.focus();
    };

    // Hide inactive panels only once JS runs
    const initial = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0];
    activate(initial, false);

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => activate(tab, false));
      tab.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          activate(tabs[(idx + 1) % tabs.length], true);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          activate(tabs[(idx - 1 + tabs.length) % tabs.length], true);
        } else if (e.key === 'Home') {
          e.preventDefault();
          activate(tabs[0], true);
        } else if (e.key === 'End') {
          e.preventDefault();
          activate(tabs[tabs.length - 1], true);
        }
      });
    });
  });

  // Close mobile menu when a link is clicked
  const navMenu = document.querySelector('.nav-menu');
  if (navMenu) {
    navMenu.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        navMenu.removeAttribute('open');
      });
    });
  }

  // Cobalt 8x16 ASCII sequence-stream field behind the hero
  const canvas = document.querySelector('[data-ascii-field]');
  if (!canvas || !(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const pauseBtn = document.querySelector('[data-field-toggle]');
  const rootStyle = () => getComputedStyle(document.documentElement);
  const ramp = [' ', '.', ':', '-', '=', '+', '*', '#', '%'];

  let width = 0;
  let height = 0;
  let cols = 0;
  let rows = 0;
  let phase = 0;
  let running = !prefersReduced;
  let visible = true;
  let timer = null;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = Math.max(1, Math.floor(rect.width));
    height = Math.max(1, Math.floor(rect.height));
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(width / 8);
    rows = Math.ceil(height / 16);
    draw();
  }

  function draw() {
    const styles = rootStyle();
    const g1 = styles.getPropertyValue('--color-glyph-1').trim();
    const g2 = styles.getPropertyValue('--color-glyph-2').trim();
    const g3 = styles.getPropertyValue('--color-glyph-3').trim();
    const g4 = styles.getPropertyValue('--color-glyph-4').trim();
    const font = styles.getPropertyValue('--font-outlier').trim() || 'monospace';

    ctx.clearRect(0, 0, width, height);
    ctx.font = `400 12px ${font}`;
    ctx.textBaseline = 'top';

    for (let r = 0; r < rows; r += 1) {
      const band = (r % 5 === 2 || r % 7 === 4) ? 1 : 0.35;
      for (let c = 0; c < cols; c += 1) {
        const nx = c / Math.max(1, cols);
        if (nx < 0.38) continue;
        const fadeIn = Math.min(1, (nx - 0.38) / 0.22);
        const wave =
          Math.sin(c * 0.14 - phase * 0.8 + r * 0.45) * 0.5 +
          Math.cos(c * 0.06 + r * 0.25 - phase * 0.35) * 0.5;
        const density = Math.max(0, (wave * 0.5 + 0.5) * band * fadeIn);
        const idx = Math.floor(density * (ramp.length - 1));
        if (idx <= 0) continue;
        ctx.fillStyle = idx < 3 ? g1 : idx < 5 ? g2 : idx < 7 ? g3 : g4;
        ctx.fillText(ramp[idx], c * 8, r * 16);
      }
    }
  }

  function tick() {
    if (!running || !visible) return;
    phase += 0.12;
    draw();
  }

  function syncLoop() {
    if (timer) {
      window.clearInterval(timer);
      timer = null;
    }
    if (running && visible && !prefersReduced) {
      timer = window.setInterval(tick, 100);
    }
    if (pauseBtn) {
      pauseBtn.textContent = running ? 'Pause field' : 'Play field';
      pauseBtn.setAttribute('aria-pressed', String(!running));
    }
  }

  if (pauseBtn) {
    pauseBtn.addEventListener('click', () => {
      running = !running;
      syncLoop();
    });
  }

  const io = new IntersectionObserver((entries) => {
    visible = Boolean(entries[0]?.isIntersecting);
    syncLoop();
  });
  io.observe(canvas);

  window.addEventListener('resize', resize, { passive: true });
  resize();
  syncLoop();
})();
