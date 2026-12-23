import { FALLBACK_APPEARANCE, normalizeAppearance } from '../sim/appearance.js';
import { AgentAppearance } from '../sim/types.js';

export interface ChibiRenderOptions {
  /** -1 = facing left, 0 = front, 1 = facing right */
  facing?: -1 | 0 | 1;
  /** True when resident is sleeping/resting (closes eyes) */
  sleeping?: boolean;
  /** Optional circular background fill (used for portraits/chips) */
  bgColor?: string;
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
 * Generates inner SVG markup in a 0..100 x 0..100 coordinate space.
 * Reusable inside standalone <svg> portraits and inline <g> nodes (e.g. relation graph).
 */
export function buildChibiSvgInner(
  rawAppearance?: Partial<AgentAppearance> | null,
  options: ChibiRenderOptions = {}
): string {
  const app = normalizeAppearance(rawAppearance, FALLBACK_APPEARANCE);
  const fx = (options.facing ?? 0) * 2.4;
  const hairDark = darkenHex(app.hairColor, 0.78);
  const outfitDark = darkenHex(app.outfitColor, 0.76);
  const outfitLight = lightenHex(app.outfitColor, 0.35);

  const parts: string[] = [];

  // 1. Back hair
  if (app.hairStyle === 'long') {
    parts.push(
      `<path d="M21 44 C18 62, 18 82, 26 90 L74 90 C82 82, 82 62, 79 44 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
    );
  } else if (app.hairStyle === 'bob') {
    parts.push(
      `<path d="M20 44 C18 59, 20 71, 28 74 L72 74 C80 71, 82 59, 80 44 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
    );
  } else if (app.hairStyle === 'ponytail') {
    parts.push(
      `<path d="M68 26 C84 26, 90 44, 83 62 C78 58, 76 47, 70 40 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`,
      `<circle cx="71" cy="29" r="4.5" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="1.8"/>`
    );
  } else if (app.hairStyle === 'bun') {
    parts.push(
      `<circle cx="50" cy="14" r="11" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4"/>`,
      `<path d="M40 20 Q50 24 60 20" fill="none" stroke="${app.outfitColor}" stroke-width="3" stroke-linecap="round"/>`
    );
  } else if (app.hairStyle === 'curly') {
    parts.push(
      `<circle cx="23" cy="46" r="10" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
      `<circle cx="77" cy="46" r="10" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
      `<circle cx="24" cy="60" r="8.5" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
      `<circle cx="76" cy="60" r="8.5" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.2"/>`
    );
  }

  // 2. Body & outfit
  parts.push(
    `<path d="M25 96 C26 78, 35 72, 50 72 C65 72, 74 78, 75 96 Z" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
  );

  if (app.outfitStyle === 'apron') {
    parts.push(
      `<rect x="37" y="75" width="26" height="21" rx="4" fill="#fffbeb" stroke="${OUTLINE}" stroke-width="2"/>`,
      `<line x1="40" y1="73" x2="40" y2="78" stroke="#fffbeb" stroke-width="3"/>`,
      `<line x1="60" y1="73" x2="60" y2="78" stroke="#fffbeb" stroke-width="3"/>`,
      `<line x1="42" y1="86" x2="58" y2="86" stroke="${outfitDark}" stroke-width="1.6"/>`
    );
  } else if (app.outfitStyle === 'hoodie') {
    parts.push(
      `<path d="M35 74 Q50 84 65 74" fill="none" stroke="${outfitDark}" stroke-width="2.6" stroke-linecap="round"/>`,
      `<line x1="45" y1="78" x2="45" y2="89" stroke="#f8fafc" stroke-width="2" stroke-linecap="round"/>`,
      `<line x1="55" y1="78" x2="55" y2="89" stroke="#f8fafc" stroke-width="2" stroke-linecap="round"/>`
    );
  } else if (app.outfitStyle === 'cardigan') {
    parts.push(
      `<path d="M43 73 L50 96 L57 73 Z" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="1.6"/>`,
      `<circle cx="42" cy="84" r="1.6" fill="${outfitLight}"/>`,
      `<circle cx="42" cy="90" r="1.6" fill="${outfitLight}"/>`
    );
  } else if (app.outfitStyle === 'jacket') {
    parts.push(
      `<path d="M42 73 L50 95 L58 73 Z" fill="#e2e8f0"/>`,
      `<path d="M38 74 L47 85 L43 96" fill="none" stroke="${outfitDark}" stroke-width="2.2" stroke-linecap="round"/>`,
      `<path d="M62 74 L53 85 L57 96" fill="none" stroke="${outfitDark}" stroke-width="2.2" stroke-linecap="round"/>`
    );
  } else if (app.outfitStyle === 'vest') {
    parts.push(
      `<path d="M39 73 L50 86 L61 73 Z" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="1.6"/>`,
      `<path d="M48 77 L52 77 L51 86 L49 86 Z" fill="${outfitDark}"/>`
    );
  } else {
    // casual crew neck
    parts.push(
      `<path d="M42 73 Q50 80 58 73" fill="none" stroke="#f8fafc" stroke-width="2.4" stroke-linecap="round"/>`
    );
  }

  // Scarf accessory sits over neck/collar
  if (app.accessory === 'scarf') {
    parts.push(
      `<rect x="33" y="69" width="34" height="9" rx="4.5" fill="#ef4444" stroke="${OUTLINE}" stroke-width="2"/>`,
      `<path d="M56 76 L63 76 L65 90 L57 88 Z" fill="#dc2626" stroke="${OUTLINE}" stroke-width="1.8" stroke-linejoin="round"/>`
    );
  }

  // 3. Ears & Head
  parts.push(
    `<circle cx="24" cy="52" r="5.5" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
    `<circle cx="76" cy="52" r="5.5" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.2"/>`,
    `<ellipse cx="50" cy="49" rx="26" ry="24" fill="${app.skinTone}" stroke="${OUTLINE}" stroke-width="2.5"/>`
  );

  // 4. Cheek blush
  parts.push(
    `<ellipse cx="${(35 + fx).toFixed(1)}" cy="56" rx="4.4" ry="2.4" fill="#fb7185" opacity="0.45"/>`,
    `<ellipse cx="${(65 + fx).toFixed(1)}" cy="56" rx="4.4" ry="2.4" fill="#fb7185" opacity="0.45"/>`
  );

  // 5. Eyes & Mouth
  const lx = 39 + fx;
  const rx = 61 + fx;
  const mx = 50 + fx;

  if (options.sleeping) {
    parts.push(
      `<path d="M${(lx - 4).toFixed(1)} 50 Q${lx.toFixed(1)} 54 ${(lx + 4).toFixed(1)} 50" fill="none" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
      `<path d="M${(rx - 4).toFixed(1)} 50 Q${rx.toFixed(1)} 54 ${(rx + 4).toFixed(1)} 50" fill="none" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
      `<circle cx="${mx.toFixed(1)}" cy="60" r="2" fill="${OUTLINE}"/>`
    );
  } else {
    switch (app.eyeStyle) {
      case 'happy':
        parts.push(
          `<path d="M${(lx - 4.5).toFixed(1)} 51 Q${lx.toFixed(1)} 45 ${(lx + 4.5).toFixed(1)} 51" fill="none" stroke="${OUTLINE}" stroke-width="2.6" stroke-linecap="round"/>`,
          `<path d="M${(rx - 4.5).toFixed(1)} 51 Q${rx.toFixed(1)} 45 ${(rx + 4.5).toFixed(1)} 51" fill="none" stroke="${OUTLINE}" stroke-width="2.6" stroke-linecap="round"/>`,
          `<path d="M${(mx - 4.5).toFixed(1)} 59 Q${mx.toFixed(1)} 65 ${(mx + 4.5).toFixed(1)} 59" fill="none" stroke="${OUTLINE}" stroke-width="2.2" stroke-linecap="round"/>`
        );
        break;
      case 'gentle':
        parts.push(
          `<ellipse cx="${lx.toFixed(1)}" cy="50" rx="3.2" ry="3.8" fill="${OUTLINE}"/>`,
          `<ellipse cx="${rx.toFixed(1)}" cy="50" rx="3.2" ry="3.8" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1).toFixed(1)}" cy="48.8" r="1.2" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1).toFixed(1)}" cy="48.8" r="1.2" fill="#ffffff"/>`,
          `<path d="M${(mx - 3.8).toFixed(1)} 59.5 Q${mx.toFixed(1)} 63 ${(mx + 3.8).toFixed(1)} 59.5" fill="none" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'sharp':
        parts.push(
          `<line x1="${(lx - 4.5).toFixed(1)}" y1="44.5" x2="${(lx + 4).toFixed(1)}" y2="46.5" stroke="${OUTLINE}" stroke-width="2.2" stroke-linecap="round"/>`,
          `<line x1="${(rx + 4.5).toFixed(1)}" y1="44.5" x2="${(rx - 4).toFixed(1)}" y2="46.5" stroke="${OUTLINE}" stroke-width="2.2" stroke-linecap="round"/>`,
          `<ellipse cx="${lx.toFixed(1)}" cy="50.5" rx="3.3" ry="3.4" fill="${OUTLINE}"/>`,
          `<ellipse cx="${rx.toFixed(1)}" cy="50.5" rx="3.3" ry="3.4" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1).toFixed(1)}" cy="49.5" r="1.1" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1).toFixed(1)}" cy="49.5" r="1.1" fill="#ffffff"/>`,
          `<path d="M${(mx - 3.5).toFixed(1)} 60.5 Q${(mx + 1).toFixed(1)} 61.5 ${(mx + 4).toFixed(1)} 59" fill="none" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'sleepy':
        parts.push(
          `<line x1="${(lx - 4.5).toFixed(1)}" y1="48" x2="${(lx + 4.5).toFixed(1)}" y2="48" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
          `<line x1="${(rx - 4.5).toFixed(1)}" y1="48" x2="${(rx + 4.5).toFixed(1)}" y2="48" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`,
          `<path d="M${(lx - 3).toFixed(1)} 48 A3 3 0 0 0 ${(lx + 3).toFixed(1)} 48 Z" fill="${OUTLINE}"/>`,
          `<path d="M${(rx - 3).toFixed(1)} 48 A3 3 0 0 0 ${(rx + 3).toFixed(1)} 48 Z" fill="${OUTLINE}"/>`,
          `<line x1="${(mx - 3).toFixed(1)}" y1="60.5" x2="${(mx + 3).toFixed(1)}" y2="60.5" stroke="${OUTLINE}" stroke-width="2" stroke-linecap="round"/>`
        );
        break;
      case 'round':
      default:
        parts.push(
          `<circle cx="${lx.toFixed(1)}" cy="50" r="3.9" fill="${OUTLINE}"/>`,
          `<circle cx="${rx.toFixed(1)}" cy="50" r="3.9" fill="${OUTLINE}"/>`,
          `<circle cx="${(lx + 1.2).toFixed(1)}" cy="48.5" r="1.4" fill="#ffffff"/>`,
          `<circle cx="${(rx + 1.2).toFixed(1)}" cy="48.5" r="1.4" fill="#ffffff"/>`,
          `<path d="M${(mx - 4).toFixed(1)} 59 Q${mx.toFixed(1)} 63.5 ${(mx + 4).toFixed(1)} 59" fill="none" stroke="${OUTLINE}" stroke-width="2.1" stroke-linecap="round"/>`
        );
        break;
    }
  }

  // 6. Front Hair / Bangs
  switch (app.hairStyle) {
    case 'spiky':
      parts.push(
        `<path d="M23 46 C22 28, 34 18, 50 18 C66 18, 78 28, 77 46 L72 37 L64 43 L57 34 L48 43 L41 34 L32 42 L27 36 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
      );
      break;
    case 'parted':
      parts.push(
        `<path d="M23 47 C22 27, 35 19, 50 19 C65 19, 78 27, 77 47 C72 37, 62 34, 44 33 C36 37, 29 41, 23 47 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
      );
      break;
    case 'curly':
      parts.push(
        `<path d="M23 44 C22 26, 35 17, 50 17 C65 17, 78 26, 77 44 C72 38, 65 40, 60 36 C55 41, 45 41, 40 36 C35 40, 28 38, 23 44 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
      );
      break;
    case 'long':
    case 'bob':
    case 'bun':
    case 'ponytail':
      parts.push(
        `<path d="M23 47 C22 27, 34 19, 50 19 C66 19, 78 27, 77 47 C73 37, 67 34, 62 35 L58 41 L53 34 L46 41 L41 34 C34 35, 28 38, 23 47 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
      );
      break;
    case 'short':
    default:
      parts.push(
        `<path d="M24 45 C23 27, 35 19, 50 19 C65 19, 77 27, 76 45 C71 36, 61 33, 50 34 C39 33, 29 36, 24 45 Z" fill="${app.hairColor}" stroke="${OUTLINE}" stroke-width="2.4" stroke-linejoin="round"/>`
      );
      break;
  }

  // Subtle hair highlight
  parts.push(
    `<path d="M36 27 Q50 23 64 27" fill="none" stroke="${hairDark}" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>`
  );

  // 7. Accessories (glasses, hats, hairpin, headphones)
  switch (app.accessory) {
    case 'glasses':
      parts.push(
        `<rect x="${(lx - 7.5).toFixed(1)}" y="44.5" width="15" height="10.5" rx="2.5" fill="rgba(255,255,255,0.2)" stroke="#1e293b" stroke-width="2.2"/>`,
        `<rect x="${(rx - 7.5).toFixed(1)}" y="44.5" width="15" height="10.5" rx="2.5" fill="rgba(255,255,255,0.2)" stroke="#1e293b" stroke-width="2.2"/>`,
        `<line x1="${(lx + 7.5).toFixed(1)}" y1="49.5" x2="${(rx - 7.5).toFixed(1)}" y2="49.5" stroke="#1e293b" stroke-width="2.2"/>`
      );
      break;
    case 'round_glasses':
      parts.push(
        `<circle cx="${lx.toFixed(1)}" cy="50" r="7" fill="rgba(255,255,255,0.18)" stroke="#b45309" stroke-width="2.2"/>`,
        `<circle cx="${rx.toFixed(1)}" cy="50" r="7" fill="rgba(255,255,255,0.18)" stroke="#b45309" stroke-width="2.2"/>`,
        `<line x1="${(lx + 7).toFixed(1)}" y1="50" x2="${(rx - 7).toFixed(1)}" y2="50" stroke="#b45309" stroke-width="2"/>`
      );
      break;
    case 'beret':
      parts.push(
        `<path d="M22 31 C24 14, 54 10, 77 24 C79 29, 73 33, 62 31 C48 29, 32 31, 22 31 Z" fill="${outfitDark}" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
        `<line x1="51" y1="14" x2="53" y2="9" stroke="${OUTLINE}" stroke-width="2.4" stroke-linecap="round"/>`
      );
      break;
    case 'chef_hat':
      parts.push(
        `<path d="M30 28 C25 18, 34 9, 44 12 C48 6, 56 6, 60 12 C70 10, 76 19, 70 28 Z" fill="#ffffff" stroke="${OUTLINE}" stroke-width="2.3" stroke-linejoin="round"/>`,
        `<rect x="30" y="24" width="40" height="7" rx="2.5" fill="#f8fafc" stroke="${OUTLINE}" stroke-width="2.1"/>`
      );
      break;
    case 'beanie':
      parts.push(
        `<path d="M24 33 C25 15, 38 11, 50 11 C62 11, 75 15, 76 33 Z" fill="${outfitDark}" stroke="${OUTLINE}" stroke-width="2.3"/>`,
        `<rect x="23" y="28" width="54" height="8" rx="4" fill="${app.outfitColor}" stroke="${OUTLINE}" stroke-width="2.1"/>`,
        `<circle cx="50" cy="10" r="4.5" fill="${outfitLight}" stroke="${OUTLINE}" stroke-width="1.8"/>`
      );
      break;
    case 'hairpin':
      parts.push(
        `<rect x="61" y="31" width="11" height="4.2" rx="2" transform="rotate(14 66 33)" fill="#fbbf24" stroke="${OUTLINE}" stroke-width="1.5"/>`
      );
      break;
    case 'headphones':
      parts.push(
        `<path d="M22 49 C22 22, 34 15, 50 15 C66 15, 78 22, 78 49" fill="none" stroke="#334155" stroke-width="4" stroke-linecap="round"/>`,
        `<rect x="17" y="43" width="8" height="16" rx="4" fill="#38bdf8" stroke="${OUTLINE}" stroke-width="2"/>`,
        `<rect x="75" y="43" width="8" height="16" rx="4" fill="#38bdf8" stroke="${OUTLINE}" stroke-width="2"/>`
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
 * Renders a complete standalone <svg> chibi portrait for HTML panels (strip, profile card, rumor chips).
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
 * Renders the chibi character directly on a 2D Canvas (used for map sprites and creator preview).
 * Draws centered at (cx, cy) with bounding box `size x size`.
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
  const scale = size / 100;
  const fx = (options.facing ?? 0) * 2.4;
  const hairDark = darkenHex(app.hairColor, 0.78);
  const outfitDark = darkenHex(app.outfitColor, 0.76);
  const outfitLight = lightenHex(app.outfitColor, 0.35);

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

  // 1. Back hair
  ctx.fillStyle = app.hairColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.6;
  if (app.hairStyle === 'long') {
    ctx.beginPath();
    ctx.moveTo(21, 44);
    ctx.bezierCurveTo(18, 62, 18, 82, 26, 90);
    ctx.lineTo(74, 90);
    ctx.bezierCurveTo(82, 82, 82, 62, 79, 44);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.hairStyle === 'bob') {
    ctx.beginPath();
    ctx.moveTo(20, 44);
    ctx.bezierCurveTo(18, 59, 20, 71, 28, 74);
    ctx.lineTo(72, 74);
    ctx.bezierCurveTo(80, 71, 82, 59, 80, 44);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.hairStyle === 'ponytail') {
    ctx.beginPath();
    ctx.moveTo(68, 26);
    ctx.bezierCurveTo(84, 26, 90, 44, 83, 62);
    ctx.bezierCurveTo(78, 58, 76, 47, 70, 40);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(71, 29, 4.5, 0, Math.PI * 2);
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
    ctx.quadraticCurveTo(50, 24, 60, 20);
    ctx.strokeStyle = app.outfitColor;
    ctx.lineWidth = 3.2;
    ctx.stroke();
  } else if (app.hairStyle === 'curly') {
    for (const [bx, by, br] of [
      [23, 46, 10],
      [77, 46, 10],
      [24, 60, 8.5],
      [76, 60, 8.5],
    ]) {
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // 2. Body / Outfit
  ctx.fillStyle = app.outfitColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(25, 96);
  ctx.bezierCurveTo(26, 78, 35, 72, 50, 72);
  ctx.bezierCurveTo(65, 72, 74, 78, 75, 96);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  if (app.outfitStyle === 'apron') {
    ctx.fillStyle = '#fffbeb';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.rect(37, 75, 26, 21);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(42, 86);
    ctx.lineTo(58, 86);
    ctx.stroke();
  } else if (app.outfitStyle === 'hoodie') {
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(35, 74);
    ctx.quadraticCurveTo(50, 84, 65, 74);
    ctx.stroke();
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(45, 78);
    ctx.lineTo(45, 89);
    ctx.moveTo(55, 78);
    ctx.lineTo(55, 89);
    ctx.stroke();
  } else if (app.outfitStyle === 'cardigan') {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(43, 73);
    ctx.lineTo(50, 96);
    ctx.lineTo(57, 73);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (app.outfitStyle === 'jacket') {
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.moveTo(42, 73);
    ctx.lineTo(50, 95);
    ctx.lineTo(58, 73);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = outfitDark;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(38, 74);
    ctx.lineTo(47, 85);
    ctx.lineTo(43, 96);
    ctx.moveTo(62, 74);
    ctx.lineTo(53, 85);
    ctx.lineTo(57, 96);
    ctx.stroke();
  } else if (app.outfitStyle === 'vest') {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(39, 73);
    ctx.lineTo(50, 86);
    ctx.lineTo(61, 73);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = outfitDark;
    ctx.fillRect(48.5, 77, 3, 9);
  } else {
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(42, 73);
    ctx.quadraticCurveTo(50, 80, 58, 73);
    ctx.stroke();
  }

  // Scarf
  if (app.accessory === 'scarf') {
    ctx.fillStyle = '#ef4444';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.roundRect(33, 69, 34, 9, 4.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.moveTo(56, 76);
    ctx.lineTo(63, 76);
    ctx.lineTo(65, 90);
    ctx.lineTo(57, 88);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // 3. Ears & Head
  ctx.fillStyle = app.skinTone;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(24, 52, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(76, 52, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.ellipse(50, 49, 26, 24, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // 4. Cheek blush
  ctx.fillStyle = 'rgba(251, 113, 133, 0.45)';
  ctx.beginPath();
  ctx.ellipse(35 + fx, 56, 4.4, 2.4, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(65 + fx, 56, 4.4, 2.4, 0, 0, Math.PI * 2);
  ctx.fill();

  // 5. Eyes & Mouth
  const lx = 39 + fx;
  const rx = 61 + fx;
  const mx = 50 + fx;
  ctx.strokeStyle = OUTLINE;
  ctx.fillStyle = OUTLINE;

  if (options.sleeping) {
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(lx - 4, 50);
    ctx.quadraticCurveTo(lx, 54, lx + 4, 50);
    ctx.moveTo(rx - 4, 50);
    ctx.quadraticCurveTo(rx, 54, rx + 4, 50);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(mx, 60, 2, 0, Math.PI * 2);
    ctx.fill();
  } else if (app.eyeStyle === 'happy') {
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(lx - 4.5, 51);
    ctx.quadraticCurveTo(lx, 45, lx + 4.5, 51);
    ctx.moveTo(rx - 4.5, 51);
    ctx.quadraticCurveTo(rx, 45, rx + 4.5, 51);
    ctx.stroke();
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(mx - 4.5, 59);
    ctx.quadraticCurveTo(mx, 65, mx + 4.5, 59);
    ctx.stroke();
  } else if (app.eyeStyle === 'sleepy') {
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(lx - 4.5, 48);
    ctx.lineTo(lx + 4.5, 48);
    ctx.moveTo(rx - 4.5, 48);
    ctx.lineTo(rx + 4.5, 48);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(lx, 48, 3, 0, Math.PI);
    ctx.arc(rx, 48, 3, 0, Math.PI);
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(mx - 3, 60.5);
    ctx.lineTo(mx + 3, 60.5);
    ctx.stroke();
  } else {
    if (app.eyeStyle === 'sharp') {
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(lx - 4.5, 44.5);
      ctx.lineTo(lx + 4, 46.5);
      ctx.moveTo(rx + 4.5, 44.5);
      ctx.lineTo(rx - 4, 46.5);
      ctx.stroke();
    }
    const er = app.eyeStyle === 'round' ? 3.9 : 3.4;
    ctx.beginPath();
    ctx.arc(lx, 50, er, 0, Math.PI * 2);
    ctx.arc(rx, 50, er, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(lx + 1.2, 48.6, 1.3, 0, Math.PI * 2);
    ctx.arc(rx + 1.2, 48.6, 1.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(mx - 3.8, 59.2);
    ctx.quadraticCurveTo(mx, 63.2, mx + 3.8, 59.2);
    ctx.stroke();
  }

  // 6. Front Hair / Bangs
  ctx.fillStyle = app.hairColor;
  ctx.strokeStyle = OUTLINE;
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  if (app.hairStyle === 'spiky') {
    ctx.moveTo(23, 46);
    ctx.bezierCurveTo(22, 28, 34, 18, 50, 18);
    ctx.bezierCurveTo(66, 18, 78, 28, 77, 46);
    ctx.lineTo(72, 37);
    ctx.lineTo(64, 43);
    ctx.lineTo(57, 34);
    ctx.lineTo(48, 43);
    ctx.lineTo(41, 34);
    ctx.lineTo(32, 42);
    ctx.lineTo(27, 36);
    ctx.closePath();
  } else if (app.hairStyle === 'parted') {
    ctx.moveTo(23, 47);
    ctx.bezierCurveTo(22, 27, 35, 19, 50, 19);
    ctx.bezierCurveTo(65, 19, 78, 27, 77, 47);
    ctx.bezierCurveTo(72, 37, 62, 34, 44, 33);
    ctx.bezierCurveTo(36, 37, 29, 41, 23, 47);
    ctx.closePath();
  } else if (app.hairStyle === 'curly') {
    ctx.moveTo(23, 44);
    ctx.bezierCurveTo(22, 26, 35, 17, 50, 17);
    ctx.bezierCurveTo(65, 17, 78, 26, 77, 44);
    ctx.bezierCurveTo(72, 38, 65, 40, 60, 36);
    ctx.bezierCurveTo(55, 41, 45, 41, 40, 36);
    ctx.bezierCurveTo(35, 40, 28, 38, 23, 44);
    ctx.closePath();
  } else if (app.hairStyle === 'short') {
    ctx.moveTo(24, 45);
    ctx.bezierCurveTo(23, 27, 35, 19, 50, 19);
    ctx.bezierCurveTo(65, 19, 77, 27, 76, 45);
    ctx.bezierCurveTo(71, 36, 61, 33, 50, 34);
    ctx.bezierCurveTo(39, 33, 29, 36, 24, 45);
    ctx.closePath();
  } else {
    ctx.moveTo(23, 47);
    ctx.bezierCurveTo(22, 27, 34, 19, 50, 19);
    ctx.bezierCurveTo(66, 19, 78, 27, 77, 47);
    ctx.bezierCurveTo(73, 37, 67, 34, 62, 35);
    ctx.lineTo(58, 41);
    ctx.lineTo(53, 34);
    ctx.lineTo(46, 41);
    ctx.lineTo(41, 34);
    ctx.bezierCurveTo(34, 35, 28, 38, 23, 47);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();

  // Hair subtle shadow
  ctx.strokeStyle = hairDark;
  ctx.globalAlpha = 0.45;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(36, 27);
  ctx.quadraticCurveTo(50, 23, 64, 27);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // 7. Accessories
  if (app.accessory === 'glasses') {
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.4;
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
    ctx.lineWidth = 2.4;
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
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(22, 31);
    ctx.bezierCurveTo(24, 14, 54, 10, 77, 24);
    ctx.bezierCurveTo(79, 29, 73, 33, 62, 31);
    ctx.bezierCurveTo(48, 29, 32, 31, 22, 31);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(51, 14);
    ctx.lineTo(53, 9);
    ctx.stroke();
  } else if (app.accessory === 'chef_hat') {
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(30, 28);
    ctx.bezierCurveTo(25, 18, 34, 9, 44, 12);
    ctx.bezierCurveTo(48, 6, 56, 6, 60, 12);
    ctx.bezierCurveTo(70, 10, 76, 19, 70, 28);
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
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(24, 33);
    ctx.bezierCurveTo(25, 15, 38, 11, 50, 11);
    ctx.bezierCurveTo(62, 11, 75, 15, 76, 33);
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
    ctx.arc(50, 10, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (app.accessory === 'hairpin') {
    ctx.save();
    ctx.translate(66, 33);
    ctx.rotate(0.24);
    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-5.5, -2.1, 11, 4.2, 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  } else if (app.accessory === 'headphones') {
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 4.2;
    ctx.beginPath();
    ctx.moveTo(22, 49);
    ctx.bezierCurveTo(22, 22, 34, 15, 50, 15);
    ctx.bezierCurveTo(66, 15, 78, 22, 78, 49);
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.roundRect(17, 43, 8, 16, 4);
    ctx.roundRect(75, 43, 8, 16, 4);
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();
}
