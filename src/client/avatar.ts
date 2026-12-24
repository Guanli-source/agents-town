import { FALLBACK_APPEARANCE, normalizeAppearance } from '../sim/appearance.js';
import { AgentAppearance } from '../sim/types.js';

export interface ChibiRenderOptions {
  /** -1 = facing left, 0 = front, 1 = facing right */
  facing?: -1 | 0 | 1;
  /** True when resident is sleeping/resting (closes eyes & shows subtle Zzz) */
  sleeping?: boolean;
  /** Optional circular background fill (used for portraits/chips) */
  bgColor?: string;
  /** Walking animation phase in radians (drives gentle arm/foot stride on map) */
  walkPhase?: number;
  /** 0..1 smooth movement intensity */
  walkStrength?: number;
  /** When true (portraits/chips), renders zoomed-in bust; false renders full chibi body for map */
  bustOnly?: boolean;
  /** Furniture pose on map: standing (default), seated at desk/table, or tucked in bed */
  pose?: 'standing' | 'seated' | 'bed';
  /** Blanket color used when pose === 'bed' */
  blanketColor?: string;
}

const OUTLINE = '#1e293b';

function darkenHex(hex: string, factor = 0.78): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#1e293b';
  const r = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(0, 2), 16) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(2, 4), 16) * factor)));
  const b = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(4, 6), 16) * factor)));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function lightenHex(hex: string, factor = 0.25): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#ffffff';
  const r = Math.min(255, Math.round(parseInt(clean.slice(0, 2), 16) + (255 - parseInt(clean.slice(0, 2), 16)) * factor));
  const g = Math.min(255, Math.round(parseInt(clean.slice(2, 4), 16) + (255 - parseInt(clean.slice(2, 4), 16)) * factor));
  const b = Math.min(255, Math.round(parseInt(clean.slice(4, 6), 16) + (255 - parseInt(clean.slice(4, 6), 16)) * factor));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Generates crisp inner SVG markup in a 0..100 x 0..100 coordinate space.
 * Used for portraits, avatar strips, personal cards, and social relationship graph nodes.
 */
