import { createElement, forwardRef, useEffect, useImperativeHandle, useRef, } from "react";
import "./element.js";
export const EmotionalAtmosphere = forwardRef(function EmotionalAtmosphere({ executionMode, mode = "card", logKappa, calibrationMs, emitIntervalMs, onAtmosphereChange, ...props }, ref) {
    const element = useRef(null);
    useImperativeHandle(ref, () => element.current, []);
    useEffect(() => {
        const node = element.current;
        const handler = (event) => onAtmosphereChange?.(event.detail);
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
