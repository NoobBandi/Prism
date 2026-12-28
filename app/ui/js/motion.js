// Prism motion helpers (see styles/motion.css).
//
// Glide: any element with [data-glide-host] gets ONE highlight that travels
// between its [data-glide-row] children (pointer and keyboard focus), instead
// of every row toggling its own hover background. The highlight snaps into
// place when it first appears and only slides while moving between rows; it
// fades out when the pointer leaves the list. It is created on demand and
// marked data-persist so morph() re-renders keep it.
//
// Sweep: a single band of spectrum passes across an element (model switch).

let current = null; // host currently showing a glide

function glideOf(host) {
  let g = host.querySelector(':scope > .pr-glide');
  if (!g) {
    g = document.createElement('span');
    g.className = 'pr-glide';
    g.setAttribute('aria-hidden', 'true');
    g.setAttribute('data-persist', '');
    host.prepend(g);
  }
  return g;
}

export function glideTo(row) {
  place(row);
}

function place(row) {
  const host = row.closest('[data-glide-host]');
  if (!host) return;
  const g = glideOf(host);
  const hr = host.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const fresh = g.dataset.on !== 'true';
  if (fresh) g.style.transition = 'none';
  g.style.transform = `translate(${r.left - hr.left + host.scrollLeft}px, ${r.top - hr.top + host.scrollTop}px)`;
  g.style.width = `${r.width}px`;
  g.style.height = `${r.height}px`;
  const radius = getComputedStyle(row).borderRadius;
  if (radius && radius !== '0px') g.style.borderRadius = radius;
  if (fresh) {
    g.getBoundingClientRect();
    g.style.transition = '';
  }
  g.dataset.on = 'true';
  host.dataset.glideOn = 'true';
  if (current && current !== host) hide(current);
  current = host;
}

function hide(host) {
  const g = host.querySelector(':scope > .pr-glide');
  if (g) g.dataset.on = 'false';
  host.dataset.glideOn = 'false';
  if (current === host) current = null;
}

export function initGlide() {
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const row = e.target.closest?.('[data-glide-row]');
    if (row && !row.disabled) place(row);
  });
  document.addEventListener('pointerout', (e) => {
    const host = e.target.closest?.('[data-glide-host]');
    if (!host) return;
    const to = e.relatedTarget;
    if (to && host.contains(to)) {
      // Moved onto a non-row gap inside the list: keep the glide where it is.
      return;
    }
    hide(host);
  });
  document.addEventListener('focusin', (e) => {
    const row = e.target.closest?.('[data-glide-row]');
    if (row && e.target.matches(':focus-visible')) place(row);
  });
  document.addEventListener('focusout', (e) => {
    const host = e.target.closest?.('[data-glide-host]');
    if (host && !host.contains(e.relatedTarget) && !host.matches(':hover')) hide(host);
  });
  // A host that re-renders under a still pointer: re-measure on scroll.
  document.addEventListener(
    'scroll',
    (e) => {
      if (current && e.target instanceof Element && e.target.contains(current) && e.target !== current) hide(current);
    },
    true,
  );
}

/** One spectral band sweeps across `el` (which must be position:relative). */
export function sweep(el) {
  if (!el || document.getElementById('stage')?.dataset.motion === 'off') return;
  el.querySelector(':scope > .pr-sweep')?.remove();
  const s = document.createElement('span');
  s.className = 'pr-sweep';
  s.setAttribute('aria-hidden', 'true');
  el.appendChild(s);
  setTimeout(() => s.remove(), 800);
}

/** Switch theme attributes without hundreds of colour transitions. */
export function freezeTransitions(fn) {
  const root = document.documentElement;
  root.classList.add('pr-theme-switching');
  const out = fn();
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('pr-theme-switching')));
  return out;
}
