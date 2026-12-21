declare const EmotionalAtmosphereElement_base: {
    new (): HTMLElement;
    prototype: HTMLElement;
};
export declare class EmotionalAtmosphereElement extends EmotionalAtmosphereElement_base {
    static observedAttributes: string[];
    private instance?;
    private unsubscribe?;
    private snapshot?;
    private readonly root;
    private readonly canvas;
    private readonly reducedMotion;
    private frame?;
    private lastPaint?;
    private startHue;
    private endHue;
    private tension;
    private miasma;
    private activity;
    constructor();
    private settings;
    get engine(): import("./contract.js").AtmosphereEngine;
    attributeChangedCallback(name: string, previous: string | null, next: string | null): void;
    connectedCallback(): void;
    disconnectedCallback(): void;
    private readonly paint;
    private render;
}
declare global {
    interface HTMLElementTagNameMap {
        "emotional-atmosphere": EmotionalAtmosphereElement;
    }
}
export declare function defineEmotionalAtmosphere(): void;
export {};
