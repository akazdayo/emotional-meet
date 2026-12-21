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
export declare const EmotionalAtmosphere: import("react").ForwardRefExoticComponent<EmotionalAtmosphereProps & import("react").RefAttributes<EmotionalAtmosphereElement>>;
