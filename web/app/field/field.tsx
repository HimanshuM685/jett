"use client";
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { WildField, type AnimalKey } from "./engine";
import { applyGlass, saveAnimal, savedAnimal, settingsFor } from "./settings";

type Field = { animal: AnimalKey; choose: (a: AnimalKey) => void; set: WildField["set"] };

const FieldContext = createContext<Field | null>(null);
/** The background's controls; null until it runs, or if the browser has no canvas. */
export const useField = () => useContext(FieldContext);

/** The animals behind every page. Lives in the layout, so they keep moving between pages. */
export function FieldProvider({ children }: { children: ReactNode }) {
  const [field, setField] = useState<Field | null>(null);

  const mount = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    // Only Chromium runs an SVG filter inside backdrop-filter; other browsers get plain frosted glass.
    if (/Chrome\//.test(navigator.userAgent)) document.documentElement.classList.add("liquid");
    const start = savedAnimal();
    const settings = settingsFor(start);
    applyGlass(settings.glass);
    let wild: WildField;
    try {
      wild = new WildField(canvas, { animal: start, tuning: settings.tuning });
    } catch {
      return; // no canvas: the page works on a plain background
    }
    const choose = (animal: AnimalKey) => {
      const s = settingsFor(animal);
      wild.setAnimal(animal, s.tuning);
      applyGlass(s.glass);
      saveAnimal(animal);
      setField((f) => f && { ...f, animal });
    };
    setField({ animal: start, choose, set: (key, value) => wild.set(key, value) });
    return () => wild.destroy();
  }, []);

  return (
    <FieldContext value={field}>
      <canvas ref={mount} className="animals" aria-hidden="true" />
      <svg width="0" height="0" className="absolute" aria-hidden="true">
        <filter id="liquid-glass" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.007 0.011" numOctaves="2" seed="11" result="noise" />
          <feGaussianBlur in="noise" stdDeviation="2" result="map" />
          <feDisplacementMap in="SourceGraphic" in2="map" scale="40" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </svg>
      {children}
    </FieldContext>
  );
}
