import {
  createElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import type { HTMLAttributes } from "react";
import type { RoomAtmosphereSnapshot } from "./contract.js";
import type { EmotionalAtmosphereElement } from "./element.js";
import "./element.js";

export interface EmotionalAtmosphereProps extends HTMLAttributes<EmotionalAtmosphereElement> {
  executionMode?: "main" | "worker";
  mode?: "card" | "ambient-bar";
  logKappa?: number;
  calibrationMs?: number;
  emitIntervalMs?: number;
  onAtmosphereChange?: (snapshot: RoomAtmosphereSnapshot) => void;
}

export const EmotionalAtmosphere = forwardRef<
  EmotionalAtmosphereElement,
  EmotionalAtmosphereProps
>(function EmotionalAtmosphere(
  {
    executionMode,
    mode = "card",
    logKappa,
    calibrationMs,
    emitIntervalMs,
    onAtmosphereChange,
    ...props
  },
  ref,
) {
  const element = useRef<EmotionalAtmosphereElement>(null);
  useImperativeHandle(ref, () => element.current!, []);
  useEffect(() => {
    const node = element.current!;
    const handler = (event: Event) =>
      onAtmosphereChange?.(
        (event as CustomEvent<RoomAtmosphereSnapshot>).detail,
      );
    node.addEventListener("atmosphere-change", handler);
    return () => node.removeEventListener("atmosphere-change", handler);
  }, [onAtmosphereChange]);
  return createElement("emotional-atmosphere", {
    ...props,
    mode,
    ref: element,
    "execution-mode": executionMode,
    "log-kappa": logKappa,
    "calibration-ms": calibrationMs,
    "emit-interval-ms": emitIntervalMs,
  });
});
