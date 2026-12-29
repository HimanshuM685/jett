"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ANIMALS, SHARED, type AnimalKey, type Control } from "./engine";
import { useField } from "./field";
import { applyGlass, GLASS, GLASS_CONTROLS, saveSettings, settingsFor, type Settings } from "./settings";

const KEYS = Object.keys(ANIMALS) as AnimalKey[];

/** Picks the animal in the background, and opens the panel that tunes it. */
export function FieldControls() {
  const field = useField();
  const [open, setOpen] = useState(false);
  if (!field) return <div className="field-bar" />; // keeps the row's height until the canvas runs
  return (
    <>
      <div className="field-bar">
        <p className="hint" aria-hidden="true">click to scatter</p>
        <AnimalPicker animal={field.animal} choose={field.choose} />
        {!open && (
          <button type="button" className="tweaks-open glass" onClick={() => setOpen(true)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" />
            </svg>
            Tweaks
          </button>
        )}
      </div>
      {open && <Tweaks key={field.animal} animal={field.animal} set={field.set} close={() => setOpen(false)} />}
    </>
  );
}

function AnimalPicker({ animal, choose }: { animal: AnimalKey; choose: (a: AnimalKey) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  // The highlight slides to the chosen label, so it needs that label's place and size.
  useEffect(() => {
    const place = () => {
      const on = bar.current?.querySelector<HTMLElement>("label:has(:checked)");
      if (!on || !thumb.current) return;
      Object.assign(thumb.current.style, {
        translate: `${on.offsetLeft}px ${on.offsetTop}px`, width: `${on.offsetWidth}px`, height: `${on.offsetHeight}px`,
      });
    };
    const watch = new ResizeObserver(place); // also runs once now
    for (const el of [bar.current!, ...bar.current!.children]) if (el !== thumb.current) watch.observe(el);
    return () => watch.disconnect();
  }, [animal]);
  return (
    <div ref={bar} className="choices glass" role="radiogroup" aria-label="Animal in the background">
      <span ref={thumb} className="thumb" aria-hidden="true" />
      {KEYS.map((k) => (
        <label key={k}>
          <input type="radio" name="animal" className="sr-only" checked={k === animal} onChange={() => choose(k)} />
          <span className="dot" style={{ "--swatch": `rgb(${ANIMALS[k].swatch.join(",")})` } as CSSProperties} aria-hidden="true" />
          {ANIMALS[k].label}
        </label>
      ))}
    </div>
  );
}

function Tweaks({ animal, set, close }: { animal: AnimalKey; set: (key: string, v: number | boolean) => void; close: () => void }) {
  const { defaults, controls, hide = [] } = ANIMALS[animal];
  const [now, setNow] = useState<Settings>(() => settingsFor(animal));

  function change(part: keyof Settings, key: string, value: number | boolean) {
    const next = { ...now, [part]: { ...now[part], [key]: value } } as Settings;
    if (part === "tuning") set(key, value);
    else applyGlass(next.glass);
    setNow(next);
    saveSettings(animal, next);
  }
  function reset() {
    for (const [k, v] of Object.entries(defaults)) set(k, v);
    applyGlass(GLASS);
    setNow({ tuning: defaults, glass: GLASS });
    saveSettings(animal, null);
  }

  const shown = (list: Control[]) => list.filter((c) => !hide.includes(c.key));
  const groups: [string, keyof Settings, Control[]][] = [
    ["Movement", "tuning", shown(SHARED.movement)],
    ...controls.map(([name, list]): [string, keyof Settings, Control[]] => [name, "tuning", list]),
    ["Look", "tuning", shown(SHARED.look)],
    ["Prompt box", "glass", GLASS_CONTROLS],
  ];
  return (
    <aside className="tweaks glass" aria-label="Tweaks">
      <header className="tweaks-head">
        <h2>Tweaks</h2>
        <button type="button" onClick={reset}>Reset</button>
        <button type="button" onClick={close}>Close</button>
      </header>
      <div className="tweaks-body">
        {groups.map(([name, part, list]) => (
          <section key={name}>
            <h3>{name}</h3>
            {list.map((c) => (
              <Knob
                key={c.key}
                control={c}
                value={now[part][c.key]}
                disabled={!c.toggle && !!c.disabledWhen && !!now.tuning[c.disabledWhen]}
                onChange={(v) => change(part, c.key, v)}
              />
            ))}
          </section>
        ))}
      </div>
    </aside>
  );
}

function Knob({ control: c, value, disabled, onChange }: {
  control: Control; value: number | boolean; disabled: boolean; onChange: (v: number | boolean) => void;
}) {
  if (c.toggle) {
    return (
      <label className="tweaks-row" title={c.hint}>
        {c.label}
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
      </label>
    );
  }
  const v = Number(value);
  const places = c.step >= 1 ? 0 : Math.ceil(-Math.log10(c.step));
  return (
    <label className="tweaks-row" title={c.hint}>
      {c.label}
      <output>{v.toFixed(places)}</output>
      <input
        type="range" min={c.min} max={c.max} step={c.step} value={v} disabled={disabled}
        style={{ "--fill": `${((v - c.min) / (c.max - c.min)) * 100}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}
