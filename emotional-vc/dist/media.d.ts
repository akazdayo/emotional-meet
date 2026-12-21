export declare function microphoneConstraints(): MediaStreamConstraints;
type FrameHandler = (pcm: Float32Array, timestampMs: number) => void;
export declare class MediaInputs {
    private readonly context;
    private readonly epoch;
    private module?;
    private readonly streams;
    attach(id: string, stream: MediaStream, disable: boolean | undefined, push: FrameHandler): boolean;
    detach(id: string): void;
    close(): void;
}
export {};
