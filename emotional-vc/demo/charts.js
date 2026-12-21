function surface(canvas) {
  const ratio = Math.min(devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const width = Math.round(w * ratio), height = Math.round(h * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

export function pressureHistory(canvas) {
  const samples = [], bumps = [];
  const palette = ["#ad9aff", "#65e3c5", "#ffb579"];
  function draw() {
    const last = samples.at(-1);
    if (!last) return;
    const { ctx, w, h } = surface(canvas);
    const left = 33, right = w - 14, bottom = h - 23;
    const x = t => right - (right - left) * (last.time - t) / 20000;
    const y = v => bottom - (bottom - 10) * v;
    ctx.font = "11px ui-monospace, monospace";
    ctx.fillStyle = "#93a0ba";
    ctx.strokeStyle = "#283040";
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.textAlign = "right";
    for (let v = 0; v <= 1; v += .25) {
      ctx.fillText(v.toFixed(2), left - 6, y(v) + 4);
      ctx.beginPath();
      ctx.moveTo(left, y(v));
      ctx.lineTo(right, y(v));
      ctx.stroke();
    }
    ctx.textAlign = "center";
    for (let s = 20; s >= 0; s -= 5) {
      ctx.fillText(s ? '−' + s + 's' : 'Now', x(last.time - 1000 * s), h - 4);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, 0, right - left + 5, bottom + 5);
    ctx.clip();
    ctx.fillStyle = "#ffb57935";
    for (const t of bumps) ctx.fillRect(x(t), 8, x(t + 200) - x(t), bottom - 8);
    palette.forEach((color, i) => {
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.setLineDash(i ? [] : [5, 4]);
      ctx.lineWidth = i ? 2.5 : 1.6;
      ctx.beginPath();
      let prev;
      for (const point of samples) {
        if (!prev || point.time - prev.time > 500) ctx.moveTo(x(point.time), y(point.values[i]));
        else ctx.lineTo(x(point.time), y(point.values[i]));
        prev = point;
      }
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(right, y(last.values[i]), 3.5, 0, 2 * Math.PI);
      ctx.fill();
    });
    ctx.restore();
  }
  new ResizeObserver(draw).observe(canvas);
  return (snapshot, bump = false) => {
    const time = performance.now();
    const { instantLogMetrics, atmosphere } = snapshot;
    if (bump) bumps.push(time);
    samples.push({ time, values: [instantLogMetrics.miasma, atmosphere.miasma, atmosphere.tension] });
    while (samples.length > 1 && samples[1].time < time - 20000) samples.shift();
    while (bumps[0] < time - 20200) bumps.shift();
    draw();
  };
}

// The ribbon is decorative. Only the history canvas plots measurements.
export function aura(canvas) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let target = 0, level = 0, frame;
  function draw(ms) {
    const { ctx, w, h } = surface(canvas);
    const t = reduced.matches ? 0 : ms / 1400;
    level += (target - level) * .08;
    const gradient = ctx.createLinearGradient(.23 * w, 0, w, 0);
    gradient.addColorStop(0, "#9585ff00");
    gradient.addColorStop(.32, "#8e79ff");
    gradient.addColorStop(.53, level > .48 ? "#ff92b7" : "#bf9aff");
    gradient.addColorStop(.72, "#64ddec");
    gradient.addColorStop(1, "#5ce8c000");
    ctx.strokeStyle = gradient;
    for (let j = 0; j < 42; j++) {
      const a = j / 41;
      ctx.globalAlpha = .18 + .4 * a ** 4;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = .23 * w; x < w; x += 3) {
        const u = x / w;
        const amp = Math.exp(-31 * (u - .62) ** 2) * (.29 + .17 * level);
        const wave = Math.sin(23 * u + t - 3 * a) + .35 * Math.sin(40 * u - t + 2 * a);
        ctx.lineTo(x, h * (.50 + amp * wave + .14 * (a - .5)));
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (!reduced.matches) frame = requestAnimationFrame(draw);
  }
  function restart() {
    cancelAnimationFrame(frame);
    draw(performance.now());
  }
  reduced.addEventListener("change", restart);
  new ResizeObserver(restart).observe(canvas);
  return value => { target = value; };
}
