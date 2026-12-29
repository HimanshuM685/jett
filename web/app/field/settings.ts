// What the visitor chose for the background, kept in this browser only.
import { ANIMALS, type AnimalKey, type Control, type Tuning } from "./engine";

export type Glass = Record<string, number>;
export type Settings = { tuning: Tuning; glass: Glass };

const PREFIX = "jett-field:";

/** The look of the prompt box. Refraction and ripple only show in Chromium. */
export const GLASS: Glass = { blur: 3.5, refraction: 40, ripple: 0.007, tint: 0, edge: 0.55, radius: 24, width: 720 };
export const GLASS_CONTROLS: Control[] = [
  { key: "blur", label: "Blur (px)", min: 0, max: 30, step: 0.5, hint: "How much the prompt box blurs what is behind it." },
  { key: "refraction", label: "Refraction", min: 0, max: 150, step: 1, hint: "How strongly the glass bends what is behind it (Chrome and Edge only)." },
  { key: "ripple", label: "Ripple", min: 0.001, max: 0.04, step: 0.001, hint: "Size of the ripples: higher is finer, lower is smoother." },
  { key: "tint", label: "Tint", min: 0, max: 3, step: 0.05, hint: "How milky the glass is. 0 is clear." },
  { key: "edge", label: "Edge", min: 0, max: 2, step: 0.05, hint: "How strong the glass borders are. 0 hides them." },
  { key: "radius", label: "Corner radius", min: 0, max: 48, step: 1, hint: "How rounded the prompt box is." },
  { key: "width", label: "Width", min: 320, max: 960, step: 10, hint: "How wide the prompt box is." },
];

function read(key: string): string | null {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return null; // storage is blocked: use the defaults
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, value);
  } catch {}
}

export function savedAnimal(): AnimalKey {
  const a = read("animal");
  return a && Object.hasOwn(ANIMALS, a) ? (a as AnimalKey) : "moths";
}
export const saveAnimal = (a: AnimalKey) => write("animal", a);

/** Only the settings that exist, with the type they have by default. */
function merged<T extends Tuning>(saved: unknown, defaults: T): T {
  const known = Object.entries((saved ?? {}) as Tuning).filter(([k, v]) => typeof v === typeof defaults[k]);
  return { ...defaults, ...Object.fromEntries(known) };
}

export function settingsFor(a: AnimalKey): Settings {
  const defaults = ANIMALS[a].defaults;
  let saved: Partial<Settings> = {};
  try {
    saved = JSON.parse(read(`settings:${a}`) ?? "{}");
  } catch {}
  return { tuning: merged(saved?.tuning, defaults), glass: merged(saved?.glass, GLASS) };
}
export const saveSettings = (a: AnimalKey, s: Settings | null) => write(`settings:${a}`, s && JSON.stringify(s));

export function applyGlass(g: Glass) {
  const root = document.documentElement.style;
  root.setProperty("--chat-blur", `${g.blur}px`);
  root.setProperty("--chat-radius", `${g.radius}px`);
  root.setProperty("--chat-width", `${g.width}px`);
  root.setProperty("--tint", String(g.tint));
  root.setProperty("--edge", String(g.edge));
  document.querySelector("#liquid-glass feDisplacementMap")?.setAttribute("scale", String(g.refraction));
  document.querySelector("#liquid-glass feTurbulence")?.setAttribute("baseFrequency", `${g.ripple} ${g.ripple * 1.5}`);
}
