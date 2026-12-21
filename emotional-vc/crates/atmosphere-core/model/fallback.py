"""Offline architecture exercise. Fit a synthetic prosody teacher, never human labels."""
import numpy as np
from pack import save


def frontend():
    n = np.arange(64)
    dft = np.exp(-2j*np.pi*n[:33, None]*n/64) * np.sin(np.pi*n/64)**2
    # Slaney piecewise linear/log mel frequencies and area normalization
    step = np.log(6.4)/27
    m = np.linspace(0, 15 + np.log(8)/step, 28)
    edge = np.where(m < 15, m*1000/15, 1000*np.exp((m-15)*step))
    ramp = (250*n[:33, None] - edge[:-1])/np.diff(edge)
    mel = np.maximum(0, np.minimum(ramp[:, :-1], 1-ramp[:, 1:]))
    return dft, 2*mel/(edge[2:]-edge[:-2])


def fit():
    rng = np.random.default_rng(42)
    dft, mel = frontend()
    # A bank of log energy thresholds, temporal onsets, and spectral edges.
    filters = np.zeros((13, 3, 3))
    filters[:, 1, 1] = 1/40
    for i, (y, x) in enumerate([(0,1),(2,1),(1,0),(1,2)], start=9):
        filters[i, y, x] = -1/40
    bias = np.r_[np.linspace(-.25, 1.75, 9), np.zeros(4)]
    values = [dft.real, dft.imag, mel, filters, np.ones(13), bias]
    identity = np.zeros((13, 13, 3, 3))
    identity[:, :, 1, 1] = np.eye(13)
    values.extend([identity, np.ones(13), np.zeros(13)]*6)
    values.extend([np.eye(13), np.zeros(13), np.zeros((13,13)), np.zeros(13)])
    features, targets = [], []
    t = np.arange(4096)/16000
    for _ in range(384):
        pitch, bright, tremor, noise = rng.uniform(size=4)
        freq = (80+250*pitch)*(1+.08*tremor*np.sin(2*np.pi*7*t))
        phi = np.cumsum(freq)*(2*np.pi/16000)
        x = sum(np.sin(i*phi+rng.uniform(0, 6.28))/i**(2.6-2*bright) for i in range(1, 13))
        x *= 1+.8*tremor*np.sin(2*np.pi*9*t)
        x += rng.normal(size=len(t))*.35*noise**3
        x = (x-x.mean()) / np.sqrt(x.var()+1e-7)
        frames = np.lib.stride_tricks.sliding_window_view(x, 64)[::32]
        db = 10*np.log10(np.maximum(1e-10, abs(frames@dft.T)**2@mel))
        patches = np.lib.stride_tricks.sliding_window_view(np.pad(db, 1), (3,3))
        z = np.maximum(0, patches.reshape(-1,9)@filters.reshape(13,9).T+bias)
        z = np.pad(z.reshape(*db.shape,13), ((1,1),(1,1),(0,0)))
        pooled = np.lib.stride_tricks.sliding_window_view(z,(3,3),axis=(0,1))[::2,::2]
        a = pooled.max(axis=(-1,-2)).mean(axis=0).T
        features.append(np.concatenate([a, a@a.T], axis=1).ravel())
        targets.append([.16+.37*pitch+.26*bright+.1*tremor,
                        .51-.22*pitch+.32*bright-.14*noise,
                        .55+.19*pitch-.22*noise-.10*tremor])
    x, y = np.array(features), np.array(targets)
    xc = x-x.mean(axis=0)
    weights = np.linalg.solve(xc.T@xc+2*np.eye(338), xc.T@y)
    values.extend([weights.T, y.mean(axis=0)-x.mean(axis=0)@weights])
    save(np.concatenate([a.ravel() for a in values]), "synthetic-prosody")


if __name__ == "__main__":
    fit()
