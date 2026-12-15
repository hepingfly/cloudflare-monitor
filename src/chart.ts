import { sectionHeader } from "./components";
import { formatBucketLabel, formatNumber } from "./format";
import type { Period } from "./types";

let gradientSequence = 0;

// Horizontal tangents at extrema keep the curve inside its actual sample range.
function drawSeries(parent: HTMLElement, points: number[], ceiling: number) {
  const width = 600;
  const height = 160;
  const drawing = parent.createSvg("svg", {
    cls: "cfm-line-chart",
    attr: { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", "aria-hidden": "true" },
  });
  const gradientId = `cfm-series-${++gradientSequence}`;
  const gradient = drawing.createSvg("defs").createSvg("linearGradient", {
    attr: { id: gradientId, x1: 0, y1: 0, x2: 0, y2: 1 },
  });
  for (const [offset, opacity] of [
    [0, 0.32],
    [1, 0.02],
  ]) {
    gradient.createSvg("stop", { attr: { offset, "stop-color": "currentColor", "stop-opacity": opacity } });
  }

  const step = width / (points.length - 1);
  const heights = points.map((value) => height * (1 - value / ceiling));
  const slopes = heights.map((current, index) => {
    const before = current - heights[index - 1];
    const after = heights[index + 1] - current;
    return before * after > 0 ? (2 * before * after) / (before + after) : 0;
  });
  let path = `M0 ${heights[0]}`;
  for (let index = 1; index < heights.length; index++) {
    const x = step * index;
    path +=
      ` C${x - (step * 2) / 3} ${heights[index - 1] + slopes[index - 1] / 3}` +
      ` ${x - step / 3} ${heights[index] - slopes[index] / 3} ${x} ${heights[index]}`;
  }
  drawing.createSvg("path", { attr: { d: path + ` V${height} H0 Z`, fill: `url(#${gradientId})` } });
  drawing.createSvg("path", {
    attr: {
      d: path,
      stroke: "currentColor",
      fill: "none",
      "vector-effect": "non-scaling-stroke",
    },
  });
}

export function sparkline(parent: HTMLElement, points?: number[]) {
  if (!points || points.length < 2 || !points.some(Boolean)) return;
  drawSeries(parent.createDiv({ cls: "cfm-spark" }), points, Math.max(...points));
}

interface Trend {
  title: string;
  label: string;
  color: string;
  points?: number[];
  times: number[];
  period: Period;
  short: (value: number) => string;
  exact: (value: number) => string;
  controls: (head: HTMLElement) => void;
}

export function trendChart(parent: HTMLElement, trend: Trend) {
  const { points, times, period, short, exact, label } = trend;
  const section = parent.createDiv({ cls: "cfm-section cfm-chart is-" + trend.color });
  const head = sectionHeader(section, trend.title, "activity");
  trend.controls(head);
  if (!points || points.length < 2) {
    section.createDiv({ cls: "cfm-hint", text: `当前时段暂无${label}数据` });
    return;
  }

  const peak = Math.max(...points);
  const average = points.reduce((total, value) => total + value, 0) / points.length;
  const stats = section.createDiv({ cls: "cfm-chart-stats" });
  for (const [name, value] of [
    [period === 1 ? "每小时平均" : "日均", average],
    ["峰值", peak],
  ] as const) {
    const stat = stats.createSpan({ text: name });
    const smallAverage = short === formatNumber && value > 0 && value < 10 && !Number.isInteger(value);
    const display = smallAverage ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : short(value);
    stat.createEl("strong", { text: display, attr: { title: smallAverage ? display : exact(value) } });
  }

  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, peak / 4)));
  const increment = Math.max(1, Math.ceil(peak / 4 / magnitude)) * magnitude;
  const ceiling = increment * 4;
  const grid = section.createDiv({ cls: "cfm-plot" });
  const scale = grid.createDiv({ cls: "cfm-scale" });
  const plot = grid.createDiv({
    cls: "cfm-graph",
    attr: {
      tabindex: "0",
      role: "slider",
      "aria-label": label + "趋势，使用左右方向键查看数据",
      "aria-valuemin": 1,
      "aria-valuemax": points.length,
      "data-focus": "graph",
    },
  });
  for (let tick = 4; tick >= 0; tick--) {
    scale.createSpan({ text: short(tick * increment) });
    plot.createDiv({ cls: "cfm-gridline" });
  }
  drawSeries(plot, points, ceiling);

  const axis = grid.createDiv({ cls: "cfm-time-axis" });
  const tickCount = period === 7 ? 7 : 5;
  for (let tick = 0; tick < tickCount; tick++) {
    const index = Math.round((tick * (points.length - 1)) / (tickCount - 1));
    const caption = axis.createSpan({ text: formatBucketLabel(times[index], period) });
    caption.style.left = `${(index * 100) / (points.length - 1)}%`;
  }

  const cursor = plot.createDiv({ cls: "cfm-cursor" });
  const dot = cursor.createDiv({ cls: "cfm-sample" });
  const tooltip = plot.createDiv({ cls: "cfm-tooltip" });
  const timeLabel = tooltip.createSpan();
  const valueLabel = tooltip.createEl("strong");
  let selectedIndex = points.length - 1;
  function selectSample(index: number, visible: boolean) {
    if (!points) return;
    selectedIndex = index;
    const timestamp = times[index];
    const date = new Date(timestamp);
    const day = `${date.getMonth() + 1}/${date.getDate()}`;
    const time = period === 1 ? `${day} ${formatBucketLabel(timestamp, period)}` : day;
    const position = (index * 100) / (points.length - 1);
    cursor.style.left = `${position}%`;
    dot.style.top = `${(1 - points[index] / ceiling) * 100}%`;
    plot.setAttribute("aria-valuenow", String(index + 1));
    plot.setAttribute("aria-valuetext", time + " " + exact(points[index]));
    plot.classList.toggle("is-inspecting", visible);
    if (!visible) return;
    timeLabel.textContent = time;
    valueLabel.textContent = exact(points[index]);
    const halfWidth = tooltip.offsetWidth / 2;
    tooltip.style.left =
      Math.max(halfWidth, Math.min(plot.clientWidth - halfWidth, (plot.clientWidth * position) / 100)) + "px";
  }
  const inspect = (event: PointerEvent) => {
    const bounds = plot.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    selectSample(Math.round(fraction * (points.length - 1)), true);
  };
  const reset = () => selectSample(points.length - 1, false);
  reset();
  plot.addEventListener("pointerdown", inspect);
  plot.addEventListener("pointermove", inspect);
  plot.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") reset();
  });
  plot.addEventListener("blur", reset);
  plot.addEventListener("focus", () => selectSample(selectedIndex, true));
  plot.addEventListener("keydown", (event) => {
    const positions: Record<string, number> = {
      ArrowLeft: selectedIndex - 1,
      ArrowRight: selectedIndex + 1,
      ArrowDown: selectedIndex - 1,
      ArrowUp: selectedIndex + 1,
      Home: 0,
      End: points.length - 1,
    };
    if (event.key === "Escape") reset();
    if (positions[event.key] === undefined) return;
    event.preventDefault();
    selectSample(Math.max(0, Math.min(points.length - 1, positions[event.key])), true);
  });
}
