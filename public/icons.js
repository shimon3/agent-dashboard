// --- Icones SVG locales (style Feather/Lucide, dessinees a la main) --------
// Aucune police d'icones, aucun CDN : ce module est la SEULE source des
// icones de l'app. Le contenu de chaque entree est identique au fichier
// correspondant dans public/icons/*.svg (garde ici en JS pour un rendu
// synchrone, sans fetch async, dans les vues generees dynamiquement par
// app.js — voir icon() plus bas).
const ICONS = {
  home: '<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9a1 1 0 0 0 1 1h4v-6h2v6h4a1 1 0 0 0 1-1v-9"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 14.2c2.4.4 4.5 2.4 4.5 5.8"/>',
  "play-circle": '<circle cx="12" cy="12" r="9"/><path d="M10 8.5 16 12l-6 3.5z"/>',
  "message-square": '<path d="M4 5h16v11H9l-4 3.5V16H4z"/>',
  activity: '<path d="M3 12h4l2.5-7 4 14 2.5-7H21"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  sliders: '<path d="M4 6h4M12 6h8M4 12h9M17 12h3M4 18h11M19 18h1"/><circle cx="10" cy="6" r="1.8" fill="currentColor" stroke="none"/><circle cx="14.5" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="17" cy="18" r="1.8" fill="currentColor" stroke="none"/>',
  "check-circle": '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>',
  "x-circle": '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  "alert-triangle": '<path d="M12 4 21 19H3z"/><path d="M12 10v4"/><circle cx="12" cy="16.7" r="0.9" fill="currentColor" stroke="none"/>',
  "pause-circle": '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  "refresh-cw": '<path d="M20 8a8 8 0 0 0-14.9-3.5M4 4v5h5"/><path d="M4 16a8 8 0 0 0 14.9 3.5M20 20v-5h-5"/>',
  "chevron-right": '<path d="M9 5l7 7-7 7"/>',
  "chevron-left": '<path d="M15 5l-7 7 7 7"/>',
  zap: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>',
  "stop-circle": '<circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  shuffle: '<path d="M4 6h4l8 12h4"/><path d="M4 18h4l2.5-3.7"/><path d="M14.5 7.7 16 6h4"/><path d="M18 3l2.5 3L18 9"/><path d="M18 15l2.5 3L18 21"/>',
  send: '<path d="M4 12 20 4l-6 16-3-7-7-1z"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  book: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H12v16H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H12v16h6.5a1.5 1.5 0 0 0 1.5-1.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>',
  "chevron-down": '<path d="M5 9l7 7 7-7"/>',
  folder: '<path d="M4 7a1.5 1.5 0 0 1 1.5-1.5h4l1.8 2.2H18.5A1.5 1.5 0 0 1 20 9.2v8.3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/>',
  rocket: '<path d="M12 3c2.5 1.5 4 4.3 4 7.5 0 2-.6 3.6-1.4 5L12 19l-2.6-3.5C8.6 14.1 8 12.5 8 10.5 8 7.3 9.5 4.5 12 3z"/><circle cx="12" cy="10" r="1.6" fill="currentColor" stroke="none"/><path d="M9 15.5 6.5 18M15 15.5 17.5 18M10 19l-1 2M14 19l1 2"/>',
  bug: '<circle cx="12" cy="13" r="5.5"/><path d="M12 7.5V5M9 8l-1.6-2M15 8l1.6-2M6.5 13h-2.5M19.5 13h-2.5M7 17.5l-2 2M17 17.5l2 2"/>',
  shield: '<path d="M12 3.5 19 6v5.5c0 4.3-3 7.4-7 9-4-1.6-7-4.7-7-9V6z"/><path d="M9 12l2 2 4-4.5"/>',
  flask: '<path d="M10 3.5h4M10.5 4v5.5L6 17a1.6 1.6 0 0 0 1.4 2.4h9.2A1.6 1.6 0 0 0 18 17l-4.5-7.5V4"/><path d="M8.3 14.5h7.4"/>',
};

// Renvoie un <svg> complet (chaine), pret a etre injecte via innerHTML.
// Usage exclusivement interne (icones locales et fixes, jamais de contenu
// utilisateur/LLM) : innerHTML est sans risque ici.
function icon(name, extraClass) {
  const body = ICONS[name];
  if (!body) return "";
  const cls = `icon${extraClass ? ` ${extraClass}` : ""}`;
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

// Injecte les icones dans tout element statique marque data-icon="nom"
// (utilise par la sidebar dans index.html).
function applyStaticIcons(root) {
  (root || document).querySelectorAll("[data-icon]").forEach((el) => {
    el.innerHTML = icon(el.dataset.icon, el.dataset.iconClass || "");
  });
}