export function buildChibiSvgInner(
  rawAppearance?: Partial<AgentAppearance> | null,
  options: ChibiRenderOptions = {}
): string {
  const app = normalizeAppearance(rawAppearance, FALLBACK_APPEARANCE);
  const fx = (options.facing ?? 0) * 2.4;
  const hairLight = lightenHex(app.hairColor, 0.34);
  const hairDark = darkenHex(app.hairColor, 0.74);
  const skinShade = darkenHex(app.skinTone, 0.9);
  const outfitDark = darkenHex(app.outfitColor, 0.74);
  const outfitLight = lightenHex(app.outfitColor, 0.36);

  const parts: string[] = [];

  // 1. Back hair
  if (app.hairStyle === 'long') {
    parts.push(
      `<path d="M20 43 C16 62, 16 83, 25 93 L75 93 C84 83, 84 62, 80 43 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
      `<path d="M26 56 C25 70, 26 81, 31 89" fill="none" stroke="${hairDark}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`,
      `<path d="M74 56 C75 70, 74 81, 69 89" fill="none" stroke="${hairDark}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`
    );
  } else if (app.hairStyle === 'bob') {
    parts.push(
      `<path d="M19 43 C17 59, 19 72, 28 76 L72 76 C81 72, 83 59, 81 43 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
    );
  } else if (app.hairStyle === 'ponytail') {
    parts.push(
      `<path d="M68 25 C85 24, 92 44, 83 64 C78 59, 76 47, 70 39 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
      `<circle cx="71" cy="29" r="4.6" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="1.8"/>`
    );
  } else if (app.hairStyle === 'bun') {
    parts.push(
      `<circle cx="50" cy="14" r="11" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3"/>`,
      `<path d="M44 10 Q50 7 56 10" fill="none" stroke="${hairLight}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`,
      `<path d="M40 20 Q50 24.5 60 20" fill="none" stroke="${app.outfitColor}" stroke-width="3.2" stroke-linecap="round"/>`
    );
  } else if (app.hairStyle === 'curly') {
    parts.push(
      `<circle cx="22" cy="46" r="10" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
      `<circle cx="78" cy="46" r="10" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
      `<circle cx="23" cy="60" r="8.5" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
      `<circle cx="77" cy="60" r="8.5" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`
    );
  }

  // 2. Shoulders, sleeves & torso
  parts.push(
    `<path d="M23 97 C24 78, 34 71, 50 71 C66 71, 76 78, 77 97 Z" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
    `<path d="M31 76 Q50 82 69 76" fill="none" stroke="${outfitDark}" stroke-width="1.5" opacity="0.45"/>`,
    `<rect x="44" y="68" width="12" height="8" rx="4" fill="${skinShade}"/>`
  );

  if (app.outfitStyle === 'apron') {
    parts.push(
      `<rect x="36" y="75" width="28" height="22" rx="4" fill="#fffbeb" stroke="${OUTLINE}" stroke-width="2"/>`,
      `<line x1="40" y1="72" x2="40" y2="78" stroke="#fffbeb" stroke-width="3"/>`,
      `<line x1="60" y1="72" x2="60" y2="78" stroke="#fffbeb" stroke-width="3"/>`,
      `<rect x="42" y="85" width="16" height="8" rx="2.5" fill="none" stroke="${outfitDark}" stroke-width="1.5"/>`
    );
  } else if (app.outfitStyle === 'hoodie') {
    parts.push(
      `<path d="M34 74 Q50 85 66 74" fill="none" stroke="${outfitDark}" stroke-width="2.8" stroke-linecap="round"/>`,
      `<line x1="45" y1="78" x2="45" y2="90" stroke="#f8fafc" stroke-width="2.1" stroke-linecap="round"/>`,
      `<line x1="55" y1="78" x2="55" y2="90" stroke="#f8fafc" stroke-width="2.1" stroke-linecap="round"/>`
    );
  } else if (app.outfitStyle === 'cardigan') {
    parts.push(
      `<path d="M43 72 L50 97 L57 72 Z" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="1.6"/>`,
      `<circle cx="41.5" cy="83" r="1.7" fill="${outfitLight}"/>`,
      `<circle cx="41.5" cy="90" r="1.7" fill="${outfitLight}"/>`
    );
  } else if (app.outfitStyle === 'jacket') {
    parts.push(
      `<path d="M42 72 L50 96 L58 72 Z" fill="#e2e8f0"/>`,
      `<path d="M37 73 L46.5 85 L43 97" fill="none" stroke="${outfitDark}" stroke-width="2.3" stroke-linecap="round"/>`,
      `<path d="M63 73 L53.5 85 L57 97" fill="none" stroke="${outfitDark}" stroke-width="2.3" stroke-linecap="round"/>`
    );
  } else if (app.outfitStyle === 'vest') {
    parts.push(
      `<path d="M39 72 L50 86 L61 72 Z" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="1.6"/>`,
      `<path d="M48 76 L52 76 L51 87 L49 87 Z" fill="${outfitDark}"/>`
    );
  } else {
    parts.push(
      `<path d="M42 73 Q50 80 58 73" fill="none" stroke="#f8fafc" stroke-width="2.4" stroke-linecap="round"/>`
    );
  }

  // Scarf
  if (app.accessory === 'scarf') {
    parts.push(
      `<rect x="32" y="68" width="36" height="9.5" rx="4.5" fill="#ef4444" stroke="${OUTLINE}" stroke-width="2"/>`,
      `<line x1="38" y1="69" x2="38" y2="77" stroke="#fca5a5" stroke-width="1.4" opacity="0.7"/>`,
      `<line x1="62" y1="69" x2="62" y2="77" stroke="#fca5a5" stroke-width="1.4" opacity="0.7"/>`,
      `<path d="M56 76 L63.5 76 L66 91 L57.5 89 Z" fill="#dc2626" stroke="${OUTLINE}" stroke-width="1.8" stroke-linejoin="round"/>`
    );
  }

  // 3. Ears & Head with soft chin shading
  parts.push(
    `<circle cx="24" cy="52" r="5.5" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
    `<circle cx="76" cy="52" r="5.5" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
    `<ellipse cx="50" cy="48.5" rx="26" ry="23.8" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.4"/>`,
    `<path d="M31 62 Q50 71 69 62" fill="none" stroke="${skinShade}" stroke-width="2.5" stroke-linecap="round" opacity="0.5"/>`
  );

  // 4. Soft rosy cheek blush
  parts.push(
    `<ellipse cx="${(34.5 + fx).toFixed(1)}" cy="56" rx="4.8" ry="2.5" fill="#fb7185" opacity="0.42"/>`,
    `<ellipse cx="${(65.5 + fx).toFixed(1)}" cy="56" rx="4.8" ry="2.5" fill="#fb7185" opacity="0.42"/>`
  );

  // 5. Expressive eyes & mouth with dual catchlights
  const lx = 39 + fx;
  const rx = 61 + fx;
  const mx = 50 + fx;

  if (options.sleeping) {
    parts.push(
      `<path d="M${(lx - 4.2).toFixed(1)} 50 Q${lx.toFixed(1)} 54 ${(lx + 4.2).toFixed(1)} 50" fill="none" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
      `<path d="M${(rx - 4.2).toFixed(1)} 50 Q${rx.toFixed(1)} 54 ${(rx + 4.2).toFixed(1)} 50" fill="none" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
      `<circle cx="${mx.toFixed(1)}" cy="60" r="2" fill="${OUTLINE}"/>`
    );
  } else {
    switch (app.eyeStyle) {
      case 'happy':
        parts.push(
          `<path d="M${(lx - 4.8).toFixed(1)} 51.5 Q${lx.toFixed(1)} 45 ${(lx + 4.8).toFixed(1)} 51.5" fill="none" stroke="${OUTLINE}" stroke-width="2.6" stroke-linecap="round"/>`,
          `<path d="M${(rx - 4.8).toFixed(1)} 51.5 Q${rx.toFixed(1)} 45 ${(rx + 4.8).toFixed(1)} 51.5" fill="none" stroke="${OUTLINE}" stroke-width="2.6" stroke-linecap="round"/>`,
          `<path d="M${(mx - 4.6).toFixed(1)} 58.5 Q${mx.toFixed(1)} 65 ${(mx + 4.6).toFixed(1)} 58.5" fill="#fb7185" stroke="${OUTLINE}" stroke-width="1.9" stroke-linecap="round"/>`
        );
        break;
      case 'gentle':
        parts.push(
          `<path d="M${(lx - 4).toFixed(1)} 43.5 Q${lx.toFixed(1)} 41.5 ${(lx + 3.5).toFixed(1)} 43.5" fill="none" stroke="${hairDark}" stroke-width="1.6" stroke-linecap="round"/>`,
          `<path d="M${(rx - 3.5).toFixed(1)} 43.5 Q${rx.toFixed(1)} 41.5 ${(rx + 4).toFixed(1)} 43.5" fill="none" stroke="${hairDark}" stroke-width="1.6" stroke-linecap="round"/>`,
          `<ellipse cx="${lx.toFixed(1)}" cy="50" rx="3.4" ry="4" fill="${OUTLINE}"/>`,
          `<ellipse cx="${rx.toFixed(1)}" cy="50" rx="3.4" ry="4" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1.1).toFixed(1)}" cy="48.4" r="1.35" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1.1).toFixed(1)}" cy="48.4" r="1.35" fill="#ffffff"/>`,
          `<circle cx="${(lx - 1).toFixed(1)}" cy="51.6" r="0.7" fill="#ffffff" opacity="0.8"/>`,
          `<circle cx="${(rx - 1).toFixed(1)}" cy="51.6" r="0.7" fill="#ffffff" opacity="0.8"/>`,
          `<path d="M${(mx - 3.8).toFixed(1)} 59.5 Q${mx.toFixed(1)} 63 ${(mx + 3.8).toFixed(1)} 59.5" fill="none" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'sharp':
        parts.push(
          `<line x1="${(lx - 4.8).toFixed(1)}" y1="43.8" x2="${(lx + 4.2).toFixed(1)}" y2="46.2" stroke="${OUTLINE}" stroke-width="2.1" stroke-linecap="round"/>`,
          `<line x1="${(rx + 4.8).toFixed(1)}" y1="43.8" x2="${(rx - 4.2).toFixed(1)}" y2="46.2" stroke="${OUTLINE}" stroke-width="2.1" stroke-linecap="round"/>`,
          `<ellipse cx="${lx.toFixed(1)}" cy="50.5" rx="3.4" ry="3.5" fill="${OUTLINE}"/>`,
          `<ellipse cx="${rx.toFixed(1)}" cy="50.5" rx="3.4" ry="3.5" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1.1).toFixed(1)}" cy="49.3" r="1.2" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1.1).toFixed(1)}" cy="49.3" r="1.2" fill="#ffffff"/>`,
          `<path d="M${(mx - 3.5).toFixed(1)} 60.5 Q${(mx + 1).toFixed(1)} 61.5 ${(mx + 4.2).toFixed(1)} 59" fill="none" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'sleepy':
        parts.push(
          `<line x1="${(lx - 4.6).toFixed(1)}" y1="47.8" x2="${(lx + 4.6).toFixed(1)}" y2="47.8" stroke="${OUTLINE}" stroke-width="2.3" stroke-linecap="round"/>`,
          `<line x1="${(rx - 4.6).toFixed(1)}" y1="47.8" x2="${(rx + 4.6).toFixed(1)}" y2="47.8" stroke="${OUTLINE}" stroke-width="2.3" stroke-linecap="round"/>`,
          `<path d="M${(lx - 3.2).toFixed(1)} 47.8 A3.2 3.2 0 0 0 ${(lx + 3.2).toFixed(1)} 47.8 Z" fill="${OUTLINE}"/>`,
          `<path d="M${(rx - 3.2).toFixed(1)} 47.8 A3.2 3.2 0 0 0 ${(rx + 3.2).toFixed(1)} 47.8 Z" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1).toFixed(1)}" cy="49.2" r="0.9" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1).toFixed(1)}" cy="49.2" r="0.9" fill="#ffffff"/>`,
          `<line x1="${(mx - 3).toFixed(1)}" y1="60.5" x2="${(mx + 3).toFixed(1)}" y2="60.5" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'round':
      default:
        parts.push(
          `<circle cx="${lx.toFixed(1)}" cy="50" r="4.1" fill="${OUTLINE}"/>`,
          `<circle cx="${rx.toFixed(1)}" cy="50" r="4.1" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1.3).toFixed(1)}" cy="48.4" r="1.5" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1.3).toFixed(1)}" cy="48.4" r="1.5" fill="#ffffff"/>`,
          `<circle cx="${(lx - 1.1).toFixed(1)}" cy="51.7" r="0.75" fill="#ffffff" opacity="0.85"/>`,
          `<circle cx="${(rx - 1.1).toFixed(1)}" cy="51.7" r="0.75" fill="#ffffff" opacity="0.85"/>`,
          `<path d="M${(mx - 4).toFixed(1)} 59 Q${mx.toFixed(1)} 63.5 ${(mx + 4).toFixed(1)} 59" fill="none" stroke="${OUTLINE}" stroke-width="2.1" stroke-linecap="round"/>`
        );
        break;
    }
  }

  // 6. Front Hair / Bangs + glossy hair sheen
  switch (app.hairStyle) {
    case 'spiky':
      parts.push(
        `<path d="M22.5 46 C22 27, 34 17.5, 50 17.5 C66 17.5, 78 27, 77.5 46 L72 36.5 L64 43 L57 33.5 L48 43 L41 33.5 L32 42 L27 36 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
      );
      break;
    case 'parted':
      parts.push(
        `<path d="M22.5 47 C22 27, 35 18.5, 50 18.5 C65 18.5, 78 27, 77.5 47 C72 37, 62 34, 44 33 C36 37, 29 41, 22.5 47 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
      );
      break;
    case 'curly':
      parts.push(
        `<path d="M22.5 44 C22 25.5, 35 17, 50 17 C65 17, 78 25.5, 77.5 44 C72 38, 65 40, 60 36 C55 41, 45 41, 40 36 C35 40, 28 38, 22.5 44 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
      );
      break;
    case 'long':
    case 'bob':
    case 'bun':
    case 'ponytail':
      parts.push(
        `<path d="M22.5 47 C22 27, 34 18.5, 50 18.5 C66 18.5, 78 27, 77.5 47 C73 37, 67 34, 62 35 L58 41.5 L53 34 L46 41.5 L41 34 C34 35, 28 38, 22.5 47 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
      );
      break;
    case 'short':
    default:
      parts.push(
        `<path d="M23.5 45 C23 26.5, 35 18.5, 50 18.5 C65 18.5, 77 26.5, 76.5 45 C71 36, 61 33, 50 34 C39 33, 29 36, 23.5 45 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`
      );
      break;
  }

  // Soft anime hair crown highlight arc
  parts.push(
    `<path d="M35 28.5 Q45 24 53 26.5" fill="none" stroke="${hairLight}" stroke-width="2.2" stroke-linecap="round" opacity="0.48"/>`,
    `<path d="M57 27.5 Q62 28.5 65 30.5" fill="none" stroke="${hairLight}" stroke-width="1.8" stroke-linecap="round" opacity="0.4"/>`
  );

  // 7. Accessories with crisp specular details
  switch (app.accessory) {
    case 'glasses':
      parts.push(
        `<rect x="${(lx - 7.5).toFixed(1)}" y="44.5" width="15" height="10.5" rx="2.5" fill="rgba(255,255,255,0.2)" stroke="#1e293b" stroke-width="2.2"/>`,
        `<rect x="${(rx - 7.5).toFixed(1)}" y="44.5" width="15" height="10.5" rx="2.5" fill="rgba(255,255,255,0.2)" stroke="#1e293b" stroke-width="2.2"/>`,
        `<line x1="${(lx - 4.5).toFixed(1)}" y1="47" x2="${(lx - 1.5).toFixed(1)}" y2="47" stroke="#ffffff" stroke-width="1.3" opacity="0.7" stroke-linecap="round"/>`,
        `<line x1="${(rx - 4.5).toFixed(1)}" y1="47" x2="${(rx - 1.5).toFixed(1)}" y2="47" stroke="#ffffff" stroke-width="1.3" opacity="0.7" stroke-linecap="round"/>`,
        `<line x1="${(lx + 7.5).toFixed(1)}" y1="49.5" x2="${(rx - 7.5).toFixed(1)}" y2="49.5" stroke="#1e293b" stroke-width="2.2"/>`
      );
      break;
    case 'round_glasses':
      parts.push(
        `<circle cx="${lx.toFixed(1)}" cy="50" r="7" fill="rgba(255,255,255,0.18)" stroke="#b45309" stroke-width="2.2"/>`,
        `<circle cx="${rx.toFixed(1)}" cy="50" r="7" fill="rgba(255,255,255,0.18)" stroke="#b45309" stroke-width="2.2"/>`,
        `<line x1="${(lx - 3.5).toFixed(1)}" y1="46.2" x2="${(lx - 1.2).toFixed(1)}" y2="46.2" stroke="#ffffff" stroke-width="1.2" opacity="0.7" stroke-linecap="round"/>`,
        `<line x1="${(rx - 3.5).toFixed(1)}" y1="46.2" x2="${(rx - 1.2).toFixed(1)}" y2="46.2" stroke="#ffffff" stroke-width="1.2" opacity="0.7" stroke-linecap="round"/>`,
        `<line x1="${(lx + 7).toFixed(1)}" y1="50" x2="${(rx - 7).toFixed(1)}" y2="50" stroke="#b45309" stroke-width="2"/>`
      );
      break;
    case 'beret':
      parts.push(
        `<path d="M21 31 C24 13, 55 9.5, 78 24 C80 29, 73 33, 62 31 C48 29, 32 31, 21 31 Z" fill="${outfitDark}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
        `<path d="M32 22 Q48 16 64 22" fill="none" stroke="${outfitLight}" stroke-width="1.6" opacity="0.45" stroke-linecap="round"/>`,
        `<line x1="51" y1="13.5" x2="53.5" y2="8.5" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`
      );
      break;
    case 'chef_hat':
      parts.push(
        `<path d="M29 28 C24 17, 34 8.5, 44 12 C48 5.5, 56 5.5, 60 12 C70 9.5, 77 18.5, 71 28 Z" fill="#ffffff" stroke="${OUTLINE}" stroke-width="2.2" stroke-linejoin="round"/>`,
        `<line x1="42" y1="15" x2="43" y2="23" stroke="#cbd5e1" stroke-width="1.5" stroke-linecap="round"/>`,
        `<line x1="58" y1="15" x2="57" y2="23" stroke="#cbd5e1" stroke-width="1.5" stroke-linecap="round"/>`,
        `<rect x="30" y="24" width="40" height="7" rx="2.5" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="2"/>`
      );
      break;
    case 'beanie':
      parts.push(
        `<path d="M24 33 C25 14.5, 38 10.5, 50 10.5 C62 10.5, 75 14.5, 76 33 Z" fill="${outfitDark}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
        `<rect x="23" y="28" width="54" height="8" rx="4" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
        `<line x1="34" y1="29.5" x2="34" y2="34.5" stroke="${outfitDark}" stroke-width="1.5"/>`,
        `<line x1="50" y1="29.5" x2="50" y2="34.5" stroke="${outfitDark}" stroke-width="1.5"/>`,
        `<line x1="66" y1="29.5" x2="66" y2="34.5" stroke="${outfitDark}" stroke-width="1.5"/>`,
        `<circle cx="50" cy="10" r="4.6" fill="${outfitLight}" stroke="${OUTLINE}" stroke-width="1.8"/>`
      );
      break;
    case 'hairpin':
      parts.push(
        `<rect x="60.5" y="31" width="11.5" height="4.4" rx="2.2" transform="rotate(14 66 33)" fill="#fbbf24" stroke="${OUTLINE}" stroke-width="1.5"/>`,
        `<circle cx="69" cy="33.5" r="1.3" fill="#fffbeb"/>`
      );
      break;
    case 'headphones':
      parts.push(
        `<path d="M22 49 C22 21, 34 14.5, 50 14.5 C66 14.5, 78 21, 78 49" fill="none" stroke="#334155" stroke-width="4.2" stroke-linecap="round"/>`,
        `<rect x="16.5" y="43" width="8.5" height="16.5" rx="4.2" fill="#38bdf8" stroke="${OUTLINE}" stroke-width="2"/>`,
        `<rect x="75" y="43" width="8.5" height="16.5" rx="4.2" fill="#38bdf8" stroke="${OUTLINE}" stroke-width="2"/>`,
        `<line x1="19.5" y1="47" x2="19.5" y2="55" stroke="#e0f2fe" stroke-width="1.4" stroke-linecap="round"/>`,
        `<line x1="78" y1="47" x2="78" y2="55" stroke="#e0f2fe" stroke-width="1.4" stroke-linecap="round"/>`
      );
      break;
    case 'none':
    case 'scarf':
    default:
      break;
  }

  return parts.join('');
}

/**
 * Renders a complete standalone <svg> chibi portrait for HTML panels.
 */
export function renderChibiSvg(
  rawAppearance?: Partial<AgentAppearance> | null,
  size = 36,
  options: ChibiRenderOptions = {}
): string {
  const app = normalizeAppearance(rawAppearance, FALLBACK_APPEARANCE);
  const bg = options.bgColor ?? `${app.outfitColor}33`;
  const inner = buildChibiSvgInner(app, options);
  return `<svg class="chibi-svg" width="${size}" height="${size}" viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r="48" fill="${bg}" />
    <g transform="translate(2, 4) scale(0.96)">${inner}</g>
  </svg>`;
}

/**
 * Renders a detailed full-body chibi character directly on a 2D Canvas.
 * On the map (`bustOnly = false`), draws head + torso + swinging arms + lower body + stepping shoes!
 * In the creator preview (`bustOnly = true`), draws a larger bust portrait.
 */
export function drawChibiCanvas(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  rawAppearance?: Partial<AgentAppearance> | null,
  options: ChibiRenderOptions = {}
): void {
  const app = normalizeAppearance(rawAppearance, FALLBACK_APPEARANCE);
  const fullBody = !options.bustOnly;
  const pose = options.pose ?? 'standing';
  const scale = size / 100;
  const fx = (options.facing ?? 0) * 2.4;
  const stride = pose === 'standing' ? Math.sin(options.walkPhase ?? 0) * (options.walkStrength ?? 0) : 0;
  const hairLight = lightenHex(app.hairColor, 0.34);
  const hairDark = darkenHex(app.hairColor, 0.74);
  const skinShade = darkenHex(app.skinTone, 0.9);
  const outfitDark = darkenHex(app.outfitColor, 0.74);
  const outfitLight = lightenHex(app.outfitColor, 0.36);

  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(scale, scale);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  if (options.bgColor) {
    ctx.beginPath();
    ctx.arc(50, 50, 48, 0, Math.PI * 2);
    ctx.fillStyle = options.bgColor;
    ctx.fill();
  }

  // Shift head slightly up in full-body mode to make room for arms, pants & stepping shoes
  const headShiftY = fullBody ? -8 : 0;

  // 1. Back hair
  ctx.save();
  ctx.translate(0, headShiftY);
  ctx.fillStyle = app.hairColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  if (app.hairStyle === 'long') {
    ctx.beginPath();
    ctx.moveTo(20, 43);
    ctx.bezierCurveTo(16, 62, 16, 81, 25, 89);
    ctx.lineTo(75, 89);
    ctx.bezierCurveTo(84, 81, 84, 62, 80, 43);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.hairStyle === 'bob') {
    ctx.beginPath();
    ctx.moveTo(19, 43);
    ctx.bezierCurveTo(17, 59, 19, 71, 28, 75);
    ctx.lineTo(72, 75);
    ctx.bezierCurveTo(81, 71, 83, 59, 81, 43);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.hairStyle === 'ponytail') {
    ctx.beginPath();
    ctx.moveTo(68, 25);
    ctx.bezierCurveTo(85, 24, 92, 44, 83, 64);
    ctx.bezierCurveTo(78, 59, 76, 47, 70, 39);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(71, 29, 4.6, 0, Math.PI * 2);
    ctx.fillStyle = app.outfitColor;
    ctx.fill();
    ctx.stroke();
  } else if (app.hairStyle === 'bun') {
    ctx.beginPath();
    ctx.arc(50, 14, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(40, 20);
    ctx.quadraticCurveTo(50, 24.5, 60, 20);
    ctx.strokeStyle = app.outfitColor;
    ctx.lineWidth = 3.2;
    ctx.stroke();
  } else if (app.hairStyle === 'curly') {
    for (const [bx, by, br] of [
      [22, 46, 10],
      [78, 46, 10],
      [23, 60, 8.5],
      [77, 60, 8.5],
    ]) {
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();

  // 2. Full-body legs & stepping shoes (standing vs seated vs tucked in bed)
  if (fullBody && pose === 'bed') {
    // Cozy quilt tucked up to chin
    ctx.fillStyle = options.blanketColor || app.outfitColor;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.roundRect(22, 62, 56, 34, 9);
    ctx.fill();
    ctx.stroke();
    // Folded white sheet trim
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.roundRect(23, 60, 54, 9, 4);
    ctx.fill();
    ctx.stroke();
  } else if (fullBody) {
    const seated = pose === 'seated';
    const leftFootY = seated ? 87 : 92 + stride * 3.2;
    const rightFootY = seated ? 87 : 92 - stride * 3.2;
    const leftFootX = seated ? 39 : 41.5 + stride * 1.6;
    const rightFootX = seated ? 61 : 58.5 - stride * 1.6;

    // Pants / lower legs
    ctx.fillStyle = '#334155';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.roundRect(leftFootX - 5.2, 79, 10.4, Math.max(6, leftFootY - 78), 4);
    ctx.roundRect(rightFootX - 5.2, 79, 10.4, Math.max(6, rightFootY - 78), 4);
    ctx.fill();
    ctx.stroke();

    // Cute rounded shoes
    ctx.fillStyle = outfitDark;
    ctx.beginPath();
    ctx.ellipse(leftFootX + fx * 0.4, leftFootY + 1.5, 6.2, 3.8, 0, 0, Math.PI * 2);
    ctx.ellipse(rightFootX + fx * 0.4, rightFootY + 1.5, 6.2, 3.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Swinging sleeves / arms (raised forward slightly when seated at table/desk)
    const armSwing = stride * 4.5;
    ctx.fillStyle = app.outfitColor;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.save();
    ctx.translate(31, 66);
    ctx.rotate(seated ? -0.35 : 0.18 + armSwing * 0.06);
    ctx.beginPath();
    ctx.roundRect(-5, -1, 9.5, 16.5, 4.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = app.skinTone;
    ctx.beginPath();
    ctx.arc(-0.2, 16, 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.translate(69, 66);
    ctx.rotate(seated ? 0.35 : -0.18 - armSwing * 0.06);
    ctx.beginPath();
    ctx.roundRect(-4.5, -1, 9.5, 16.5, 4.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = app.skinTone;
    ctx.beginPath();
    ctx.arc(0.2, 16, 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // 3. Torso / Outfit (hidden under cozy quilt when in bed)
  const torsoTop = fullBody ? 62 : 71;
  const torsoBottom = fullBody ? 84 : 97;
  const torsoHalfW = fullBody ? 20 : 27;

  if (pose !== 'bed') {
  ctx.fillStyle = app.outfitColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(50 - torsoHalfW, torsoBottom);
  ctx.bezierCurveTo(50 - torsoHalfW + 1, torsoTop + 5, 50 - torsoHalfW * 0.6, torsoTop, 50, torsoTop);
  ctx.bezierCurveTo(50 + torsoHalfW * 0.6, torsoTop, 50 + torsoHalfW - 1, torsoTop + 5, 50 + torsoHalfW, torsoBottom);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Neck shadow
  ctx.fillStyle = skinShade;
  ctx.beginPath();
  ctx.roundRect(44, torsoTop - 3, 12, 7, 3.5);
  ctx.fill();

  if (app.outfitStyle === 'apron') {
    ctx.fillStyle = '#fffbeb';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.roundRect(38, torsoTop + 4, 24, torsoBottom - torsoTop - 4, 3);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(43, torsoTop + 13);
    ctx.lineTo(57, torsoTop + 13);
    ctx.stroke();
  } else if (app.outfitStyle === 'hoodie') {
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(37, torsoTop + 3);
    ctx.quadraticCurveTo(50, torsoTop + 12, 63, torsoTop + 3);
    ctx.stroke();
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(45.5, torsoTop + 7);
    ctx.lineTo(45.5, torsoTop + 16);
    ctx.moveTo(54.5, torsoTop + 7);
    ctx.lineTo(54.5, torsoTop + 16);
    ctx.stroke();
  } else if (app.outfitStyle === 'cardigan') {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(44, torsoTop + 1);
    ctx.lineTo(50, torsoBottom);
    ctx.lineTo(56, torsoTop + 1);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.outfitStyle === 'jacket') {
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.moveTo(43, torsoTop + 1);
    ctx.lineTo(50, torsoBottom - 1);
    ctx.lineTo(57, torsoTop + 1);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(39, torsoTop + 2);
    ctx.lineTo(47, torsoTop + 11);
    ctx.lineTo(44, torsoBottom);
    ctx.moveTo(61, torsoTop + 2);
    ctx.lineTo(53, torsoTop + 11);
    ctx.lineTo(56, torsoBottom);
    ctx.stroke();
  } else if (app.outfitStyle === 'vest') {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(40, torsoTop + 1);
    ctx.lineTo(50, torsoTop + 13);
    ctx.lineTo(60, torsoTop + 1);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = outfitDark;
    ctx.fillRect(48.5, torsoTop + 5, 3, 8);
  } else {
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(43, torsoTop + 2);
    ctx.quadraticCurveTo(50, torsoTop + 8.5, 57, torsoTop + 2);
    ctx.stroke();
  }

  // Scarf accessory
  if (app.accessory === 'scarf') {
    ctx.fillStyle = '#ef4444';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(34, torsoTop - 3, 32, 8.5, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.moveTo(55, torsoTop + 4);
    ctx.lineTo(62, torsoTop + 4);
    ctx.lineTo(64, torsoTop + 16);
    ctx.lineTo(56.5, torsoTop + 14.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  } // end if (pose !== 'bed')

  // 4. Head, face, front hair & head accessories (shifted by headShiftY)
  ctx.save();
  ctx.translate(0, headShiftY);

  // Ears & Head
  ctx.fillStyle = app.skinTone;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.arc(24, 52, 5.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(76, 52, 5.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.ellipse(50, 48.5, 25.8, 23.6, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Soft chin shadow
  ctx.strokeStyle = skinShade;
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(32, 62);
  ctx.quadraticCurveTo(50, 70.5, 68, 62);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Cheek blush
  ctx.fillStyle = 'rgba(251, 113, 133, 0.44)';
  ctx.beginPath();
  ctx.ellipse(34.5 + fx, 56, 4.7, 2.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(65.5 + fx, 56, 4.7, 2.5, 0, 0, Math.PI * 2);
  ctx.fill();

  // Eyes & Mouth
  const lx = 39 + fx;
  const rx = 61 + fx;
  const mx = 50 + fx;
  ctx.strokeStyle = OUTLINE;
  ctx.fillStyle = OUTLINE;

  if (options.sleeping) {
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(lx - 4.2, 50);
    ctx.quadraticCurveTo(lx, 54, lx + 4.2, 50);
    ctx.moveTo(rx - 4.2, 50);
    ctx.quadraticCurveTo(rx, 54, rx + 4.2, 50);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(mx, 60, 2, 0, Math.PI * 2);
    ctx.fill();
  } else if (app.eyeStyle === 'happy') {
    ctx.lineWidth = 2.7;
    ctx.beginPath();
    ctx.moveTo(lx - 4.8, 51.5);
    ctx.quadraticCurveTo(lx, 45, lx + 4.8, 51.5);
    ctx.moveTo(rx - 4.8, 51.5);
    ctx.quadraticCurveTo(rx, 45, rx + 4.8, 51.5);
    ctx.stroke();
    ctx.fillStyle = '#fb7185';
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.moveTo(mx - 4.5, 58.5);
    ctx.quadraticCurveTo(mx, 65, mx + 4.5, 58.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.eyeStyle === 'sleepy') {
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(lx - 4.6, 47.8);
    ctx.lineTo(lx + 4.6, 47.8);
    ctx.moveTo(rx - 4.6, 47.8);
    ctx.lineTo(rx + 4.6, 47.8);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(lx, 47.8, 3.2, 0, Math.PI);
    ctx.arc(rx, 47.8, 3.2, 0, Math.PI);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(lx + 1, 49.2, 0.9, 0, Math.PI * 2);
    ctx.arc(rx + 1, 49.2, 0.9, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    ctx.moveTo(mx - 3, 60.5);
    ctx.lineTo(mx + 3, 60.5);
    ctx.stroke();
  } else {
    if (app.eyeStyle === 'sharp') {
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(lx - 4.8, 43.8);
      ctx.lineTo(lx + 4.2, 46.2);
      ctx.moveTo(rx + 4.8, 43.8);
      ctx.lineTo(rx - 4.2, 46.2);
      ctx.stroke();
    }
    const er = app.eyeStyle === 'round' ? 4.1 : 3.6;
    ctx.beginPath();
    ctx.arc(lx, 50, er, 0, Math.PI * 2);
    ctx.arc(rx, 50, er, 0, Math.PI * 2);
    ctx.fill();
    // Dual catchlights
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(lx + 1.3, 48.4, 1.4, 0, Math.PI * 2);
    ctx.arc(rx + 1.3, 48.4, 1.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.82;
    ctx.beginPath();
    ctx.arc(lx - 1.1, 51.6, 0.75, 0, Math.PI * 2);
    ctx.arc(rx - 1.1, 51.6, 0.75, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    ctx.moveTo(mx - 3.8, 59.2);
    ctx.quadraticCurveTo(mx, 63.2, mx + 3.8, 59.2);
    ctx.stroke();
  }

  // Front Hair / Bangs
  ctx.fillStyle = app.hairColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  if (app.hairStyle === 'spiky') {
    ctx.moveTo(22.5, 46);
    ctx.bezierCurveTo(22, 27, 34, 17.5, 50, 17.5);
    ctx.bezierCurveTo(66, 17.5, 78, 27, 77.5, 46);
    ctx.lineTo(72, 36.5);
    ctx.lineTo(64, 43);
    ctx.lineTo(57, 33.5);
    ctx.lineTo(48, 43);
    ctx.lineTo(41, 33.5);
    ctx.lineTo(32, 42);
    ctx.lineTo(27, 36);
    ctx.closePath();
  } else if (app.hairStyle === 'parted') {
    ctx.moveTo(22.5, 47);
    ctx.bezierCurveTo(22, 27, 35, 18.5, 50, 18.5);
    ctx.bezierCurveTo(65, 18.5, 78, 27, 77.5, 47);
    ctx.bezierCurveTo(72, 37, 62, 34, 44, 33);
    ctx.bezierCurveTo(36, 37, 29, 41, 22.5, 47);
    ctx.closePath();
  } else if (app.hairStyle === 'curly') {
    ctx.moveTo(22.5, 44);
    ctx.bezierCurveTo(22, 25.5, 35, 17, 50, 17);
    ctx.bezierCurveTo(65, 17, 78, 25.5, 77.5, 44);
    ctx.bezierCurveTo(72, 38, 65, 40, 60, 36);
    ctx.bezierCurveTo(55, 41, 45, 41, 40, 36);
    ctx.bezierCurveTo(35, 40, 28, 38, 22.5, 44);
    ctx.closePath();
  } else if (app.hairStyle === 'short') {
    ctx.moveTo(23.5, 45);
    ctx.bezierCurveTo(23, 26.5, 35, 18.5, 50, 18.5);
    ctx.bezierCurveTo(65, 18.5, 77, 26.5, 76.5, 45);
    ctx.bezierCurveTo(71, 36, 61, 33, 50, 34);
    ctx.bezierCurveTo(39, 33, 29, 36, 23.5, 45);
    ctx.closePath();
  } else {
    ctx.moveTo(22.5, 47);
    ctx.bezierCurveTo(22, 27, 34, 18.5, 50, 18.5);
    ctx.bezierCurveTo(66, 18.5, 78, 27, 77.5, 47);
    ctx.bezierCurveTo(73, 37, 67, 34, 62, 35);
    ctx.lineTo(58, 41.5);
    ctx.lineTo(53, 34);
    ctx.lineTo(46, 41.5);
    ctx.lineTo(41, 34);
    ctx.bezierCurveTo(34, 35, 28, 38, 22.5, 47);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();

  // Hair gloss crown highlight
  ctx.strokeStyle = hairLight;
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(35, 28.5);
  ctx.quadraticCurveTo(45, 24, 53, 26.5);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Head Accessories
  if (app.accessory === 'glasses') {
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.roundRect(lx - 7.5, 44.5, 15, 10.5, 2.5);
    ctx.roundRect(rx - 7.5, 44.5, 15, 10.5, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(lx + 7.5, 49.5);
    ctx.lineTo(rx - 7.5, 49.5);
    ctx.stroke();
  } else if (app.accessory === 'round_glasses') {
    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.strokeStyle = '#b45309';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(lx, 50, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(rx, 50, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(lx + 7, 50);
    ctx.lineTo(rx - 7, 50);
    ctx.stroke();
  } else if (app.accessory === 'beret') {
    ctx.fillStyle = outfitDark;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.moveTo(21, 31);
    ctx.bezierCurveTo(24, 13, 55, 9.5, 78, 24);
    ctx.bezierCurveTo(80, 29, 73, 33, 62, 31);
    ctx.bezierCurveTo(48, 29, 32, 31, 21, 31);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(51, 13.5);
    ctx.lineTo(53.5, 8.5);
    ctx.stroke();
  } else if (app.accessory === 'chef_hat') {
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(29, 28);
    ctx.bezierCurveTo(24, 17, 34, 8.5, 44, 12);
    ctx.bezierCurveTo(48, 5.5, 56, 5.5, 60, 12);
    ctx.bezierCurveTo(70, 9.5, 77, 18.5, 71, 28);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.roundRect(30, 24, 40, 7, 2.5);
    ctx.fill();
    ctx.stroke();
  } else if (app.accessory === 'beanie') {
    ctx.fillStyle = outfitDark;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(24, 33);
    ctx.bezierCurveTo(25, 14.5, 38, 10.5, 50, 10.5);
    ctx.bezierCurveTo(62, 10.5, 75, 14.5, 76, 33);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = app.outfitColor;
    ctx.beginPath();
    ctx.roundRect(23, 28, 54, 8, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = outfitLight;
    ctx.beginPath();
    ctx.arc(50, 10, 4.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (app.accessory === 'hairpin') {
    ctx.save();
    ctx.translate(66, 33);
    ctx.rotate(0.24);
    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(-5.8, -2.2, 11.6, 4.4, 2.2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  } else if (app.accessory === 'headphones') {
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 4.2;
    ctx.beginPath();
    ctx.moveTo(22, 49);
    ctx.bezierCurveTo(22, 21, 34, 14.5, 50, 14.5);
    ctx.bezierCurveTo(66, 14.5, 78, 21, 78, 49);
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(16.5, 43, 8.5, 16.5, 4.2);
    ctx.roundRect(75, 43, 8.5, 16.5, 4.2);
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();
  ctx.restore();
}
